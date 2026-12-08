import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type postgres from 'postgres';
import type { AppContainer } from '@/server/container';
import { getPayoutSettings, updatePayoutSettings } from '@/server/settings/service';
import { hasTestDatabase } from '../support/database';
import { createTestApp, registerAndOnboard, type OnboardedUser } from '../support/app';
import { openRaw } from '../support/phase2';

const TOKEN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

describe.skipIf(!hasTestDatabase)('payout settings schema gate', () => {
  let app: AppContainer;
  let raw: postgres.Sql;
  let user: OnboardedUser;
  beforeAll(async () => {
    app = createTestApp();
    raw = openRaw();
    user = await registerAndOnboard(app, 'Settings Gate', 'settings-gate');
  });
  afterAll(async () => {
    await raw?.end();
    await app?.close();
  });

  it('updates the jsonb value without a trigger and keeps the unique key', async () => {
    const triggers = await raw`
      SELECT count(*)::int AS n FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      WHERE c.relname = 'account_settings' AND NOT t.tgisinternal`;
    expect(triggers[0]?.n).toBe(0);
    const indexes = await raw`SELECT indexname FROM pg_indexes WHERE tablename = 'account_settings' AND indexname = 'account_settings_key_uq'`;
    expect(indexes).toHaveLength(1);

    await raw`UPDATE account_settings SET setting_value = '21'::jsonb WHERE account_id = ${user.tenant.accountId} AND setting_key = 'payout_eligibility_delay_days'`;
    const [stored] = await raw`SELECT setting_value FROM account_settings WHERE account_id = ${user.tenant.accountId} AND setting_key = 'payout_eligibility_delay_days'`;
    expect(stored?.setting_value).toBe(21);
    await expect(raw`
      INSERT INTO account_settings (account_id, setting_key, setting_value)
      VALUES (${user.tenant.accountId}, 'payout_eligibility_delay_days', '1'::jsonb)`).rejects.toThrow(/account_settings_key_uq|duplicate key/i);
    await raw`UPDATE account_settings SET setting_value = '14'::jsonb WHERE account_id = ${user.tenant.accountId} AND setting_key = 'payout_eligibility_delay_days'`;
  });

  it('changes updated_at only when the statement sets it, and keeps microseconds', async () => {
    const [before] = await raw`SELECT updated_at::text AS at FROM account_settings WHERE account_id = ${user.tenant.accountId} AND setting_key = 'payout_weekday'`;
    await raw`UPDATE account_settings SET setting_value = '"MONDAY"'::jsonb WHERE account_id = ${user.tenant.accountId} AND setting_key = 'payout_weekday'`;
    const [afterValue] = await raw`SELECT updated_at::text AS at FROM account_settings WHERE account_id = ${user.tenant.accountId} AND setting_key = 'payout_weekday'`;
    expect(afterValue?.at).toBe(before?.at);

    await raw`UPDATE account_settings SET updated_at = '2026-11-29 18:00:00.123456+00' WHERE account_id = ${user.tenant.accountId} AND setting_key IN ('payout_eligibility_delay_days', 'payout_weekday')`;
    const settings = await getPayoutSettings(app.db, user.tenant);
    expect(settings.version).toBe('2026-11-29T18:00:00.123456Z');
    expect(settings.version).toMatch(TOKEN);
  });

  it('produces a strictly greater version after clock skew and across back-to-back writes', async () => {
    await raw`UPDATE account_settings SET updated_at = clock_timestamp() + interval '1 hour' WHERE account_id = ${user.tenant.accountId} AND setting_key IN ('payout_eligibility_delay_days', 'payout_weekday')`;
    const skewed = await getPayoutSettings(app.db, user.tenant);
    const first = await updatePayoutSettings(app.db, user.tenant, { expectedVersion: skewed.version, payoutEligibilityDelayDays: 3, payoutWeekday: 'MONDAY' });
    expect(first.version > skewed.version).toBe(true);
    expect(first.version).toMatch(TOKEN);
    const second = await updatePayoutSettings(app.db, user.tenant, { expectedVersion: first.version, payoutEligibilityDelayDays: 4, payoutWeekday: 'MONDAY' });
    expect(second.version > first.version).toBe(true);
    expect(second.unchanged).toBe(false);
  });
});
