import 'server-only';
import { and, asc, inArray, sql } from 'drizzle-orm';
import { accountSettings } from '@/db/schema';
import { PAYOUT_SETTING_KEYS, type PayoutWeekday } from '@/lib/payouts';
import type { TenantInsert, TenantRow, TenantScope } from './tenant-scope';

export type AccountSettingRow = TenantRow<typeof accountSettings>;
export type AccountSettingInsert = TenantInsert<typeof accountSettings>;

export function insertAccountSettings(scope: TenantScope, rows: readonly AccountSettingInsert[]): Promise<AccountSettingRow[]> {
  return scope.insert(accountSettings, rows);
}

export function listAccountSettings(scope: TenantScope): Promise<AccountSettingRow[]> {
  return scope.select(accountSettings);
}

const payoutKeyList = sql.join(PAYOUT_SETTING_KEYS.map((key) => sql`${key}`), sql`, `);

function payoutSettingsWhere(scope: TenantScope) {
  return and(scope.tenantEq(accountSettings), inArray(accountSettings.settingKey, [...PAYOUT_SETTING_KEYS]));
}

/** Locks the two payout-setting rows in key order (rank R0b, FOR UPDATE). */
export async function lockPayoutSettingsForUpdate(scope: TenantScope): Promise<AccountSettingRow[]> {
  return scope.executor
    .select()
    .from(accountSettings)
    .where(payoutSettingsWhere(scope))
    .orderBy(asc(accountSettings.settingKey))
    .for('update');
}

/** Locks the two payout-setting rows in key order for readers (rank R0b, FOR SHARE). */
export async function lockPayoutSettingsForShare(scope: TenantScope): Promise<AccountSettingRow[]> {
  return scope.executor
    .select()
    .from(accountSettings)
    .where(payoutSettingsWhere(scope))
    .orderBy(asc(accountSettings.settingKey))
    .for('share');
}

/**
 * Version token for the two payout settings: `max(updated_at)` formatted in SQL with 6 fractional
 * digits. Never parsed into a JavaScript `Date`.
 */
export async function readPayoutSettingsVersion(scope: TenantScope): Promise<string | null> {
  const rows = await scope.executor.execute<{ version: string | null }>(sql`
    SELECT to_char(max(updated_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
    FROM account_settings
    WHERE account_id = ${scope.tenant.accountId}::uuid AND setting_key IN (${payoutKeyList})`);
  return [...rows][0]?.version ?? null;
}

/** SQL comparison of the stored maximum with the client's token. */
export async function payoutSettingsVersionMatches(scope: TenantScope, expectedVersion: string): Promise<boolean> {
  const rows = await scope.executor.execute<{ matches: boolean }>(sql`
    SELECT (max(updated_at) = ${expectedVersion}::timestamptz) AS matches
    FROM account_settings
    WHERE account_id = ${scope.tenant.accountId}::uuid AND setting_key IN (${payoutKeyList})`);
  return [...rows][0]?.matches === true;
}

/**
 * Next `updated_at`, strictly after the current maximum even when the clock steps backwards or two
 * writes share a microsecond. Returned as the same text token `readPayoutSettingsVersion` produces.
 */
export async function nextPayoutSettingsTimestamp(scope: TenantScope): Promise<string> {
  const rows = await scope.executor.execute<{ token: string }>(sql`
    SELECT to_char(
      (GREATEST(clock_timestamp(), max(updated_at) + interval '1 microsecond')) AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS token
    FROM account_settings
    WHERE account_id = ${scope.tenant.accountId}::uuid AND setting_key IN (${payoutKeyList})`);
  const token = [...rows][0]?.token;
  if (!token) throw new Error('Payout settings have no version');
  return token;
}

/** Writes one payout setting and stamps it with the precomputed monotonic timestamp. */
export async function updatePayoutSetting(
  scope: TenantScope, key: string, value: number | PayoutWeekday, updatedAtToken: string,
): Promise<void> {
  await scope.executor.execute(sql`
    UPDATE account_settings
    SET setting_value = ${JSON.stringify(value)}::jsonb, updated_at = ${updatedAtToken}::timestamptz
    WHERE account_id = ${scope.tenant.accountId}::uuid AND setting_key = ${key}`);
}

export async function readPayoutSettingRows(scope: TenantScope): Promise<AccountSettingRow[]> {
  return scope.executor
    .select()
    .from(accountSettings)
    .where(and(scope.tenantEq(accountSettings), inArray(accountSettings.settingKey, [...PAYOUT_SETTING_KEYS])))
    .orderBy(asc(accountSettings.settingKey));
}
