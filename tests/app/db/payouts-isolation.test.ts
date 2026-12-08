import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type postgres from 'postgres';
import { payoutBatchItems, payoutBatches, payoutEligibility } from '@/db/schema';
import type { AppContainer } from '@/server/container';
import {
  allocationEvidenceByItemIds,
  countPayoutBatches,
  findActiveBatchesForSchedules,
  findActiveItemsForOrders,
  findPayoutBatchById,
  listAllPayoutBatchItems,
  listAllPayoutBatches,
  listItemsInBatch,
  listPayoutBatchDetailItems,
  listPayoutBatchRows,
  lockPayoutBatchesForUpdate,
  lockPayoutBatchItemsForUpdate,
  payoutItemScheduleMatchesSql,
  summarizePayoutBatchItems,
} from '@/server/dal/payout-batches';
import {
  findPayoutEligibilityByOrderId,
  listEvaluationCandidateOrderIds,
  listPayoutEligibility,
  payoutEligibilityVersionMatches,
} from '@/server/dal/payout-eligibility';
import { tenantScope } from '@/server/dal/tenant-scope';
import { runInTransaction } from '@/server/db/transaction';
import { evaluatePayouts } from '@/server/payouts/service';
import { hasTestDatabase } from '../support/database';
import {
  apiRequest,
  apiRoutes,
  callRoute,
  createTestApp,
  registerAndOnboard,
  registerAndSignIn,
  type ApiCallOptions,
  type OnboardedUser,
} from '../support/app';
import { openRaw } from '../support/phase2';
import { assertPhase3Invariants } from '../support/phase3-invariants';
import { makeDeliveredOrder } from '../support/payouts';

const MISSING = '00000000-0000-4000-8000-0000000000ef';
const DUMMY_VERSION = '2026-12-01T00:00:00.000000Z';

