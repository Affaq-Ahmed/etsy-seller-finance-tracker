import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type postgres from 'postgres';
import type { AppContainer } from '@/server/container';
import { getPayoutSettings, updatePayoutSettings } from '@/server/settings/service';
import { hasTestDatabase } from '../support/database';
import { createTestApp, registerAndOnboard, type OnboardedUser } from '../support/app';
import { deadlockCount, openHolder, tablesWrittenBy, tenantLockIsFree, waitForRowLockWait } from '../support/locks';
import { openRaw } from '../support/phase2';

// Path-pair matrix: PATCH against a session holding the setting rows FOR UPDATE, and against one holding them FOR
// SHARE. Both must wait on account_settings before taking the tenant lock. Two concurrent PATCHes are the smoke race.

describe.skipIf(!hasTestDatabase)('payout settings locks', () => {
  let app: AppContainer;
  let raw: postgres.Sql;
  let user: OnboardedUser;
  beforeAll(async () => {
    app = createTestApp();
    raw = openRaw();
    user = await registerAndOnboard(app, 'Settings Locks', 'settings-locks');
  });
  afterAll(async () => {
    await raw?.end();
    await app?.close();
  });

  const current = () => getPayoutSettings(app.db, user.tenant);

  async function whileSettingsAreHeld(mode: 'UPDATE' | 'SHARE', check: (waiter: number) => Promise<void>): Promise<void> {
    const holder = openHolder();
    const settings = await current();
    try {
      await holder`BEGIN`;
      if (mode === 'UPDATE') {
        await holder`SELECT id FROM account_settings WHERE account_id = ${user.tenant.accountId} AND setting_key IN ('payout_eligibility_delay_days', 'payout_weekday') ORDER BY setting_key FOR UPDATE`;
      } else {
        await holder`SELECT id FROM account_settings WHERE account_id = ${user.tenant.accountId} AND setting_key IN ('payout_eligibility_delay_days', 'payout_weekday') ORDER BY setting_key FOR SHARE`;
      }
      const pending = updatePayoutSettings(app.db, user.tenant, { expectedVersion: settings.version, payoutEligibilityDelayDays: settings.payoutEligibilityDelayDays === 0 ? 1 : 0, payoutWeekday: settings.payoutWeekday });
      const waiter = await waitForRowLockWait(raw, holder, 'account_settings');
      expect(await tenantLockIsFree(raw, user.tenant.accountId), 'the waiting patch must not hold the tenant lock').toBe(true);
      expect(await tablesWrittenBy(raw, waiter), 'nothing is written before the setting lock is released').toEqual([]);
      await check(waiter);
      await holder`ROLLBACK`;
      await pending;
    } finally {
      await holder.end();
    }
  }

  it('a patch waits on the setting rows while another transaction holds them for update', async () => {
    await whileSettingsAreHeld('UPDATE', async () => undefined);
    expect((await current()).payoutEligibilityDelayDays).toBeTypeOf('number');
  });

  it('a patch waits on a share lock that stands in for another reader, then commits', async () => {
    const before = await current();
    await whileSettingsAreHeld('SHARE', async () => undefined);
    const after = await current();
    expect(after.payoutEligibilityDelayDays).not.toBe(before.payoutEligibilityDelayDays);
    expect(after.version > before.version).toBe(true);
  });

  it('two patches of the same version serialize, and 20 rounds add no deadlock', async () => {
    await raw`SELECT pg_stat_force_next_flush()`;
    const before = await deadlockCount(raw);
    const start = await current();
    const first = updatePayoutSettings(app.db, user.tenant, { expectedVersion: start.version, payoutEligibilityDelayDays: 30, payoutWeekday: start.payoutWeekday });
    const second = updatePayoutSettings(app.db, user.tenant, { expectedVersion: start.version, payoutEligibilityDelayDays: 31, payoutWeekday: start.payoutWeekday });
    const results = await Promise.allSettled([first, second]);
    const won = results.filter((result) => result.status === 'fulfilled');
    const lost = results.filter((result) => result.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    await expect(lost[0]?.status === 'rejected' ? Promise.reject(lost[0].reason) : Promise.resolve()).rejects.toMatchObject({ code: 'SETTINGS_VERSION_CONFLICT' });

    for (let round = 0; round < 20; round++) {
      const now = await current();
      const left = updatePayoutSettings(app.db, user.tenant, { expectedVersion: now.version, payoutEligibilityDelayDays: now.payoutEligibilityDelayDays === 40 ? 41 : 40, payoutWeekday: now.payoutWeekday });
      const right = updatePayoutSettings(app.db, user.tenant, { expectedVersion: now.version, payoutEligibilityDelayDays: now.payoutEligibilityDelayDays === 42 ? 43 : 42, payoutWeekday: now.payoutWeekday });
      const pair = await Promise.allSettled([left, right]);
      expect(pair.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    }
    await raw`SELECT pg_stat_force_next_flush()`;
    expect(await deadlockCount(raw) - before).toBe(0);
  });
});
