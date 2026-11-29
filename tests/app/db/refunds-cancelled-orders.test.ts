import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as schema from '@/db/schema';
import type { AppContainer } from '@/server/container';
import { createExpense } from '@/server/expenses/service';
import { changeOrderStatus, getOrderDetail, type OrderDetail } from '@/server/orders/service';
import { createRefund, createRefundInTransaction, reverseRefund, reverseRefundInTransaction } from '@/server/refunds/service';
import { hasTestDatabase } from '../support/database';
import { apiRequest, apiRoutes, callRoute, createTestApp, registerAndOnboard, type OnboardedUser } from '../support/app';
import { deadlockCount, openHolder, rowIsLocked, tablesWrittenBy, tenantLockIsFree, waitForLockWait } from '../support/locks';
import { auditCount, makeOrder, openRaw } from '../support/phase2';
import { journalOfRefund, makeRefund, onboardLegacyTenant, REFUND_DATE, tenantRowCounts } from '../support/refunds';

// ARCHITECTURE.md A40: refunds and cancellation are mutually exclusive, enforced by the application under the order row
// lock (no database constraint). Lock order: refund row (reverse only), then the order row, then the FIRST write. The first
// write includes the lazily created accounts and every insert whose foreign key takes a key-share lock on the tenant row.

describe.skipIf(!hasTestDatabase)('refunds and cancelled orders', () => {
  let app: AppContainer;
  let raw: postgres.Sql;
  let routes: ReturnType<typeof apiRoutes>;
  let user: OnboardedUser;

  beforeAll(async () => {
    app = createTestApp();
    raw = openRaw();
    routes = apiRoutes(app);
    user = await registerAndOnboard(app, 'Cancelled Refunds Shop', 'refcancel');
  });
  afterAll(async () => {
    await raw?.end();
    await app?.close();
  });

  const cancelFor = (order: OrderDetail, who: OnboardedUser = user) => changeOrderStatus(app.db, who.tenant, order.order.id, { status: 'CANCELLED' });
  const detail = (order: OrderDetail, who: OnboardedUser = user) => getOrderDetail(app.db, who.tenant, order.order.id);
  const refundInput = (order: OrderDetail, overrides: Partial<Parameters<typeof createRefund>[2]> = {}) => (
    { orderId: order.order.id, refundType: 'PARTIAL' as const, refundAmount: '10.00', refundDate: REFUND_DATE, ...overrides }
  );
  const expenseInput = (order: OrderDetail) => (
    { expenseType: 'DIRECT' as const, orderId: order.order.id, categoryType: 'SHIPPING' as const, amount: '1.00', expenseDate: '2026-11-21' }
  );

  /** Orders that are CANCELLED while a posted, unreversed refund exists: the invariant of A40. Must always be empty. */
  const violations = (tenantId: string) => raw`
    SELECT o.id FROM orders o WHERE o.account_id = ${tenantId} AND o.status = 'CANCELLED'
      AND EXISTS (SELECT 1 FROM refunds r WHERE r.account_id = o.account_id AND r.order_id = o.id
        AND EXISTS (SELECT 1 FROM journal_entries p WHERE p.account_id = r.account_id AND p.source_type = 'refund' AND p.source_id = r.id AND p.source_event = 'INITIAL' AND p.status = 'FINALIZED')
        AND NOT EXISTS (SELECT 1 FROM journal_entries i JOIN journal_entries v ON v.account_id = i.account_id AND v.reversal_of_entry_id = i.id AND v.status = 'FINALIZED'
          WHERE i.account_id = r.account_id AND i.source_type = 'refund' AND i.source_id = r.id AND i.source_event = 'INITIAL'))`;

  describe('mutual exclusion', () => {
    it('refuses to cancel an order with an unreversed refund (409 ORDER_HAS_REFUNDS), through the service and the API, and writes nothing', async () => {
      const order = await makeOrder(app, user, { netPayableAmount: '100.00' });
      await makeRefund(app, user, order, { refundAmount: '10.00' });
      const before = await tenantRowCounts(raw, user.tenant.accountId);
      await expect(cancelFor(order)).rejects.toMatchObject({ kind: 'invalid_state', code: 'ORDER_HAS_REFUNDS' });
      const response = await callRoute(routes.orders.status, apiRequest(app, `/api/v1/orders/${order.order.id}/status`, { method: 'POST', cookie: user.cookie, body: { status: 'CANCELLED' } }), { orderId: order.order.id });
      expect([response.status, (await response.json()).error.code]).toEqual([409, 'ORDER_HAS_REFUNDS']);
      expect(await tenantRowCounts(raw, user.tenant.accountId)).toEqual(before);
      expect((await detail(order)).order.status).toBe('NEW');
      expect((await detail(order)).profit).toMatchObject({ customerRefunds: '10.00', revenueExcluded: false });
    });

    it('allows the cancellation once every refund is reversed, and the cancelled order then counts no revenue and no refund', async () => {
      const order = await makeOrder(app, user, { netPayableAmount: '100.00' });
      const first = await makeRefund(app, user, order, { refundAmount: '10.00', refundDate: '2026-11-22' });
      const second = await makeRefund(app, user, order, { refundAmount: '20.00', refundDate: '2026-11-23' });
      await reverseRefund(app.db, user.tenant, first.detail.refund.id, { reason: 'Reversed one' });
      await expect(cancelFor(order)).rejects.toMatchObject({ code: 'ORDER_HAS_REFUNDS' });
      await reverseRefund(app.db, user.tenant, second.detail.refund.id, { reason: 'Reversed two' });
      await cancelFor(order);
      expect((await detail(order)).profit).toMatchObject({ revenue: '0.00', revenueExcluded: true, customerRefunds: '0.00', directProfit: '0.00' });
      expect((await detail(order)).refunds.map((refund) => refund.effectiveStatus)).toEqual(['REVERSED', 'REVERSED']);
      expect(await violations(user.tenant.accountId)).toHaveLength(0);
    });

    it('keeps the existing error precedence: a repeated CANCELLED stays a no-op, and DELIVERED to CANCELLED is still INVALID_STATUS_TRANSITION', async () => {
      const cancelled = await makeOrder(app, user);
      await cancelFor(cancelled);
      expect((await cancelFor(cancelled)).order.status).toBe('CANCELLED');

      const delivered = await makeOrder(app, user);
      for (const status of ['SUPPLIER_ORDERED', 'SHIPPED', 'IN_TRANSIT'] as const) await changeOrderStatus(app.db, user.tenant, delivered.order.id, { status });
      await changeOrderStatus(app.db, user.tenant, delivered.order.id, { status: 'DELIVERED', deliveredDate: '2026-11-22' });
      await makeRefund(app, user, delivered, { refundAmount: '5.00' });
      await expect(cancelFor(delivered)).rejects.toMatchObject({ code: 'INVALID_STATUS_TRANSITION' });
      // A cancellation request with a delivery date keeps its own validation error as well.
      const open = await makeOrder(app, user);
      await makeRefund(app, user, open, { refundAmount: '5.00' });
      await expect(changeOrderStatus(app.db, user.tenant, open.order.id, { status: 'CANCELLED', deliveredDate: '2026-11-22' })).rejects.toMatchObject({ code: 'DELIVERED_DATE_NOT_ALLOWED' });
    });

    it('a refund on an order cancelled by the service is refused, and the cancelled order shows no refund option', async () => {
      const order = await makeOrder(app, user);
      await cancelFor(order);
      await expect(makeRefund(app, user, order)).rejects.toMatchObject({ code: 'ORDER_CANCELLED' });
      expect(await detail(order)).toMatchObject({ canRecordRefund: false, refunds: [] });
    });
  });

  describe('locking: the order is locked before the first write (ARCHITECTURE.md A35, A40)', () => {
    /** Holds the order row as a concurrent status change would, then runs `operation` and proves where it waits. */
    async function whileOrderIsHeld<T>(order: OrderDetail, tenantId: string, operation: () => Promise<T>, check: (waiter: number, holder: postgres.Sql) => Promise<void>): Promise<T> {
      const holder = openHolder();
      try {
        await holder`BEGIN`;
        await holder`SELECT id FROM orders WHERE id = ${order.order.id} FOR UPDATE`;
        const pending = operation();
        const waiter = await waitForLockWait(raw, holder);
        expect(await tenantLockIsFree(raw, tenantId), 'the waiting operation must not hold the tenant lock').toBe(true);
        expect(await tablesWrittenBy(raw, waiter), 'the waiting operation must not have written anything (not even a lazy account or an audit row) yet').toEqual([]);
        await check(waiter, holder);
        await holder`ROLLBACK`;
        return await pending;
      } finally {
        await holder.end();
      }
    }
    const accountCount = (tenantId: string, name: string) => raw`SELECT count(*)::int AS n FROM financial_accounts WHERE account_id = ${tenantId} AND name = ${name}`.then((rows) => Number(rows[0]?.n));
    const lazyAudits = (tenantId: string, reason: string) => raw`SELECT count(*)::int AS n FROM audit_logs WHERE account_id = ${tenantId} AND entity_type = 'financial_account' AND after_data->>'reason' = ${reason}`.then((rows) => Number(rows[0]?.n));

    it('createRefund (established tenant) waits for the order lock before any write', async () => {
      await makeRefund(app, user, await makeOrder(app, user)); // both accounts exist: they are only read
      const order = await makeOrder(app, user);
      const result = await whileOrderIsHeld(order, user.tenant.accountId, () => createRefund(app.db, user.tenant, refundInput(order)), async () => undefined);
      expect(result.detail.refund.effectiveStatus).toBe('RECORDED');
    });

    it('createRefund (NEW tenant: Etsy Refunds exists, Etsy Refunds Payable is created lazily) waits with no write (pg_locks), then creates the payable once', async () => {
      const fresh = await registerAndOnboard(app, 'Fresh Refund Lock Shop', 'refcancel-fresh');
      const accountId = fresh.tenant.accountId;
      const order = await makeOrder(app, fresh);
      expect(await accountCount(accountId, 'Etsy Refunds Payable')).toBe(0);
      // "Not written yet" is proven inside whileOrderIsHeld with pg_locks (no RowExclusiveLock on financial_accounts, audit_logs, ...).
      const result = await whileOrderIsHeld(order, accountId, () => createRefund(app.db, fresh.tenant, refundInput(order)), async () => undefined);
      expect(result.detail.refund.effectiveStatus).toBe('RECORDED');
      expect(await accountCount(accountId, 'Etsy Refunds Payable')).toBe(1);
      expect(await lazyAudits(accountId, 'etsy_refunds_payable_backfill')).toBe(1);
      expect(await auditCount(raw, accountId, 'refund', 'CREATE')).toBe(1);
    });

    it('createRefund (LEGACY tenant: neither account exists) waits with no write (pg_locks), then creates each account exactly once', async () => {
      const legacy = await onboardLegacyTenant(app, 'Legacy Refund Lock Shop', 'refcancel-legacy');
      const accountId = legacy.tenant.accountId;
      const order = await makeOrder(app, legacy);
      expect(await accountCount(accountId, 'Etsy Refunds')).toBe(0);
      const result = await whileOrderIsHeld(order, accountId, () => createRefund(app.db, legacy.tenant, refundInput(order)), async () => undefined);
      expect(result.detail.refund.effectiveStatus).toBe('RECORDED');
      expect(await accountCount(accountId, 'Etsy Refunds')).toBe(1);
      expect(await accountCount(accountId, 'Etsy Refunds Payable')).toBe(1);
      expect(await lazyAudits(accountId, 'etsy_refunds_backfill')).toBe(1);
      expect(await lazyAudits(accountId, 'etsy_refunds_payable_backfill')).toBe(1);
    });

    it('reverseRefund holds the refund row, waits for the order lock, and has written nothing (refund row, then order, then first write)', async () => {
      const order = await makeOrder(app, user);
      const created = await makeRefund(app, user, order);
      const refundId = created.detail.refund.id;
      const result = await whileOrderIsHeld(order, user.tenant.accountId, () => reverseRefund(app.db, user.tenant, refundId, { reason: 'Lock order' }), async () => {
        expect(await rowIsLocked(raw, 'refunds', refundId), 'the refund row is locked first').toBe(true);
      });
      expect(result.alreadyReversed).toBe(false);
      expect(await journalOfRefund(raw, user.tenant.accountId, refundId)).toHaveLength(2);
    });

    it('changeOrderStatus (CANCELLED) waits for the order row before reading refunds or writing', async () => {
      const order = await makeOrder(app, user);
      const result = await whileOrderIsHeld(order, user.tenant.accountId, () => cancelFor(order), async () => undefined);
      expect(result.order.status).toBe('CANCELLED');
    });

    it('REFUND FIRST: a refund committed before the cancellation makes the cancellation fail with 409 (deterministic)', async () => {
      const order = await makeOrder(app, user, { netPayableAmount: '100.00' });
      const holder = openHolder();
      try {
        await holder`BEGIN`;
        const first = await createRefundInTransaction(drizzle(holder, { schema }), user.tenant, refundInput(order));
        expect(first.detail.refund.effectiveStatus).toBe('RECORDED');
        const cancelling = cancelFor(order).then(() => null, (error: unknown) => error);
        await waitForLockWait(raw, holder);
        await holder`COMMIT`;
        expect(await cancelling).toMatchObject({ code: 'ORDER_HAS_REFUNDS' });
      } finally {
        await holder.end();
      }
      expect((await detail(order)).order.status).toBe('NEW');
      expect(await violations(user.tenant.accountId)).toHaveLength(0);
    });

    it('CANCEL FIRST: a cancellation committed before the refund makes the refund fail with 422 and a legacy tenant gets no account (deterministic)', async () => {
      const legacy = await onboardLegacyTenant(app, 'Cancel First Shop', 'refcancel-cancelfirst');
      const accountId = legacy.tenant.accountId;
      const order = await makeOrder(app, legacy);
      const holder = openHolder();
      try {
        await holder`BEGIN`;
        await holder`UPDATE orders SET status = 'CANCELLED' WHERE id = ${order.order.id}`;
        const refunding = makeRefund(app, legacy, order).then(() => null, (error: unknown) => error);
        await waitForLockWait(raw, holder);
        await holder`COMMIT`;
        expect(await refunding).toMatchObject({ kind: 'unprocessable', code: 'ORDER_CANCELLED' });
      } finally {
        await holder.end();
      }
      expect(await accountCount(accountId, 'Etsy Refunds')).toBe(0);
      expect(await accountCount(accountId, 'Etsy Refunds Payable')).toBe(0);
      expect(Number((await raw`SELECT count(*)::int AS n FROM refunds WHERE account_id = ${accountId}`)[0]?.n)).toBe(0);
    });

    it('REVERSE FIRST: a reversal committed before the cancellation lets the cancellation succeed (deterministic)', async () => {
      const order = await makeOrder(app, user, { netPayableAmount: '100.00' });
      const created = await makeRefund(app, user, order);
      const holder = openHolder();
      try {
        await holder`BEGIN`;
        await reverseRefundInTransaction(drizzle(holder, { schema }), user.tenant, created.detail.refund.id, { reason: 'Reverse first' });
        const cancelling = cancelFor(order);
        await waitForLockWait(raw, holder);
        await holder`COMMIT`;
        await expect(cancelling).resolves.toMatchObject({ order: { status: 'CANCELLED' } });
      } finally {
        await holder.end();
      }
      expect(await violations(user.tenant.accountId)).toHaveLength(0);
    });

    it('DUPLICATE FIRST: an identical refund waits for the first one and is then refused as a possible duplicate (deterministic)', async () => {
      const order = await makeOrder(app, user, { netPayableAmount: '100.00' });
      const holder = openHolder();
      try {
        await holder`BEGIN`;
        await createRefundInTransaction(drizzle(holder, { schema }), user.tenant, refundInput(order));
        const second = createRefund(app.db, user.tenant, refundInput(order)).then(() => null, (error: unknown) => error);
        await waitForLockWait(raw, holder);
        await holder`COMMIT`;
        expect(await second).toMatchObject({ kind: 'conflict', code: 'POSSIBLE_DUPLICATE_REFUND' });
      } finally {
        await holder.end();
      }
      expect((await detail(order)).profit.customerRefunds).toBe('10.00');
    });

    it('EXCEEDS ordering: the second refund sees the first one only after it commits, is refused without an acknowledgement and accepted with one', async () => {
      const order = await makeOrder(app, user, { netPayableAmount: '100.00' });
      const holder = openHolder();
      try {
        await holder`BEGIN`;
        await createRefundInTransaction(drizzle(holder, { schema }), user.tenant, refundInput(order, { refundAmount: '60.00', refundDate: '2026-11-22' }));
        const refused = createRefund(app.db, user.tenant, refundInput(order, { refundAmount: '60.00', refundDate: '2026-11-23' })).then(() => null, (error: unknown) => error);
        const acknowledged = createRefund(app.db, user.tenant, refundInput(order, { refundAmount: '60.00', refundDate: '2026-11-24', acknowledgeExceedsNetPayable: true }));
        // Two waiters are blocked by the holder; the first one found is proven (pg_locks) to have written nothing.
        const waiter = await waitForLockWait(raw, holder);
        expect(await tablesWrittenBy(raw, waiter), 'a waiting creation has written nothing yet').toEqual([]);
        await holder`COMMIT`;
        expect(await refused).toMatchObject({ kind: 'conflict', code: 'REFUND_EXCEEDS_NET_PAYABLE' });
        const result = await acknowledged;
        expect(result.exceedsNetPayable).toBe(true);
        const [audit] = await raw`SELECT after_data FROM audit_logs WHERE entity_type = 'refund' AND action = 'CREATE' AND entity_id = ${result.detail.refund.id}`;
        expect(audit?.after_data).toMatchObject({ unreversedRefundsBefore: '60.0000', cumulativeRefunds: '120.0000', exceedsNetPayable: true, acknowledgedExceedsNetPayable: true });
      } finally {
        await holder.end();
      }
      // One refund of 60.00 and the acknowledged 60.00; the unacknowledged one wrote nothing.
      expect((await detail(order)).profit).toMatchObject({ customerRefunds: '120.00', refundsExceedNetPayable: true });
      expect((await detail(order)).refunds).toHaveLength(2);
    });
  });

  describe('races never deadlock and never break the exclusion', () => {
    it('two refunds that together exceed the net payable, submitted in parallel without acknowledgements, record exactly one (10 rounds)', async () => {
      const before = await deadlockCount(raw);
      for (let round = 0; round < 10; round++) {
        const order = await makeOrder(app, user, { netPayableAmount: '100.00' });
        const results = await Promise.allSettled([
          createRefund(app.db, user.tenant, refundInput(order, { refundAmount: '60.00', refundDate: '2026-11-22' })),
          createRefund(app.db, user.tenant, refundInput(order, { refundAmount: '50.00', refundDate: '2026-11-23' })),
        ]);
        expect(results.filter((result) => result.status === 'fulfilled'), `round ${round}`).toHaveLength(1);
        const [failed] = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
        expect(failed?.reason, `round ${round}`).toMatchObject({ code: 'REFUND_EXCEEDS_NET_PAYABLE' });
        expect((await detail(order)).refunds, `round ${round}`).toHaveLength(1);
      }
      expect(await deadlockCount(raw) - before).toBe(0);
    });

    it('refund, cancellation and an expense racing on one order: exactly one of refund and cancel wins, expenses always succeed (40 rounds, deadlock counter unchanged)', async () => {
      const before = await deadlockCount(raw);
      const outcomes = { refundWon: 0, cancelWon: 0 };
      for (let round = 0; round < 40; round++) {
        const order = await makeOrder(app, user, { netPayableAmount: '100.00' });
        const [refundResult, cancelResult, expenseResult] = await Promise.allSettled([
          createRefund(app.db, user.tenant, refundInput(order)),
          cancelFor(order),
          createExpense(app.db, user.tenant, expenseInput(order)),
        ]);
        expect(expenseResult.status, `round ${round}: expense`).toBe('fulfilled');
        expect([refundResult.status, cancelResult.status].filter((status) => status === 'fulfilled'), `round ${round}: exactly one of refund and cancel`).toHaveLength(1);
        if (refundResult.status === 'fulfilled') {
          outcomes.refundWon++;
          expect(cancelResult, `round ${round}`).toMatchObject({ status: 'rejected', reason: { code: 'ORDER_HAS_REFUNDS' } });
          expect((await detail(order)).order.status, `round ${round}`).toBe('NEW');
        } else {
          outcomes.cancelWon++;
          expect(refundResult, `round ${round}`).toMatchObject({ status: 'rejected', reason: { code: 'ORDER_CANCELLED' } });
          expect((await detail(order)).order.status, `round ${round}`).toBe('CANCELLED');
        }
      }
      expect(await violations(user.tenant.accountId)).toHaveLength(0);
      expect(await deadlockCount(raw) - before).toBe(0);
      expect(outcomes.refundWon + outcomes.cancelWon).toBe(40);
    });

    it('reverse, cancel and a new refund racing: never a cancelled order with an unreversed refund (20 rounds, deadlock counter unchanged)', async () => {
      const before = await deadlockCount(raw);
      for (let round = 0; round < 20; round++) {
        const order = await makeOrder(app, user, { netPayableAmount: '100.00' });
        const first = await makeRefund(app, user, order, { refundAmount: '10.00', refundDate: '2026-11-22' });
        const [reverseResult, cancelResult, refundResult] = await Promise.allSettled([
          reverseRefund(app.db, user.tenant, first.detail.refund.id, { reason: `race ${round}` }),
          cancelFor(order),
          createRefund(app.db, user.tenant, refundInput(order, { refundAmount: '20.00', refundDate: '2026-11-23' })),
        ]);
        expect(reverseResult.status, `round ${round}: reverse`).toBe('fulfilled');
        if (cancelResult.status === 'fulfilled') {
          // The cancellation committed, so the new refund can only have been refused afterwards.
          expect(refundResult, `round ${round}`).toMatchObject({ status: 'rejected', reason: { code: 'ORDER_CANCELLED' } });
        } else {
          expect(cancelResult.reason, `round ${round}`).toMatchObject({ code: 'ORDER_HAS_REFUNDS' });
        }
        if (refundResult.status === 'rejected') expect(refundResult.reason, `round ${round}`).toMatchObject({ code: 'ORDER_CANCELLED' });
        expect(await violations(user.tenant.accountId), `round ${round}`).toHaveLength(0);
      }
      expect(await deadlockCount(raw) - before).toBe(0);
    });

    it('the FIRST refund of 15 legacy tenants racing a cancellation and an expense never deadlocks, and the lazy accounts are created once or not at all (deadlock counter unchanged)', async () => {
      const before = await deadlockCount(raw);
      const tenants = [] as Array<{ tenant: OnboardedUser; order: OrderDetail }>;
      for (let round = 0; round < 15; round++) {
        const tenant = await onboardLegacyTenant(app, `Legacy Race Shop ${round}`, `refcancel-race-${round}`);
        tenants.push({ tenant, order: await makeOrder(app, tenant, { netPayableAmount: '100.00' }) });
      }
      // All 15 tenants race at the same time, each with its own three-way race.
      const rounds = await Promise.all(tenants.map(async ({ tenant, order }) => ({
        tenant, order,
        results: await Promise.allSettled([
          createRefund(app.db, tenant.tenant, refundInput(order)),
          cancelFor(order, tenant),
          createExpense(app.db, tenant.tenant, expenseInput(order)),
        ]),
      })));
      for (const [index, { tenant, order, results }] of rounds.entries()) {
        const [refundResult, cancelResult, expenseResult] = results;
        const accountId = tenant.tenant.accountId;
        expect(expenseResult?.status, `tenant ${index}: expense`).toBe('fulfilled');
        expect([refundResult?.status, cancelResult?.status].filter((status) => status === 'fulfilled'), `tenant ${index}: exactly one of refund and cancel`).toHaveLength(1);
        const refundWon = refundResult?.status === 'fulfilled';
        expect(await accountCount(accountId, 'Etsy Refunds'), `tenant ${index}: Etsy Refunds`).toBe(refundWon ? 1 : 0);
        expect(await accountCount(accountId, 'Etsy Refunds Payable'), `tenant ${index}: Etsy Refunds Payable`).toBe(refundWon ? 1 : 0);
        expect(await lazyAudits(accountId, 'etsy_refunds_backfill'), `tenant ${index}: audited once`).toBe(refundWon ? 1 : 0);
        expect((await detail(order, tenant)).order.status, `tenant ${index}`).toBe(refundWon ? 'NEW' : 'CANCELLED');
        expect(await violations(accountId), `tenant ${index}`).toHaveLength(0);
      }
      expect(await deadlockCount(raw) - before).toBe(0);
    });

    const accountCount = (tenantId: string, name: string) => raw`SELECT count(*)::int AS n FROM financial_accounts WHERE account_id = ${tenantId} AND name = ${name}`.then((rows) => Number(rows[0]?.n));
    const lazyAudits = (tenantId: string, reason: string) => raw`SELECT count(*)::int AS n FROM audit_logs WHERE account_id = ${tenantId} AND entity_type = 'financial_account' AND after_data->>'reason' = ${reason}`.then((rows) => Number(rows[0]?.n));
  });
});
