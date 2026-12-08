import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type postgres from 'postgres';
import type { AppContainer } from '@/server/container';
import { hasTestDatabase } from '../support/database';
import { apiRequest, apiRoutes, createTestApp, registerAndOnboard, registerAndSignIn, type OnboardedUser } from '../support/app';
import { openRaw } from '../support/phase2';

describe.skipIf(!hasTestDatabase)('payout settings', () => {
  let app: AppContainer;
  let raw: postgres.Sql;
  let routes: ReturnType<typeof apiRoutes>;
  let user: OnboardedUser;
  beforeAll(async () => {
    app = createTestApp();
    raw = openRaw();
    routes = apiRoutes(app);
    user = await registerAndOnboard(app, 'Payout Settings', 'payout-settings');
  });
  afterAll(async () => {
    await raw?.end();
    await app?.close();
  });

  const patch = (body: unknown, who: OnboardedUser | null = user) => routes.payoutSettings.patch(apiRequest(app, '/api/v1/settings/payouts', { method: 'PATCH', cookie: who?.cookie, body }));
  const audits = () => raw`SELECT action, before_data, after_data FROM audit_logs WHERE account_id = ${user.tenant.accountId} AND entity_type = 'account_setting' AND action = 'UPDATE' ORDER BY created_at, entity_id`;

  it('reads the defaults and patches both keys with a before and after audit', async () => {
    const read = await routes.payoutSettings.get(apiRequest(app, '/api/v1/settings/payouts', { cookie: user.cookie }));
    expect(read.status).toBe(200);
    const current = await read.json() as { payoutEligibilityDelayDays: number; payoutWeekday: string; version: string };
    expect(current).toMatchObject({ payoutEligibilityDelayDays: 14, payoutWeekday: 'MONDAY', unchanged: false });
    expect(current.version).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);

    const before = await audits();
    const response = await patch({ expectedVersion: current.version, payoutEligibilityDelayDays: 14, payoutWeekday: 'FRIDAY' });
    expect(response.status).toBe(200);
    const saved = await response.json() as { version: string; payoutWeekday: string; unchanged: boolean };
    expect(saved).toMatchObject({ payoutEligibilityDelayDays: 14, payoutWeekday: 'FRIDAY', unchanged: false });
    expect(saved.version > current.version).toBe(true);
    const after = await audits();
    expect(after).toHaveLength(before.length + 1);
    expect(after.at(-1)?.before_data).toMatchObject({ settingKey: 'payout_weekday', settingValue: 'MONDAY' });
    expect(after.at(-1)?.after_data).toMatchObject({ settingKey: 'payout_weekday', settingValue: 'FRIDAY' });
  });

  it('writes nothing when the values are unchanged, and a stale different value answers 409', async () => {
    const current = await (await routes.payoutSettings.get(apiRequest(app, '/api/v1/settings/payouts', { cookie: user.cookie }))).json() as { version: string; payoutEligibilityDelayDays: number; payoutWeekday: string };
    const beforeAudits = (await audits()).length;
    const [beforeStamp] = await raw`SELECT max(updated_at)::text AS at FROM account_settings WHERE account_id = ${user.tenant.accountId} AND setting_key IN ('payout_eligibility_delay_days', 'payout_weekday')`;
    const same = await patch({ expectedVersion: current.version, payoutEligibilityDelayDays: current.payoutEligibilityDelayDays, payoutWeekday: current.payoutWeekday });
    expect(same.status).toBe(200);
    expect(await same.json()).toMatchObject({ unchanged: true, version: current.version });
    expect((await audits()).length).toBe(beforeAudits);
    const [afterStamp] = await raw`SELECT max(updated_at)::text AS at FROM account_settings WHERE account_id = ${user.tenant.accountId} AND setting_key IN ('payout_eligibility_delay_days', 'payout_weekday')`;
    expect(afterStamp?.at).toBe(beforeStamp?.at);

    const v1 = current.version;
    const first = await patch({ expectedVersion: v1, payoutEligibilityDelayDays: 14, payoutWeekday: current.payoutWeekday });
    expect(first.status).toBe(200);
    const v2 = (await first.json() as { version: string }).version;
    const second = await patch({ expectedVersion: v2, payoutEligibilityDelayDays: 20, payoutWeekday: current.payoutWeekday });
    expect(second.status).toBe(200);
    const replay = await patch({ expectedVersion: v1, payoutEligibilityDelayDays: 14, payoutWeekday: current.payoutWeekday });
    expect(replay.status).toBe(409);
    expect(await replay.json()).toMatchObject({ error: { code: 'SETTINGS_VERSION_CONFLICT', fields: ['expectedVersion'] } });
    const stayed = await (await routes.payoutSettings.get(apiRequest(app, '/api/v1/settings/payouts', { cookie: user.cookie }))).json() as { payoutEligibilityDelayDays: number };
    expect(stayed.payoutEligibilityDelayDays).toBe(20);

    const latest = await (await routes.payoutSettings.get(apiRequest(app, '/api/v1/settings/payouts', { cookie: user.cookie }))).json() as { version: string; payoutWeekday: string };
    const again = await patch({ expectedVersion: v2, payoutEligibilityDelayDays: 20, payoutWeekday: latest.payoutWeekday });
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ unchanged: true, payoutEligibilityDelayDays: 20 });
  });

  it('refuses an invalid body, a missing version, forged tenant keys, and writes nothing', async () => {
    const before = await audits();
    const [stamp] = await raw`SELECT max(updated_at)::text AS at FROM account_settings WHERE account_id = ${user.tenant.accountId}`;
    for (const body of [
      { payoutEligibilityDelayDays: 10, payoutWeekday: 'MONDAY' },
      { expectedVersion: '2026-11-29T00:00:00.000000Z', payoutEligibilityDelayDays: '13', payoutWeekday: 'MONDAY' },
      { expectedVersion: '2026-11-29T00:00:00.000000Z', payoutEligibilityDelayDays: 10, payoutWeekday: 'monday' },
      { expectedVersion: '2026-11-29T00:00:00.000000Z', payoutEligibilityDelayDays: 10, payoutWeekday: 'MONDAY', accountId: user.tenant.accountId },
      { expectedVersion: '2026-11-29T00:00:00.000000Z', payoutEligibilityDelayDays: 10, payoutWeekday: 'MONDAY', tenantId: user.tenant.accountId },
    ]) {
      const response = await patch(body);
      expect(response.status).toBe(400);
    }
    expect(await audits()).toEqual(before);
    const [after] = await raw`SELECT max(updated_at)::text AS at FROM account_settings WHERE account_id = ${user.tenant.accountId}`;
    expect(after?.at).toBe(stamp?.at);
  });

  it('answers 401 without a session, 409 before onboarding, and 403 from another origin', async () => {
    expect((await routes.payoutSettings.get(apiRequest(app, '/api/v1/settings/payouts'))).status).toBe(401);
    expect((await patch({ expectedVersion: '2026-11-29T00:00:00.000000Z', payoutEligibilityDelayDays: 1, payoutWeekday: 'MONDAY' }, null)).status).toBe(401);
    const signedIn = await registerAndSignIn(app, 'settings-401');
    const pending = await routes.payoutSettings.patch(apiRequest(app, '/api/v1/settings/payouts', {
      method: 'PATCH', cookie: signedIn.cookie, body: { expectedVersion: '2026-11-29T00:00:00.000000Z', payoutEligibilityDelayDays: 1, payoutWeekday: 'MONDAY' },
    }));
    expect(pending.status).toBe(409);
    expect(await pending.json()).toMatchObject({ error: { code: 'ONBOARDING_REQUIRED' } });
    const foreign = await routes.payoutSettings.patch(apiRequest(app, '/api/v1/settings/payouts', {
      method: 'PATCH', cookie: user.cookie, origin: 'https://evil.example', body: { expectedVersion: '2026-11-29T00:00:00.000000Z', payoutEligibilityDelayDays: 1, payoutWeekday: 'MONDAY' },
    }));
    expect(foreign.status).toBe(403);
  });
});
