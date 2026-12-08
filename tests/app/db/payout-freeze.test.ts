import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type postgres from 'postgres';
import { addCalendarDays } from '@/lib/payouts';
import type { AppContainer } from '@/server/container';
import { tenantScope } from '@/server/dal/tenant-scope';
import { inspectItemFreeze } from '@/server/payouts/freeze';
import { evaluatePayouts, getPayoutBatchDetail, holdOrderPayout } from '@/server/payouts/service';
import { createRefund } from '@/server/refunds/service';
import { getPayoutSettings, updatePayoutSettings } from '@/server/settings/service';
import { hasTestDatabase } from '../support/database';
import { apiRequest, apiRoutes, callRoute, createTestApp, registerAndOnboard } from '../support/app';
import { openRaw } from '../support/phase2';
import { assertPhase3Invariants, checkPhase3Invariants } from '../support/phase3-invariants';
import { dbTodayInZone, insertRawFreezeMarker, insertRawPayoutAndAllocation, makeDeliveredOrder } from '../support/payouts';

describe.skipIf(!hasTestDatabase)('payout freeze evidence, retention and fail-closed markers (Phase 3 S2, P1/P2/Q7f/Q9)', () => {
  let app: AppContainer;
  let raw: postgres.Sql;
  let routes: ReturnType<typeof apiRoutes>;
  const cleanTenants: string[] = [];

  beforeAll(() => {
    app = createTestApp();
    raw = openRaw();
    routes = apiRoutes(app);
  });

  afterAll(async () => {
    if (hasTestDatabase && raw && cleanTenants.length > 0) {
      await assertPhase3Invariants(raw, { tenantIds: cleanTenants });
    }
    await raw?.end();
    await app?.close();
  });

  it('validates a netted-refund freeze marker and retains the frozen item after allocation delete, later refund, and settings change (§4.3)', async () => {
    const user = await registerAndOnboard(app, 'Freeze Retention Shop', 'payout-freeze-retain');
    cleanTenants.push(user.tenant.accountId);
    const today = await dbTodayInZone(raw);
    const deliveredDate = addCalendarDays(today, -20);

    // Scenario 1: Order 100.00 with a 10.00 refund recorded before freeze -> expected 90.00.
    const order = await makeDeliveredOrder(app, user, deliveredDate, { netPayableAmount: '100.00' });
    const preFreezeRefund = await createRefund(app.db, user.tenant, {
      orderId: order.order.id,
      refundType: 'PARTIAL',
      refundAmount: '10.00',
      refundDate: deliveredDate,
    });
    await evaluatePayouts(app.db, user.tenant);

    const [itemRow] = await raw`
      SELECT i.id::text AS id, i.payout_batch_id::text AS batch_id, i.expected_amount::text AS amt, b.expected_payout_date::text AS payout_date
      FROM payout_batch_items i
      JOIN payout_batches b ON b.id = i.payout_batch_id
      WHERE i.account_id = ${user.tenant.accountId}::uuid AND i.order_id = ${order.order.id}::uuid`;
    expect(itemRow?.amt).toBe('90.0000');

    // Write FREEZE marker with nettedRefundIds = [preFreezeRefund] and raw-insert an allocation of 90.00.
    const markerId = await insertRawFreezeMarker(raw, {
      tenantId: user.tenant.accountId,
      userId: user.tenant.userId,
      itemId: String(itemRow!.id),
      batchId: String(itemRow!.batch_id),
      orderId: order.order.id,
      expectedPayoutDate: String(itemRow!.payout_date),
      netPayable: '100.0000',
      nettedRefundIds: [preFreezeRefund.detail.refund.id],
      nettedRefundTotal: '10.0000',
      expectedAmount: '90.0000',
    });
    const { allocationId } = await insertRawPayoutAndAllocation(raw, {
      tenantId: user.tenant.accountId,
      itemId: String(itemRow!.id),
      payoutAmount: '90.0000',
      allocatedAmount: '90.0000',
    });

    // Q7f: placing an already-frozen item ON_HOLD answers HTTP 409 PAYOUT_ITEM_FROZEN and writes nothing.
    const [elig] = await raw`
      SELECT to_char(evaluated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v
      FROM payout_eligibility
      WHERE account_id = ${user.tenant.accountId}::uuid AND order_id = ${order.order.id}::uuid`;
    const holdRes = await callRoute(
      routes.payouts.hold,
      apiRequest(app, `/api/v1/payouts/orders/${order.order.id}/hold`, {
        method: 'POST',
        cookie: user.cookie,
        body: { expectedVersion: String(elig?.v) },
      }),
      { orderId: order.order.id },
    );
    expect(holdRes.status).toBe(409);
    expect((await holdRes.json()).error.code).toBe('PAYOUT_ITEM_FROZEN');

    // Delete the last allocation (leaving only the FREEZE marker), record a post-freeze refund of 25.00, change settings, and re-evaluate!
    await raw`DELETE FROM etsy_payout_allocations WHERE id = ${allocationId}::uuid`;
    await createRefund(app.db, user.tenant, {
      orderId: order.order.id,
      refundType: 'PARTIAL',
      refundAmount: '25.00',
      refundDate: deliveredDate,
    });
    const settings = await getPayoutSettings(app.db, user.tenant);
    await updatePayoutSettings(app.db, user.tenant, {
      expectedVersion: settings.version,
      payoutEligibilityDelayDays: 30,
      payoutWeekday: 'FRIDAY',
    });

    await evaluatePayouts(app.db, user.tenant);

    // Item, batch, expected amount (90.00), expectedPayoutDate, and marker are completely untouched!
    const detail = await getPayoutBatchDetail(app.db, user.tenant, String(itemRow!.batch_id));
    expect(detail.batch).toMatchObject({
      id: itemRow!.batch_id,
      expectedPayoutDate: itemRow!.payout_date,
      storedStatus: 'EXPECTED',
      expectedTotalAmount: '90.00',
    });
    expect(detail.items).toHaveLength(1);
    expect(detail.items[0]).toMatchObject({
      id: itemRow!.id,
      expectedAmount: '90.00',
      isFrozen: true,
      freezeStatus: 'FROZEN_VALID',
    });
    const [markerStillPresent] = await raw`SELECT id::text AS id FROM audit_logs WHERE id = ${markerId}::uuid`;
    expect(markerStillPresent?.id).toBe(markerId);
  });

  it('fails closed when a marker is duplicated, malformed, or deleted out of band while an allocation or settlement journal remains (§4.3 item 7)', async () => {
    const user = await registerAndOnboard(app, 'Freeze Fail Closed Shop', 'payout-freeze-corrupt');
    const today = await dbTodayInZone(raw);
    const deliveredDate = addCalendarDays(today, -20);

    const oDup = await makeDeliveredOrder(app, user, deliveredDate, { netPayableAmount: '50.00' });
    const oMalformed = await makeDeliveredOrder(app, user, deliveredDate, { netPayableAmount: '60.00' });
    const oAllocOnly = await makeDeliveredOrder(app, user, deliveredDate, { netPayableAmount: '70.00' });
    const oJournalOnly = await makeDeliveredOrder(app, user, deliveredDate, { netPayableAmount: '80.00' });
    await evaluatePayouts(app.db, user.tenant);

    const items = await raw`
      SELECT i.id::text AS id, i.order_id::text AS order_id, i.payout_batch_id::text AS batch_id,
        i.expected_amount::text AS expected_amount, i.currency AS currency, i.created_at AS created_at,
        b.expected_payout_date::text AS payout_date
      FROM payout_batch_items i
      JOIN payout_batches b ON b.id = i.payout_batch_id
      WHERE i.account_id = ${user.tenant.accountId}::uuid`;
    const byOrder = new Map(items.map((row) => [String(row.order_id), row]));

    // 1. Duplicate FREEZE markers (2 rows).
    const dupItem = byOrder.get(oDup.order.id)!;
    for (let k = 0; k < 2; k += 1) {
      await insertRawFreezeMarker(raw, {
        tenantId: user.tenant.accountId,
        userId: user.tenant.userId,
        itemId: String(dupItem.id),
        batchId: String(dupItem.batch_id),
        orderId: oDup.order.id,
        expectedPayoutDate: String(dupItem.payout_date),
        netPayable: '50.0000',
        expectedAmount: '50.0000',
      });
    }

    // 2. Malformed FREEZE marker (netPayable 60 - nettedRefundTotal 5 != expectedAmount 60).
    const malItem = byOrder.get(oMalformed.order.id)!;
    await insertRawFreezeMarker(raw, {
      tenantId: user.tenant.accountId,
      userId: user.tenant.userId,
      itemId: String(malItem.id),
      batchId: String(malItem.batch_id),
      orderId: oMalformed.order.id,
      expectedPayoutDate: String(malItem.payout_date),
      netPayable: '60.0000',
      nettedRefundTotal: '5.0000',
      expectedAmount: '60.0000',
    });

    // 3. Marker missing, but allocation exists (evidence (b)).
    const allocItem = byOrder.get(oAllocOnly.order.id)!;
    await insertRawPayoutAndAllocation(raw, {
      tenantId: user.tenant.accountId,
      itemId: String(allocItem.id),
      payoutAmount: '70.0000',
      allocatedAmount: '20.0000',
    });

    // 4. Marker missing, but finalized item-linked settlement journal exists (evidence (c): key carries `:I:<itemId>`).
    const journalItem = byOrder.get(oJournalOnly.order.id)!;
    const refundForJournal = await createRefund(app.db, user.tenant, {
      orderId: oJournalOnly.order.id,
      refundType: 'PARTIAL',
      refundAmount: '10.00',
      refundDate: deliveredDate,
    });
    const [refundJournal] = await raw`
      SELECT id::text AS id FROM journal_entries
      WHERE account_id = ${user.tenant.accountId}::uuid AND source_type = 'refund' AND source_id = ${refundForJournal.detail.refund.id}::uuid`;
    const [receivable] = await raw`
      SELECT id::text AS id FROM financial_accounts
      WHERE account_id = ${user.tenant.accountId}::uuid AND account_role = 'ETSY_RECEIVABLE'`;
    const [refundsPayable] = await raw`
      SELECT id::text AS id FROM financial_accounts
      WHERE account_id = ${user.tenant.accountId}::uuid AND name = 'Etsy Refunds Payable'`;
    const sid = randomUUID();
    const pid = randomUUID();
    const eventKey = `settlement:${refundJournal!.id}:${sid}:P:${pid}:I:${journalItem.id}`;
    await raw.begin(async (tx) => {
      const q = tx as unknown as postgres.Sql;
      const [pe] = await q`
        INSERT INTO financial_posting_events (id, account_id, source_type, source_id, source_event, event_key, currency, source_amount, amount_basis)
        VALUES (${sid}::uuid, ${user.tenant.accountId}::uuid, 'adjustment', ${refundJournal!.id}::uuid, ${`ETSY_DEDUCTION:${sid}`}, ${eventKey}, 'USD', '10.0000', 'TOTAL_DEBITS')
        RETURNING id::text AS id`;
      await q`
        INSERT INTO financial_posting_legs (account_id, posting_event_id, financial_account_id, debit_amount, credit_amount, currency)
        VALUES
          (${user.tenant.accountId}::uuid, ${pe!.id}::uuid, ${refundsPayable!.id}::uuid, '10.0000', '0.0000', 'USD'),
          (${user.tenant.accountId}::uuid, ${pe!.id}::uuid, ${receivable!.id}::uuid, '0.0000', '10.0000', 'USD')`;
      const [je] = await q`
        INSERT INTO journal_entries (account_id, transaction_date, description, status, source_type, source_id, source_event, idempotency_key, posting_event_id, currency)
        VALUES (${user.tenant.accountId}::uuid, clock_timestamp(), 'Test settlement witness', 'DRAFT', 'adjustment', ${refundJournal!.id}::uuid, ${`ETSY_DEDUCTION:${sid}`}, ${eventKey}, ${pe!.id}::uuid, 'USD')
        RETURNING id::text AS id`;
      await q`
        INSERT INTO journal_lines (account_id, journal_entry_id, financial_account_id, debit_amount, credit_amount, currency)
        VALUES
          (${user.tenant.accountId}::uuid, ${je!.id}::uuid, ${refundsPayable!.id}::uuid, '10.0000', '0.0000', 'USD'),
          (${user.tenant.accountId}::uuid, ${je!.id}::uuid, ${receivable!.id}::uuid, '0.0000', '10.0000', 'USD')`;
      await q`UPDATE journal_entries SET status = 'FINALIZED', finalized_at = clock_timestamp() WHERE id = ${je!.id}::uuid`;
    });

    const scope = tenantScope(app.db, user.tenant);
    const toRow = (r: (typeof items)[number]) => ({
      id: String(r.id),
      accountId: user.tenant.accountId,
      payoutBatchId: String(r.batch_id),
      orderId: String(r.order_id),
      expectedAmount: String(r.expected_amount),
      currency: String(r.currency),
      createdAt: new Date(String(r.created_at)),
    });

    expect((await inspectItemFreeze(scope, toRow(dupItem))).status).toBe('FROZEN_DUPLICATE_MARKER');
    expect((await inspectItemFreeze(scope, toRow(malItem))).status).toBe('FROZEN_MALFORMED_MARKER');
    expect((await inspectItemFreeze(scope, toRow(allocItem))).status).toBe('FROZEN_MISSING_MARKER');
    expect((await inspectItemFreeze(scope, toRow(journalItem))).status).toBe('FROZEN_MISSING_MARKER');

    // Change settings and record refunds: evaluator still treats ALL FOUR as frozen and skips every one!
    for (const ord of [oDup, oMalformed, oAllocOnly]) {
      await createRefund(app.db, user.tenant, {
        orderId: ord.order.id,
        refundType: 'PARTIAL',
        refundAmount: '15.00',
        refundDate: deliveredDate,
      });
    }
    const s = await getPayoutSettings(app.db, user.tenant);
    await updatePayoutSettings(app.db, user.tenant, {
      expectedVersion: s.version,
      payoutEligibilityDelayDays: 25,
      payoutWeekday: 'WEDNESDAY',
    });
    await evaluatePayouts(app.db, user.tenant);

    const afterItems = await raw`
      SELECT id::text AS id, expected_amount::text AS amt FROM payout_batch_items
      WHERE account_id = ${user.tenant.accountId}::uuid ORDER BY expected_amount ASC`;
    expect(afterItems.map((r) => r.amt)).toEqual(['50.0000', '60.0000', '70.0000', '80.0000']);

    // Hold on every one of the four still fails closed with 409 PAYOUT_ITEM_FROZEN.
    for (const ord of [oDup, oMalformed, oAllocOnly, oJournalOnly]) {
      const [el] = await raw`
        SELECT to_char(evaluated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v
        FROM payout_eligibility WHERE account_id = ${user.tenant.accountId}::uuid AND order_id = ${ord.order.id}::uuid`;
      await expect(holdOrderPayout(app.db, user.tenant, ord.order.id, { expectedVersion: String(el?.v) }))
        .rejects.toMatchObject({ code: 'PAYOUT_ITEM_FROZEN' });
    }

    // Shared invariant module flags all four corrupted items!
    const report = await checkPhase3Invariants(raw, { tenantIds: [user.tenant.accountId] });
    expect(report.invalidFreezeMarkers).toHaveLength(4);
  });

  it('documents residual limit U1: out-of-band removal of BOTH the freeze marker and all allocations leaves no schema evidence', async () => {
    const user = await registerAndOnboard(app, 'Freeze U1 Limit Shop', 'payout-freeze-u1');
    cleanTenants.push(user.tenant.accountId);
    const today = await dbTodayInZone(raw);
    const deliveredDate = addCalendarDays(today, -20);

    const order = await makeDeliveredOrder(app, user, deliveredDate, { netPayableAmount: '100.00' });
    await evaluatePayouts(app.db, user.tenant);

    const [item] = await raw`
      SELECT i.id::text AS id, i.payout_batch_id::text AS batch_id, b.expected_payout_date::text AS payout_date
      FROM payout_batch_items i JOIN payout_batches b ON b.id = i.payout_batch_id
      WHERE i.account_id = ${user.tenant.accountId}::uuid AND i.order_id = ${order.order.id}::uuid`;

    const markerId = await insertRawFreezeMarker(raw, {
      tenantId: user.tenant.accountId,
      userId: user.tenant.userId,
      itemId: String(item!.id),
      batchId: String(item!.batch_id),
      orderId: order.order.id,
      expectedPayoutDate: String(item!.payout_date),
      netPayable: '100.0000',
      expectedAmount: '100.0000',
    });
    const { allocationId } = await insertRawPayoutAndAllocation(raw, {
      tenantId: user.tenant.accountId,
      itemId: String(item!.id),
      payoutAmount: '100.0000',
      allocatedAmount: '100.0000',
    });

    await createRefund(app.db, user.tenant, {
      orderId: order.order.id,
      refundType: 'PARTIAL',
      refundAmount: '30.00',
      refundDate: deliveredDate,
    });

    // Out-of-band raw-SQL deletion of BOTH the marker AND the allocation (U1).
    await raw`DELETE FROM etsy_payout_allocations WHERE id = ${allocationId}::uuid`;
    await raw`DELETE FROM audit_logs WHERE id = ${markerId}::uuid`;

    await evaluatePayouts(app.db, user.tenant);
    const [recomputed] = await raw`
      SELECT expected_amount::text AS amt FROM payout_batch_items
      WHERE account_id = ${user.tenant.accountId}::uuid AND order_id = ${order.order.id}::uuid`;
    expect(recomputed?.amt).toBe('70.0000');
  });
});
