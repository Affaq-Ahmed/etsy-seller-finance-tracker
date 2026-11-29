import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as schema from '@/db/schema';
import { parseDbMoney } from '@/lib/money';
import { mapSupplierRefundConflict } from '@/server/supplier-refunds/service';
import type { AppContainer } from '@/server/container';
import { NO_STORE } from '@/server/http/responses';
import { changeOrderStatus, getOrderDetail, listOrders } from '@/server/orders/service';
import { cancelDraftPurchase, confirmPurchase, createPurchase, getPurchaseDetail, reversePurchase } from '@/server/purchases/service';
import { createRefund } from '@/server/refunds/service';
import { createSupplierRefund, createSupplierRefundInTransaction, reverseSupplierRefund } from '@/server/supplier-refunds/service';
import { getPostgresErrorCode, PG_UNIQUE_VIOLATION } from '@/server/db/errors';
import { hasTestDatabase } from '../support/database';
import { apiRequest, apiRoutes, callRoute, createTestApp, registerAndOnboard, type OnboardedUser } from '../support/app';
import { confirmExpense } from '@/server/expenses/service';
import { linesOfEntry, makeDirectExpense, netBalance } from '../support/expenses';
import { auditCount, makeDraftPurchase, makeSupplier, openRaw, PURCHASE_DATE } from '../support/phase2';
import { testDatabaseUrl } from '../support/database';
import {
  journalOfSupplierRefund, makeConfirmedPurchase, makeSupplierRefund, makeTwoOrderPurchase, SUPPLIER_REFUND_DATE, tenantRowCounts,
} from '../support/supplier-refunds';

const MISSING = '00000000-0000-4000-8000-0000000000aa';

