import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseDbMoney } from '@/lib/money';
import { DomainError } from '@/server/domain/errors';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as schema from '@/db/schema';
import type postgres from 'postgres';
import type { AppContainer } from '@/server/container';
import { createExpense } from '@/server/expenses/service';
import { changeOrderStatus, getOrderDetail, type OrderDetail } from '@/server/orders/service';
import { confirmPurchase, reversePurchase, reversePurchaseInTransaction, type PurchaseDetail } from '@/server/purchases/service';
import { createRefund } from '@/server/refunds/service';
import {
  createSupplierRefund, createSupplierRefundInTransaction, reverseSupplierRefund, reverseSupplierRefundInTransaction,
} from '@/server/supplier-refunds/service';
import { hasTestDatabase } from '../support/database';
import { createTestApp, registerAndOnboard, type OnboardedUser } from '../support/app';
import { deadlockCount, openHolder, rowIsLocked, tablesWrittenBy, tenantLockIsFree, waitForLockWait } from '../support/locks';
import { makeDraftPurchase, makeOrder, makeSupplier, openRaw } from '../support/phase2';
import { makeConfirmedPurchase, makeSupplierRefund, SUPPLIER_REFUND_DATE } from '../support/supplier-refunds';

// ARCHITECTURE.md A42. Lock order: supplier refund row (reverse only) → purchase row → order row → first write.
// The first write includes the lazy receivable and its audit row. "Nothing written yet" is proved with pg_locks.

