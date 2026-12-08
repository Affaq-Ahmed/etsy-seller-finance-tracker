import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type postgres from 'postgres';
import { addCalendarDays, computePayoutSchedule, EVALUATION_CHUNK_SIZE, MAX_EVALUATION_RESTARTS } from '@/lib/payouts';
import type { AppContainer } from '@/server/container';
import { changeOrderStatus } from '@/server/orders/service';
import { evaluatePayouts, getPayoutEvaluationStatus } from '@/server/payouts/service';
import { createRefund, reverseRefund } from '@/server/refunds/service';
import { getPayoutSettings, updatePayoutSettings } from '@/server/settings/service';
import { hasTestDatabase } from '../support/database';
import { apiRequest, apiRoutes, callRoute, createTestApp, registerAndOnboard, type OnboardedUser } from '../support/app';
import { openHolder, waitForRowLockWait } from '../support/locks';
import { auditCount, makeOrder, openRaw } from '../support/phase2';
import { assertPhase3Invariants } from '../support/phase3-invariants';
import { dbTodayInZone, insertRawFreezeMarker, insertRawPayoutAndAllocation, makeDeliveredOrder, weekdayOfCalendarDate } from '../support/payouts';

describe.skipIf(!hasTestDatabase)('payout eligibility, expected batches, hold/release and run records (Phase 3 S2)', () => {
  let app: AppContainer;
  let raw: postgres.Sql;
  let routes: ReturnType<typeof apiRoutes>;
  const cleanTenants: string[] = [];
  const corruptFixtureTenants: string[] = [];

  beforeAll(() => {
    app = createTestApp();
    raw = openRaw();
    routes = apiRoutes(app);
  });

  afterAll(async () => {
    if (hasTestDatabase && raw && cleanTenants.length > 0) {
      await assertPhase3Invariants(raw, { tenantIds: cleanTenants, excludeTenantIds: corruptFixtureTenants });
    }
    await raw?.end();
    await app?.close();
  });

  async function freshTenant(label: string): Promise<OnboardedUser> {
    const user = await registerAndOnboard(app, `Payout Shop ${label}`, `payout-batches-${label}`);
    cleanTenants.push(user.tenant.accountId);
    return user;
  }

  it('evaluates on-or-after eligibility (day 13 PENDING vs day 14 ELIGIBLE) and re-runs idempotently without extra writes', async () => {
    const user = await freshTenant('on-or-after');
    const today = await dbTodayInZone(raw);

    // Default settings: delay 14, MONDAY.
    const dueOrder = await makeDeliveredOrder(app, user, addCalendarDays(today, -14), { netPayableAmount: '80.00' });
    const pendingOrder = await makeDeliveredOrder(app, user, addCalendarDays(today, -13), { netPayableAmount: '55.00' });

    const firstRes = await routes.payouts.evaluate(apiRequest(app, '/api/v1/payouts/evaluate', { method: 'POST', cookie: user.cookie, body: {} }));
    expect(firstRes.status).toBe(200);
    const firstSummary = await firstRes.json();
    expect(firstSummary).toMatchObject({ chunks: '1', orders: '2', restarts: '0', incomplete: false });

    const [dueElig] = await raw`SELECT status, evaluated_at::text AS at FROM payout_eligibility WHERE account_id = ${user.tenant.accountId} AND order_id = ${dueOrder.order.id}`;
    const [pendingElig] = await raw`SELECT status, evaluated_at::text AS at FROM payout_eligibility WHERE account_id = ${user.tenant.accountId} AND order_id = ${pendingOrder.order.id}`;
    expect(dueElig?.status).toBe('ELIGIBLE');
    expect(pendingElig?.status).toBe('PENDING');

    const [dueRow] = await raw`SELECT delivered_at FROM orders WHERE id = ${dueOrder.order.id}`;
    const expectedSchedule = computePayoutSchedule({
      deliveredAt: new Date(String(dueRow?.delivered_at)),
      timeZone: 'Asia/Karachi',
      delayDays: 14,
      weekday: 'MONDAY',
    });

    const listRes = await routes.payouts.batches(apiRequest(app, '/api/v1/payouts/batches', { cookie: user.cookie }));
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(listBody.evaluationStatus.state).toBe('UP_TO_DATE');
    expect(listBody.batches.items).toHaveLength(1);
    expect(listBody.batches.items[0]).toMatchObject({
      expectedPayoutDate: expectedSchedule.expectedPayoutDate,
      storedStatus: 'EXPECTED',
      itemCount: 1,
      expectedTotalAmount: '80.00',
    });

    const [itemBefore] = await raw`SELECT id::text AS id FROM payout_batch_items WHERE account_id = ${user.tenant.accountId} AND order_id = ${dueOrder.order.id}`;
    const auditBeforeRerun = Number((await raw`
      SELECT count(*)::int AS n FROM audit_logs
      WHERE account_id = ${user.tenant.accountId} AND entity_type IN ('payout_eligibility', 'payout_batch', 'payout_batch_item')`)[0]?.n);

    // Re-running evaluation writes nothing new on eligibility, batches, or items.
    const secondRes = await routes.payouts.evaluate(apiRequest(app, '/api/v1/payouts/evaluate', { method: 'POST', cookie: user.cookie }));
    expect(secondRes.status).toBe(200);

    const [dueEligAfter] = await raw`SELECT evaluated_at::text AS at FROM payout_eligibility WHERE account_id = ${user.tenant.accountId} AND order_id = ${dueOrder.order.id}`;
    const [pendingEligAfter] = await raw`SELECT evaluated_at::text AS at FROM payout_eligibility WHERE account_id = ${user.tenant.accountId} AND order_id = ${pendingOrder.order.id}`;
    const [itemAfter] = await raw`SELECT id::text AS id FROM payout_batch_items WHERE account_id = ${user.tenant.accountId} AND order_id = ${dueOrder.order.id}`;
    const auditAfterRerun = Number((await raw`
      SELECT count(*)::int AS n FROM audit_logs
      WHERE account_id = ${user.tenant.accountId} AND entity_type IN ('payout_eligibility', 'payout_batch', 'payout_batch_item')`)[0]?.n);

    expect(dueEligAfter?.at).toBe(dueElig?.at);
    expect(pendingEligAfter?.at).toBe(pendingElig?.at);
    expect(itemAfter?.id).toBe(itemBefore?.id);
    expect(auditAfterRerun).toBe(auditBeforeRerun);
  });

  it('ignores shipment delivery when order-level delivery has not been confirmed (R5)', async () => {
    const user = await freshTenant('shipments-ignored');
    const today = await dbTodayInZone(raw);
    const order = await makeOrder(app, user, { orderDate: addCalendarDays(today, -30), netPayableAmount: '120.00' });
    await changeOrderStatus(app.db, user.tenant, order.order.id, { status: 'SUPPLIER_ORDERED' });
    await changeOrderStatus(app.db, user.tenant, order.order.id, { status: 'SHIPPED' });

    // Create a shipment and advance shipment events to DELIVERED 20 days ago via raw SQL.
    const [shipment] = await raw`
      INSERT INTO shipments (account_id, order_id, carrier, tracking_number)
      VALUES (${user.tenant.accountId}::uuid, ${order.order.id}::uuid, 'UPS', '1Z999AA1')
      RETURNING id::text AS id`;
    await raw`
      INSERT INTO shipment_events (account_id, shipment_id, event_type, event_date)
      VALUES (${user.tenant.accountId}::uuid, ${shipment!.id}::uuid, 'SHIPPED', clock_timestamp() + interval '1 second')`;
    await raw`
      INSERT INTO shipment_events (account_id, shipment_id, event_type, event_date)
      VALUES (${user.tenant.accountId}::uuid, ${shipment!.id}::uuid, 'DELIVERED', clock_timestamp() + interval '2 seconds')`;
    const [shipRow] = await raw`SELECT shipment_status FROM shipments WHERE id = ${shipment!.id}::uuid`;
    expect(shipRow?.shipment_status).toBe('DELIVERED');

    await evaluatePayouts(app.db, user.tenant);

    const elig = await raw`SELECT id FROM payout_eligibility WHERE account_id = ${user.tenant.accountId}`;
    const batches = await raw`SELECT id FROM payout_batches WHERE account_id = ${user.tenant.accountId}`;
    expect(elig).toHaveLength(0);
    expect(batches).toHaveLength(0);
  });

  it('enforces Q4a (zero-net delivered orders) and Q4b + D19 (refund-reduced 0.00 excluded, restored when refund reversed)', async () => {
    const user = await freshTenant('q4a-q4b');
    const today = await dbTodayInZone(raw);
    const deliveredDate = addCalendarDays(today, -15);
    const orderDate = addCalendarDays(deliveredDate, -3);

    // Q4a: zero-net delivered order.
    const zeroOrder = await makeDeliveredOrder(app, user, deliveredDate, { orderDate, netPayableAmount: '0.00' });
    // Positive-net delivered order for D19 & Q4b.
    const posOrder = await makeDeliveredOrder(app, user, deliveredDate, { orderDate, netPayableAmount: '100.00' });

    // Partial refund of 30.00 before first evaluation -> expected 70.00 (D19).
    const partialRefund = await createRefund(app.db, user.tenant, {
      orderId: posOrder.order.id,
      refundType: 'PARTIAL',
      refundAmount: '30.00',
      refundDate: deliveredDate,
    });

    await evaluatePayouts(app.db, user.tenant);

    // Q4a assertions: no eligibility, no item, one PAYOUT_EXCLUDED_ZERO_NET audit, not duplicated on rerun.
    expect(await raw`SELECT id FROM payout_eligibility WHERE account_id = ${user.tenant.accountId} AND order_id = ${zeroOrder.order.id}`).toHaveLength(0);
    expect(await raw`SELECT id FROM payout_batch_items WHERE account_id = ${user.tenant.accountId} AND order_id = ${zeroOrder.order.id}`).toHaveLength(0);
    expect(await auditCount(raw, user.tenant.accountId, 'order', 'PAYOUT_EXCLUDED_ZERO_NET', zeroOrder.order.id)).toBe(1);
    await evaluatePayouts(app.db, user.tenant);
    expect(await auditCount(raw, user.tenant.accountId, 'order', 'PAYOUT_EXCLUDED_ZERO_NET', zeroOrder.order.id)).toBe(1);

    const holdZeroRes = await callRoute(
      routes.payouts.hold,
      apiRequest(app, `/api/v1/payouts/orders/${zeroOrder.order.id}/hold`, {
        method: 'POST',
        cookie: user.cookie,
        body: { expectedVersion: '2026-12-01T00:00:00.000000Z' },
      }),
      { orderId: zeroOrder.order.id },
    );
    expect(holdZeroRes.status).toBe(422);
    expect((await holdZeroRes.json()).error.code).toBe('ORDER_ZERO_NET_PAYABLE');

    // D19 assertion: posOrder expected amount is 70.00.
    const [item70] = await raw`SELECT id::text AS id, payout_batch_id::text AS batch_id, expected_amount::text AS amt FROM payout_batch_items WHERE account_id = ${user.tenant.accountId} AND order_id = ${posOrder.order.id}`;
    expect(item70?.amt).toBe('70.0000');

    // Q4b: second refund of 70.00 brings expected amount to 0.00 -> item removed and emptied batch CANCELLED.
    const restRefund = await createRefund(app.db, user.tenant, {
      orderId: posOrder.order.id,
      refundType: 'PARTIAL',
      refundAmount: '70.00',
      refundDate: deliveredDate,
    });
    await evaluatePayouts(app.db, user.tenant);

    expect(await raw`SELECT id FROM payout_batch_items WHERE account_id = ${user.tenant.accountId} AND order_id = ${posOrder.order.id}`).toHaveLength(0);
    const [oldBatch] = await raw`SELECT status, expected_total_amount::text AS total FROM payout_batches WHERE id = ${item70!.batch_id}::uuid`;
    expect(oldBatch).toEqual({ status: 'CANCELLED', total: '0.0000' });
    // Eligibility row remains for positive-net order.
    expect(await raw`SELECT id FROM payout_eligibility WHERE account_id = ${user.tenant.accountId} AND order_id = ${posOrder.order.id}`).toHaveLength(1);

    // Q4b restore: reverse the 70.00 refund -> expected becomes 70.00 again, added back to a fresh batch!
    await reverseRefund(app.db, user.tenant, restRefund.detail.refund.id, { reason: 'Customer kept item' });
    await evaluatePayouts(app.db, user.tenant);
    const [restoredItem] = await raw`SELECT expected_amount::text AS amt FROM payout_batch_items WHERE account_id = ${user.tenant.accountId} AND order_id = ${posOrder.order.id}`;
    expect(restoredItem?.amt).toBe('70.0000');

    // Reversing the first 30.00 refund restores full 100.00.
    await reverseRefund(app.db, user.tenant, partialRefund.detail.refund.id, { reason: 'Full reversal' });
    await evaluatePayouts(app.db, user.tenant);
    const [fullItem] = await raw`SELECT expected_amount::text AS amt FROM payout_batch_items WHERE account_id = ${user.tenant.accountId} AND order_id = ${posOrder.order.id}`;
    expect(fullItem?.amt).toBe('100.0000');
  });

  it('reschedules past-dated unfrozen batches when settings change (D20, Q7b), keeps item IDs, and cancels emptied source batches', async () => {
    const user = await freshTenant('reschedule');
    const today = await dbTodayInZone(raw);
    const order = await makeDeliveredOrder(app, user, addCalendarDays(today, -30), { netPayableAmount: '95.00' });

    await evaluatePayouts(app.db, user.tenant);
    const [beforeItem] = await raw`
      SELECT i.id::text AS item_id, b.id::text AS batch_id, b.expected_payout_date::text AS payout_date
      FROM payout_batch_items i
      JOIN payout_batches b ON b.id = i.payout_batch_id
      WHERE i.account_id = ${user.tenant.accountId} AND i.order_id = ${order.order.id}`;
    expect(beforeItem).toBeDefined();
    // Past-dated batch (expected_payout_date < today) is still unfrozen, so Q7b moves it when weekday changes.
    expect(String(beforeItem!.payout_date) < today).toBe(true);

    const s1 = await getPayoutSettings(app.db, user.tenant);
    await updatePayoutSettings(app.db, user.tenant, {
      expectedVersion: s1.version,
      payoutEligibilityDelayDays: 14,
      payoutWeekday: 'THURSDAY',
    });
    expect((await getPayoutEvaluationStatus(app.db, user.tenant)).state).toBe('SETTINGS_CHANGED');

    await evaluatePayouts(app.db, user.tenant);
    expect((await getPayoutEvaluationStatus(app.db, user.tenant)).state).toBe('UP_TO_DATE');

    const [afterItem] = await raw`
      SELECT i.id::text AS item_id, b.id::text AS batch_id, b.expected_payout_date::text AS payout_date, b.expected_total_amount::text AS total
      FROM payout_batch_items i
      JOIN payout_batches b ON b.id = i.payout_batch_id
      WHERE i.account_id = ${user.tenant.accountId} AND i.order_id = ${order.order.id} AND b.status = 'EXPECTED'`;
    expect(afterItem?.item_id).toBe(beforeItem?.item_id);
    expect(afterItem?.batch_id).not.toBe(beforeItem?.batch_id);
    expect(weekdayOfCalendarDate(String(afterItem?.payout_date))).toBe('THURSDAY');
    expect(afterItem?.total).toBe('95.0000');

    const [cancelledOld] = await raw`SELECT status, expected_total_amount::text AS total FROM payout_batches WHERE id = ${beforeItem!.batch_id}::uuid`;
    expect(cancelledOld).toEqual({ status: 'CANCELLED', total: '0.0000' });
  });

  it('supports versioned hold and release and rejects stale retries with 409 PAYOUT_HOLD_VERSION_CONFLICT (RF-10)', async () => {
    const user = await freshTenant('hold-release');
    const today = await dbTodayInZone(raw);
    const order = await makeDeliveredOrder(app, user, addCalendarDays(today, -20), { netPayableAmount: '64.00' });
    await evaluatePayouts(app.db, user.tenant);

    const [initialElig] = await raw`
      SELECT to_char(evaluated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v
      FROM payout_eligibility
      WHERE account_id = ${user.tenant.accountId} AND order_id = ${order.order.id}`;
    const v1 = String(initialElig?.v);

    // Missing expectedVersion -> 400.
    const badHold = await callRoute(
      routes.payouts.hold,
      apiRequest(app, `/api/v1/payouts/orders/${order.order.id}/hold`, { method: 'POST', cookie: user.cookie, body: {} }),
      { orderId: order.order.id },
    );
    expect(badHold.status).toBe(400);

    // Hold (v1 -> v2) removes item and marks ON_HOLD.
    const holdRes = await callRoute(
      routes.payouts.hold,
      apiRequest(app, `/api/v1/payouts/orders/${order.order.id}/hold`, {
        method: 'POST',
        cookie: user.cookie,
        body: { expectedVersion: v1 },
      }),
      { orderId: order.order.id },
    );
    expect(holdRes.status).toBe(200);
    const heldBody = await holdRes.json();
    expect(heldBody).toMatchObject({ eligibilityStatus: 'ON_HOLD', batchId: null, unchanged: false });
    const v2 = String(heldBody.version);
    expect(v2 > v1).toBe(true);

    // Re-trying hold while already ON_HOLD (even with v1) -> 200 unchanged, no new audit.
    const auditsBeforeNoop = await auditCount(raw, user.tenant.accountId, 'payout_eligibility', 'HOLD');
    const noopHold = await callRoute(
      routes.payouts.hold,
      apiRequest(app, `/api/v1/payouts/orders/${order.order.id}/hold`, {
        method: 'POST',
        cookie: user.cookie,
        body: { expectedVersion: v1 },
      }),
      { orderId: order.order.id },
    );
    expect(noopHold.status).toBe(200);
    expect((await noopHold.json()).unchanged).toBe(true);
    expect(await auditCount(raw, user.tenant.accountId, 'payout_eligibility', 'HOLD')).toBe(auditsBeforeNoop);

    // Evaluation leaves ON_HOLD orders out of batches.
    await evaluatePayouts(app.db, user.tenant);
    expect(await raw`SELECT id FROM payout_batch_items WHERE account_id = ${user.tenant.accountId}`).toHaveLength(0);

    // Release (v2 -> v3) restores ELIGIBLE and re-batches the order.
    const releaseRes = await callRoute(
      routes.payouts.release,
      apiRequest(app, `/api/v1/payouts/orders/${order.order.id}/release`, {
        method: 'POST',
        cookie: user.cookie,
        body: { expectedVersion: v2 },
      }),
      { orderId: order.order.id },
    );
    expect(releaseRes.status).toBe(200);
    const releasedBody = await releaseRes.json();
    expect(releasedBody).toMatchObject({ eligibilityStatus: 'ELIGIBLE', expectedAmount: '64.00', unchanged: false });
    const v3 = String(releasedBody.version);
    expect(v3 > v2).toBe(true);
    expect(releasedBody.batchId).toBeTruthy();

    // Delayed retry of hold with stale v1 AFTER release (v3) -> 409 PAYOUT_HOLD_VERSION_CONFLICT; order stays released!
    const staleHold = await callRoute(
      routes.payouts.hold,
      apiRequest(app, `/api/v1/payouts/orders/${order.order.id}/hold`, {
        method: 'POST',
        cookie: user.cookie,
        body: { expectedVersion: v1 },
      }),
      { orderId: order.order.id },
    );
    expect(staleHold.status).toBe(409);
    expect((await staleHold.json()).error.code).toBe('PAYOUT_HOLD_VERSION_CONFLICT');
    const [stillElig] = await raw`SELECT status FROM payout_eligibility WHERE account_id = ${user.tenant.accountId} AND order_id = ${order.order.id}`;
    expect(stillElig?.status).toBe('ELIGIBLE');
  });

  it('derives Missing at day 8 after expectedPayoutDate, not at day 7, and PAID once allocated (D17, D18)', async () => {
    const user7 = await freshTenant('missing-day7');
    const user8 = await freshTenant('missing-day8');
    const today = await dbTodayInZone(raw);

    const dateDay7 = addCalendarDays(today, -7);
    const s7 = await getPayoutSettings(app.db, user7.tenant);
    await updatePayoutSettings(app.db, user7.tenant, {
      expectedVersion: s7.version,
      payoutEligibilityDelayDays: 0,
      payoutWeekday: weekdayOfCalendarDate(dateDay7),
    });
    await makeDeliveredOrder(app, user7, dateDay7, { netPayableAmount: '40.00' });
    await evaluatePayouts(app.db, user7.tenant);

    const res7 = await routes.payouts.batches(apiRequest(app, '/api/v1/payouts/batches', { cookie: user7.cookie }));
    const batch7 = (await res7.json()).batches.items[0];
    expect(batch7).toMatchObject({ expectedPayoutDate: dateDay7, effectiveStatus: 'EXPECTED', isMissing: false });

    const dateDay8 = addCalendarDays(today, -8);
    const s8 = await getPayoutSettings(app.db, user8.tenant);
    await updatePayoutSettings(app.db, user8.tenant, {
      expectedVersion: s8.version,
      payoutEligibilityDelayDays: 0,
      payoutWeekday: weekdayOfCalendarDate(dateDay8),
    });
    const order8 = await makeDeliveredOrder(app, user8, dateDay8, { netPayableAmount: '50.00' });
    await evaluatePayouts(app.db, user8.tenant);

    const res8 = await routes.payouts.batches(apiRequest(app, '/api/v1/payouts/batches', { cookie: user8.cookie }));
    const batch8 = (await res8.json()).batches.items[0];
    expect(batch8).toMatchObject({ expectedPayoutDate: dateDay8, effectiveStatus: 'MISSING', isMissing: true });

    // Once fully allocated (with its valid FREEZE marker), outstanding is 0 -> PAID, not Missing.
    const [item8] = await raw`SELECT id::text AS id FROM payout_batch_items WHERE account_id = ${user8.tenant.accountId} AND order_id = ${order8.order.id}`;
    await insertRawFreezeMarker(raw, {
      tenantId: user8.tenant.accountId,
      userId: user8.tenant.userId,
      itemId: String(item8?.id),
      batchId: String(batch8.id),
      orderId: order8.order.id,
      expectedPayoutDate: dateDay8,
      netPayable: '50.0000',
      expectedAmount: '50.0000',
    });
    await insertRawPayoutAndAllocation(raw, {
      tenantId: user8.tenant.accountId,
      itemId: String(item8?.id),
      payoutAmount: '50.0000',
      allocatedAmount: '50.0000',
    });

    const detailRes = await callRoute(
      routes.payouts.batch,
      apiRequest(app, `/api/v1/payouts/batches/${batch8.id}`, { cookie: user8.cookie }),
      { batchId: String(batch8.id) },
    );
    expect(detailRes.status).toBe(200);
    expect((await detailRes.json()).batch).toMatchObject({
      effectiveStatus: 'PAID',
      isMissing: false,
      allocatedTotalAmount: '50.00',
      outstandingAmount: '0.00',
    });
  });

  describe('durable evaluation run records (§7.4, RF-1)', () => {
    it('records zero-commit failure (committedChunks "0", completedThroughOrderId null, no RUN_PROGRESS) when chunk 1 exhausts restarts', async () => {
      const today = await dbTodayInZone(raw);
      const userZero = await freshTenant('run-zero-deterministic');

      // Four delivered orders in chunk 1 targeting four distinct payout Mondays (`attempt = 0..3`),
      // so each queued R9 holder inserts a new batch on a date not yet locked at R7 by that attempt!
      const targetDates: string[] = [];
      let firstOrderId = '';
      for (let i = 0; i <= MAX_EVALUATION_RESTARTS; i += 1) {
        const delivered = addCalendarDays(today, -20 - i * 7);
        const ord = await makeDeliveredOrder(app, userZero, delivered, { netPayableAmount: '75.00' });
        if (i === 0) firstOrderId = ord.order.id;
        const [ordRow] = await raw`SELECT delivered_at FROM orders WHERE id = ${ord.order.id}::uuid`;
        targetDates.push(computePayoutSchedule({
          deliveredAt: new Date(String(ordRow?.delivered_at)),
          timeZone: 'Asia/Karachi',
          delayDays: 14,
          weekday: 'MONDAY',
        }).expectedPayoutDate);
      }

      const r5Gate = openHolder();
      let currentTenantHolder = openHolder();
      try {
        await r5Gate`BEGIN`;
        await r5Gate`SELECT id FROM orders WHERE id = ${firstOrderId}::uuid FOR UPDATE`;

        const zeroResPromise = routes.payouts.evaluate(
          apiRequest(app, '/api/v1/payouts/evaluate', { method: 'POST', cookie: userZero.cookie, body: {} }),
        );
        // Wait until chunk 1 has finished RUN_STARTED and is blocked on r5Gate at R5.
        await waitForRowLockWait(raw, r5Gate, 'orders');

        await currentTenantHolder`BEGIN`;
        await currentTenantHolder`SELECT id FROM business_accounts WHERE id = ${userZero.tenant.accountId}::uuid FOR UPDATE`;
        await r5Gate`ROLLBACK`;

        for (let attempt = 0; attempt <= MAX_EVALUATION_RESTARTS; attempt += 1) {
          // A is now queued on `business_accounts` directly behind `currentTenantHolder`.
          await waitForRowLockWait(raw, currentTenantHolder, 'business_accounts');

          // Insert an active batch on `targetDates[attempt]` (not locked by A on this attempt!).
          await currentTenantHolder`
            INSERT INTO payout_batches (account_id, expected_payout_date, status, expected_total_amount, currency)
            VALUES (${userZero.tenant.accountId}::uuid, ${targetDates[attempt]!}::date, 'EXPECTED', '0.0000', 'USD')`;

          if (attempt < MAX_EVALUATION_RESTARTS) {
            // Queue `nextTenantHolder` on `business_accounts` BEHIND A, so as soon as A rolls back to restart, `nextTenantHolder` acquires R9 before A's next attempt reaches R9!
            const nextTenantHolder = openHolder();
            const nextLockPromise = (async () => {
              await nextTenantHolder`BEGIN`;
              await nextTenantHolder`SELECT id FROM business_accounts WHERE id = ${userZero.tenant.accountId}::uuid FOR UPDATE`;
            })();
            await waitForRowLockWait(raw, currentTenantHolder, 'business_accounts');
            // Wait until nextTenantHolder holds an ungranted tuple lock on business_accounts behind A.
            for (let poll = 0; poll < 100; poll += 1) {
              const [queued] = await raw`
                SELECT count(*)::int AS n
                FROM pg_locks l
                JOIN pg_class c ON c.oid = l.relation
                WHERE l.locktype = 'tuple' AND NOT l.granted AND c.relname = 'business_accounts'`;
              if (Number(queued?.n) >= 1) break;
              await new Promise((r) => setTimeout(r, 20));
            }
            await currentTenantHolder`COMMIT`;
            await currentTenantHolder.end();
            await nextLockPromise;
            currentTenantHolder = nextTenantHolder;
          } else {
            await currentTenantHolder`COMMIT`;
          }
        }

        const zeroRes = await zeroResPromise;
        expect(zeroRes.status).toBe(409);
        const body = await zeroRes.json();
        expect(body).toMatchObject({
          error: { code: 'EVALUATION_CONTENDED_RETRY' },
          committedChunks: '0',
          completedThroughOrderId: null,
          restarts: String(MAX_EVALUATION_RESTARTS),
          incomplete: true,
        });

        const runRows = await raw`
          SELECT action, after_data FROM audit_logs
          WHERE account_id = ${userZero.tenant.accountId}::uuid AND entity_type = 'payout_evaluation'
          ORDER BY created_at ASC, id ASC`;
        expect(runRows.map((r) => r.action)).toEqual(['RUN_STARTED', 'RUN_INCOMPLETE']);
        expect(runRows[1]?.after_data).toMatchObject({
          committedChunks: '0',
          completedThroughOrderId: null,
          restarts: String(MAX_EVALUATION_RESTARTS),
        });
        expect(await raw`SELECT id FROM payout_eligibility WHERE account_id = ${userZero.tenant.accountId}::uuid`).toHaveLength(0);
        expect(await raw`SELECT id FROM payout_batch_items WHERE account_id = ${userZero.tenant.accountId}::uuid`).toHaveLength(0);

        const status = await getPayoutEvaluationStatus(app.db, userZero.tenant);
        expect(status).toMatchObject({
          state: 'INCOMPLETE',
          committedChunks: '0',
          completedThroughOrderId: null,
        });

        // Clean up the empty EXPECTED batch we raw-inserted so the tenant satisfies all clean invariants after resume.
        await raw`
          UPDATE payout_batches SET status = 'CANCELLED', expected_total_amount = '0.0000'
          WHERE account_id = ${userZero.tenant.accountId}::uuid AND status = 'EXPECTED'`;
      } finally {
        await r5Gate.end().catch(() => undefined);
        await currentTenantHolder.end().catch(() => undefined);
      }
    });

    it('records mid-run failure on chunk 2 of 3 (committedChunks "1"), then resumes cleanly to match a single clean run', async () => {
      const user = await freshTenant('run-mid-resume');
      corruptFixtureTenants.push(user.tenant.accountId);
      const today = await dbTodayInZone(raw);
      const deliveredDate = addCalendarDays(today, -20);

      // Create 2 * EVALUATION_CHUNK_SIZE + 1 = 21 delivered orders (3 chunks: 10 + 10 + 1).
      const totalOrders = EVALUATION_CHUNK_SIZE * 2 + 1;
      for (let i = 0; i < totalOrders; i += 1) {
        await makeDeliveredOrder(app, user, deliveredDate, { netPayableAmount: '20.00' });
      }
      const sortedOrders = await raw`
        SELECT id::text AS id, delivered_at FROM orders
        WHERE account_id = ${user.tenant.accountId}::uuid
        ORDER BY id ASC`;
      expect(sortedOrders).toHaveLength(totalOrders);
      const tenthOrderId = String(sortedOrders[EVALUATION_CHUNK_SIZE - 1]?.id);
      const twelfthOrder = sortedOrders[EVALUATION_CHUNK_SIZE + 1]!;

      // Corrupt order #12 (inside chunk 2 of 3) by clearing delivered_at in raw SQL so chunk 2 fails after chunk 1 commits.
      await raw`UPDATE orders SET delivered_at = NULL WHERE id = ${twelfthOrder.id}::uuid`;

      const failRes = await routes.payouts.evaluate(
        apiRequest(app, '/api/v1/payouts/evaluate', { method: 'POST', cookie: user.cookie, body: {} }),
      );
      expect(failRes.status).toBe(422);

      const statusMid = await getPayoutEvaluationStatus(app.db, user.tenant);
      expect(statusMid).toMatchObject({
        state: 'INCOMPLETE',
        committedChunks: '1',
        completedThroughOrderId: tenthOrderId,
      });

      const itemsAfterFailure = await raw`SELECT order_id::text AS order_id FROM payout_batch_items WHERE account_id = ${user.tenant.accountId}::uuid`;
      expect(itemsAfterFailure).toHaveLength(EVALUATION_CHUNK_SIZE);

      // Restore order #12's delivered_at and resume evaluation: completes all 21 orders cleanly!
      await raw`UPDATE orders SET delivered_at = ${twelfthOrder.delivered_at} WHERE id = ${twelfthOrder.id}::uuid`;
      const resumeSummary = await evaluatePayouts(app.db, user.tenant);
      expect(resumeSummary).toMatchObject({
        chunks: '3',
        orders: String(totalOrders),
        incomplete: false,
      });
      expect((await getPayoutEvaluationStatus(app.db, user.tenant)).state).toBe('UP_TO_DATE');

      const itemsAfterResume = await raw`SELECT order_id::text AS order_id FROM payout_batch_items WHERE account_id = ${user.tenant.accountId}::uuid`;
      expect(itemsAfterResume).toHaveLength(totalOrders);
      await assertPhase3Invariants(raw, { tenantIds: [user.tenant.accountId] });
    });

    it('rolls back both the last chunk writes and RUN_COMPLETED when the last order of the final chunk fails', async () => {
      const user = await freshTenant('run-last-chunk-atomic');
      corruptFixtureTenants.push(user.tenant.accountId);
      const today = await dbTodayInZone(raw);
      const deliveredDate = addCalendarDays(today, -20);

      // 12 orders -> chunk 0 (10 orders) + chunk 1 (final chunk, 2 orders).
      for (let i = 0; i < EVALUATION_CHUNK_SIZE + 2; i += 1) {
        await makeDeliveredOrder(app, user, deliveredDate, { netPayableAmount: '15.00' });
      }
      const sorted = await raw`
        SELECT id::text AS id, delivered_at FROM orders
        WHERE account_id = ${user.tenant.accountId}::uuid
        ORDER BY id ASC`;
      const eleventhOrderId = String(sorted[EVALUATION_CHUNK_SIZE]?.id);
      const lastOrder = sorted[EVALUATION_CHUNK_SIZE + 1]!;

      // Make the last order of the final chunk fail inside the final chunk transaction.
      await raw`UPDATE orders SET delivered_at = NULL WHERE id = ${lastOrder.id}::uuid`;

      await expect(evaluatePayouts(app.db, user.tenant)).rejects.toMatchObject({ code: 'ORDER_DELIVERED_AT_MISSING' });

      // Neither order #11 (earlier in the final chunk) nor RUN_COMPLETED was committed; only chunk 0 + RUN_INCOMPLETE exist!
      expect(await raw`SELECT id FROM payout_batch_items WHERE account_id = ${user.tenant.accountId}::uuid AND order_id = ${eleventhOrderId}::uuid`).toHaveLength(0);
      expect(await auditCount(raw, user.tenant.accountId, 'payout_evaluation', 'RUN_COMPLETED')).toBe(0);
      expect(await auditCount(raw, user.tenant.accountId, 'payout_evaluation', 'RUN_INCOMPLETE')).toBe(1);
    });

    it('treats a 16-minute-old RUN_STARTED without a terminal row as INCOMPLETE and a fresh one as RUNNING', async () => {
      const user = await freshTenant('run-lost-terminal');
      corruptFixtureTenants.push(user.tenant.accountId);
      const settings = await getPayoutSettings(app.db, user.tenant);

      const staleRunId = randomUUID();
      const [staleStamp] = await raw`
        SELECT to_char((clock_timestamp() - interval '16 minutes') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS token`;
      await raw`
        INSERT INTO audit_logs (account_id, user_id, entity_type, entity_id, action, after_data, created_at)
        VALUES (
          ${user.tenant.accountId}::uuid,
          ${user.tenant.userId},
          'payout_evaluation',
          ${staleRunId}::uuid,
          'RUN_STARTED',
          ${JSON.stringify({ runId: staleRunId, settingsVersion: settings.version, startedAt: staleStamp?.token })}::text::jsonb,
          clock_timestamp() - interval '16 minutes'
        )`;
      expect((await getPayoutEvaluationStatus(app.db, user.tenant)).state).toBe('INCOMPLETE');

      const freshRunId = randomUUID();
      const [freshStamp] = await raw`
        SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS token`;
      await raw`
        INSERT INTO audit_logs (account_id, user_id, entity_type, entity_id, action, after_data)
        VALUES (
          ${user.tenant.accountId}::uuid,
          ${user.tenant.userId},
          'payout_evaluation',
          ${freshRunId}::uuid,
          'RUN_STARTED',
          ${JSON.stringify({ runId: freshRunId, settingsVersion: settings.version, startedAt: freshStamp?.token })}::text::jsonb
        )`;
      expect((await getPayoutEvaluationStatus(app.db, user.tenant)).state).toBe('RUNNING');
    });
  });
});
