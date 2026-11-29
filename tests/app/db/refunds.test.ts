import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as schema from '@/db/schema';
import { parseDbMoney } from '@/lib/money';
import type { AppContainer } from '@/server/container';
import { confirmExpense } from '@/server/expenses/service';
import { NO_STORE } from '@/server/http/responses';
import { changeOrderStatus, getOrderDetail, type OrderDetail } from '@/server/orders/service';
import { confirmPurchase } from '@/server/purchases/service';
import { createRefund, createRefundInTransaction, getRefundDetail, reverseRefund } from '@/server/refunds/service';
import { hasTestDatabase, testDatabaseUrl } from '../support/database';
import { apiRequest, apiRoutes, callRoute, createTestApp, registerAndOnboard, type OnboardedUser } from '../support/app';
import { makeDirectExpense, linesOfEntry, netBalance } from '../support/expenses';
import { auditCount, journalEntryCount, makeDraftPurchase, makeOrder, makeSupplier, openRaw } from '../support/phase2';
import { journalOfRefund, makeRefund, onboardLegacyTenant, REFUND_DATE, tenantRowCounts } from '../support/refunds';

const MISSING = '00000000-0000-4000-8000-0000000000aa';

describe.skipIf(!hasTestDatabase)('customer refunds', () => {
  let app: AppContainer;
  let raw: postgres.Sql;
  let routes: ReturnType<typeof apiRoutes>;
  let user: OnboardedUser;

  beforeAll(async () => {
    app = createTestApp();
    raw = openRaw();
    routes = apiRoutes(app);
    user = await registerAndOnboard(app, 'Refunds Shop', 'refunds');
  });
  afterAll(async () => {
    await raw?.end();
    await app?.close();
  });

  const tenantId = () => user.tenant.accountId;
  const createViaApi = (body: unknown, who: OnboardedUser = user) =>
    routes.refunds.create(apiRequest(app, '/api/v1/refunds', { method: 'POST', cookie: who.cookie, body }));
  const refundRoute = (name: 'get' | 'reverse', id: string, options: { method?: 'GET' | 'POST'; body?: unknown; who?: OnboardedUser } = {}) =>
    callRoute(routes.refunds[name], apiRequest(app, `/api/v1/refunds/${id}`, { method: options.method ?? (name === 'get' ? 'GET' : 'POST'), cookie: (options.who ?? user).cookie, body: options.body }), { refundId: id });
  const orderDetail = (order: OrderDetail, who: OnboardedUser = user) => getOrderDetail(app.db, who.tenant, order.order.id);
  const errorOf = async (response: Response) => { const json = await response.json(); return [response.status, json.error.code, json.error.fields] as const; };
  const body = (order: OrderDetail, overrides: Record<string, unknown> = {}) => ({ orderId: order.order.id, refundType: 'PARTIAL', refundAmount: '10.00', refundDate: REFUND_DATE, ...overrides });
  const cancel = (order: OrderDetail, who: OnboardedUser = user) => changeOrderStatus(app.db, who.tenant, order.order.id, { status: 'CANCELLED' });
  const refundCount = async (who: OnboardedUser = user) => Number((await raw`SELECT count(*)::int AS n FROM refunds WHERE account_id = ${who.tenant.accountId}`)[0]?.n);

  /** A legacy tenant (no REFUND account) with one order. */
  async function legacy(label: string) {
    const tenant = await onboardLegacyTenant(app, `Legacy ${label}`, `refunds-legacy-${label}`);
    return { tenant, order: await makeOrder(app, tenant) };
  }

  describe('recording a refund posts it immediately and exactly once', () => {
    it('creates a refund through the API with an exact amount, a business-timezone date, a finalized posting and one audit entry', async () => {
      const order = await makeOrder(app, user, { netPayableAmount: '100.00' });
      const journals = await journalEntryCount(raw, tenantId());
      const response = await createViaApi(body(order, { refundType: 'FULL', refundAmount: '25.50', notes: 'Item arrived damaged' }));
      expect(response.status).toBe(201);
      expect(response.headers.get('cache-control')).toBe(NO_STORE);
      const json = await response.json();
      expect(json).toMatchObject({ canReverse: true, exceedsNetPayable: false });
      expect(json.refund).toMatchObject({
        orderId: order.order.id, etsyOrderId: order.order.etsyOrderId, refundType: 'FULL', refundAmount: '25.50', currency: 'USD',
        refundDate: REFUND_DATE, notes: 'Item arrived damaged', effectiveStatus: 'RECORDED',
      });
      expect(json.refund.recordedAt).not.toBeNull();
      expect(JSON.stringify(json)).not.toContain(tenantId());

      const [row] = await raw`SELECT refund_amount::text AS amount, to_char(refund_date AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI') AS utc FROM refunds WHERE id = ${json.refund.id}`;
      // Asia/Karachi (UTC+5) midnight of 2026-11-23 is 19:00 UTC the day before (ARCHITECTURE.md A29).
      expect(row).toMatchObject({ amount: '25.5000', utc: '2026-11-22T19:00' });

      const entries = await journalOfRefund(raw, tenantId(), json.refund.id);
      expect(entries).toHaveLength(1);
      expect(await journalEntryCount(raw, tenantId())).toBe(journals + 1);
      const [entry] = entries;
      expect(entry).toMatchObject({
        status: 'FINALIZED', source_type: 'refund', source_event: 'INITIAL', currency: 'USD', idempotency_key: `refund:${json.refund.id}:INITIAL`,
        description: 'Customer refund recorded',
      });
      expect(new Date(entry?.transaction_date as string).toISOString()).toBe('2026-11-22T19:00:00.000Z');
      expect(await linesOfEntry(raw, entry?.id as string)).toEqual([
        { name: 'Etsy Refunds', account_role: 'REFUND', account_type: 'INCOME', debit: '25.5000', credit: '0.0000' },
        { name: 'Etsy Refunds Payable', account_role: 'UNCLASSIFIED', account_type: 'LIABILITY', debit: '0.0000', credit: '25.5000' },
      ]);

      const audits = await raw`SELECT before_data, after_data FROM audit_logs WHERE account_id = ${tenantId()} AND entity_type = 'refund' AND action = 'CREATE' AND entity_id = ${json.refund.id}`;
      expect(audits).toHaveLength(1);
      expect(audits[0]?.before_data).toBeNull();
      expect(audits[0]?.after_data).toEqual({
        orderId: order.order.id, refundType: 'FULL', refundAmount: '25.5000', currency: 'USD', refundDate: REFUND_DATE, journalEntryId: entry?.id,
        netPayable: '100.0000', unreversedRefundsBefore: '0.0000', cumulativeRefunds: '25.5000', exceedsNetPayable: false,
        acknowledgedExceedsNetPayable: false, possibleDuplicateOf: null, acknowledgedPossibleDuplicate: false,
      });
      // Free text is never copied into the audit trail or the ledger.
      expect(JSON.stringify(audits)).not.toContain('damaged');
      expect(JSON.stringify(entries)).not.toContain('damaged');

      const detail = await orderDetail(order);
      expect(detail.profit).toMatchObject({ customerRefunds: '25.50', directProfit: '74.50', refundsExceedNetPayable: false });
      expect(detail.refunds).toEqual([{ refundId: json.refund.id, refundType: 'FULL', refundDate: REFUND_DATE, amount: '25.50', effectiveStatus: 'RECORDED' }]);
      expect(detail.canRecordRefund).toBe(true);
      // The order's own status and net payable never change: refund state is derived, never written.
      expect(detail.order).toMatchObject({ status: 'NEW', netPayableAmount: '100.00' });
      expect((await getRefundDetail(app.db, user.tenant, json.refund.id)).refund.effectiveStatus).toBe('RECORDED');
    });

    it('debits only Etsy Refunds and credits only Etsy Refunds Payable: never PAYONEER, Etsy Receivable, revenue, costs or other payables', async () => {
      const fresh = await registerAndOnboard(app, 'Accounts Shop', 'refunds-accounts');
      const order = await makeOrder(app, fresh);
      const supplier = await makeSupplier(app, fresh);
      const purchase = await makeDraftPurchase(app, fresh, supplier.id, order);
      await confirmPurchase(app.db, fresh.tenant, purchase.purchase.id);
      const expense = await makeDirectExpense(app, fresh, order, { amount: '4.25' });
      await confirmExpense(app.db, fresh.tenant, expense.expense.id);
      const created = await makeRefund(app, fresh, order, { refundAmount: '33.33' });
      const accountId = fresh.tenant.accountId;
      const [entry] = await journalOfRefund(raw, accountId, created.detail.refund.id);
      const touched = await raw`SELECT fa.name FROM journal_lines l JOIN financial_accounts fa ON fa.id = l.financial_account_id WHERE l.journal_entry_id = ${entry?.id} ORDER BY fa.name`;
      expect(touched.map((row) => row.name)).toEqual(['Etsy Refunds', 'Etsy Refunds Payable']);
      for (const role of ['PAYONEER', 'ETSY_RECEIVABLE', 'ETSY_PAYOUT_CLEARING', 'REVENUE', 'SUPPLIER_COST', 'DIRECT_EXPENSE', 'SHARED_EXPENSE']) {
        const lines = await raw`SELECT 1 FROM journal_lines l JOIN financial_accounts fa ON fa.id = l.financial_account_id WHERE l.journal_entry_id = ${entry?.id} AND fa.account_role = ${role}`;
        expect(lines, role).toHaveLength(0);
      }
      expect(await netBalance(raw, accountId, 'name', 'Etsy Refunds')).toBe(parseDbMoney('33.33'));
      expect(await netBalance(raw, accountId, 'name', 'Etsy Refunds Payable')).toBe(parseDbMoney('-33.33'));
      // The purchase and the expense posted to their own accounts and are untouched by the refund.
      expect(await netBalance(raw, accountId, 'name', 'Supplier Payable')).toBe(parseDbMoney('-25.25'));
      expect(await netBalance(raw, accountId, 'name', 'Expenses Payable')).toBe(parseDbMoney('-4.25'));
      expect(await netBalance(raw, accountId, 'name', 'Payoneer')).toBe(BigInt(0));
      expect(await netBalance(raw, accountId, 'name', 'Etsy Receivable')).toBe(BigInt(0));
      expect((await orderDetail(order, fresh)).profit).toMatchObject({ customerRefunds: '33.33', confirmedSupplierCosts: '25.25', confirmedDirectExpenses: '4.25', directProfit: '37.17' });
    });

    it('accepts every descriptive label without changing any amount or order status', async () => {
      const order = await makeOrder(app, user, { netPayableAmount: '100.00' });
      for (const refundType of ['FULL', 'PARTIAL', 'OTHER'] as const) {
        const created = await makeRefund(app, user, order, { refundType, refundAmount: '1.00', refundDate: refundType === 'FULL' ? '2026-11-23' : refundType === 'PARTIAL' ? '2026-11-24' : '2026-11-25' });
        expect(created.detail.refund.refundType).toBe(refundType);
      }
      // A "FULL" label on 1.00 of a 100.00 order changes nothing: labels are descriptive only.
      expect(await orderDetail(order)).toMatchObject({ order: { status: 'NEW', netPayableAmount: '100.00' }, profit: { customerRefunds: '3.00', directProfit: '97.00' } });
    });

    it('records a refund on any order status except CANCELLED, including DELIVERED', async () => {
      const order = await makeOrder(app, user);
      await changeOrderStatus(app.db, user.tenant, order.order.id, { status: 'SUPPLIER_ORDERED' });
      await changeOrderStatus(app.db, user.tenant, order.order.id, { status: 'SHIPPED' });
      await changeOrderStatus(app.db, user.tenant, order.order.id, { status: 'IN_TRANSIT' });
      await changeOrderStatus(app.db, user.tenant, order.order.id, { status: 'DELIVERED', deliveredDate: '2026-11-22' });
      const created = await makeRefund(app, user, order, { refundAmount: '12.00' });
      expect(created.detail.refund.effectiveStatus).toBe('RECORDED');
      expect((await orderDetail(order)).order.status).toBe('DELIVERED');
    });

    it('gives the refund date no future cap but never before the order date, and accepts the order date itself', async () => {
      const order = await makeOrder(app, user, { orderDate: '2026-11-20' });
      expect(await errorOf(await createViaApi(body(order, { refundDate: '2026-11-19' })))).toEqual([422, 'REFUND_BEFORE_ORDER', ['refundDate']]);
      expect((await createViaApi(body(order, { refundDate: '2026-11-20' }))).status).toBe(201);
      expect((await createViaApi(body(order, { refundDate: '2030-01-01', refundAmount: '2.00' }))).status).toBe(201);
    });
  });

  describe('every refusal writes nothing', () => {
    async function expectRefusal(who: OnboardedUser, request: () => Promise<Response>, status: number, code: string, fields?: string[]) {
      const before = await tenantRowCounts(raw, who.tenant.accountId);
      const response = await request();
      expect(await errorOf(response)).toEqual([status, code, fields]);
      expect(await tenantRowCounts(raw, who.tenant.accountId)).toEqual(before);
    }

    it('400 for an invalid or forged body', async () => {
      const order = await makeOrder(app, user);
      const before = await tenantRowCounts(raw, tenantId());
      for (const bad of [
        {}, body(order, { refundAmount: 10 }), body(order, { refundAmount: '1.005' }), body(order, { refundType: 'REFUNDED' }), body(order, { refundDate: '2026-02-30' }),
        body(order, { notes: 'mail jane@example.com' }), body(order, { orderId: 'not-a-uuid' }), body(order, { accountId: tenantId() }), body(order, { status: 'REFUNDED' }),
        body(order, { acknowledgeExceedsNetPayable: 'yes' }),
      ]) {
        const response = await createViaApi(bad);
        expect([response.status, (await response.json()).error.code]).toEqual([400, 'INVALID_REQUEST']);
      }
      expect(await tenantRowCounts(raw, tenantId())).toEqual(before);
    });

    it('422 for an unknown order, a zero amount, a date before the order and an unsupported currency', async () => {
      const order = await makeOrder(app, user);
      await expectRefusal(user, () => createViaApi(body(order, { orderId: MISSING })), 422, 'ORDER_NOT_FOUND', ['orderId']);
      await expectRefusal(user, () => createViaApi(body(order, { refundAmount: '0' })), 422, 'REFUND_AMOUNT_REQUIRED', ['refundAmount']);
      await expectRefusal(user, () => createViaApi(body(order, { refundAmount: '0.00' })), 422, 'REFUND_AMOUNT_REQUIRED', ['refundAmount']);
      await expectRefusal(user, () => createViaApi(body(order, { refundDate: '2026-11-19' })), 422, 'REFUND_BEFORE_ORDER', ['refundDate']);
      await expectRefusal(user, () => createViaApi(body(order, { currency: 'PKR' })), 422, 'CURRENCY_NOT_SUPPORTED', ['currency']);
    });

    it('422 CURRENCY_MISMATCH when the order is in another currency than the business currency', async () => {
      const order = await makeOrder(app, user);
      const [pkrOrder] = await raw`INSERT INTO orders(account_id, etsy_order_id, order_date, net_payable_amount, currency, status)
        VALUES (${tenantId()}, ${`PKR-${order.order.etsyOrderId}`}, now() - interval '3 days', 500, 'PKR', 'NEW') RETURNING id`;
      await expectRefusal(user, () => createViaApi(body(order, { orderId: pkrOrder?.id })), 422, 'CURRENCY_MISMATCH', ['currency']);
    });

    it('422 ORDER_CANCELLED for a cancelled order, through the API and the service, and nothing is written', async () => {
      const order = await makeOrder(app, user);
      await cancel(order);
      await expectRefusal(user, () => createViaApi(body(order)), 422, 'ORDER_CANCELLED', ['orderId']);
      const before = await tenantRowCounts(raw, tenantId());
      await expect(makeRefund(app, user, order)).rejects.toMatchObject({ kind: 'unprocessable', code: 'ORDER_CANCELLED' });
      expect(await tenantRowCounts(raw, tenantId())).toEqual(before);
      expect(await orderDetail(order)).toMatchObject({ canRecordRefund: false, refunds: [], profit: { customerRefunds: '0.00' } });
    });

    it('409 for an unacknowledged excess or duplicate, with a fixed message that carries no amount', async () => {
      const order = await makeOrder(app, user, { netPayableAmount: '100.00' });
      await makeRefund(app, user, order, { refundAmount: '60.00' });
      const before = await tenantRowCounts(raw, tenantId());
      const exceeding = await createViaApi(body(order, { refundAmount: '40.01', refundDate: '2026-11-24' }));
      expect(exceeding.status).toBe(409);
      const json = await exceeding.json();
      expect(json.error).toMatchObject({ code: 'REFUND_EXCEEDS_NET_PAYABLE', fields: ['acknowledgeExceedsNetPayable'] });
      expect(JSON.stringify(json)).not.toMatch(/40\.01|60\.00|100\.00/);
      expect(await tenantRowCounts(raw, tenantId())).toEqual(before);
    });
  });

  describe('D6 = D: an acknowledgement above the net payable, never a cap', () => {
    it('needs no acknowledgement up to and including the net payable, and one for the first cent above it', async () => {
      const order = await makeOrder(app, user, { netPayableAmount: '100.00' });
      await makeRefund(app, user, order, { refundAmount: '60.00', refundDate: '2026-11-22' });
      // 60 + 40 = 100 is exactly equal: no acknowledgement.
      const equal = await createViaApi(body(order, { refundAmount: '40.00', refundDate: '2026-11-23' }));
      expect(equal.status).toBe(201);
      expect((await equal.json()).exceedsNetPayable).toBe(false);
      expect(await errorOf(await createViaApi(body(order, { refundAmount: '0.01', refundDate: '2026-11-24' })))).toEqual([409, 'REFUND_EXCEEDS_NET_PAYABLE', ['acknowledgeExceedsNetPayable']]);
      expect((await orderDetail(order)).profit).toMatchObject({ customerRefunds: '100.00', refundsExceedNetPayable: false, directProfit: '0.00' });
    });

    it('records an acknowledged excess, shows the flag and stores the acknowledgement in the audit entry', async () => {
      const order = await makeOrder(app, user, { netPayableAmount: '100.00' });
      const first = await makeRefund(app, user, order, { refundAmount: '70.00', refundDate: '2026-11-22' });
      const response = await createViaApi(body(order, { refundAmount: '50.00', refundDate: '2026-11-23', acknowledgeExceedsNetPayable: true }));
      expect(response.status).toBe(201);
      const json = await response.json();
      expect(json.exceedsNetPayable).toBe(true);
      const [audit] = await raw`SELECT after_data FROM audit_logs WHERE account_id = ${tenantId()} AND entity_type = 'refund' AND action = 'CREATE' AND entity_id = ${json.refund.id}`;
      expect(audit?.after_data).toMatchObject({
        netPayable: '100.0000', unreversedRefundsBefore: '70.0000', cumulativeRefunds: '120.0000', exceedsNetPayable: true,
        acknowledgedExceedsNetPayable: true, possibleDuplicateOf: null, acknowledgedPossibleDuplicate: false,
      });
      // There is no cap: profit goes negative and the flag tells the user why.
      expect((await orderDetail(order)).profit).toMatchObject({ customerRefunds: '120.00', refundsExceedNetPayable: true, directProfit: '-20.00' });
      expect(first.exceedsNetPayable).toBe(false);
    });

    it('a refund larger than the whole order is still allowed once acknowledged', async () => {
      const order = await makeOrder(app, user, { netPayableAmount: '10.00' });
      expect(await errorOf(await createViaApi(body(order, { refundAmount: '999999999999.99' })))).toEqual([409, 'REFUND_EXCEEDS_NET_PAYABLE', ['acknowledgeExceedsNetPayable']]);
      expect((await createViaApi(body(order, { refundAmount: '999999999999.99', acknowledgeExceedsNetPayable: true }))).status).toBe(201);
    });

    it('records an unneeded acknowledgement as given, with exceeds false', async () => {
      const order = await makeOrder(app, user, { netPayableAmount: '100.00' });
      const created = await makeRefund(app, user, order, { refundAmount: '5.00', acknowledgeExceedsNetPayable: true, acknowledgePossibleDuplicate: true });
      expect(created.exceedsNetPayable).toBe(false);
      const [audit] = await raw`SELECT after_data FROM audit_logs WHERE entity_type = 'refund' AND action = 'CREATE' AND entity_id = ${created.detail.refund.id}`;
      expect(audit?.after_data).toMatchObject({ exceedsNetPayable: false, acknowledgedExceedsNetPayable: true, possibleDuplicateOf: null, acknowledgedPossibleDuplicate: true });
    });

    it('does not count reversed refunds, and counts the net payable as recorded', async () => {
      const order = await makeOrder(app, user, { netPayableAmount: '100.00' });
      const big = await makeRefund(app, user, order, { refundAmount: '90.00', refundDate: '2026-11-22' });
      await reverseRefund(app.db, user.tenant, big.detail.refund.id, { reason: 'Wrong amount' });
      // The reversed 90.00 no longer counts: 95.00 alone is below the net payable.
      expect((await createViaApi(body(order, { refundAmount: '95.00', refundDate: '2026-11-23' }))).status).toBe(201);
    });

    it('reports every missing acknowledgement at once, the duplicate first, and a partial acknowledgement is not enough', async () => {
      const order = await makeOrder(app, user, { netPayableAmount: '100.00' });
      await makeRefund(app, user, order, { refundAmount: '80.00' });
      const request = body(order, { refundAmount: '80.00' });
      expect(await errorOf(await createViaApi(request))).toEqual([409, 'POSSIBLE_DUPLICATE_REFUND', ['acknowledgePossibleDuplicate', 'acknowledgeExceedsNetPayable']]);
      expect(await errorOf(await createViaApi({ ...request, acknowledgeExceedsNetPayable: true }))).toEqual([409, 'POSSIBLE_DUPLICATE_REFUND', ['acknowledgePossibleDuplicate']]);
      expect(await errorOf(await createViaApi({ ...request, acknowledgePossibleDuplicate: true }))).toEqual([409, 'REFUND_EXCEEDS_NET_PAYABLE', ['acknowledgeExceedsNetPayable']]);
      const created = await createViaApi({ ...request, acknowledgePossibleDuplicate: true, acknowledgeExceedsNetPayable: true });
      expect(created.status).toBe(201);
      const json = await created.json();
      const [audit] = await raw`SELECT after_data FROM audit_logs WHERE entity_type = 'refund' AND action = 'CREATE' AND entity_id = ${json.refund.id}`;
      expect(audit?.after_data).toMatchObject({ exceedsNetPayable: true, acknowledgedExceedsNetPayable: true, acknowledgedPossibleDuplicate: true });
    });
  });

  describe('duplicate review (PRODUCT.md §6.2)', () => {
    it('refuses a second refund with the same amount and date until it is acknowledged, then records both and audits the original', async () => {
      const order = await makeOrder(app, user, { netPayableAmount: '100.00' });
      const first = await makeRefund(app, user, order, { refundAmount: '10.00' });
      const refused = await errorOf(await createViaApi(body(order, { refundAmount: '10.00' })));
      expect(refused).toEqual([409, 'POSSIBLE_DUPLICATE_REFUND', ['acknowledgePossibleDuplicate']]);
      expect(await refundCount()).toBeGreaterThan(0);
      const second = await createViaApi(body(order, { refundAmount: '10.00', acknowledgePossibleDuplicate: true }));
      expect(second.status).toBe(201);
      const json = await second.json();
      const [audit] = await raw`SELECT after_data FROM audit_logs WHERE entity_type = 'refund' AND action = 'CREATE' AND entity_id = ${json.refund.id}`;
      expect(audit?.after_data).toMatchObject({ possibleDuplicateOf: first.detail.refund.id, acknowledgedPossibleDuplicate: true });
      expect((await orderDetail(order)).profit.customerRefunds).toBe('20.00');
    });

    it('a different amount, a different date or another order is not a duplicate', async () => {
      const order = await makeOrder(app, user, { netPayableAmount: '100.00' });
      const other = await makeOrder(app, user, { netPayableAmount: '100.00' });
      await makeRefund(app, user, order, { refundAmount: '10.00', refundDate: '2026-11-23' });
      expect((await createViaApi(body(order, { refundAmount: '10.01', refundDate: '2026-11-23' }))).status).toBe(201);
      expect((await createViaApi(body(order, { refundAmount: '10.00', refundDate: '2026-11-24' }))).status).toBe(201);
      expect((await createViaApi(body(other, { refundAmount: '10.00', refundDate: '2026-11-23' }))).status).toBe(201);
    });

    it('a reversed refund is no longer a duplicate', async () => {
      const order = await makeOrder(app, user, { netPayableAmount: '100.00' });
      const first = await makeRefund(app, user, order, { refundAmount: '10.00' });
      await reverseRefund(app.db, user.tenant, first.detail.refund.id, { reason: 'Entered twice by mistake' });
      expect((await createViaApi(body(order, { refundAmount: '10.00' }))).status).toBe(201);
    });

    it('five identical parallel submissions record one refund and refuse four (a double click or a retry cannot post twice)', async () => {
      const order = await makeOrder(app, user, { netPayableAmount: '100.00' });
      const responses = await Promise.all(Array.from({ length: 5 }, () => createViaApi(body(order, { refundAmount: '7.77' }))));
      const statuses = responses.map((response) => response.status).sort();
      expect(statuses).toEqual([201, 409, 409, 409, 409]);
      for (const response of responses.filter((r) => r.status === 409)) expect((await response.json()).error.code).toBe('POSSIBLE_DUPLICATE_REFUND');
      expect((await orderDetail(order)).profit.customerRefunds).toBe('7.77');
      expect(Number((await raw`SELECT count(*)::int AS n FROM refunds WHERE order_id = ${order.order.id}`)[0]?.n)).toBe(1);
    });
  });

  describe('accounts: Etsy Refunds (A34) and Etsy Refunds Payable (A39)', () => {
    const accountsNamed = (tenant: string, name: string) => raw`SELECT account_type, account_role, currency, is_active FROM financial_accounts WHERE account_id = ${tenant} AND name = ${name}`;
    const reasons = (tenant: string, reason: string) => raw`SELECT after_data FROM audit_logs WHERE account_id = ${tenant} AND entity_type = 'financial_account' AND after_data->>'reason' = ${reason}`;

    it('a new tenant already has Etsy Refunds and gets Etsy Refunds Payable lazily, once, audited, inside the first refund', async () => {
      const fresh = await registerAndOnboard(app, 'Fresh Accounts Shop', 'refunds-fresh');
      const accountId = fresh.tenant.accountId;
      expect(await accountsNamed(accountId, 'Etsy Refunds')).toEqual([{ account_type: 'INCOME', account_role: 'REFUND', currency: 'USD', is_active: true }]);
      expect(await accountsNamed(accountId, 'Etsy Refunds Payable')).toHaveLength(0);
      const order = await makeOrder(app, fresh);
      await makeRefund(app, fresh, order, { refundAmount: '1.00', refundDate: '2026-11-22' });
      await makeRefund(app, fresh, order, { refundAmount: '2.00', refundDate: '2026-11-22' });
      expect(await accountsNamed(accountId, 'Etsy Refunds Payable')).toEqual([{ account_type: 'LIABILITY', account_role: 'UNCLASSIFIED', currency: 'USD', is_active: true }]);
      expect(await accountsNamed(accountId, 'Etsy Refunds')).toHaveLength(1);
      expect(await reasons(accountId, 'etsy_refunds_payable_backfill')).toHaveLength(1);
      expect(await reasons(accountId, 'etsy_refunds_backfill')).toHaveLength(0);
      // 12 starter accounts plus exactly one lazy creation.
      expect(await auditCount(raw, accountId, 'financial_account', 'CREATE')).toBe(13);
    });

    it('a legacy tenant gets both accounts once even when its first refunds race on two orders', async () => {
      const { tenant, order } = await legacy('race');
      const second = await makeOrder(app, tenant);
      const accountId = tenant.tenant.accountId;
      expect(await accountsNamed(accountId, 'Etsy Refunds')).toHaveLength(0);
      const results = await Promise.all([makeRefund(app, tenant, order, { refundAmount: '3.00' }), makeRefund(app, tenant, second, { refundAmount: '4.00' })]);
      expect(results).toHaveLength(2);
      expect(await accountsNamed(accountId, 'Etsy Refunds')).toEqual([{ account_type: 'INCOME', account_role: 'REFUND', currency: 'USD', is_active: true }]);
      expect(await accountsNamed(accountId, 'Etsy Refunds Payable')).toHaveLength(1);
      expect(await reasons(accountId, 'etsy_refunds_backfill')).toHaveLength(1);
      expect(await reasons(accountId, 'etsy_refunds_payable_backfill')).toHaveLength(1);
      // 11 starter accounts (no REFUND) plus the two lazy ones.
      expect(await auditCount(raw, accountId, 'financial_account', 'CREATE')).toBe(13);
      expect(await netBalance(raw, accountId, 'account_role', 'REFUND')).toBe(parseDbMoney('7.00'));
    });

    const blocked = async (label: string, prepare: (tenantId: string) => Promise<void>) => {
      const { tenant, order } = await legacy(label);
      const accountId = tenant.tenant.accountId;
      await prepare(accountId);
      const before = await tenantRowCounts(raw, accountId);
      const response = await createViaApi(body(order), tenant);
      expect(response.status).toBe(422);
      expect((await response.json()).error.code).toBe('LEDGER_ACCOUNT_UNAVAILABLE');
      // Nothing is left behind: not a refund, a journal, an audit row, nor an account created earlier in the transaction.
      expect(await tenantRowCounts(raw, accountId)).toEqual(before);
    };

    it.each([
      ['a same-named UNCLASSIFIED account blocks the lazy Etsy Refunds', (id: string) => raw`INSERT INTO financial_accounts(account_id, name, account_type, account_role, currency) VALUES (${id}, 'Etsy Refunds', 'EXPENSE', 'UNCLASSIFIED', 'USD')`],
      ['an inactive REFUND account is not used and its name blocks a new one', (id: string) => raw`INSERT INTO financial_accounts(account_id, name, account_type, account_role, currency, is_active) VALUES (${id}, 'Etsy Refunds', 'INCOME', 'REFUND', 'USD', false)`],
      ['two active REFUND accounts are ambiguous', (id: string) => raw`INSERT INTO financial_accounts(account_id, name, account_type, account_role, currency) VALUES (${id}, 'Refunds A', 'INCOME', 'REFUND', 'USD'), (${id}, 'Refunds B', 'INCOME', 'REFUND', 'USD')`],
      ['a REFUND account of type EXPENSE is refused (D5 = A needs contra-revenue)', (id: string) => raw`INSERT INTO financial_accounts(account_id, name, account_type, account_role, currency) VALUES (${id}, 'Refund Expense', 'EXPENSE', 'REFUND', 'USD')`],
    ])('fails closed (422) and changes nothing: %s', async (label, prepare) => {
      expect(label).not.toBe('');
      await blocked('blocked', async (id) => { await prepare(id); });
    });

    it('fails closed when Etsy Refunds Payable exists as another type, rolling back the Etsy Refunds created earlier in the same transaction', async () => {
      const { tenant, order } = await legacy('payable-asset');
      const accountId = tenant.tenant.accountId;
      await raw`INSERT INTO financial_accounts(account_id, name, account_type, account_role, currency) VALUES (${accountId}, 'Etsy Refunds Payable', 'ASSET', 'UNCLASSIFIED', 'USD')`;
      const before = await tenantRowCounts(raw, accountId);
      const response = await createViaApi(body(order), tenant);
      expect([response.status, (await response.json()).error.code]).toEqual([422, 'LEDGER_ACCOUNT_UNAVAILABLE']);
      // Etsy Refunds was inserted (and audited) before the payable failed: both are rolled back.
      expect(await accountsNamed(accountId, 'Etsy Refunds')).toHaveLength(0);
      expect(await reasons(accountId, 'etsy_refunds_backfill')).toHaveLength(0);
      expect(await tenantRowCounts(raw, accountId)).toEqual(before);
    });

    it('fails closed when Etsy Refunds Payable is inactive or ambiguous by type', async () => {
      const fresh = await registerAndOnboard(app, 'Inactive Payable Shop', 'refunds-inactive-payable');
      const order = await makeOrder(app, fresh);
      await raw`INSERT INTO financial_accounts(account_id, name, account_type, account_role, currency, is_active) VALUES (${fresh.tenant.accountId}, 'Etsy Refunds Payable', 'LIABILITY', 'UNCLASSIFIED', 'USD', false)`;
      const before = await tenantRowCounts(raw, fresh.tenant.accountId);
      const response = await createViaApi(body(order), fresh);
      expect([response.status, (await response.json()).error.code]).toEqual([422, 'LEDGER_ACCOUNT_UNAVAILABLE']);
      expect(await tenantRowCounts(raw, fresh.tenant.accountId)).toEqual(before);
    });
  });

  describe('atomic rollback', () => {
    it('a transaction rolled back after the refund was recorded leaves no refund, journal, audit row or lazy account', async () => {
      const { tenant, order } = await legacy('rollback');
      const accountId = tenant.tenant.accountId;
      const before = await tenantRowCounts(raw, accountId);
      const holder = postgres(testDatabaseUrl(), { max: 1, onnotice: () => undefined });
      try {
        await holder`BEGIN`;
        const inside = await createRefundInTransaction(drizzle(holder, { schema }), tenant.tenant, { orderId: order.order.id, refundType: 'FULL', refundAmount: '9.00', refundDate: REFUND_DATE });
        expect(inside.detail.refund.effectiveStatus).toBe('RECORDED');
        await holder`ROLLBACK`;
      } finally {
        await holder.end();
      }
      expect(await tenantRowCounts(raw, accountId)).toEqual(before);
      expect((await orderDetail(order, tenant)).profit.customerRefunds).toBe('0.00');
      // A retry still works and creates exactly one of everything.
      const retry = await makeRefund(app, tenant, order, { refundAmount: '9.00' });
      expect(await journalOfRefund(raw, accountId, retry.detail.refund.id)).toHaveLength(1);
    });
  });

  describe('posted refunds are immutable', () => {
    it('refuses raw UPDATE and DELETE of the refund and of its journal', async () => {
      const order = await makeOrder(app, user);
      const created = await makeRefund(app, user, order);
      const [entry] = await journalOfRefund(raw, tenantId(), created.detail.refund.id);
      await expect(raw`UPDATE refunds SET refund_amount = 1 WHERE id = ${created.detail.refund.id}`).rejects.toThrow(/Posted financial sources are immutable/);
      await expect(raw`UPDATE refunds SET notes = 'edited' WHERE id = ${created.detail.refund.id}`).rejects.toThrow(/Posted financial sources are immutable/);
      await expect(raw`DELETE FROM refunds WHERE id = ${created.detail.refund.id}`).rejects.toThrow(/Posted financial sources are immutable/);
      await expect(raw`UPDATE journal_entries SET description = 'edited' WHERE id = ${entry?.id}`).rejects.toThrow(/immutable/);
      await expect(raw`DELETE FROM journal_entries WHERE id = ${entry?.id}`).rejects.toThrow(/immutable/);
      await expect(raw`UPDATE journal_lines SET debit_amount = 1 WHERE journal_entry_id = ${entry?.id} AND debit_amount > 0`).rejects.toThrow(/immutable/);
      expect((await raw`SELECT refund_amount::text AS amount FROM refunds WHERE id = ${created.detail.refund.id}`)[0]?.amount).toBe('10.0000');
    });
  });

  describe('reversal', () => {
    it('posts the exact opposite entry, keeps the refund row, derives REVERSED and restores profit', async () => {
      const order = await makeOrder(app, user, { netPayableAmount: '100.00' });
      const created = await makeRefund(app, user, order, { refundAmount: '25.50' });
      const refundId = created.detail.refund.id;
      const [rowBefore] = await raw`SELECT * FROM refunds WHERE id = ${refundId}`;
      expect((await orderDetail(order)).profit).toMatchObject({ customerRefunds: '25.50', directProfit: '74.50' });

      const response = await refundRoute('reverse', refundId, { body: { reason: '  Buyer withdrew the claim  ' } });
      expect(response.status).toBe(200);
      const json = await response.json();
      expect(json).toMatchObject({ alreadyReversed: false, canReverse: false, refund: { effectiveStatus: 'REVERSED' } });

      const entries = await journalOfRefund(raw, tenantId(), refundId);
      expect(entries).toHaveLength(2);
      const original = entries.find((entry) => entry.source_event === 'INITIAL');
      const reversal = entries.find((entry) => entry.source_event === 'REVERSAL');
      expect(original).toMatchObject({ status: 'FINALIZED' });
      expect(reversal).toMatchObject({ status: 'FINALIZED', reversal_of_entry_id: original?.id, idempotency_key: `refund:${refundId}:REVERSAL` });
      expect(await linesOfEntry(raw, reversal?.id as string)).toEqual([
        { name: 'Etsy Refunds Payable', account_role: 'UNCLASSIFIED', account_type: 'LIABILITY', debit: '25.5000', credit: '0.0000' },
        { name: 'Etsy Refunds', account_role: 'REFUND', account_type: 'INCOME', debit: '0.0000', credit: '25.5000' },
      ]);
      // The original entry and the refund row are never touched.
      expect((await raw`SELECT * FROM refunds WHERE id = ${refundId}`)[0]).toEqual(rowBefore);
      expect((await raw`SELECT status FROM journal_entries WHERE id = ${original?.id}`)[0]?.status).toBe('FINALIZED');
      const [audit] = await raw`SELECT before_data, after_data FROM audit_logs WHERE account_id = ${tenantId()} AND entity_type = 'refund' AND action = 'REVERSE' AND entity_id = ${refundId}`;
      expect(audit?.before_data).toEqual({ journalEntryId: original?.id });
      expect(audit?.after_data).toEqual({ reversalEntryId: reversal?.id, reason: 'Buyer withdrew the claim' });
      expect(await auditCount(raw, tenantId(), 'refund', 'CREATE', refundId)).toBe(1);
      expect((await orderDetail(order)).profit).toMatchObject({ customerRefunds: '0.00', directProfit: '100.00' });
      expect((await orderDetail(order)).refunds).toEqual([expect.objectContaining({ refundId, effectiveStatus: 'REVERSED' })]);
      expect((await refundRoute('get', refundId)).status).toBe(200);
    });

    it('is idempotent: a repeat posts and audits nothing more', async () => {
      const order = await makeOrder(app, user);
      const created = await makeRefund(app, user, order);
      const first = await reverseRefund(app.db, user.tenant, created.detail.refund.id, { reason: 'First reason' });
      const journals = await journalEntryCount(raw, tenantId());
      const second = await reverseRefund(app.db, user.tenant, created.detail.refund.id, { reason: 'Second reason' });
      expect([first.alreadyReversed, second.alreadyReversed]).toEqual([false, true]);
      expect(await journalEntryCount(raw, tenantId())).toBe(journals);
      expect(await auditCount(raw, tenantId(), 'refund', 'REVERSE', created.detail.refund.id)).toBe(1);
    });

    it('five concurrent reversals produce exactly one reversal and one audit entry', async () => {
      const order = await makeOrder(app, user);
      const created = await makeRefund(app, user, order);
      const results = await Promise.all(Array.from({ length: 5 }, () => reverseRefund(app.db, user.tenant, created.detail.refund.id, { reason: 'Concurrent' })));
      expect(results.filter((result) => !result.alreadyReversed)).toHaveLength(1);
      expect(await journalOfRefund(raw, tenantId(), created.detail.refund.id)).toHaveLength(2);
      expect(await auditCount(raw, tenantId(), 'refund', 'REVERSE', created.detail.refund.id)).toBe(1);
    });

    it('requires a reason that is trimmed, at most 500 characters and free of email and phone numbers, and changes nothing otherwise', async () => {
      const order = await makeOrder(app, user);
      const created = await makeRefund(app, user, order);
      const id = created.detail.refund.id;
      const journals = await journalEntryCount(raw, tenantId());
      for (const bad of [{}, { reason: '' }, { reason: '   ' }, { reason: 'x'.repeat(501) }, { reason: 'mail jane@example.com' }, { reason: 'call +92 300 1234567' }, { reason: 'ok', accountId: tenantId() }]) {
        const response = await refundRoute('reverse', id, { body: bad });
        expect([response.status, (await response.json()).error.code]).toEqual([400, 'INVALID_REQUEST']);
      }
      expect(await journalEntryCount(raw, tenantId())).toBe(journals);
      expect((await refundRoute('reverse', id, { body: { reason: 'x'.repeat(500) } })).status).toBe(200);
    });

    it('answers 404 for an unknown refund and 409 REFUND_HAS_NO_POSTING for a row that was never posted (raw SQL only)', async () => {
      expect((await refundRoute('reverse', MISSING, { body: { reason: 'x' } })).status).toBe(404);
      const order = await makeOrder(app, user);
      const [orphan] = await raw`INSERT INTO refunds(account_id, order_id, refund_date, refund_amount, currency, refund_type)
        VALUES (${tenantId()}, ${order.order.id}, now(), 5, 'USD', 'OTHER') RETURNING id`;
      const before = await tenantRowCounts(raw, tenantId());
      expect(await errorOf(await refundRoute('reverse', orphan?.id as string, { body: { reason: 'x' } }))).toEqual([409, 'REFUND_HAS_NO_POSTING', undefined]);
      expect(await tenantRowCounts(raw, tenantId())).toEqual(before);
      // Never counted, never reversible: profit ignores it and the view says so.
      const detail = await orderDetail(order);
      expect(detail.profit.customerRefunds).toBe('0.00');
      expect(detail.refunds).toEqual([expect.objectContaining({ refundId: orphan?.id, effectiveStatus: 'NOT_POSTED' })]);
      expect((await getRefundDetail(app.db, user.tenant, orphan?.id as string)).canReverse).toBe(false);
    });

    it('is allowed whatever the order status is, even for an order cancelled outside the application', async () => {
      const order = await makeOrder(app, user);
      const created = await makeRefund(app, user, order);
      await raw`UPDATE orders SET status = 'CANCELLED' WHERE id = ${order.order.id}`;
      const result = await reverseRefund(app.db, user.tenant, created.detail.refund.id, { reason: 'Cleaning up' });
      expect(result.alreadyReversed).toBe(false);
    });
  });

  describe('profit', () => {
    it('subtracts every unreversed refund once and ignores reversed and unposted ones', async () => {
      const order = await makeOrder(app, user, { netPayableAmount: '100.00' });
      const a = await makeRefund(app, user, order, { refundAmount: '10.00', refundDate: '2026-11-21' });
      await makeRefund(app, user, order, { refundAmount: '20.00', refundDate: '2026-11-22' });
      await makeRefund(app, user, order, { refundAmount: '30.00', refundDate: '2026-11-23' });
      await raw`INSERT INTO refunds(account_id, order_id, refund_date, refund_amount, currency, refund_type) VALUES (${tenantId()}, ${order.order.id}, now(), 40, 'USD', 'OTHER')`;
      expect((await orderDetail(order)).profit).toMatchObject({ customerRefunds: '60.00', directProfit: '40.00' });
      await reverseRefund(app.db, user.tenant, a.detail.refund.id, { reason: 'Corrected' });
      expect((await orderDetail(order)).profit).toMatchObject({ customerRefunds: '50.00', directProfit: '50.00' });
    });

    it('is exact with fractional cents: refunds of 0.10 and 0.20 on a 0.30 order leave exactly 0', async () => {
      const order = await makeOrder(app, user, { netPayableAmount: '0.30' });
      await makeRefund(app, user, order, { refundAmount: '0.10' });
      await makeRefund(app, user, order, { refundAmount: '0.20' });
      expect((await orderDetail(order)).profit).toMatchObject({ customerRefunds: '0.30', refundsExceedNetPayable: false, directProfit: '0.00' });
    });

    it('does not fan out against purchase lines and expenses: 2 items, 2 purchase lines, 2 expenses and 2 refunds', async () => {
      const order = await makeOrder(app, user, { netPayableAmount: '100.00' });
      const supplier = await makeSupplier(app, user);
      const purchase = await makeDraftPurchase(app, user, supplier.id, order);
      await confirmPurchase(app.db, user.tenant, purchase.purchase.id);
      for (const amount of ['4.25', '1.75']) await confirmExpense(app.db, user.tenant, (await makeDirectExpense(app, user, order, { amount })).expense.id);
      await makeRefund(app, user, order, { refundAmount: '10.00', refundDate: '2026-11-22' });
      await makeRefund(app, user, order, { refundAmount: '20.00', refundDate: '2026-11-23' });
      // 100 - 30 refunds - 25.25 purchase - 6.00 expenses = 38.75, each counted once.
      expect((await orderDetail(order)).profit).toEqual({
        netPayable: '100.00', revenue: '100.00', revenueExcluded: false, customerRefunds: '30.00', refundsExceedNetPayable: false,
        confirmedSupplierCosts: '25.25', draftSupplierCosts: '0.00', confirmedDirectExpenses: '6.00', draftDirectExpenses: '0.00', directProfit: '38.75',
        includesExpenses: true, includesCustomerRefunds: true, supplierRefunds: '0.00', includesSupplierRefunds: true, includesRefundAdjustments: false,
      });
    });

    it('lists the order with the same profit figures', async () => {
      const order = await makeOrder(app, user, { netPayableAmount: '100.00' });
      await makeRefund(app, user, order, { refundAmount: '12.34' });
      const list = await (await callRoute(routes.orders.list, apiRequest(app, '/api/v1/orders', { cookie: user.cookie, query: '?limit=100' }))).json();
      const row = list.items.find((item: { id: string }) => item.id === order.order.id);
      expect(row.profit).toMatchObject({ customerRefunds: '12.34', directProfit: '87.66', includesCustomerRefunds: true });
    });
  });

  describe('order detail, editing and the unbalanced-ledger guard', () => {
    it('does not offer CANCELLED while refunds are unreversed, and offers it again after the reversal', async () => {
      const order = await makeOrder(app, user);
      expect((await orderDetail(order)).allowedNextStatuses).toEqual(['SUPPLIER_ORDERED', 'CANCELLED']);
      const created = await makeRefund(app, user, order);
      const blocked = await orderDetail(order);
      expect(blocked.allowedNextStatuses).toEqual(['SUPPLIER_ORDERED']);
      expect(blocked.cancelBlockedReason).toMatch(/Reverse them first/);
      await reverseRefund(app.db, user.tenant, created.detail.refund.id, { reason: 'Cancelled instead' });
      const reopened = await orderDetail(order);
      expect(reopened.allowedNextStatuses).toEqual(['SUPPLIER_ORDERED', 'CANCELLED']);
      expect(reopened.cancelBlockedReason).toBeNull();
    });

    it('rejects moving the order date after a refund (ORDER_DATE_AFTER_REFUND) and allows it for an earlier date or a reversed refund', async () => {
      const order = await makeOrder(app, user, { orderDate: '2026-11-20' });
      const created = await makeRefund(app, user, order, { refundDate: '2026-11-23' });
      const call = (orderDate: string) => callRoute(routes.orders.patch, apiRequest(app, `/api/v1/orders/${order.order.id}`, { method: 'PATCH', cookie: user.cookie, body: { orderDate } }), { orderId: order.order.id });
      const before = await tenantRowCounts(raw, tenantId());
      expect(await errorOf(await call('2026-11-24'))).toEqual([422, 'ORDER_DATE_AFTER_REFUND', ['orderDate']]);
      expect(await tenantRowCounts(raw, tenantId())).toEqual(before);
      expect((await orderDetail(order)).order.orderDate).toBe('2026-11-20');
      expect((await call('2026-11-23')).status).toBe(200);
      expect((await call('2026-11-19')).status).toBe(200);
      await reverseRefund(app.db, user.tenant, created.detail.refund.id, { reason: 'Reversed' });
      expect((await call('2026-11-28')).status).toBe(200);
    });

    it('a raw NOT_POSTED refund is not a duplicate: the same amount and date records without an acknowledgement', async () => {
      const order = await makeOrder(app, user, { netPayableAmount: '100.00' });
      // 2026-11-23 in Asia/Karachi is 2026-11-22T19:00:00Z; the raw row has no posting, so it is never a duplicate.
      await raw`INSERT INTO refunds(account_id, order_id, refund_date, refund_amount, currency, refund_type)
        VALUES (${tenantId()}, ${order.order.id}, '2026-11-22T19:00:00Z', 10, 'USD', 'OTHER')`;
      const response = await createViaApi(body(order, { refundAmount: '10.00', refundDate: REFUND_DATE }));
      expect(response.status).toBe(201);
      const json = await response.json();
      const [audit] = await raw`SELECT after_data FROM audit_logs WHERE entity_type = 'refund' AND action = 'CREATE' AND entity_id = ${json.refund.id}`;
      expect(audit?.after_data).toMatchObject({ possibleDuplicateOf: null, acknowledgedPossibleDuplicate: false });
    });

    it('a raw NOT_POSTED refund dated after a new order date does not trigger ORDER_DATE_AFTER_REFUND', async () => {
      const order = await makeOrder(app, user, { orderDate: '2026-11-20' });
      await raw`INSERT INTO refunds(account_id, order_id, refund_date, refund_amount, currency, refund_type)
        VALUES (${tenantId()}, ${order.order.id}, '2026-11-21T19:00:00Z', 5, 'USD', 'OTHER')`;
      const response = await callRoute(routes.orders.patch, apiRequest(app, `/api/v1/orders/${order.order.id}`, { method: 'PATCH', cookie: user.cookie, body: { orderDate: '2026-11-25' } }), { orderId: order.order.id });
      expect(response.status).toBe(200);
      expect((await orderDetail(order)).order.orderDate).toBe('2026-11-25');
    });

    it('lowering the net payable below the refunds is not blocked: the flag shows it (default pending owner objection)', async () => {
      const order = await makeOrder(app, user, { netPayableAmount: '100.00' });
      await makeRefund(app, user, order, { refundAmount: '60.00' });
      const response = await callRoute(routes.orders.patch, apiRequest(app, `/api/v1/orders/${order.order.id}`, { method: 'PATCH', cookie: user.cookie, body: { netPayableAmount: '50.00' } }), { orderId: order.order.id });
      expect(response.status).toBe(200);
      expect((await response.json()).profit).toMatchObject({ netPayable: '50.00', customerRefunds: '60.00', refundsExceedNetPayable: true, directProfit: '-10.00' });
    });

    it('keeps the ledger balanced per currency after refunds and reversals', async () => {
      const order = await makeOrder(app, user);
      const created = await makeRefund(app, user, order, { refundAmount: '3.33' });
      await reverseRefund(app.db, user.tenant, created.detail.refund.id, { reason: 'Balanced check' });
      await makeRefund(app, user, order, { refundAmount: '4.44', refundDate: '2026-11-25' });
      const unbalanced = await raw`
        SELECT e.id FROM journal_entries e JOIN journal_lines l ON l.journal_entry_id = e.id
        WHERE e.account_id = ${tenantId()} AND e.status = 'FINALIZED'
        GROUP BY e.id HAVING sum(l.debit_amount) <> sum(l.credit_amount)`;
      expect(unbalanced).toHaveLength(0);
      expect(await raw`SELECT 1 FROM journal_lines l JOIN journal_entries e ON e.id = l.journal_entry_id WHERE e.account_id = ${tenantId()} AND l.currency <> e.currency`).toHaveLength(0);
    });
  });

  describe('the API', () => {
    it('GET returns the refund and whether it can be reversed; unknown and malformed IDs answer 404', async () => {
      const order = await makeOrder(app, user);
      const created = await makeRefund(app, user, order);
      const response = await refundRoute('get', created.detail.refund.id);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe(NO_STORE);
      expect(await response.json()).toMatchObject({ canReverse: true, refund: { id: created.detail.refund.id, refundType: 'PARTIAL' } });
      expect((await refundRoute('get', MISSING)).status).toBe(404);
      expect((await refundRoute('get', 'not-a-uuid')).status).toBe(404);
    });

    it('creating through the service twice in a row with the same body is protected by the duplicate review, not by a client key', async () => {
      const order = await makeOrder(app, user);
      await createRefund(app.db, user.tenant, { orderId: order.order.id, refundType: 'FULL', refundAmount: '2.00', refundDate: REFUND_DATE });
      await expect(createRefund(app.db, user.tenant, { orderId: order.order.id, refundType: 'FULL', refundAmount: '2.00', refundDate: REFUND_DATE }))
        .rejects.toMatchObject({ kind: 'conflict', code: 'POSSIBLE_DUPLICATE_REFUND' });
    });
  });
});
