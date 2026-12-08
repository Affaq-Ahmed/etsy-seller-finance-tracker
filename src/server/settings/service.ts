import 'server-only';
import { z } from 'zod';
import {
  MAX_DELAY_DAYS, MIN_DELAY_DAYS, PAYOUT_ELIGIBILITY_DELAY_DAYS_KEY, PAYOUT_WEEKDAYS, PAYOUT_WEEKDAY_KEY,
  type PayoutWeekday,
} from '@/lib/payouts';
import type { Database } from '@/server/db/client';
import type { TenantContext } from '@/server/auth/tenant-context';
import { insertAuditLogs } from '@/server/dal/audit-logs';
import {
  lockPayoutSettingsForUpdate, nextPayoutSettingsTimestamp, payoutSettingsVersionMatches, readPayoutSettingRows,
  readPayoutSettingsVersion, updatePayoutSetting,
} from '@/server/dal/account-settings';
import { lockTenantForWrite } from '@/server/dal/business-accounts';
import { tenantScope } from '@/server/dal/tenant-scope';
import { conflict, notFound, unprocessable } from '@/server/domain/errors';
import { runInTransaction } from '@/server/db/transaction';

const VERSION_TOKEN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export const updatePayoutSettingsSchema = z.strictObject({
  /** `max(updated_at)` of the two payout settings, formatted in SQL with 6 fractional digits. */
  expectedVersion: z.string().regex(VERSION_TOKEN),
  payoutEligibilityDelayDays: z.number().int().min(MIN_DELAY_DAYS).max(MAX_DELAY_DAYS),
  payoutWeekday: z.enum(PAYOUT_WEEKDAYS),
});
export type UpdatePayoutSettingsInput = z.output<typeof updatePayoutSettingsSchema>;

export interface PayoutSettingsView {
  readonly payoutEligibilityDelayDays: number;
  readonly payoutWeekday: PayoutWeekday;
  /** Exact version token. Never a JavaScript `Date`. */
  readonly version: string;
  /** True when the requested values were already current, so nothing was written. */
  readonly unchanged: boolean;
}

interface StoredPayoutSettings {
  readonly delayDays: number;
  readonly weekday: PayoutWeekday;
  readonly delayId: string;
  readonly weekdayId: string;
}

function storedFromRows(rows: readonly { id: string; settingKey: string; settingValue: unknown }[]): StoredPayoutSettings {
  const delay = rows.find((row) => row.settingKey === PAYOUT_ELIGIBILITY_DELAY_DAYS_KEY);
  const weekday = rows.find((row) => row.settingKey === PAYOUT_WEEKDAY_KEY);
  if (!delay || !weekday || rows.length !== 2) {
    throw unprocessable('SETTINGS_UNAVAILABLE', 'Payout settings are not available.');
  }
  if (typeof delay.settingValue !== 'number' || !Number.isInteger(delay.settingValue)) {
    throw unprocessable('SETTINGS_UNAVAILABLE', 'Payout settings are not available.');
  }
  if (typeof weekday.settingValue !== 'string' || !(PAYOUT_WEEKDAYS as readonly string[]).includes(weekday.settingValue)) {
    throw unprocessable('SETTINGS_UNAVAILABLE', 'Payout settings are not available.');
  }
  return { delayDays: delay.settingValue, weekday: weekday.settingValue as PayoutWeekday, delayId: delay.id, weekdayId: weekday.id };
}

async function loadStored(scope: Parameters<typeof readPayoutSettingRows>[0]): Promise<{ stored: StoredPayoutSettings; version: string }> {
  const [rows, version] = await Promise.all([readPayoutSettingRows(scope), readPayoutSettingsVersion(scope)]);
  if (!version) throw unprocessable('SETTINGS_UNAVAILABLE', 'Payout settings are not available.');
  return { stored: storedFromRows(rows), version };
}

export async function getPayoutSettings(db: Database, tenant: TenantContext): Promise<PayoutSettingsView> {
  const loaded = await loadStored(tenantScope(db, tenant));
  return {
    payoutEligibilityDelayDays: loaded.stored.delayDays,
    payoutWeekday: loaded.stored.weekday,
    version: loaded.version,
    unchanged: false,
  };
}

/**
 * Changes the two payout settings. Lock order: the setting rows (R0b), then the tenant row (R9),
 * then the version check, the monotonic write and the audit. A matching version applies. The same
 * values are a no-op with no audit. A stale version with different values is 409 and writes nothing.
 */
export function updatePayoutSettings(db: Database, tenant: TenantContext, input: UpdatePayoutSettingsInput): Promise<PayoutSettingsView> {
  return runInTransaction(db, async (tx) => {
    const scope = tenantScope(tx, tenant);
    const locked = await lockPayoutSettingsForUpdate(scope);
    if (locked.length !== 2) throw unprocessable('SETTINGS_UNAVAILABLE', 'Payout settings are not available.');
    if (!await lockTenantForWrite(scope)) throw notFound('Business');

    const { stored, version } = await loadStored(scope);
    const sameDelay = stored.delayDays === input.payoutEligibilityDelayDays;
    const sameWeekday = stored.weekday === input.payoutWeekday;
    if (sameDelay && sameWeekday) {
      return { payoutEligibilityDelayDays: stored.delayDays, payoutWeekday: stored.weekday, version, unchanged: true };
    }
    if (!await payoutSettingsVersionMatches(scope, input.expectedVersion)) {
      throw conflict('SETTINGS_VERSION_CONFLICT', 'These payout settings were changed. Reload them and try again.', ['expectedVersion']);
    }

    const nextToken = await nextPayoutSettingsTimestamp(scope);
    const audit: { entityId: string; beforeData: unknown; afterData: unknown }[] = [];
    if (!sameDelay) {
      await updatePayoutSetting(scope, PAYOUT_ELIGIBILITY_DELAY_DAYS_KEY, input.payoutEligibilityDelayDays, nextToken);
      audit.push({
        entityId: stored.delayId,
        beforeData: { settingKey: PAYOUT_ELIGIBILITY_DELAY_DAYS_KEY, settingValue: stored.delayDays },
        afterData: { settingKey: PAYOUT_ELIGIBILITY_DELAY_DAYS_KEY, settingValue: input.payoutEligibilityDelayDays },
      });
    }
    if (!sameWeekday) {
      await updatePayoutSetting(scope, PAYOUT_WEEKDAY_KEY, input.payoutWeekday, nextToken);
      audit.push({
        entityId: stored.weekdayId,
        beforeData: { settingKey: PAYOUT_WEEKDAY_KEY, settingValue: stored.weekday },
        afterData: { settingKey: PAYOUT_WEEKDAY_KEY, settingValue: input.payoutWeekday },
      });
    }
    await insertAuditLogs(scope, audit.map((entry) => ({
      entityType: 'account_setting', entityId: entry.entityId, action: 'UPDATE', beforeData: entry.beforeData, afterData: entry.afterData,
    })));
    const written = await readPayoutSettingsVersion(scope);
    if (!written) throw unprocessable('SETTINGS_UNAVAILABLE', 'Payout settings are not available.');
    return {
      payoutEligibilityDelayDays: input.payoutEligibilityDelayDays,
      payoutWeekday: input.payoutWeekday,
      version: written,
      unchanged: false,
    };
  });
}
