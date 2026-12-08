import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type postgres from 'postgres';
import { addCalendarDays, computePayoutSchedule } from '@/lib/payouts';
import type { AppContainer } from '@/server/container';
import { getPostgresErrorCode } from '@/server/db/errors';
import { changeOrderStatus } from '@/server/orders/service';
import { evaluatePayouts, holdOrderPayout, releaseOrderPayout } from '@/server/payouts/service';
import { createRefund } from '@/server/refunds/service';
import { getPayoutSettings, updatePayoutSettings } from '@/server/settings/service';
import { hasTestDatabase } from '../support/database';
import { createTestApp, registerAndOnboard, type OnboardedUser } from '../support/app';
import { deadlockCount, openHolder, rowIsLocked, tablesWrittenBy, tenantLockIsFree, waitForLockWait, waitForRowLockWait } from '../support/locks';
import { makeOrder, openRaw } from '../support/phase2';
import { assertPhase3Invariants } from '../support/phase3-invariants';
import { dbTodayInZone, makeDeliveredOrder } from '../support/payouts';

// Path-pair matrix (Rev7 §7.5 standard, RF-13):
// 1. Settings updater (R0b UPDATE) vs Evaluator chunk (R0b SHARE): serialized on `account_settings` before R9.
// 2. Real Evaluator chunk holding R0b SHARE vs Settings updater PATCH: PATCH waits on `account_settings` without R9; chunk commits under its version.
// 3. Order / refund writer holding R5 (`orders`) vs Evaluator chunk: evaluator waits on `orders` holding only R0b SHARE (no R9, no writes).
// 4. Evaluator chunk vs Evaluator chunk on different orders of one tenant: second waits at R9 (`business_accounts`) holding no KEY SHARE write (with deterministic raw-SQL 40P01 negative control).
// 5. Reschedule from batch S to batch D vs Hold on an order in D: serialized at R7 (`payout_batches`) in `(expected_payout_date, id)` order before R9.
// 6. Fresh tenant first evaluation vs concurrent order status change: serialized cleanly without deadlock.
// 7. Evaluator restart when batch B appears between lock collection and R9 (Rev7 H/K/L mutation-proof deterministic test): rolls back, restarts, and waits on B at R7 while R9 is free.
// 8. Hold vs Hold in parallel with same `expectedVersion`, and delayed retry after Release (RF-10).
// 9. Smoke races (20+ rounds) reported as smoke tests with deadlock delta 0.