describe.skipIf(!hasTestDatabase)('supplier refunds', () => {
  let app: AppContainer;
  let raw: postgres.Sql;
  let routes: ReturnType<typeof apiRoutes>;
  let user: OnboardedUser;

  beforeAll(async () => {
    app = createTestApp();
    raw = openRaw();
    routes = apiRoutes(app);
    user = await registerAndOnboard(app, 'Supplier Refunds Shop', 'srefunds');
  });
  afterAll(async () => {
    await raw?.end();
    await app?.close();
  });

  const tenantId = () => user.tenant.accountId;
  const createViaApi = (body: unknown, who: OnboardedUser = user) =>
    routes.supplierRefunds.create(apiRequest(app, '/api/v1/supplier-refunds', { method: 'POST', cookie: who.cookie, body }));
  const errorOf = async (response: Response) => { const json = await response.json(); return [response.status, json.error.code, json.error.fields] as const; };
  const body = (purchaseId: string, overrides: Record<string, unknown> = {}) => ({ purchaseId, refundAmount: '10.00', refundDate: SUPPLIER_REFUND_DATE, ...overrides });

  async function expectRefusal(request: () => Promise<Response>, status: number, code: string, fields?: string[]) {
    const before = await tenantRowCounts(raw, tenantId());
    const response = await request();
    expect(await errorOf(response)).toEqual([status, code, fields]);
    expect(await tenantRowCounts(raw, tenantId())).toEqual(before);
  }

  describe('recording posts exactly once', () => {
    it('creates a refund through the API with exact lines, key, date, description and an audit payload that omits notes and the reference', async () => {
      const { order, purchase } = await makeConfirmedPurchase(app, user);
      const journals = Number((await raw`SELECT count(*)::int AS n FROM journal_entries WHERE account_id = ${tenantId()}`)[0]?.n);
      const response = await createViaApi(body(purchase.purchase.id, { refundAmount: '10.10', externalReference: 'SUP-REF-1', notes: 'Parcel came back' }));
      expect(response.status).toBe(201);
      expect(response.headers.get('cache-control')).toBe(NO_STORE);
      const json = await response.json();
      expect(json).toMatchObject({ canReverse: true });
      expect(json.supplierRefund).toMatchObject({
        purchaseId: purchase.purchase.id, supplierName: purchase.purchase.supplierName, orderId: order.order.id, etsyOrderId: order.order.etsyOrderId,
        refundAmount: '10.10', currency: 'USD', refundDate: SUPPLIER_REFUND_DATE, externalReference: 'SUP-REF-1', notes: 'Parcel came back', effectiveStatus: 'RECORDED',
      });
      expect(JSON.stringify(json)).not.toContain(tenantId());

      const [row] = await raw`SELECT refund_amount::text AS amount, to_char(refund_date AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI') AS utc FROM supplier_refunds WHERE id = ${json.supplierRefund.id}`;
      expect(row).toMatchObject({ amount: '10.1000', utc: '2026-11-22T19:00' });

      const entries = await journalOfSupplierRefund(raw, tenantId(), json.supplierRefund.id);
      expect(entries).toHaveLength(1);
      expect(Number((await raw`SELECT count(*)::int AS n FROM journal_entries WHERE account_id = ${tenantId()}`)[0]?.n)).toBe(journals + 1);
      const [entry] = entries;
      expect(entry).toMatchObject({
        status: 'FINALIZED', source_type: 'supplier_refund', source_event: 'INITIAL', currency: 'USD',
        idempotency_key: `supplier_refund:${json.supplierRefund.id}:INITIAL`, description: 'Supplier refund recorded',
      });
      expect(new Date(entry?.transaction_date as string).toISOString()).toBe('2026-11-22T19:00:00.000Z');
      expect(await linesOfEntry(raw, entry?.id as string)).toEqual([
        { name: 'Supplier Refunds Receivable', account_role: 'UNCLASSIFIED', account_type: 'ASSET', debit: '10.1000', credit: '0.0000' },
        { name: 'Supplier Costs', account_role: 'SUPPLIER_COST', account_type: 'EXPENSE', debit: '0.0000', credit: '10.1000' },
      ]);

      const audits = await raw`SELECT before_data, after_data FROM audit_logs WHERE account_id = ${tenantId()} AND entity_type = 'supplier_refund' AND action = 'CREATE' AND entity_id = ${json.supplierRefund.id}`;
      expect(audits).toHaveLength(1);
      expect(audits[0]?.before_data).toBeNull();
      expect(audits[0]?.after_data).toEqual({
        purchaseId: purchase.purchase.id, orderId: order.order.id, refundAmount: '10.1000', currency: 'USD', refundDate: SUPPLIER_REFUND_DATE,
        journalEntryId: entry?.id, purchaseTotal: '25.2500', unreversedRefundsBefore: '0.0000', cumulativeRefunds: '10.1000',
        possibleDuplicateOf: null, acknowledgedPossibleDuplicate: false,
      });
      expect(JSON.stringify(audits)).not.toContain('Parcel');
      expect(JSON.stringify(audits)).not.toContain('SUP-REF-1');
      expect(JSON.stringify(entries)).not.toContain('Parcel');

      const detail = await getPurchaseDetail(app.db, user.tenant, purchase.purchase.id);
      expect(detail.purchase.status).toBe('CONFIRMED');
      expect(detail.purchase.effectiveStatus).toBe('PARTIALLY_REFUNDED');
      expect(detail).toMatchObject({
        refundableAmount: '15.15', canRecordSupplierRefund: true, supplierRefundBlockedReason: null, canReverse: false, reverseBlockedReason: 'HAS_SUPPLIER_REFUNDS',
      });
      expect(detail.purchase.supplierRefunded).toBe('10.10');
      expect(detail.supplierRefunds).toEqual([{
        supplierRefundId: json.supplierRefund.id, refundDate: SUPPLIER_REFUND_DATE, amount: '10.10', externalReference: 'SUP-REF-1', effectiveStatus: 'RECORDED',
      }]);
      const orderDetail = await getOrderDetail(app.db, user.tenant, order.order.id);
      expect(orderDetail.profit).toMatchObject({ confirmedSupplierCosts: '25.25', supplierRefunds: '10.10', directProfit: '84.85', includesSupplierRefunds: true });
      expect(orderDetail.purchases.map((item) => item.effectiveStatus)).toContain('PARTIALLY_REFUNDED');
    });

    it('creates the receivable once on a fresh tenant, and two parallel first refunds still leave one account', async () => {
      const fresh = await registerAndOnboard(app, 'Fresh Receivable Shop', 'srefunds-fresh');
      const accountId = fresh.tenant.accountId;
      const first = await makeConfirmedPurchase(app, fresh);
      const second = await makeConfirmedPurchase(app, fresh);
      expect(Number((await raw`SELECT count(*)::int AS n FROM financial_accounts WHERE account_id = ${accountId} AND name = 'Supplier Refunds Receivable'`)[0]?.n)).toBe(0);
      const [left, right] = await Promise.allSettled([
        makeSupplierRefund(app, fresh, first.purchase.purchase.id, { refundAmount: '1.00', refundDate: '2026-11-23' }),
        makeSupplierRefund(app, fresh, second.purchase.purchase.id, { refundAmount: '2.00', refundDate: '2026-11-24' }),
      ]);
      expect(left.status).toBe('fulfilled');
      expect(right.status).toBe('fulfilled');
      expect(Number((await raw`SELECT count(*)::int AS n FROM financial_accounts WHERE account_id = ${accountId} AND name = 'Supplier Refunds Receivable'`)[0]?.n)).toBe(1);
      expect(await auditCount(raw, accountId, 'financial_account', 'CREATE')).toBeGreaterThanOrEqual(1);
      const reasons = await raw`SELECT count(*)::int AS n FROM audit_logs WHERE account_id = ${accountId} AND entity_type = 'financial_account' AND after_data->>'reason' = 'supplier_refunds_receivable_backfill'`;
      expect(Number(reasons[0]?.n)).toBe(1);
    });

    it('debits only Supplier Refunds Receivable and credits only Supplier Costs', async () => {
      const fresh = await registerAndOnboard(app, 'Legs Shop', 'srefunds-legs');
      const { order, purchase } = await makeConfirmedPurchase(app, fresh);
      const expense = await makeDirectExpense(app, fresh, order, { amount: '4.25' });
      await confirmExpense(app.db, fresh.tenant, expense.expense.id);
      const created = await makeSupplierRefund(app, fresh, purchase.purchase.id, { refundAmount: '5.00' });
      const accountId = fresh.tenant.accountId;
      const [entry] = await journalOfSupplierRefund(raw, accountId, created.detail.supplierRefund.id);
      const touched = await raw`SELECT fa.name FROM journal_lines l JOIN financial_accounts fa ON fa.id = l.financial_account_id WHERE l.journal_entry_id = ${entry?.id} ORDER BY fa.name`;
      expect(touched.map((row) => row.name)).toEqual(['Supplier Costs', 'Supplier Refunds Receivable']);
      for (const role of ['PAYONEER', 'ETSY_RECEIVABLE', 'BANK', 'ETSY_PAYOUT_CLEARING']) {
        const lines = await raw`SELECT 1 FROM journal_lines l JOIN financial_accounts fa ON fa.id = l.financial_account_id WHERE l.journal_entry_id = ${entry?.id} AND fa.account_role = ${role}`;
        expect(lines, role).toHaveLength(0);
      }
      expect(await netBalance(raw, accountId, 'name', 'Supplier Refunds Receivable')).toBe(parseDbMoney('5.00'));
      // Supplier Costs was debited 25.25 by the purchase and credited 5.00 by the refund.
      expect(await netBalance(raw, accountId, 'name', 'Supplier Costs')).toBe(parseDbMoney('20.25'));
      expect(await netBalance(raw, accountId, 'name', 'Supplier Payable')).toBe(parseDbMoney('-25.25'));
    });
  });

  describe('every refusal writes nothing', () => {
    it('400 for an invalid or forged body', async () => {
      const { purchase } = await makeConfirmedPurchase(app, user);
      const before = await tenantRowCounts(raw, tenantId());
      for (const bad of [
        {}, body(purchase.purchase.id, { refundAmount: 10 }), body(purchase.purchase.id, { refundAmount: '1.005' }),
        body(purchase.purchase.id, { refundDate: '2026-02-30' }), body(purchase.purchase.id, { notes: 'mail jane@example.com' }),
        body(purchase.purchase.id, { purchaseId: 'not-a-uuid' }), body(purchase.purchase.id, { accountId: tenantId() }),
        body(purchase.purchase.id, { externalReference: 'has space' }), body(purchase.purchase.id, { acknowledgePossibleDuplicate: 'yes' }),
      ]) {
        expect((await createViaApi(bad)).status).toBe(400);
      }
      expect(await tenantRowCounts(raw, tenantId())).toEqual(before);
    });

    it('refuses a draft, a cancelled draft, a reversed purchase, a multi-order purchase, a zero amount and an unknown purchase', async () => {
      const { order, purchase } = await makeConfirmedPurchase(app, user);
      const draft = await createPurchase(app.db, user.tenant, {
        supplierId: purchase.purchase.supplierId, purchaseDate: PURCHASE_DATE,
        lines: order.items.map((item, index) => ({ orderItemId: item.id, quantity: 1, unitCost: index === 0 ? '4.00' : '1.00' })),
      });
      await expectRefusal(() => createViaApi(body(draft.purchase.id)), 422, 'PURCHASE_NOT_CONFIRMED', ['purchaseId']);
      await cancelDraftPurchase(app.db, user.tenant, draft.purchase.id);
      await expectRefusal(() => createViaApi(body(draft.purchase.id)), 422, 'PURCHASE_NOT_CONFIRMED', ['purchaseId']);

      const reversed = await makeConfirmedPurchase(app, user);
      await reversePurchase(app.db, user.tenant, reversed.purchase.purchase.id, { reason: 'Not this one' });
      await expectRefusal(() => createViaApi(body(reversed.purchase.purchase.id)), 422, 'PURCHASE_REVERSED', ['purchaseId']);

      const several = await makeTwoOrderPurchase(app, user);
      await expectRefusal(() => createViaApi(body(several.purchase.purchase.id)), 422, 'PURCHASE_COVERS_SEVERAL_ORDERS', ['purchaseId']);
      expect((await getPurchaseDetail(app.db, user.tenant, several.purchase.purchase.id)).canRecordSupplierRefund).toBe(false);
      expect((await getPurchaseDetail(app.db, user.tenant, several.purchase.purchase.id)).supplierRefundBlockedReason).toBe('MULTIPLE_ORDERS');

      await expectRefusal(() => createViaApi(body(purchase.purchase.id, { refundAmount: '0' })), 422, 'SUPPLIER_REFUND_AMOUNT_REQUIRED', ['refundAmount']);
      await expectRefusal(() => createViaApi(body(MISSING)), 422, 'PURCHASE_NOT_FOUND', ['purchaseId']);
      await expectRefusal(() => createViaApi(body(purchase.purchase.id, { currency: 'PKR' })), 422, 'CURRENCY_NOT_SUPPORTED', ['currency']);
    });

    it('422 CURRENCY_MISMATCH when the confirmed purchase is not in the business currency', async () => {
      const { order, purchase } = await makeConfirmedPurchase(app, user);
      const item = order.items[0];
      if (!item) throw new Error('order has no item');
      const purchaseId = randomUUID();
      const entryId = randomUUID();
      const costId = randomUUID();
      const payableId = randomUUID();
      await raw.begin(async (tx) => {
        await tx`INSERT INTO financial_accounts(id, account_id, name, account_type, account_role, currency)
          VALUES (${costId}, ${tenantId()}, 'PKR supplier costs', 'EXPENSE', 'SUPPLIER_COST', 'PKR'),
                 (${payableId}, ${tenantId()}, 'PKR Supplier Payable', 'LIABILITY', 'UNCLASSIFIED', 'PKR')`;
        await tx`INSERT INTO supplier_purchases(id, account_id, supplier_id, purchase_date, total_amount, currency, status)
          VALUES (${purchaseId}, ${tenantId()}, ${purchase.purchase.supplierId}, now() - interval '2 days', 10, 'PKR', 'DRAFT')`;
        await tx`INSERT INTO supplier_purchase_items(account_id, supplier_purchase_id, order_item_id, quantity, unit_cost, total_cost, currency)
          VALUES (${tenantId()}, ${purchaseId}, ${item.id}, 1, 10, 10, 'PKR')`;
        await tx`INSERT INTO journal_entries(id, account_id, source_type, source_id, source_event, currency, transaction_date, idempotency_key)
          VALUES (${entryId}, ${tenantId()}, 'supplier_purchase', ${purchaseId}, 'INITIAL', 'PKR', now(), ${`supplier_purchase:${purchaseId}:INITIAL`})`;
        await tx`INSERT INTO journal_lines(account_id, journal_entry_id, financial_account_id, debit_amount, credit_amount, currency)
          VALUES (${tenantId()}, ${entryId}, ${costId}, 10, 0, 'PKR'),
                 (${tenantId()}, ${entryId}, ${payableId}, 0, 10, 'PKR')`;
        await tx`UPDATE journal_entries SET status = 'FINALIZED', finalized_at = now() WHERE id = ${entryId}`;
        await tx`UPDATE supplier_purchases SET status = 'CONFIRMED', confirmed_at = now() WHERE id = ${purchaseId}`;
      });
      await expectRefusal(() => createViaApi(body(purchaseId)), 422, 'CURRENCY_MISMATCH', ['currency']);
    });

    it('refuses a refund dated before the purchase, allows the purchase date and a future date, and compares calendar dates across midnight', async () => {
      const { purchase } = await makeConfirmedPurchase(app, user);
      await expectRefusal(() => createViaApi(body(purchase.purchase.id, { refundDate: '2026-11-21' })), 422, 'SUPPLIER_REFUND_BEFORE_PURCHASE', ['refundDate']);
      expect((await createViaApi(body(purchase.purchase.id, { refundDate: PURCHASE_DATE, refundAmount: '1.00' }))).status).toBe(201);
      expect((await createViaApi(body(purchase.purchase.id, { refundDate: '2030-01-01', refundAmount: '1.00' }))).status).toBe(201);

      const boundaryOrder = (await makeConfirmedPurchase(app, user)).order;
      const supplier = await makeSupplier(app, user);
      const boundaryDraft = await makeDraftPurchase(app, user, supplier.id, boundaryOrder);
      // 20:00 UTC on the 22nd is 01:00 on the 23rd in Asia/Karachi. An instant comparison would refuse a refund dated the 23rd.
      await raw`UPDATE supplier_purchases SET purchase_date = '2026-11-22T20:00:00Z' WHERE id = ${boundaryDraft.purchase.id}`;
      const boundary = await confirmPurchase(app.db, user.tenant, boundaryDraft.purchase.id);
      expect((await createViaApi(body(boundary.detail.purchase.id, { refundDate: '2026-11-23', refundAmount: '1.00' }))).status).toBe(201);
      await expectRefusal(() => createViaApi(body(boundary.detail.purchase.id, { refundDate: '2026-11-22', refundAmount: '1.00' })), 422, 'SUPPLIER_REFUND_BEFORE_PURCHASE', ['refundDate']);
    });

    it('caps at the purchase total, lets an equal total through, and frees capacity when a refund is reversed', async () => {
      const { purchase } = await makeConfirmedPurchase(app, user);
      const full = await makeSupplierRefund(app, user, purchase.purchase.id, { refundAmount: '25.25', refundDate: '2026-11-23' });
      expect(full.detail.supplierRefund.effectiveStatus).toBe('RECORDED');
      expect((await getPurchaseDetail(app.db, user.tenant, purchase.purchase.id)).purchase).toMatchObject({ status: 'CONFIRMED', effectiveStatus: 'REFUNDED' });
      await expectRefusal(() => createViaApi(body(purchase.purchase.id, { refundAmount: '0.01', refundDate: '2026-11-24' })), 422, 'SUPPLIER_REFUNDS_EXCEED_PURCHASE', ['refundAmount']);
      await reverseSupplierRefund(app.db, user.tenant, full.detail.supplierRefund.id, { reason: 'Frees the cap' });
      expect((await getPurchaseDetail(app.db, user.tenant, purchase.purchase.id)).purchase).toMatchObject({ status: 'CONFIRMED', effectiveStatus: 'CONFIRMED', supplierRefunded: '0.00' });
      expect((await createViaApi(body(purchase.purchase.id, { refundAmount: '0.01', refundDate: '2026-11-25' }))).status).toBe(201);
    });

    it('refuses a repeated reference, including one left behind by a reversed refund, and allows two blank references', async () => {
      const { purchase } = await makeConfirmedPurchase(app, user);
      const first = await makeSupplierRefund(app, user, purchase.purchase.id, { refundAmount: '1.00', externalReference: 'SAME-REF', refundDate: '2026-11-23' });
      await expectRefusal(() => createViaApi(body(purchase.purchase.id, { refundAmount: '2.00', externalReference: 'SAME-REF', refundDate: '2026-11-24' })), 409, 'DUPLICATE_SUPPLIER_REFUND_REFERENCE', ['externalReference']);
      await reverseSupplierRefund(app.db, user.tenant, first.detail.supplierRefund.id, { reason: 'Reference stays taken' });
      await expectRefusal(() => createViaApi(body(purchase.purchase.id, { refundAmount: '2.00', externalReference: 'SAME-REF', refundDate: '2026-11-25' })), 409, 'DUPLICATE_SUPPLIER_REFUND_REFERENCE', ['externalReference']);
      expect((await createViaApi(body(purchase.purchase.id, { refundAmount: '1.00', refundDate: '2026-11-26' }))).status).toBe(201);
      expect((await createViaApi(body(purchase.purchase.id, { refundAmount: '1.00', refundDate: '2026-11-27' }))).status).toBe(201);
    });

    it('maps a real supplier_refund_reference_uq violation to 409 and does not treat that mapping as a race', async () => {
      const { purchase } = await makeConfirmedPurchase(app, user);
      const purchaseId = purchase.purchase.id;
      let violation: unknown;
      await expect(raw.begin(async (tx) => {
        const insert = (id: string) => tx`INSERT INTO supplier_refunds(id, account_id, supplier_purchase_id, refund_date, refund_amount, currency, external_reference)
          VALUES (${id}, ${tenantId()}, ${purchaseId}, now(), 1, 'USD', 'BACKSTOP-REF')`;
        await insert(randomUUID());
        try {
          await insert(randomUUID());
        } catch (error) {
          violation = error;
        }
        throw new Error('rollback');
      })).rejects.toThrow('rollback');
      expect(getPostgresErrorCode(violation)).toBe(PG_UNIQUE_VIOLATION);
      expect(() => mapSupplierRefundConflict(violation)).toThrow(expect.objectContaining({ kind: 'conflict', code: 'DUPLICATE_SUPPLIER_REFUND_REFERENCE', fields: ['externalReference'] }));
      // The same real 23505, thrown from the transaction boundary, is mapped by createSupplierRefund itself.
      const fakeDb = { transaction: async () => { throw violation; } };
      await expect(createSupplierRefund(fakeDb as never, user.tenant, { purchaseId, refundAmount: '1.00', refundDate: SUPPLIER_REFUND_DATE, externalReference: 'BACKSTOP-REF' }))
        .rejects.toMatchObject({ kind: 'conflict', code: 'DUPLICATE_SUPPLIER_REFUND_REFERENCE', fields: ['externalReference'] });
      expect(Number((await raw`SELECT count(*)::int AS n FROM supplier_refunds WHERE external_reference = 'BACKSTOP-REF'`)[0]?.n)).toBe(0);
    });

    it('requires an acknowledgement for the same purchase, amount and date, and ignores a reversed or unposted row', async () => {
      const { purchase } = await makeConfirmedPurchase(app, user);
      const first = await makeSupplierRefund(app, user, purchase.purchase.id, { refundAmount: '4.00', refundDate: '2026-11-23' });
      await expectRefusal(() => createViaApi(body(purchase.purchase.id, { refundAmount: '4.00', refundDate: '2026-11-23' })), 409, 'POSSIBLE_DUPLICATE_SUPPLIER_REFUND', ['acknowledgePossibleDuplicate']);
      const acknowledged = await createViaApi(body(purchase.purchase.id, { refundAmount: '4.00', refundDate: '2026-11-23', acknowledgePossibleDuplicate: true }));
      expect(acknowledged.status).toBe(201);
      const acknowledgedId = (await acknowledged.json()).supplierRefund.id as string;
      const [audit] = await raw`SELECT after_data FROM audit_logs WHERE entity_type = 'supplier_refund' AND action = 'CREATE' AND entity_id = ${acknowledgedId}`;
      expect(audit?.after_data).toMatchObject({ possibleDuplicateOf: first.detail.supplierRefund.id, acknowledgedPossibleDuplicate: true });

      await reverseSupplierRefund(app.db, user.tenant, first.detail.supplierRefund.id, { reason: 'No longer a duplicate' });
      await reverseSupplierRefund(app.db, user.tenant, acknowledgedId, { reason: 'Cleared' });
      expect((await createViaApi(body(purchase.purchase.id, { refundAmount: '4.00', refundDate: '2026-11-23' }))).status).toBe(201);

      const rawId = randomUUID();
      await raw`INSERT INTO supplier_refunds(id, account_id, supplier_purchase_id, refund_date, refund_amount, currency)
        VALUES (${rawId}, ${tenantId()}, ${purchase.purchase.id}, '2026-11-27T19:00:00Z', 3, 'USD')`;
      // 2026-11-28 in Asia/Karachi. The row has no posting, so it is not a duplicate.
      expect((await createViaApi(body(purchase.purchase.id, { refundAmount: '3.00', refundDate: '2026-11-28' }))).status).toBe(201);
    });

    it('fails closed on the receivable and on supplier cost accounts', async () => {
      const blocked = await registerAndOnboard(app, 'Blocked Accounts Shop', 'srefunds-blocked');
      const { purchase } = await makeConfirmedPurchase(app, blocked);
      const accountId = blocked.tenant.accountId;
      await raw`INSERT INTO financial_accounts(account_id, name, account_type, account_role, currency, is_active)
        VALUES (${accountId}, 'Supplier Refunds Receivable', 'ASSET', 'UNCLASSIFIED', 'USD', false)`;
      const before = await tenantRowCounts(raw, accountId);
      await expect(makeSupplierRefund(app, blocked, purchase.purchase.id)).rejects.toMatchObject({ code: 'LEDGER_ACCOUNT_UNAVAILABLE' });
      expect(await tenantRowCounts(raw, accountId)).toEqual(before);

      const liability = await registerAndOnboard(app, 'Liability Name Shop', 'srefunds-liability');
      const liabilityPurchase = await makeConfirmedPurchase(app, liability);
      await raw`INSERT INTO financial_accounts(account_id, name, account_type, account_role, currency)
        VALUES (${liability.tenant.accountId}, 'Supplier Refunds Receivable', 'LIABILITY', 'UNCLASSIFIED', 'USD')`;
      const liabilityBefore = await tenantRowCounts(raw, liability.tenant.accountId);
      await expect(makeSupplierRefund(app, liability, liabilityPurchase.purchase.purchase.id)).rejects.toMatchObject({ code: 'LEDGER_ACCOUNT_UNAVAILABLE' });
      expect(await tenantRowCounts(raw, liability.tenant.accountId)).toEqual(liabilityBefore);

      const none = await registerAndOnboard(app, 'No Cost Shop', 'srefunds-nocost');
      const nonePurchase = await makeConfirmedPurchase(app, none);
      await raw`UPDATE financial_accounts SET is_active = false WHERE account_id = ${none.tenant.accountId} AND account_role = 'SUPPLIER_COST'`;
      const noneBefore = await tenantRowCounts(raw, none.tenant.accountId);
      await expect(makeSupplierRefund(app, none, nonePurchase.purchase.purchase.id)).rejects.toMatchObject({ code: 'LEDGER_ACCOUNT_UNAVAILABLE' });
      expect(await tenantRowCounts(raw, none.tenant.accountId)).toEqual(noneBefore);

      const two = await registerAndOnboard(app, 'Two Cost Shop', 'srefunds-twocost');
      const twoPurchase = await makeConfirmedPurchase(app, two);
      await raw`INSERT INTO financial_accounts(account_id, name, account_type, account_role, currency)
        VALUES (${two.tenant.accountId}, 'Second supplier costs', 'EXPENSE', 'SUPPLIER_COST', 'USD')`;
      const twoBefore = await tenantRowCounts(raw, two.tenant.accountId);
      await expect(makeSupplierRefund(app, two, twoPurchase.purchase.purchase.id)).rejects.toMatchObject({ code: 'LEDGER_ACCOUNT_UNAVAILABLE' });
      expect(await tenantRowCounts(raw, two.tenant.accountId)).toEqual(twoBefore);
    });

    it.each(['PAYONEER', 'BANK'] as const)('refuses an active Supplier Refunds Receivable asset whose role is %s and debits nothing', async (role) => {
      const tenant = await registerAndOnboard(app, `${role} Receivable Shop`, `srefunds-role-${role.toLowerCase()}`);
      const { purchase } = await makeConfirmedPurchase(app, tenant);
      const [blocker] = await raw`INSERT INTO financial_accounts(account_id, name, account_type, account_role, currency)
        VALUES (${tenant.tenant.accountId}, 'Supplier Refunds Receivable', 'ASSET', ${role}, 'USD') RETURNING id`;
      const before = await tenantRowCounts(raw, tenant.tenant.accountId);
      await expect(makeSupplierRefund(app, tenant, purchase.purchase.id)).rejects.toMatchObject({ code: 'LEDGER_ACCOUNT_UNAVAILABLE' });
      expect(await tenantRowCounts(raw, tenant.tenant.accountId)).toEqual(before);
      const [debits] = await raw`SELECT coalesce(sum(l.debit_amount), 0)::text AS debit FROM journal_lines l WHERE l.financial_account_id = ${blocker?.id}`;
      expect(parseDbMoney(String(debits?.debit))).toBe(BigInt(0));
      expect(Number((await raw`SELECT count(*)::int AS n FROM supplier_refunds WHERE account_id = ${tenant.tenant.accountId}`)[0]?.n)).toBe(0);
    });

    it('a transaction rolled back after the refund was recorded leaves no refund, journal, audit row or receivable', async () => {
      const fresh = await registerAndOnboard(app, 'Rollback Shop', 'srefunds-rollback');
      const { purchase } = await makeConfirmedPurchase(app, fresh);
      const before = await tenantRowCounts(raw, fresh.tenant.accountId);
      const holder = postgres(testDatabaseUrl(), { max: 1, onnotice: () => undefined });
      try {
        await holder`BEGIN`;
        const inside = await createSupplierRefundInTransaction(drizzle(holder, { schema }), fresh.tenant, {
          purchaseId: purchase.purchase.id, refundAmount: '9.00', refundDate: SUPPLIER_REFUND_DATE,
        });
        expect(inside.detail.supplierRefund.effectiveStatus).toBe('RECORDED');
        await holder`ROLLBACK`;
      } finally {
        await holder.end();
      }
      expect(await tenantRowCounts(raw, fresh.tenant.accountId)).toEqual(before);
      const retry = await makeSupplierRefund(app, fresh, purchase.purchase.id, { refundAmount: '9.00' });
      expect(await journalOfSupplierRefund(raw, fresh.tenant.accountId, retry.detail.supplierRefund.id)).toHaveLength(1);
      expect(Number((await raw`SELECT count(*)::int AS n FROM financial_accounts WHERE account_id = ${fresh.tenant.accountId} AND name = 'Supplier Refunds Receivable'`)[0]?.n)).toBe(1);
    });
  });

  describe('immutability, reversal and the purchase guard', () => {
    it('refuses a raw update or delete of a posted refund and of its journal', async () => {
      const { purchase } = await makeConfirmedPurchase(app, user);
      const created = await makeSupplierRefund(app, user, purchase.purchase.id, { refundAmount: '3.00' });
      const [entry] = await journalOfSupplierRefund(raw, tenantId(), created.detail.supplierRefund.id);
      await expect(raw`UPDATE supplier_refunds SET refund_amount = 1 WHERE id = ${created.detail.supplierRefund.id}`).rejects.toThrow(/immutable/i);
      await expect(raw`UPDATE supplier_refunds SET notes = 'edited' WHERE id = ${created.detail.supplierRefund.id}`).rejects.toThrow(/immutable/i);
      await expect(raw`DELETE FROM supplier_refunds WHERE id = ${created.detail.supplierRefund.id}`).rejects.toThrow(/immutable/i);
      await expect(raw`UPDATE journal_entries SET description = 'edited' WHERE id = ${entry?.id}`).rejects.toThrow(/immutable/i);
      await expect(raw`DELETE FROM journal_entries WHERE id = ${entry?.id}`).rejects.toThrow(/immutable/i);
    });

    it('reverses with the exact opposite entry, is idempotent, screens the reason, and refuses a raw row with no posting', async () => {
      const { order, purchase } = await makeConfirmedPurchase(app, user);
      const created = await makeSupplierRefund(app, user, purchase.purchase.id, { refundAmount: '6.00', notes: 'keep me' });
      const pii = await callRoute(routes.supplierRefunds.reverse, apiRequest(app, `/api/v1/supplier-refunds/${created.detail.supplierRefund.id}/reverse`, { method: 'POST', cookie: user.cookie, body: { reason: 'mail jane@example.com' } }), { supplierRefundId: created.detail.supplierRefund.id });
      expect(pii.status).toBe(400);
      const before = await tenantRowCounts(raw, tenantId());
      const rawId = randomUUID();
      await raw`INSERT INTO supplier_refunds(id, account_id, supplier_purchase_id, refund_date, refund_amount, currency)
        VALUES (${rawId}, ${tenantId()}, ${purchase.purchase.id}, now(), 1, 'USD')`;
      const afterInsert = await tenantRowCounts(raw, tenantId());
      await expect(reverseSupplierRefund(app.db, user.tenant, rawId, { reason: 'No posting' })).rejects.toMatchObject({ kind: 'invalid_state', code: 'SUPPLIER_REFUND_HAS_NO_POSTING' });
      expect(await tenantRowCounts(raw, tenantId())).toEqual(afterInsert);
      expect(afterInsert.supplierRefunds).toBe(before.supplierRefunds + 1);

      const auditsBefore = await auditCount(raw, tenantId(), 'supplier_refund', 'REVERSE', created.detail.supplierRefund.id);
      const reversed = await reverseSupplierRefund(app.db, user.tenant, created.detail.supplierRefund.id, { reason: 'Supplier cancelled the line' });
      expect(reversed.alreadyReversed).toBe(false);
      expect(reversed.detail.supplierRefund.effectiveStatus).toBe('REVERSED');
      expect(reversed.detail.canReverse).toBe(false);
      const again = await reverseSupplierRefund(app.db, user.tenant, created.detail.supplierRefund.id, { reason: 'Again' });
      expect(again.alreadyReversed).toBe(true);
      expect(await auditCount(raw, tenantId(), 'supplier_refund', 'REVERSE', created.detail.supplierRefund.id)).toBe(auditsBefore + 1);
      const entries = await journalOfSupplierRefund(raw, tenantId(), created.detail.supplierRefund.id);
      expect(entries).toHaveLength(2);
      const reversal = entries.find((entry) => entry.idempotency_key === `supplier_refund:${created.detail.supplierRefund.id}:REVERSAL`);
      expect(reversal).toMatchObject({ source_type: 'adjustment', status: 'FINALIZED' });
      expect(await linesOfEntry(raw, reversal?.id as string)).toEqual([
        { name: 'Supplier Costs', account_role: 'SUPPLIER_COST', account_type: 'EXPENSE', debit: '6.0000', credit: '0.0000' },
        { name: 'Supplier Refunds Receivable', account_role: 'UNCLASSIFIED', account_type: 'ASSET', debit: '0.0000', credit: '6.0000' },
      ]);
      const [audit] = await raw`SELECT before_data, after_data FROM audit_logs WHERE entity_type = 'supplier_refund' AND action = 'REVERSE' AND entity_id = ${created.detail.supplierRefund.id}`;
      expect(audit?.before_data).toEqual({ journalEntryId: entries.find((entry) => entry.source_event === 'INITIAL')?.id });
      expect(audit?.after_data).toEqual({ reversalEntryId: reversal?.id, reason: 'Supplier cancelled the line' });
      expect((await getOrderDetail(app.db, user.tenant, order.order.id)).profit.supplierRefunds).toBe('0.00');
    });

    it('returns 0.00 refundable on a draft and on a reversed purchase', async () => {
      const { order, purchase } = await makeConfirmedPurchase(app, user);
      const item = order.items[0];
      if (!item) throw new Error('order has no item');
      const draft = await createPurchase(app.db, user.tenant, {
        supplierId: purchase.purchase.supplierId, purchaseDate: PURCHASE_DATE,
        lines: [{ orderItemId: item.id, quantity: 1, unitCost: '4.00' }],
      });
      expect((await getPurchaseDetail(app.db, user.tenant, draft.purchase.id)).refundableAmount).toBe('0.00');
      const reversed = await makeConfirmedPurchase(app, user);
      await reversePurchase(app.db, user.tenant, reversed.purchase.purchase.id, { reason: 'Nothing left to refund' });
      const after = await getPurchaseDetail(app.db, user.tenant, reversed.purchase.purchase.id);
      expect(after.purchase.effectiveStatus).toBe('REVERSED');
      expect(after.refundableAmount).toBe('0.00');
    });

    it('a raw unposted refund at the full total does not count, does not block a real refund, and does not block reversing the purchase', async () => {
      const { purchase } = await makeConfirmedPurchase(app, user);
      const rawId = randomUUID();
      await raw`INSERT INTO supplier_refunds(id, account_id, supplier_purchase_id, refund_date, refund_amount, currency)
        VALUES (${rawId}, ${tenantId()}, ${purchase.purchase.id}, now(), 25.25, 'USD')`;
      const before = await getPurchaseDetail(app.db, user.tenant, purchase.purchase.id);
      expect(before.purchase.supplierRefunded).toBe('0.00');
      expect(before.refundableAmount).toBe('25.25');
      const created = await makeSupplierRefund(app, user, purchase.purchase.id, { refundAmount: '1.00', refundDate: '2026-11-24' });
      expect((await getPurchaseDetail(app.db, user.tenant, purchase.purchase.id)).purchase.supplierRefunded).toBe('1.00');
      await reverseSupplierRefund(app.db, user.tenant, created.detail.supplierRefund.id, { reason: 'The unposted row must not block this' });
      const reversed = await reversePurchase(app.db, user.tenant, purchase.purchase.id, { reason: 'The unposted row must not block this' });
      expect(reversed.alreadyReversed).toBe(false);
      expect(reversed.detail.purchase.effectiveStatus).toBe('REVERSED');
    });

    it('a reversed purchase with a raw posted unreversed refund still answers alreadyReversed', async () => {
      const { purchase } = await makeConfirmedPurchase(app, user);
      await reversePurchase(app.db, user.tenant, purchase.purchase.id, { reason: 'Reversed first' });
      const refundId = randomUUID();
      const entryId = randomUUID();
      const [cost] = await raw`SELECT id FROM financial_accounts WHERE account_id = ${tenantId()} AND account_role = 'SUPPLIER_COST' AND currency = 'USD' AND is_active = true`;
      const [asset] = await raw`SELECT id FROM financial_accounts WHERE account_id = ${tenantId()} AND account_role = 'PAYONEER' AND currency = 'USD' AND is_active = true`;
      await raw.begin(async (tx) => {
        await tx`INSERT INTO supplier_refunds(id, account_id, supplier_purchase_id, refund_date, refund_amount, currency)
          VALUES (${refundId}, ${tenantId()}, ${purchase.purchase.id}, now(), 1, 'USD')`;
        await tx`INSERT INTO journal_entries(id, account_id, source_type, source_id, source_event, currency, transaction_date, idempotency_key)
          VALUES (${entryId}, ${tenantId()}, 'supplier_refund', ${refundId}, 'INITIAL', 'USD', now(), ${`supplier_refund:${refundId}:INITIAL`})`;
        await tx`INSERT INTO journal_lines(account_id, journal_entry_id, financial_account_id, debit_amount, credit_amount, currency)
          VALUES (${tenantId()}, ${entryId}, ${asset?.id}, 1, 0, 'USD'),
                 (${tenantId()}, ${entryId}, ${cost?.id}, 0, 1, 'USD')`;
        await tx`UPDATE journal_entries SET status = 'FINALIZED', finalized_at = now() WHERE id = ${entryId}`;
      });
      const again = await reversePurchase(app.db, user.tenant, purchase.purchase.id, { reason: 'Repeat' });
      expect(again.alreadyReversed).toBe(true);
    });

    it('refuses to reverse a purchase that still has an unreversed supplier refund, and allows it once the refund is reversed', async () => {
      const { purchase } = await makeConfirmedPurchase(app, user);
      const created = await makeSupplierRefund(app, user, purchase.purchase.id, { refundAmount: '2.00' });
      const before = await tenantRowCounts(raw, tenantId());
      await expect(reversePurchase(app.db, user.tenant, purchase.purchase.id, { reason: 'Too soon' })).rejects.toMatchObject({ kind: 'conflict', code: 'PURCHASE_HAS_SUPPLIER_REFUNDS' });
      const response = await callRoute(routes.purchases.reverse, apiRequest(app, `/api/v1/purchases/${purchase.purchase.id}/reverse`, { method: 'POST', cookie: user.cookie, body: { reason: 'Too soon' } }), { purchaseId: purchase.purchase.id });
      expect([response.status, (await response.json()).error.code]).toEqual([409, 'PURCHASE_HAS_SUPPLIER_REFUNDS']);
      expect(await tenantRowCounts(raw, tenantId())).toEqual(before);
      expect((await raw`SELECT status FROM supplier_purchases WHERE id = ${purchase.purchase.id}`)[0]?.status).toBe('CONFIRMED');

      await reverseSupplierRefund(app.db, user.tenant, created.detail.supplierRefund.id, { reason: 'Now the purchase can go' });
      const reversed = await reversePurchase(app.db, user.tenant, purchase.purchase.id, { reason: 'After the refund' });
      expect(reversed.alreadyReversed).toBe(false);
      expect(reversed.detail.purchase.effectiveStatus).toBe('REVERSED');
      const repeat = await reversePurchase(app.db, user.tenant, purchase.purchase.id, { reason: 'Repeat' });
      expect(repeat.alreadyReversed).toBe(true);
    });
  });

  describe('profit', () => {
    it('counts a refund once across several lines, two purchases, an expense and a customer refund, and a raw multi-order refund nowhere', async () => {
      const fresh = await registerAndOnboard(app, 'Profit Shop', 'srefunds-profit');
      const { order, purchase } = await makeConfirmedPurchase(app, fresh);
      const second = await makeConfirmedPurchase(app, fresh, order);
      await makeSupplierRefund(app, fresh, purchase.purchase.id, { refundAmount: '5.00', refundDate: '2026-11-23' });
      await makeSupplierRefund(app, fresh, second.purchase.purchase.id, { refundAmount: '2.00', refundDate: '2026-11-24' });
      const expense = await makeDirectExpense(app, fresh, order, { amount: '1.00' });
      await confirmExpense(app.db, fresh.tenant, expense.expense.id);
      await createRefund(app.db, fresh.tenant, { orderId: order.order.id, refundType: 'PARTIAL', refundAmount: '3.00', refundDate: '2026-11-23' });
      const detail = await getOrderDetail(app.db, fresh.tenant, order.order.id);
      // 100 - 3 customer - (25.25 + 25.25) costs + (5 + 2) supplier refunds - 1 expense = 52.50
      expect(detail.profit).toMatchObject({
        customerRefunds: '3.00', confirmedSupplierCosts: '50.50', supplierRefunds: '7.00', confirmedDirectExpenses: '1.00', directProfit: '52.50',
      });
      expect(detail.profit.customerRefunds).not.toBe(detail.profit.supplierRefunds);

      const several = await makeTwoOrderPurchase(app, fresh);
      const refundId = randomUUID();
      const entryId = randomUUID();
      const [cost] = await raw`SELECT id FROM financial_accounts WHERE account_id = ${fresh.tenant.accountId} AND account_role = 'SUPPLIER_COST' AND currency = 'USD'`;
      const [asset] = await raw`SELECT id FROM financial_accounts WHERE account_id = ${fresh.tenant.accountId} AND account_role = 'PAYONEER' AND currency = 'USD'`;
      await raw.begin(async (tx) => {
        await tx`INSERT INTO supplier_refunds(id, account_id, supplier_purchase_id, refund_date, refund_amount, currency)
          VALUES (${refundId}, ${fresh.tenant.accountId}, ${several.purchase.purchase.id}, now(), 4, 'USD')`;
        await tx`INSERT INTO journal_entries(id, account_id, source_type, source_id, source_event, currency, transaction_date, idempotency_key)
          VALUES (${entryId}, ${fresh.tenant.accountId}, 'supplier_refund', ${refundId}, 'INITIAL', 'USD', now(), ${`supplier_refund:${refundId}:INITIAL`})`;
        await tx`INSERT INTO journal_lines(account_id, journal_entry_id, financial_account_id, debit_amount, credit_amount, currency)
          VALUES (${fresh.tenant.accountId}, ${entryId}, ${asset?.id}, 4, 0, 'USD'),
                 (${fresh.tenant.accountId}, ${entryId}, ${cost?.id}, 0, 4, 'USD')`;
        await tx`UPDATE journal_entries SET status = 'FINALIZED', finalized_at = now() WHERE id = ${entryId}`;
      });
      const [leftOrder, rightOrder] = several.orders;
      expect((await getOrderDetail(app.db, fresh.tenant, leftOrder.order.id)).profit.supplierRefunds).toBe('0.00');
      expect((await getOrderDetail(app.db, fresh.tenant, rightOrder.order.id)).profit.supplierRefunds).toBe('0.00');
      const listed = await listOrders(app.db, fresh.tenant, { offset: 0, limit: 50 });
      const shown = listed.items.find((item) => item.id === order.order.id);
      expect(shown?.profit.supplierRefunds).toBe('7.00');
      expect(listed.items.find((item) => item.id === leftOrder.order.id)?.profit.supplierRefunds).toBe('0.00');
    });

    it('accepts a supplier refund on a cancelled order and reduces the loss', async () => {
      const { order, purchase } = await makeConfirmedPurchase(app, user);
      await changeOrderStatus(app.db, user.tenant, order.order.id, { status: 'CANCELLED' });
      const created = await makeSupplierRefund(app, user, purchase.purchase.id, { refundAmount: '5.25', refundDate: '2026-11-23' });
      expect(created.detail.supplierRefund.effectiveStatus).toBe('RECORDED');
      expect((await getOrderDetail(app.db, user.tenant, order.order.id)).profit).toMatchObject({
        revenue: '0.00', revenueExcluded: true, confirmedSupplierCosts: '25.25', supplierRefunds: '5.25', directProfit: '-20.00',
      });
    });
  });
});