describe.skipIf(!hasTestDatabase)('supplier refund locks', () => {
  let app: AppContainer;
  let raw: postgres.Sql;
  let user: OnboardedUser;

  beforeAll(async () => {
    app = createTestApp();
    raw = openRaw();
    user = await registerAndOnboard(app, 'Supplier Refund Locks', 'srefunds-locks');
    await makeSupplierRefund(app, user, (await makeConfirmedPurchase(app, user)).purchase.purchase.id, { refundAmount: '1.00' });
  });
  afterAll(async () => {
    await raw?.end();
    await app?.close();
  });

  const input = (purchaseId: string, overrides: Partial<Parameters<typeof createSupplierRefund>[2]> = {}) => ({
    purchaseId, refundAmount: '4.00', refundDate: SUPPLIER_REFUND_DATE, ...overrides,
  });
  const accountCount = (tenantId: string) => raw`SELECT count(*)::int AS n FROM financial_accounts WHERE account_id = ${tenantId} AND name = 'Supplier Refunds Receivable'`.then((rows) => Number(rows[0]?.n));

  async function whilePurchaseIsHeld<T>(purchaseId: string, tenantId: string, operation: () => Promise<T>, check: () => Promise<void>): Promise<T> {
    const holder = openHolder();
    try {
      await holder`BEGIN`;
      await holder`SELECT id FROM supplier_purchases WHERE id = ${purchaseId} FOR UPDATE`;
      const pending = operation();
      const waiter = await waitForLockWait(raw, holder);
      expect(await tenantLockIsFree(raw, tenantId), 'the waiting operation must not hold the tenant lock').toBe(true);
      expect(await tablesWrittenBy(raw, waiter), 'nothing is written before the purchase lock is released').toEqual([]);
      await check();
      await holder`ROLLBACK`;
      return await pending;
    } finally {
      await holder.end();
    }
  }

  async function whileOrderIsHeld<T>(order: OrderDetail, tenantId: string, operation: () => Promise<T>, check: () => Promise<void>): Promise<T> {
    const holder = openHolder();
    try {
      await holder`BEGIN`;
      await holder`SELECT id FROM orders WHERE id = ${order.order.id} FOR UPDATE`;
      const pending = operation();
      const waiter = await waitForLockWait(raw, holder);
      expect(await tenantLockIsFree(raw, tenantId), 'the waiting operation must not hold the tenant lock').toBe(true);
      expect(await tablesWrittenBy(raw, waiter), 'nothing is written before the order lock is released').toEqual([]);
      await check();
      await holder`ROLLBACK`;
      return await pending;
    } finally {
      await holder.end();
    }
  }

  describe('the purchase and the order are locked before the first write', () => {
    it('create (established tenant) waits for the purchase and has written nothing', async () => {
      const { purchase } = await makeConfirmedPurchase(app, user);
      const result = await whilePurchaseIsHeld(purchase.purchase.id, user.tenant.accountId, () => createSupplierRefund(app.db, user.tenant, input(purchase.purchase.id, { refundDate: '2026-11-24' })), async () => undefined);
      expect(result.detail.supplierRefund.effectiveStatus).toBe('RECORDED');
    });

    it('create (fresh tenant) waits for the purchase with no write, then creates the receivable once', async () => {
      const fresh = await registerAndOnboard(app, 'Fresh Purchase Lock', 'srefunds-lock-fresh-p');
      const { purchase } = await makeConfirmedPurchase(app, fresh);
      expect(await accountCount(fresh.tenant.accountId)).toBe(0);
      const result = await whilePurchaseIsHeld(purchase.purchase.id, fresh.tenant.accountId, () => createSupplierRefund(app.db, fresh.tenant, input(purchase.purchase.id)), async () => undefined);
      expect(result.detail.supplierRefund.effectiveStatus).toBe('RECORDED');
      expect(await accountCount(fresh.tenant.accountId)).toBe(1);
    });

    it('create (established tenant) waits for the order while already holding the purchase, and has written nothing', async () => {
      const { order, purchase } = await makeConfirmedPurchase(app, user);
      const result = await whileOrderIsHeld(order, user.tenant.accountId, () => createSupplierRefund(app.db, user.tenant, input(purchase.purchase.id, { refundDate: '2026-11-25' })), async () => {
        expect(await rowIsLocked(raw, 'supplier_purchases', purchase.purchase.id), 'the purchase row is locked before the order').toBe(true);
      });
      expect(result.detail.supplierRefund.effectiveStatus).toBe('RECORDED');
    });

    it('create (fresh tenant) waits for the order while holding the purchase, then creates the receivable once', async () => {
      const fresh = await registerAndOnboard(app, 'Fresh Order Lock', 'srefunds-lock-fresh-o');
      const { order, purchase } = await makeConfirmedPurchase(app, fresh);
      expect(await accountCount(fresh.tenant.accountId)).toBe(0);
      const result = await whileOrderIsHeld(order, fresh.tenant.accountId, () => createSupplierRefund(app.db, fresh.tenant, input(purchase.purchase.id)), async () => {
        expect(await rowIsLocked(raw, 'supplier_purchases', purchase.purchase.id)).toBe(true);
      });
      expect(result.detail.supplierRefund.effectiveStatus).toBe('RECORDED');
      expect(await accountCount(fresh.tenant.accountId)).toBe(1);
    });

    it('reverse waits for the purchase while holding the refund row, and has written nothing', async () => {
      const { purchase } = await makeConfirmedPurchase(app, user);
      const created = await makeSupplierRefund(app, user, purchase.purchase.id, { refundAmount: '2.00', refundDate: '2026-11-26' });
      const result = await whilePurchaseIsHeld(purchase.purchase.id, user.tenant.accountId, () => reverseSupplierRefund(app.db, user.tenant, created.detail.supplierRefund.id, { reason: 'Lock order' }), async () => {
        expect(await rowIsLocked(raw, 'supplier_refunds', created.detail.supplierRefund.id), 'the refund row is locked first').toBe(true);
      });
      expect(result.alreadyReversed).toBe(false);
    });

    it('reverse waits for the order while holding the refund and the purchase', async () => {
      const { order, purchase } = await makeConfirmedPurchase(app, user);
      const created = await makeSupplierRefund(app, user, purchase.purchase.id, { refundAmount: '2.00', refundDate: '2026-11-27' });
      const result = await whileOrderIsHeld(order, user.tenant.accountId, () => reverseSupplierRefund(app.db, user.tenant, created.detail.supplierRefund.id, { reason: 'Lock order' }), async () => {
        expect(await rowIsLocked(raw, 'supplier_refunds', created.detail.supplierRefund.id)).toBe(true);
        expect(await rowIsLocked(raw, 'supplier_purchases', purchase.purchase.id)).toBe(true);
      });
      expect(result.alreadyReversed).toBe(false);
    });

    it('reversePurchase waits for the purchase and has written nothing', async () => {
      const { purchase } = await makeConfirmedPurchase(app, user);
      const result = await whilePurchaseIsHeld(purchase.purchase.id, user.tenant.accountId, () => reversePurchase(app.db, user.tenant, purchase.purchase.id, { reason: 'Lock order' }), async () => undefined);
      expect(result.alreadyReversed).toBe(false);
      expect(result.detail.purchase.effectiveStatus).toBe('REVERSED');
    });
  });

  describe('deterministic orderings', () => {
    it('REFUND FIRST: reversePurchase gets 409 and writes nothing', async () => {
      const { purchase } = await makeConfirmedPurchase(app, user);
      const holder = openHolder();
      try {
        await holder`BEGIN`;
        await createSupplierRefundInTransaction(drizzle(holder, { schema }), user.tenant, input(purchase.purchase.id, { refundAmount: '3.00' }));
        const reversing = reversePurchase(app.db, user.tenant, purchase.purchase.id, { reason: 'After the refund' }).then(() => null, (error: unknown) => error);
        await waitForLockWait(raw, holder);
        await holder`COMMIT`;
        expect(await reversing).toMatchObject({ code: 'PURCHASE_HAS_SUPPLIER_REFUNDS' });
      } finally {
        await holder.end();
      }
    });

    it('REVERSE PURCHASE FIRST: the refund gets 422 PURCHASE_REVERSED and a fresh tenant gets no receivable', async () => {
      const fresh = await registerAndOnboard(app, 'Reverse First Shop', 'srefunds-revfirst');
      const { purchase } = await makeConfirmedPurchase(app, fresh);
      const holder = openHolder();
      try {
        await holder`BEGIN`;
        await reversePurchaseInTransaction(drizzle(holder, { schema }), fresh.tenant, purchase.purchase.id, { reason: 'Purchase goes first' });
        const refunding = createSupplierRefund(app.db, fresh.tenant, input(purchase.purchase.id)).then(() => null, (error: unknown) => error);
        await waitForLockWait(raw, holder);
        await holder`COMMIT`;
        expect(await refunding).toMatchObject({ kind: 'unprocessable', code: 'PURCHASE_REVERSED' });
      } finally {
        await holder.end();
      }
      expect(await accountCount(fresh.tenant.accountId)).toBe(0);
      expect(Number((await raw`SELECT count(*)::int AS n FROM supplier_refunds WHERE account_id = ${fresh.tenant.accountId}`)[0]?.n)).toBe(0);
    });

    it('REVERSE REFUND FIRST: reversePurchase then succeeds', async () => {
      const { purchase } = await makeConfirmedPurchase(app, user);
      const created = await makeSupplierRefund(app, user, purchase.purchase.id, { refundAmount: '2.00', refundDate: '2026-11-28' });
      const holder = openHolder();
      try {
        await holder`BEGIN`;
        await reverseSupplierRefundInTransaction(drizzle(holder, { schema }), user.tenant, created.detail.supplierRefund.id, { reason: 'Refund reversal first' });
        const reversing = reversePurchase(app.db, user.tenant, purchase.purchase.id, { reason: 'After the reversal' });
        await waitForLockWait(raw, holder);
        await holder`COMMIT`;
        await expect(reversing).resolves.toMatchObject({ alreadyReversed: false, detail: { purchase: { effectiveStatus: 'REVERSED' } } });
      } finally {
        await holder.end();
      }
    });

    it('CAP FIRST: a waiting 60% is refused and a 40% is accepted', async () => {
      const { order, purchase } = await makeConfirmedPurchase(app, user);
      const holder = openHolder();
      try {
        await holder`BEGIN`;
        await createSupplierRefundInTransaction(drizzle(holder, { schema }), user.tenant, input(purchase.purchase.id, { refundAmount: '15.15', refundDate: '2026-11-23' }));
        const refused = createSupplierRefund(app.db, user.tenant, input(purchase.purchase.id, { refundAmount: '15.15', refundDate: '2026-11-24' })).then(() => null, (error: unknown) => error);
        await waitForLockWait(raw, holder);
        await holder`COMMIT`;
        expect(await refused).toMatchObject({ code: 'SUPPLIER_REFUNDS_EXCEED_PURCHASE' });
      } finally {
        await holder.end();
      }
      const accepted = await createSupplierRefund(app.db, user.tenant, input(purchase.purchase.id, { refundAmount: '10.10', refundDate: '2026-11-25' }));
      expect(accepted.detail.supplierRefund.refundAmount).toBe('10.10');
      expect((await getOrderDetail(app.db, user.tenant, order.order.id)).profit.supplierRefunds).toBe('25.25');
    });

    it('DUPLICATE FIRST: the waiter is refused with 409', async () => {
      const { purchase } = await makeConfirmedPurchase(app, user);
      const holder = openHolder();
      try {
        await holder`BEGIN`;
        await createSupplierRefundInTransaction(drizzle(holder, { schema }), user.tenant, input(purchase.purchase.id, { refundAmount: '4.00', refundDate: '2026-11-23' }));
        const second = createSupplierRefund(app.db, user.tenant, input(purchase.purchase.id, { refundAmount: '4.00', refundDate: '2026-11-23' })).then(() => null, (error: unknown) => error);
        await waitForLockWait(raw, holder);
        await holder`COMMIT`;
        expect(await second).toMatchObject({ kind: 'conflict', code: 'POSSIBLE_DUPLICATE_SUPPLIER_REFUND' });
      } finally {
        await holder.end();
      }
    });

    it('reference committed while waiting answers 409 from the pre-check', async () => {
      const { purchase } = await makeConfirmedPurchase(app, user);
      const holder = openHolder();
      try {
        await holder`BEGIN`;
        await holder`INSERT INTO supplier_refunds(account_id, supplier_purchase_id, refund_date, refund_amount, currency, external_reference)
          VALUES (${user.tenant.accountId}, ${purchase.purchase.id}, now(), 1, 'USD', 'HELD-REF')`;
        const request = createSupplierRefund(app.db, user.tenant, input(purchase.purchase.id, { refundAmount: '2.00', refundDate: '2026-11-24', externalReference: 'HELD-REF' })).then(() => null, (error: unknown) => error);
        await waitForLockWait(raw, holder);
        await holder`COMMIT`;
        expect(await request).toMatchObject({ kind: 'conflict', code: 'DUPLICATE_SUPPLIER_REFUND_REFERENCE' });
      } finally {
        await holder.end();
      }
      expect(Number((await raw`SELECT count(*)::int AS n FROM supplier_refunds WHERE account_id = ${user.tenant.accountId} AND external_reference = 'HELD-REF'`)[0]?.n)).toBe(1);
    });

    it('cancellation and a supplier refund both succeed, in either order', async () => {
      const refundFirst = await makeConfirmedPurchase(app, user);
      const holder = openHolder();
      try {
        await holder`BEGIN`;
        await createSupplierRefundInTransaction(drizzle(holder, { schema }), user.tenant, input(refundFirst.purchase.purchase.id, { refundAmount: '1.00', refundDate: '2026-11-29' }));
        const cancelling = changeOrderStatus(app.db, user.tenant, refundFirst.order.order.id, { status: 'CANCELLED' });
        await waitForLockWait(raw, holder);
        await holder`COMMIT`;
        await expect(cancelling).resolves.toMatchObject({ order: { status: 'CANCELLED' } });
      } finally {
        await holder.end();
      }
      expect((await getOrderDetail(app.db, user.tenant, refundFirst.order.order.id)).profit.supplierRefunds).toBe('1.00');

      const cancelFirst = await makeConfirmedPurchase(app, user);
      const other = openHolder();
      try {
        await other`BEGIN`;
        await other`UPDATE orders SET status = 'CANCELLED' WHERE id = ${cancelFirst.order.order.id}`;
        const refunding = createSupplierRefund(app.db, user.tenant, input(cancelFirst.purchase.purchase.id, { refundAmount: '1.50', refundDate: '2026-11-29' }));
        await waitForLockWait(raw, other);
        await other`COMMIT`;
        await expect(refunding).resolves.toMatchObject({ detail: { supplierRefund: { effectiveStatus: 'RECORDED' } } });
      } finally {
        await other.end();
      }
      expect((await getOrderDetail(app.db, user.tenant, cancelFirst.order.order.id)).order.status).toBe('CANCELLED');
    });
  });

  describe('races never deadlock', () => {
    it('20 identical refunds produce one 201', async () => {
      const before = await deadlockCount(raw);
      const { purchase } = await makeConfirmedPurchase(app, user);
      const results = await Promise.allSettled(Array.from({ length: 20 }, () => createSupplierRefund(app.db, user.tenant, input(purchase.purchase.id, { refundAmount: '0.50', refundDate: '2026-11-23' }))));
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      for (const result of results) {
        if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: 'POSSIBLE_DUPLICATE_SUPPLIER_REFUND' });
      }
      expect(Number((await raw`SELECT count(*)::int AS n FROM supplier_refunds WHERE supplier_purchase_id = ${purchase.purchase.id} AND refund_amount = 0.50`)[0]?.n)).toBe(1);
      expect(await deadlockCount(raw) - before).toBe(0);
    });

    it('parallel refunds above the total stay at or under the total', async () => {
      const before = await deadlockCount(raw);
      const { purchase } = await makeConfirmedPurchase(app, user);
      const results = await Promise.allSettled(['2026-11-23', '2026-11-24', '2026-11-25'].map((refundDate) =>
        createSupplierRefund(app.db, user.tenant, input(purchase.purchase.id, { refundAmount: '20.00', refundDate }))));
      const won = results.filter((result) => result.status === 'fulfilled');
      expect(won).toHaveLength(1);
      for (const result of results) {
        if (result.status === 'rejected') {
          expect(result.reason).toBeInstanceOf(DomainError);
          expect(result.reason).toMatchObject({ code: 'SUPPLIER_REFUNDS_EXCEED_PURCHASE' });
        }
      }
      const [sum] = await raw`SELECT coalesce(sum(refund_amount), 0)::text AS total FROM supplier_refunds WHERE supplier_purchase_id = ${purchase.purchase.id}`;
      expect(parseDbMoney(String(sum?.total)) <= parseDbMoney('25.25')).toBe(true);
      expect(await deadlockCount(raw) - before).toBe(0);
    });

    it('refund, reverse-refund, reversePurchase, cancel, customer refund and expense on one order never deadlock (40 rounds)', async () => {
      const before = await deadlockCount(raw);
      for (let round = 0; round < 40; round++) {
        const { order, purchase } = await makeConfirmedPurchase(app, user);
        const existing = await makeSupplierRefund(app, user, purchase.purchase.id, { refundAmount: '1.00', refundDate: '2026-11-23' });
        const results = await Promise.allSettled([
          createSupplierRefund(app.db, user.tenant, input(purchase.purchase.id, { refundAmount: '2.00', refundDate: '2026-11-24' })),
          reverseSupplierRefund(app.db, user.tenant, existing.detail.supplierRefund.id, { reason: `race ${round}` }),
          reversePurchase(app.db, user.tenant, purchase.purchase.id, { reason: `race ${round}` }),
          changeOrderStatus(app.db, user.tenant, order.order.id, { status: 'CANCELLED' }),
          createRefund(app.db, user.tenant, { orderId: order.order.id, refundType: 'PARTIAL', refundAmount: '1.00', refundDate: '2026-11-24' }),
          createExpense(app.db, user.tenant, { expenseType: 'DIRECT', orderId: order.order.id, categoryType: 'SHIPPING', amount: '1.00', expenseDate: '2026-11-24' }),
        ]);
        const legal = new Set(['PURCHASE_HAS_SUPPLIER_REFUNDS', 'PURCHASE_REVERSED', 'ORDER_HAS_REFUNDS', 'ORDER_CANCELLED', 'SUPPLIER_REFUNDS_EXCEED_PURCHASE', 'POSSIBLE_DUPLICATE_SUPPLIER_REFUND']);
        for (const result of results) {
          if (result.status === 'rejected') {
            expect(result.reason, `round ${round}`).toBeInstanceOf(DomainError);
            expect(legal.has((result.reason as DomainError).code), `round ${round}: ${(result.reason as DomainError).code}`).toBe(true);
          }
        }
      }
      const violations = await raw`
        SELECT sp.id FROM supplier_purchases sp
        WHERE sp.account_id = ${user.tenant.accountId}
          AND EXISTS (
            SELECT 1 FROM journal_entries initial_entry
            JOIN journal_entries reversal ON reversal.account_id = initial_entry.account_id
              AND reversal.reversal_of_entry_id = initial_entry.id AND reversal.status = 'FINALIZED'
            WHERE initial_entry.account_id = sp.account_id AND initial_entry.source_type = 'supplier_purchase'
              AND initial_entry.source_id = sp.id AND initial_entry.source_event = 'INITIAL')
          AND EXISTS (
            SELECT 1 FROM supplier_refunds sr
            WHERE sr.account_id = sp.account_id AND sr.supplier_purchase_id = sp.id
              AND EXISTS (SELECT 1 FROM journal_entries posted WHERE posted.account_id = sr.account_id AND posted.source_type = 'supplier_refund'
                AND posted.source_id = sr.id AND posted.source_event = 'INITIAL' AND posted.status = 'FINALIZED')
              AND NOT EXISTS (
                SELECT 1 FROM journal_entries initial_entry
                JOIN journal_entries reversal ON reversal.account_id = initial_entry.account_id
                  AND reversal.reversal_of_entry_id = initial_entry.id AND reversal.status = 'FINALIZED'
                WHERE initial_entry.account_id = sr.account_id AND initial_entry.source_type = 'supplier_refund'
                  AND initial_entry.source_id = sr.id AND initial_entry.source_event = 'INITIAL'))`;
      expect(violations).toHaveLength(0);
      expect(await deadlockCount(raw) - before).toBe(0);
    });

    it('the first refund of 15 fresh tenants racing a cancellation never deadlocks, and the receivable is created once', async () => {
      const before = await deadlockCount(raw);
      const tenants: Array<{ tenant: OnboardedUser; order: OrderDetail; purchase: PurchaseDetail }> = [];
      for (let round = 0; round < 15; round++) {
        const tenant = await registerAndOnboard(app, `Fresh Race ${round}`, `srefunds-race-${round}`);
        const order = await makeOrder(app, tenant);
        const supplier = await makeSupplier(app, tenant);
        const draft = await makeDraftPurchase(app, tenant, supplier.id, order);
        const confirmed = await confirmPurchase(app.db, tenant.tenant, draft.purchase.id);
        tenants.push({ tenant, order, purchase: confirmed.detail });
      }
      const rounds = await Promise.all(tenants.map(async ({ tenant, order, purchase }) => ({
        tenant, order,
        results: await Promise.allSettled([
          createSupplierRefund(app.db, tenant.tenant, input(purchase.purchase.id)),
          changeOrderStatus(app.db, tenant.tenant, order.order.id, { status: 'CANCELLED' }),
        ]),
      })));
      for (const [index, { tenant, order, results }] of rounds.entries()) {
        const [refundResult, cancelResult] = results;
        expect(refundResult?.status, `tenant ${index}: refund`).toBe('fulfilled');
        expect(cancelResult?.status, `tenant ${index}: cancel`).toBe('fulfilled');
        expect(await accountCount(tenant.tenant.accountId), `tenant ${index}`).toBe(1);
        expect((await getOrderDetail(app.db, tenant.tenant, order.order.id)).order.status, `tenant ${index}`).toBe('CANCELLED');
      }
      expect(await deadlockCount(raw) - before).toBe(0);
    });
  });
});