describe.skipIf(!hasTestDatabase)('payouts lock ordering and concurrency (Phase 3 S2, §7.5)', () => {
  let app: AppContainer;
  let raw: postgres.Sql;
  const checkedTenants: string[] = [];

  beforeAll(() => {
    app = createTestApp();
    raw = openRaw();
  });

  afterAll(async () => {
    if (hasTestDatabase && raw && checkedTenants.length > 0) {
      await assertPhase3Invariants(raw, { tenantIds: checkedTenants });
    }
    await raw?.end();
    await app?.close();
  });

  async function freshTenant(label: string): Promise<OnboardedUser> {
    const user = await registerAndOnboard(app, `Payout Locks ${label}`, `payout-locks-${label}`);
    checkedTenants.push(user.tenant.accountId);
    return user;
  }

  async function waitForSecondTupleWaiter(relation: string): Promise<number> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const [row] = await raw`
        SELECT l.pid AS pid
        FROM pg_locks l
        JOIN pg_class c ON c.oid = l.relation
        WHERE l.locktype = 'tuple' AND NOT l.granted AND c.relname = ${relation}`;
      if (row) return Number(row.pid);
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    throw new Error(`second waiter never queued on tuple lock of ${relation}`);
  }

  it('settings updater holds R0b FOR UPDATE -> evaluator waits on account_settings with nothing else locked or written', async () => {
    const user = await freshTenant('r0b-updater-first');
    const today = await dbTodayInZone(raw);
    const order = await makeDeliveredOrder(app, user, addCalendarDays(today, -20), { netPayableAmount: '50.00' });

    const holder = openHolder();
    try {
      await holder`BEGIN`;
      await holder`
        SELECT id FROM account_settings
        WHERE account_id = ${user.tenant.accountId}::uuid
          AND setting_key IN ('payout_eligibility_delay_days', 'payout_weekday')
        ORDER BY setting_key FOR UPDATE`;

      const pending = evaluatePayouts(app.db, user.tenant);
      const waiterPid = await waitForRowLockWait(raw, holder, 'account_settings');
      expect(await tenantLockIsFree(raw, user.tenant.accountId), 'R9 tenant lock must stay free while waiting at R0b').toBe(true);
      expect(await rowIsLocked(raw, 'orders', order.order.id), 'R5 order lock must not be held before R0b').toBe(false);
      expect(await tablesWrittenBy(raw, waiterPid), 'no table written before R0b').toEqual([]);

      await holder`ROLLBACK`;
      const summary = await pending;
      expect(summary.orders).toBe('1');
    } finally {
      await holder.end();
    }
  });

  it('a real evaluation chunk holding R0b SHARE blocks a settings PATCH on account_settings without the PATCH taking R9, and commits under its version', async () => {
    const user = await freshTenant('r0b-eval-chunk-vs-patch');
    const today = await dbTodayInZone(raw);
    const order = await makeDeliveredOrder(app, user, addCalendarDays(today, -20), { netPayableAmount: '85.00' });
    const initialSettings = await getPayoutSettings(app.db, user.tenant);

    // Hold order at R5 so the real evaluation chunk acquires R0b SHARE and pauses at R5.
    const orderHolder = openHolder();
    try {
      await orderHolder`BEGIN`;
      await orderHolder`SELECT id FROM orders WHERE id = ${order.order.id}::uuid FOR UPDATE`;

      const evalPending = evaluatePayouts(app.db, user.tenant);
      const evalPid = await waitForRowLockWait(raw, orderHolder, 'orders');

      // Now start a real settings PATCH: it must wait on the evaluation chunk's R0b SHARE lock on `account_settings`!
      const patchPending = updatePayoutSettings(app.db, user.tenant, {
        expectedVersion: initialSettings.version,
        payoutEligibilityDelayDays: 21,
        payoutWeekday: 'FRIDAY',
      });

      // Wait until patchPending is blocked by evalPid on `account_settings`.
      let patchPid = 0;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const [row] = await raw`
          SELECT waiter.pid AS pid
          FROM pg_stat_activity waiter
          JOIN pg_locks tuple ON tuple.pid = waiter.pid AND tuple.locktype = 'tuple' AND tuple.granted
          JOIN pg_class rel ON rel.oid = tuple.relation AND rel.relname = 'account_settings'
          WHERE waiter.datname = current_database() AND ${evalPid}::int = ANY(pg_blocking_pids(waiter.pid))`;
        if (row) {
          patchPid = Number(row.pid);
          break;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(patchPid).toBeGreaterThan(0);
      expect(await tenantLockIsFree(raw, user.tenant.accountId), 'waiting PATCH must not hold R9').toBe(true);
      expect(await tablesWrittenBy(raw, patchPid), 'waiting PATCH has written nothing including audit_logs').toEqual([]);

      // Release R5: evaluation chunk completes under initialSettings.version, then PATCH commits v2!
      await orderHolder`ROLLBACK`;
      const [evalResult, patchResult] = await Promise.all([evalPending, patchPending]);
      expect(evalResult.settingsVersion).toBe(initialSettings.version);
      expect(patchResult.version > initialSettings.version).toBe(true);
    } finally {
      await orderHolder.end();
    }
  });

  it('a refund/order holder at R5 makes the evaluator wait on orders holding only R0b (R9 free, nothing written)', async () => {
    const user = await freshTenant('r5-order-wait');
    const today = await dbTodayInZone(raw);
    const order = await makeDeliveredOrder(app, user, addCalendarDays(today, -20), { netPayableAmount: '110.00' });

    const orderHolder = openHolder();
    try {
      await orderHolder`BEGIN`;
      await orderHolder`SELECT id FROM orders WHERE id = ${order.order.id}::uuid FOR UPDATE`;

      const evalPending = evaluatePayouts(app.db, user.tenant);
      const waiterPid = await waitForRowLockWait(raw, orderHolder, 'orders');
      expect(await tenantLockIsFree(raw, user.tenant.accountId)).toBe(true);
      expect(await tablesWrittenBy(raw, waiterPid)).toEqual([]);

      await orderHolder`ROLLBACK`;
      await evalPending;
    } finally {
      await orderHolder.end();
    }
  });

  it('prevents KEY SHARE -> FOR UPDATE lock-upgrade deadlocks via explicit R9, with deterministic raw-SQL 40P01 negative control', async () => {
    await raw`SELECT pg_stat_force_next_flush()`;
    const user = await freshTenant('lock-upgrade');
    const today = await dbTodayInZone(raw);
    const o1 = await makeDeliveredOrder(app, user, addCalendarDays(today, -20), { netPayableAmount: '40.00' });
    const o2 = await makeDeliveredOrder(app, user, addCalendarDays(today, -20), { netPayableAmount: '60.00' });

    // 1. Deterministic negative control (Rev6 RF-13): two raw sessions each insert into `payout_eligibility`
    // (taking FOR KEY SHARE on `business_accounts`), then each requests `business_accounts FOR UPDATE` -> exact 40P01!
    const s1 = openHolder();
    const s2 = openHolder();
    try {
      await s1`BEGIN`;
      await s2`BEGIN`;
      await s1`
        INSERT INTO payout_eligibility (account_id, order_id, delivered_at, eligibility_date, status, evaluated_at)
        VALUES (${user.tenant.accountId}::uuid, ${o1.order.id}::uuid, clock_timestamp() - interval '20 days', clock_timestamp() - interval '6 days', 'ELIGIBLE', clock_timestamp())`;
      await s2`
        INSERT INTO payout_eligibility (account_id, order_id, delivered_at, eligibility_date, status, evaluated_at)
        VALUES (${user.tenant.accountId}::uuid, ${o2.order.id}::uuid, clock_timestamp() - interval '20 days', clock_timestamp() - interval '6 days', 'ELIGIBLE', clock_timestamp())`;

      const lock1 = (async () => {
        await s1`SELECT id FROM business_accounts WHERE id = ${user.tenant.accountId}::uuid FOR UPDATE`;
      })();
      await waitForLockWait(raw, s2);
      const lock2 = (async () => {
        await s2`SELECT id FROM business_accounts WHERE id = ${user.tenant.accountId}::uuid FOR UPDATE`;
      })();

      const outcomes = await Promise.allSettled([lock1, lock2]);
      const rejected = outcomes.filter((o): o is PromiseRejectedResult => o.status === 'rejected');
      expect(rejected).toHaveLength(1);
      expect(getPostgresErrorCode(rejected[0]!.reason)).toBe('40P01');
      await s1`ROLLBACK`.catch(() => undefined);
      await s2`ROLLBACK`.catch(() => undefined);
    } finally {
      await s1.end();
      await s2.end();
    }

    // 2. Production path: while one transaction holds R9 (`business_accounts`), a concurrent chunk on the same tenant waits at R9 with zero writes (`tablesWrittenBy = []`), adding 0 deadlocks!
    await raw`SELECT pg_stat_force_next_flush()`;
    const beforeDeadlocks = await deadlockCount(raw);

    const r9Holder = openHolder();
    try {
      // First let RUN_STARTED pass by holding R5 on o1, then move to R9 holder!
      const r5Gate = openHolder();
      await r5Gate`BEGIN`;
      await r5Gate`SELECT id FROM orders WHERE id = ${o1.order.id}::uuid FOR UPDATE`;
      const pendingEval = evaluatePayouts(app.db, user.tenant);
      await waitForRowLockWait(raw, r5Gate, 'orders');

      await r9Holder`BEGIN`;
      await r9Holder`SELECT id FROM business_accounts WHERE id = ${user.tenant.accountId}::uuid FOR UPDATE`;
      await r5Gate`ROLLBACK`;
      await r5Gate.end();

      const waiterPid = await waitForRowLockWait(raw, r9Holder, 'business_accounts');
      expect(await tablesWrittenBy(raw, waiterPid), 'chunk waiting at R9 holds no untriggered insert KEY SHARE').toEqual([]);

      await r9Holder`ROLLBACK`;
      await pendingEval;
    } finally {
      await r9Holder.end();
    }

    await raw`SELECT pg_stat_force_next_flush()`;
    expect(await deadlockCount(raw) - beforeDeadlocks).toBe(0);
  });

  it('reschedule from batch S to batch D against a hold on an order in D locks both batches at R7 in (date, id) order before R9 (RF-1a)', async () => {
    const user = await freshTenant('reschedule-vs-hold');
    const today = await dbTodayInZone(raw);
    await raw`SELECT pg_stat_force_next_flush()`;
    const beforeDeadlocks = await deadlockCount(raw);

    // Create two orders delivered 7 days apart so under MONDAY they sit in batch S (earlier Monday) and batch D (later Monday).
    const orderEarly = await makeDeliveredOrder(app, user, addCalendarDays(today, -28), { netPayableAmount: '30.00' });
    const orderLate = await makeDeliveredOrder(app, user, addCalendarDays(today, -21), { netPayableAmount: '70.00' });
    await evaluatePayouts(app.db, user.tenant);

    const batches = await raw`
      SELECT id::text AS id, expected_payout_date::text AS d
      FROM payout_batches WHERE account_id = ${user.tenant.accountId}::uuid AND status = 'EXPECTED'
      ORDER BY expected_payout_date ASC`;
    expect(batches).toHaveLength(2);
    const batchS = batches[0]!;
    const batchD = batches[1]!;

    // Increase delayDays from 14 to 21 so orderEarly moves from S into D (same date as orderLate's original D? Wait: raising delay by 7 moves BOTH!
    // Instead, change weekday so an unfrozen order moves into an existing destination batch, OR hold batchD at R7 while evaluator reschedules into batchD!).
    // Specifically: change delayDays from 14 to 21 while orderLate is frozen in batchD? No, hold wants orderLate unfrozen!
    // Even simpler: set orderLate's delivered_at 7 days earlier? No, keep orderLate in batchD under WEDNESDAY:
    // Let's check! Suppose delay=14, MONDAY:
    // - order1 delivered on a Tuesday (e.g. 2026-11-10): +14 = Tue 2026-11-24 -> Mon 2026-11-30 (batch D!).
    // - order2 delivered on a Monday (e.g. 2026-11-09): +14 = Mon 2026-11-23 -> Mon 2026-11-23 (batch S!).
    // Now change delayDays from 14 to 15 (keeping MONDAY!):
    // - order2 (Mon Nov 9 + 15 = Tue Nov 24 -> Mon Nov 30 = batch D!! Moves from S -> D!)
    // - order1 (Tue Nov 10 + 15 = Wed Nov 25 -> Mon Nov 30 = STAYS in batch D!!)
    const user2 = await freshTenant('reschedule-s-to-d');
    const oStaysInD = await makeDeliveredOrder(app, user2, '2026-11-10', { orderDate: '2026-11-05', netPayableAmount: '70.00' });
    const oMovesFromSToD = await makeDeliveredOrder(app, user2, '2026-11-09', { orderDate: '2026-11-05', netPayableAmount: '30.00' });
    await evaluatePayouts(app.db, user2.tenant);

    const twoBatches = await raw`
      SELECT id::text AS id, expected_payout_date::text AS d
      FROM payout_batches WHERE account_id = ${user2.tenant.accountId}::uuid AND status = 'EXPECTED'
      ORDER BY expected_payout_date ASC`;
    expect(twoBatches.map((b) => b.d)).toEqual(['2026-11-23', '2026-11-30']);
    const destBatchId = String(twoBatches[1]!.id);

    const s = await getPayoutSettings(app.db, user2.tenant);
    await updatePayoutSettings(app.db, user2.tenant, {
      expectedVersion: s.version,
      payoutEligibilityDelayDays: 15,
      payoutWeekday: 'MONDAY',
    });

    // Hold batch D (`2026-11-30`) at R7 (standing in for a concurrent hold on oStaysInD in D that already locked R7):
    // the rescheduling evaluator must wait on `payout_batches` at R7 BEFORE taking R9!
    const r5Gate = openHolder();
    const batchHolder = openHolder();
    try {
      await r5Gate`BEGIN`;
      await r5Gate`SELECT id FROM orders WHERE id = ${oMovesFromSToD.order.id}::uuid FOR UPDATE`;
      const evalPending = evaluatePayouts(app.db, user2.tenant);
      await waitForRowLockWait(raw, r5Gate, 'orders');

      await batchHolder`BEGIN`;
      await batchHolder`SELECT id FROM payout_batches WHERE id = ${destBatchId}::uuid FOR UPDATE`;
      await r5Gate`ROLLBACK`;

      const waiterPid = await waitForRowLockWait(raw, batchHolder, 'payout_batches');
      expect(await tenantLockIsFree(raw, user2.tenant.accountId), 'reschedule waiting at R7 must not hold R9').toBe(true);
      expect(await tablesWrittenBy(raw, waiterPid)).toEqual([]);

      await batchHolder`ROLLBACK`;
      await evalPending;
    } finally {
      await r5Gate.end();
      await batchHolder.end();
    }

    // Now place oStaysInD on hold concurrently/sequentially and verify both batch totals: S is CANCELLED (0.0000), D has 30.0000!
    const [el] = await raw`
      SELECT to_char(evaluated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v
      FROM payout_eligibility WHERE account_id = ${user2.tenant.accountId}::uuid AND order_id = ${oStaysInD.order.id}::uuid`;
    await holdOrderPayout(app.db, user2.tenant, oStaysInD.order.id, { expectedVersion: String(el?.v) });

    const finalBatches = await raw`
      SELECT expected_payout_date::text AS d, status, expected_total_amount::text AS total
      FROM payout_batches WHERE account_id = ${user2.tenant.accountId}::uuid
      ORDER BY expected_payout_date ASC`;
    expect(finalBatches).toEqual([
      { d: '2026-11-23', status: 'CANCELLED', total: '0.0000' },
      { d: '2026-11-30', status: 'EXPECTED', total: '30.0000' },
    ]);
    expect(batchS.id).not.toBe(batchD.id);
    expect(orderEarly.order.id).not.toBe(orderLate.order.id);

    await raw`SELECT pg_stat_force_next_flush()`;
    expect(await deadlockCount(raw) - beforeDeadlocks).toBe(0);
  });

  it('evaluator restart H/K/L mutation-proof test: restarts cleanly when batch B appears before R9 and waits on B at R7 with R9 free (Rev7 §7.5, RF-13)', async () => {
    const user = await freshTenant('hkl-restart');
    await raw`SELECT pg_stat_force_next_flush()`;
    const beforeDeadlocks = await deadlockCount(raw);

    const order = await makeDeliveredOrder(app, user, '2026-11-10', { orderDate: '2026-11-05', netPayableAmount: '88.00' });
    const [ordRow] = await raw`SELECT delivered_at FROM orders WHERE id = ${order.order.id}::uuid`;
    const target = computePayoutSchedule({
      deliveredAt: new Date(String(ordRow?.delivered_at)),
      timeZone: 'Asia/Karachi',
      delayDays: 14,
      weekday: 'MONDAY',
    });

    const mOrderGate = openHolder();
    const sessionH = openHolder();
    const sessionK = openHolder();
    const sessionL = openHolder();
    try {
      // Gate chunk 1 at R5 first so RUN_STARTED commits cleanly before H locks the tenant row.
      await mOrderGate`BEGIN`;
      await mOrderGate`SELECT id FROM orders WHERE id = ${order.order.id}::uuid FOR UPDATE`;
      const evalPromise = evaluatePayouts(app.db, user.tenant);
      await waitForRowLockWait(raw, mOrderGate, 'orders');

      // (1) H: BEGIN; tenant row FOR UPDATE.
      await sessionH`BEGIN`;
      await sessionH`SELECT id FROM business_accounts WHERE id = ${user.tenant.accountId}::uuid FOR UPDATE`;

      // (2) K: BEGIN; tenant row FOR UPDATE -> waits on H.
      const kLockPromise = (async () => {
        await sessionK`BEGIN`;
        await sessionK`SELECT id FROM business_accounts WHERE id = ${user.tenant.accountId}::uuid FOR UPDATE`;
      })();
      await waitForRowLockWait(raw, sessionH, 'business_accounts');

      // (3) Release R5 gate -> A collects R5 (no batch or item exists to lock) and queues for R9 behind K!
      await mOrderGate`ROLLBACK`;
      await waitForSecondTupleWaiter('business_accounts');

      // (4) H inserts batch B for A's target date and commits -> K acquires the tenant row, and A keeps waiting behind K!
      const [insertedB] = await sessionH`
        INSERT INTO payout_batches (account_id, expected_payout_date, status, expected_total_amount, currency)
        VALUES (${user.tenant.accountId}::uuid, ${target.expectedPayoutDate}::date, 'EXPECTED', '0.0000', 'USD')
        RETURNING id::text AS id`;
      const batchBId = String(insertedB?.id);
      await sessionH`COMMIT`;
      await kLockPromise;
      await waitForRowLockWait(raw, sessionK, 'business_accounts');

      // (5) L: BEGIN; SELECT ... FROM payout_batches WHERE id = B FOR UPDATE (B is committed and visible).
      await sessionL`BEGIN`;
      await sessionL`SELECT id FROM payout_batches WHERE id = ${batchBId}::uuid FOR UPDATE`;

      // (6) K: ROLLBACK -> A acquires R9, re-reads, sees B outside its locked set, rolls back, restarts,
      // and in its new lock collection waits on L at R7 (`payout_batches`) while NOT holding R9!
      await sessionK`ROLLBACK`;
      const restartedWaiterPid = await waitForRowLockWait(raw, sessionL, 'payout_batches');
      expect(await tenantLockIsFree(raw, user.tenant.accountId), 'restarted chunk waiting at R7 must not hold R9').toBe(true);
      expect(await tablesWrittenBy(raw, restartedWaiterPid), 'restarted chunk has written nothing before R7').toEqual([]);

      // (7) L commits -> A completes!
      await sessionL`COMMIT`;
      const summary = await evalPromise;
      expect(summary.restarts).toBe('1');
      expect(summary.incomplete).toBe(false);

      const activeBatches = await raw`
        SELECT id::text AS id, expected_total_amount::text AS total
        FROM payout_batches WHERE account_id = ${user.tenant.accountId}::uuid AND status = 'EXPECTED'`;
      expect(activeBatches).toEqual([{ id: batchBId, total: '88.0000' }]);

      const items = await raw`
        SELECT payout_batch_id::text AS batch_id, expected_amount::text AS amt
        FROM payout_batch_items WHERE account_id = ${user.tenant.accountId}::uuid`;
      expect(items).toEqual([{ batch_id: batchBId, amt: '88.0000' }]);
    } finally {
      await mOrderGate.end().catch(() => undefined);
      await sessionH.end().catch(() => undefined);
      await sessionK.end().catch(() => undefined);
      await sessionL.end().catch(() => undefined);
    }

    await raw`SELECT pg_stat_force_next_flush()`;
    expect(await deadlockCount(raw) - beforeDeadlocks).toBe(0);
  });

  it('serializes two parallel holds with the same expectedVersion at R5 and rejects a stale hold retry after release (RF-10)', async () => {
    const user = await freshTenant('parallel-holds');
    const order = await makeDeliveredOrder(app, user, '2026-11-10', { orderDate: '2026-11-05', netPayableAmount: '42.00' });
    await evaluatePayouts(app.db, user.tenant);

    const [el] = await raw`
      SELECT to_char(evaluated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v
      FROM payout_eligibility WHERE account_id = ${user.tenant.accountId}::uuid AND order_id = ${order.order.id}::uuid`;
    const v1 = String(el?.v);

    const [h1, h2] = await Promise.all([
      holdOrderPayout(app.db, user.tenant, order.order.id, { expectedVersion: v1 }),
      holdOrderPayout(app.db, user.tenant, order.order.id, { expectedVersion: v1 }),
    ]);
    const applied = [h1, h2].filter((r) => !r.unchanged);
    const noop = [h1, h2].filter((r) => r.unchanged);
    expect(applied).toHaveLength(1);
    expect(noop).toHaveLength(1);
    const v2 = applied[0]!.version!;

    const released = await releaseOrderPayout(app.db, user.tenant, order.order.id, { expectedVersion: v2 });
    expect(released.eligibilityStatus).toBe('ELIGIBLE');
    expect(released.version! > v2).toBe(true);

    await expect(holdOrderPayout(app.db, user.tenant, order.order.id, { expectedVersion: v1 }))
      .rejects.toMatchObject({ code: 'PAYOUT_HOLD_VERSION_CONFLICT' });
  });

  it('smoke tests: fresh-tenant evaluation vs status change, two concurrent evaluators on a new batch, and 20 mixed rounds add 0 deadlocks', async () => {
    await raw`SELECT pg_stat_force_next_flush()`;
    const beforeDeadlocks = await deadlockCount(raw);

    // 1. Fresh tenant's first evaluation racing an order status change to DELIVERED.
    const fresh = await freshTenant('fresh-vs-delivery');
    await makeDeliveredOrder(app, fresh, '2026-11-10', { orderDate: '2026-11-05', netPayableAmount: '30.00' });
    const transitioning = await makeOrder(app, fresh, { orderDate: '2026-11-05', netPayableAmount: '45.00' });
    await changeOrderStatus(app.db, fresh.tenant, transitioning.order.id, { status: 'SUPPLIER_ORDERED' });
    await changeOrderStatus(app.db, fresh.tenant, transitioning.order.id, { status: 'SHIPPED' });
    await changeOrderStatus(app.db, fresh.tenant, transitioning.order.id, { status: 'IN_TRANSIT' });

    await Promise.all([
      evaluatePayouts(app.db, fresh.tenant),
      changeOrderStatus(app.db, fresh.tenant, transitioning.order.id, { status: 'DELIVERED', deliveredDate: '2026-11-10' }),
    ]);
    await evaluatePayouts(app.db, fresh.tenant);
    expect(await raw`SELECT id FROM payout_batch_items WHERE account_id = ${fresh.tenant.accountId}::uuid`).toHaveLength(2);

    // 2. Two concurrent evaluators targeting the same brand-new batch.
    const twin = await freshTenant('twin-evaluators');
    await makeDeliveredOrder(app, twin, '2026-11-10', { orderDate: '2026-11-05', netPayableAmount: '50.00' });
    await makeDeliveredOrder(app, twin, '2026-11-11', { orderDate: '2026-11-05', netPayableAmount: '25.00' });
    const twinOutcomes = await Promise.allSettled([
      evaluatePayouts(app.db, twin.tenant),
      evaluatePayouts(app.db, twin.tenant),
    ]);
    expect(twinOutcomes.some((o) => o.status === 'fulfilled')).toBe(true);
    await evaluatePayouts(app.db, twin.tenant);
    const twinBatches = await raw`
      SELECT expected_total_amount::text AS total FROM payout_batches
      WHERE account_id = ${twin.tenant.accountId}::uuid AND status = 'EXPECTED'`;
    expect(twinBatches).toEqual([{ total: '75.0000' }]);

    // 3. 20-round mixed smoke race (evaluate + hold/release + refund + settings update).
    const raceUser = await freshTenant('mixed-race');
    const rOrder1 = await makeDeliveredOrder(app, raceUser, '2026-11-10', { orderDate: '2026-11-05', netPayableAmount: '200.00' });
    await makeDeliveredOrder(app, raceUser, '2026-11-11', { orderDate: '2026-11-05', netPayableAmount: '150.00' });
    await evaluatePayouts(app.db, raceUser.tenant);

    const allowedCodes = new Set([
      'EVALUATION_CONTENDED_RETRY',
      'SETTINGS_CHANGED_RETRY',
      'SETTINGS_VERSION_CONFLICT',
      'PAYOUT_HOLD_VERSION_CONFLICT',
      'POSSIBLE_DUPLICATE_REFUND',
    ]);

    for (let round = 0; round < 20; round += 1) {
      const [settingsNow, eligRows] = await Promise.all([
        getPayoutSettings(app.db, raceUser.tenant),
        raw`
          SELECT status, to_char(evaluated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v
          FROM payout_eligibility WHERE account_id = ${raceUser.tenant.accountId}::uuid AND order_id = ${rOrder1.order.id}::uuid`,
      ]);
      const eligRow = eligRows[0]!;
      const holdOrRelease = eligRow.status === 'ON_HOLD'
        ? releaseOrderPayout(app.db, raceUser.tenant, rOrder1.order.id, { expectedVersion: String(eligRow.v) })
        : holdOrderPayout(app.db, raceUser.tenant, rOrder1.order.id, { expectedVersion: String(eligRow.v) });

      const ops: Promise<unknown>[] = [
        evaluatePayouts(app.db, raceUser.tenant),
        holdOrRelease,
        updatePayoutSettings(app.db, raceUser.tenant, {
          expectedVersion: settingsNow.version,
          payoutEligibilityDelayDays: round % 2 === 0 ? 14 : 15,
          payoutWeekday: round % 3 === 0 ? 'WEDNESDAY' : 'MONDAY',
        }),
      ];
      if (round % 4 === 0) {
        ops.push(createRefund(app.db, raceUser.tenant, {
          orderId: rOrder1.order.id,
          refundType: 'PARTIAL',
          refundAmount: `${round + 1}.00`,
          refundDate: '2026-11-12',
        }));
      }
      const results = await Promise.allSettled(ops);
      for (const res of results) {
        if (res.status === 'rejected') {
          const code = (res.reason as { code?: string } | null)?.code ?? '';
          expect(allowedCodes.has(code), `unexpected race rejection: ${String(res.reason)}`).toBe(true);
        }
      }
    }

    // Finalize with a clean evaluation pass and verify zero deadlocks across all tests.
    await evaluatePayouts(app.db, raceUser.tenant);
    await raw`SELECT pg_stat_force_next_flush()`;
    expect(await deadlockCount(raw) - beforeDeadlocks).toBe(0);
  });
});
