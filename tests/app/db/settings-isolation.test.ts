import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { accountSettings } from '@/db/schema';
import type { AppContainer } from '@/server/container';
import { listAccountSettings } from '@/server/dal/account-settings';
import { tenantScope } from '@/server/dal/tenant-scope';
import { getPayoutSettings, updatePayoutSettings } from '@/server/settings/service';
import { hasTestDatabase } from '../support/database';
import { createTestApp, registerAndOnboard, type OnboardedUser } from '../support/app';

describe.skipIf(!hasTestDatabase)('payout settings tenant isolation', () => {
  let app: AppContainer;
  let a: OnboardedUser;
  let b: OnboardedUser;
  beforeAll(async () => {
    app = createTestApp();
    a = await registerAndOnboard(app, 'Settings Isolation A', 'settings-iso-a');
    b = await registerAndOnboard(app, 'Settings Isolation B', 'settings-iso-b');
    const current = await getPayoutSettings(app.db, a.tenant);
    await updatePayoutSettings(app.db, a.tenant, { expectedVersion: current.version, payoutEligibilityDelayDays: 9, payoutWeekday: 'TUESDAY' });
  });
  afterAll(async () => {
    await app?.close();
  });

  it('a tenant reads and writes only its own payout settings', async () => {
    expect(await getPayoutSettings(app.db, a.tenant)).toMatchObject({ payoutEligibilityDelayDays: 9, payoutWeekday: 'TUESDAY' });
    expect(await getPayoutSettings(app.db, b.tenant)).toMatchObject({ payoutEligibilityDelayDays: 14, payoutWeekday: 'MONDAY' });

    const own = await listAccountSettings(tenantScope(app.db, a.tenant));
    expect(own.every((row) => row.accountId === a.tenant.accountId)).toBe(true);
    expect(own.some((row) => row.accountId === b.tenant.accountId)).toBe(false);
    const foreign = await tenantScope(app.db, a.tenant).select(accountSettings, eq(accountSettings.accountId, b.tenant.accountId));
    expect(foreign).toEqual([]);

    const bBefore = await getPayoutSettings(app.db, b.tenant);
    const aNow = await getPayoutSettings(app.db, a.tenant);
    await updatePayoutSettings(app.db, a.tenant, { expectedVersion: aNow.version, payoutEligibilityDelayDays: 11, payoutWeekday: 'TUESDAY' });
    expect(await getPayoutSettings(app.db, b.tenant)).toMatchObject({ payoutEligibilityDelayDays: bBefore.payoutEligibilityDelayDays, version: bBefore.version });
  });
});