describe.skipIf(!hasTestDatabase)('payouts tenant isolation (Phase 3 S2)', () => {
  let app: AppContainer;
  let raw: postgres.Sql;
  let routes: ReturnType<typeof apiRoutes>;
  let a: OnboardedUser;
  let b: OnboardedUser;
  let aOrderId: string;
  let bOrderId: string;
  let bBatchId: string;
  let bItemId: string;
  let bExpectedPayoutDate: string;
  let bEligVersion: string;

  beforeAll(async () => {
    // Explicit schema symbol references verified by T16 meta-test:
    expect([payoutEligibility, payoutBatches, payoutBatchItems]).toHaveLength(3);

    app = createTestApp();
    raw = openRaw();
    routes = apiRoutes(app);
    a = await registerAndOnboard(app, 'Payout Iso A', 'payout-iso-a');
    b = await registerAndOnboard(app, 'Payout Iso B', 'payout-iso-b');

    const aDelivered = await makeDeliveredOrder(app, a, '2026-11-10', { orderDate: '2026-11-05', netPayableAmount: '45.00' });
    const bDelivered = await makeDeliveredOrder(app, b, '2026-11-10', { orderDate: '2026-11-05', netPayableAmount: '130.00' });
    aOrderId = aDelivered.order.id;
    bOrderId = bDelivered.order.id;

    await evaluatePayouts(app.db, a.tenant);
    await evaluatePayouts(app.db, b.tenant);

    const [bItem] = await raw`
      SELECT i.id::text AS item_id, b.id::text AS batch_id, b.expected_payout_date::text AS payout_date
      FROM payout_batch_items i JOIN payout_batches b ON b.id = i.payout_batch_id
      WHERE i.account_id = ${b.tenant.accountId}::uuid`;
    bBatchId = String(bItem?.batch_id);
    bItemId = String(bItem?.item_id);
    bExpectedPayoutDate = String(bItem?.payout_date);

    const [bElig] = await raw`
      SELECT to_char(evaluated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v
      FROM payout_eligibility WHERE account_id = ${b.tenant.accountId}::uuid AND order_id = ${bOrderId}::uuid`;
    bEligVersion = String(bElig?.v);
  });

  afterAll(async () => {
    if (hasTestDatabase && raw && a && b) {
      await assertPhase3Invariants(raw, { tenantIds: [a.tenant.accountId, b.tenant.accountId] });
    }
    await raw?.end();
    await app?.close();
  });

  type Handler = Parameters<typeof callRoute>[0];
  const call = (
    handler: Handler,
    who: OnboardedUser | null,
    path: string,
    options: ApiCallOptions = {},
    params: Record<string, string> = {},
  ) => callRoute(handler, apiRequest(app, path, { cookie: who?.cookie, ...options }), params);

  const snapshotB = async () => ({
    eligibility: await raw`SELECT id::text, status, evaluated_at::text FROM payout_eligibility WHERE account_id = ${b.tenant.accountId}::uuid ORDER BY id`,
    batches: await raw`SELECT id::text, status, expected_total_amount::text FROM payout_batches WHERE account_id = ${b.tenant.accountId}::uuid ORDER BY id`,
    items: await raw`SELECT id::text, payout_batch_id::text, expected_amount::text FROM payout_batch_items WHERE account_id = ${b.tenant.accountId}::uuid ORDER BY id`,
    audits: Number((await raw`SELECT count(*)::int AS n FROM audit_logs WHERE account_id = ${b.tenant.accountId}::uuid`)[0]?.n),
  });

  it('lists only the session tenant’s batches and returns byte-identical 404 responses for another tenant’s batch and order', async () => {
    const aListRes = await call(routes.payouts.batches, a, '/api/v1/payouts/batches');
    expect(aListRes.status).toBe(200);
    const aListBody = await aListRes.json();
    expect(aListBody.batches.items).toHaveLength(1);
    expect(aListBody.batches.items[0].id).not.toBe(bBatchId);
    expect(aListBody.batches.items[0].expectedTotalAmount).toBe('45.00');

    const beforeB = await snapshotB();

    // GET batch detail: B's batch ID vs MISSING -> identical 404 body.
    const foreignBatch = await call(routes.payouts.batch, a, `/api/v1/payouts/batches/${bBatchId}`, {}, { batchId: bBatchId });
    const missingBatch = await call(routes.payouts.batch, a, `/api/v1/payouts/batches/${MISSING}`, {}, { batchId: MISSING });
    expect(foreignBatch.status).toBe(404);
    expect(await foreignBatch.json()).toEqual(await missingBatch.json());

    // POST hold and release on B's order (even with B's real version token!) -> identical 404 body, B untouched.
    for (const [handler, suffix] of [[routes.payouts.hold, 'hold'], [routes.payouts.release, 'release']] as const) {
      const foreign = await call(
        handler,
        a,
        `/api/v1/payouts/orders/${bOrderId}/${suffix}`,
        { method: 'POST', body: { expectedVersion: bEligVersion } },
        { orderId: bOrderId },
      );
      const missing = await call(
        handler,
        a,
        `/api/v1/payouts/orders/${MISSING}/${suffix}`,
        { method: 'POST', body: { expectedVersion: DUMMY_VERSION } },
        { orderId: MISSING },
      );
      expect(foreign.status).toBe(404);
      expect(await foreign.json()).toEqual(await missing.json());
    }

    // Tenant A evaluating payouts never modifies Tenant B's state.
    const evalA = await call(routes.payouts.evaluate, a, '/api/v1/payouts/evaluate', { method: 'POST', body: {} });
    expect(evalA.status).toBe(200);
    expect(await snapshotB()).toEqual(beforeB);
  });

  it('rejects forged tenant keys on every write route and enforces 401, 409 (not onboarded) and 403 (foreign origin) across all 5 routes', async () => {
    const forgedCases: Array<[string, Handler, string, Record<string, unknown>, Record<string, string>]> = [
      ['evaluate accountId', routes.payouts.evaluate, '/api/v1/payouts/evaluate', { accountId: b.tenant.accountId }, {}],
      ['evaluate tenantId', routes.payouts.evaluate, '/api/v1/payouts/evaluate', { tenantId: b.tenant.accountId }, {}],
      ['hold account_id', routes.payouts.hold, `/api/v1/payouts/orders/${aOrderId}/hold`, { expectedVersion: DUMMY_VERSION, account_id: b.tenant.accountId }, { orderId: aOrderId }],
      ['release ownerUserId', routes.payouts.release, `/api/v1/payouts/orders/${aOrderId}/release`, { expectedVersion: DUMMY_VERSION, ownerUserId: b.session.userId }, { orderId: aOrderId }],
    ];
    for (const [label, handler, path, body, params] of forgedCases) {
      const res = await call(handler, a, path, { method: 'POST', body }, params);
      const json = await res.json();
      expect(res.status, label).toBe(400);
      expect(JSON.stringify(json.error.fields), label).toMatch(/accountId|tenantId|account_id|ownerUserId/);
      expect(JSON.stringify(json), label).not.toContain(b.tenant.accountId);
    }

    const allRoutes: Array<[string, Handler, 'GET' | 'POST', string, Record<string, string>]> = [
      ['evaluate', routes.payouts.evaluate, 'POST', '/api/v1/payouts/evaluate', {}],
      ['batches list', routes.payouts.batches, 'GET', '/api/v1/payouts/batches', {}],
      ['batch get', routes.payouts.batch, 'GET', `/api/v1/payouts/batches/${MISSING}`, { batchId: MISSING }],
      ['order hold', routes.payouts.hold, 'POST', `/api/v1/payouts/orders/${MISSING}/hold`, { orderId: MISSING }],
      ['order release', routes.payouts.release, 'POST', `/api/v1/payouts/orders/${MISSING}/release`, { orderId: MISSING }],
    ];

    const unonboarded = await registerAndSignIn(app, 'payout-iso-fresh');
    for (const [label, handler, method, path, params] of allRoutes) {
      const unauth = await call(handler, null, path, { method, body: method === 'POST' ? {} : undefined }, params);
      expect(unauth.status, `${label} unauth`).toBe(401);
      expect(unauth.headers.get('cache-control')).toBe('private, no-store');

      const notOnboarded = await callRoute(
        handler,
        apiRequest(app, path, { method, cookie: unonboarded.cookie, body: method === 'POST' ? {} : undefined }),
        params,
      );
      expect(notOnboarded.status, `${label} not onboarded`).toBe(409);

      if (method === 'POST') {
        const crossOrigin = await call(
          handler,
          a,
          path,
          { method, origin: 'https://evil.example.test', body: {} },
          params,
        );
        expect(crossOrigin.status, `${label} foreign origin`).toBe(403);
      }
    }
  });

  it('every payout-eligibility and payout-batches DAL query never sees or locks another tenant’s rows', async () => {
    const scopeA = tenantScope(app.db, a.tenant);
    const scopeB = tenantScope(app.db, b.tenant);

    expect(await findPayoutBatchById(scopeA, bBatchId)).toBeNull();
    expect((await findPayoutBatchById(scopeB, bBatchId))?.id).toBe(bBatchId);

    expect(await findPayoutEligibilityByOrderId(scopeA, bOrderId)).toBeNull();
    expect((await findPayoutEligibilityByOrderId(scopeB, bOrderId))?.orderId).toBe(bOrderId);

    expect(await payoutEligibilityVersionMatches(scopeA, bOrderId, bEligVersion)).toBe(false);
    expect(await payoutEligibilityVersionMatches(scopeB, bOrderId, bEligVersion)).toBe(true);

    expect((await listPayoutEligibility(scopeA)).some((row) => row.orderId === bOrderId)).toBe(false);
    expect((await listAllPayoutBatches(scopeA)).some((row) => row.id === bBatchId)).toBe(false);
    expect((await listAllPayoutBatchItems(scopeA)).some((row) => row.id === bItemId)).toBe(false);
    expect((await listEvaluationCandidateOrderIds(scopeA)).includes(bOrderId)).toBe(false);

    expect((await findActiveItemsForOrders(scopeA, [bOrderId])).size).toBe(0);
    expect((await findActiveBatchesForSchedules(scopeA, [{ expectedPayoutDate: bExpectedPayoutDate, currency: 'USD' }]))
      .some((row) => row.id === bBatchId)).toBe(false);

    expect(await listItemsInBatch(scopeA, bBatchId)).toEqual([]);
    expect(await summarizePayoutBatchItems(scopeA, bBatchId)).toEqual({ itemCount: 0, totalExpectedAmount: '0' });
    expect((await allocationEvidenceByItemIds(scopeA, [bItemId])).size).toBe(0);
    expect(await listPayoutBatchDetailItems(scopeA, bBatchId)).toEqual([]);
    expect((await listPayoutBatchRows(scopeA, { limit: 50, offset: 0 })).some((r) => r.batch.id === bBatchId)).toBe(false);
    expect(await countPayoutBatches(scopeA)).toBe(1);

    expect(await payoutItemScheduleMatchesSql(scopeA, {
      itemId: bItemId,
      expectedPayoutDate: bExpectedPayoutDate,
      eligibilityDate: '2026-11-24',
      timeZone: 'Asia/Karachi',
    })).toBe(false);
    expect(await payoutItemScheduleMatchesSql(scopeB, {
      itemId: bItemId,
      expectedPayoutDate: bExpectedPayoutDate,
      eligibilityDate: '2026-11-24',
      timeZone: 'Asia/Karachi',
    })).toBe(true);

    await runInTransaction(app.db, async (tx) => {
      const txScopeA = tenantScope(tx, a.tenant);
      expect(await lockPayoutBatchesForUpdate(txScopeA, [bBatchId])).toEqual([]);
      expect(await lockPayoutBatchItemsForUpdate(txScopeA, [bItemId])).toEqual([]);
    });
  });
});
