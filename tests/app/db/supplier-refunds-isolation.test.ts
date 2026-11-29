import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type postgres from 'postgres';
import { eq } from 'drizzle-orm';
import { supplierRefunds } from '@/db/schema';
import type { AppContainer } from '@/server/container';
import { supplierRefundSummaryByOrder } from '@/server/dal/order-profit';
import {
  findDuplicateSupplierRefund, findSupplierRefundByReference, findSupplierRefundDetailRow, findSupplierRefundForUpdate,
  insertSupplierRefund, listSupplierRefundsForPurchase, unreversedSupplierRefundTotal,
} from '@/server/dal/supplier-refunds';
import { tenantScope, TenantScopeViolationError, type TenantTable, type TenantUpdate } from '@/server/dal/tenant-scope';
import { getPostgresErrorCode, PG_FOREIGN_KEY_VIOLATION } from '@/server/db/errors';
import { getOrderDetail, listOrders } from '@/server/orders/service';
import { getPurchaseDetail, reversePurchase } from '@/server/purchases/service';
import { reverseSupplierRefund, type CreateSupplierRefundResult } from '@/server/supplier-refunds/service';
import { hasTestDatabase } from '../support/database';
import { apiRequest, apiRoutes, callRoute, createTestApp, registerAndOnboard, registerAndSignIn, type ApiCallOptions, type OnboardedUser } from '../support/app';
import { linesOfEntry } from '../support/expenses';
import { openRaw } from '../support/phase2';
import { journalOfSupplierRefund, makeConfirmedPurchase, makeSupplierRefund, SUPPLIER_REFUND_DATE, tenantRowCounts } from '../support/supplier-refunds';

const MISSING = '00000000-0000-4000-8000-0000000000fd';

describe.skipIf(!hasTestDatabase)('supplier refunds tenant isolation', () => {
  let app: AppContainer;
  let raw: postgres.Sql;
  let routes: ReturnType<typeof apiRoutes>;
  let a: OnboardedUser;
  let b: OnboardedUser;
  let bPurchaseId: string;
  let bOrderId: string;
  let bRefund: CreateSupplierRefundResult;
  let bReversed: CreateSupplierRefundResult;

  beforeAll(async () => {
    app = createTestApp();
    raw = openRaw();
    routes = apiRoutes(app);
    a = await registerAndOnboard(app, 'Supplier Refund Isolation A', 'srefiso-a');
    b = await registerAndOnboard(app, 'Supplier Refund Isolation B', 'srefiso-b');
    const setup = await makeConfirmedPurchase(app, b);
    bPurchaseId = setup.purchase.purchase.id;
    bOrderId = setup.order.order.id;
    bRefund = await makeSupplierRefund(app, b, bPurchaseId, { refundAmount: '11.11', refundDate: '2026-11-22', externalReference: 'B-REF-1111' });
    bReversed = await makeSupplierRefund(app, b, bPurchaseId, { refundAmount: '2.22', refundDate: '2026-11-24' });
    await reverseSupplierRefund(app.db, b.tenant, bReversed.detail.supplierRefund.id, { reason: 'Setup reversal' });
    const own = await makeConfirmedPurchase(app, a);
    await makeSupplierRefund(app, a, own.purchase.purchase.id, { refundAmount: '9.99' });
  });
  afterAll(async () => {
    await raw?.end();
    await app?.close();
  });

  type Handler = Parameters<typeof callRoute>[0];
  const call = (handler: Handler, who: OnboardedUser | null, path: string, options: ApiCallOptions = {}, params: Record<string, string> = {}) =>
    callRoute(handler, apiRequest(app, path, { cookie: who?.cookie, ...options }), params);
  async function snapshot(response: Response) {
    return { status: response.status, body: await response.json() };
  }
  const snapshotB = async () => ({
    refunds: await raw`SELECT id, refund_amount::text AS amount FROM supplier_refunds WHERE account_id = ${b.tenant.accountId} ORDER BY id`,
    journals: Number((await raw`SELECT count(*)::int AS n FROM journal_entries WHERE account_id = ${b.tenant.accountId}`)[0]?.n),
  });

  describe('API: another tenant looks exactly like a missing record', () => {
    it('reads', async () => {
      for (const id of [bRefund.detail.supplierRefund.id, bReversed.detail.supplierRefund.id]) {
        const foreign = await snapshot(await call(routes.supplierRefunds.get, a, `/api/v1/supplier-refunds/${id}`, {}, { supplierRefundId: id }));
        const missing = await snapshot(await call(routes.supplierRefunds.get, a, `/api/v1/supplier-refunds/${MISSING}`, {}, { supplierRefundId: MISSING }));
        expect(foreign.status).toBe(404);
        expect(foreign).toEqual(missing);
      }
    });

    it('reverse changes nothing and answers like a missing record', async () => {
      for (const id of [bRefund.detail.supplierRefund.id, bReversed.detail.supplierRefund.id]) {
        const before = await snapshotB();
        const foreign = await snapshot(await call(routes.supplierRefunds.reverse, a, `/api/v1/supplier-refunds/${id}/reverse`, { method: 'POST', body: { reason: 'hijack' } }, { supplierRefundId: id }));
        const missing = await snapshot(await call(routes.supplierRefunds.reverse, a, `/api/v1/supplier-refunds/${MISSING}/reverse`, { method: 'POST', body: { reason: 'hijack' } }, { supplierRefundId: MISSING }));
        expect(foreign.status).toBe(404);
        expect(foreign).toEqual(missing);
        expect(await snapshotB()).toEqual(before);
      }
    });

    it('purchase detail and list show only the caller’s refunded amounts', async () => {
      const foreign = await snapshot(await call(routes.purchases.get, a, `/api/v1/purchases/${bPurchaseId}`, {}, { purchaseId: bPurchaseId }));
      const missing = await snapshot(await call(routes.purchases.get, a, `/api/v1/purchases/${MISSING}`, {}, { purchaseId: MISSING }));
      expect(foreign.status).toBe(404);
      expect(foreign).toEqual(missing);
      const own = await getPurchaseDetail(app.db, b.tenant, bPurchaseId);
      expect(own.purchase.supplierRefunded).toBe('11.11');
      expect(own.refundableAmount).toBe('14.14');
      const listed = await (await call(routes.purchases.list, a, '/api/v1/purchases', { query: '?limit=100' })).json();
      expect(listed.items.some((item: { id: string }) => item.id === bPurchaseId)).toBe(false);
      expect(listed.items.every((item: { supplierRefunded: string }) => item.supplierRefunded !== '11.11')).toBe(true);
    });

    it('order detail and list show only the caller’s supplier refunds', async () => {
      const foreign = await snapshot(await call(routes.orders.get, a, `/api/v1/orders/${bOrderId}`, {}, { orderId: bOrderId }));
      const missing = await snapshot(await call(routes.orders.get, a, `/api/v1/orders/${MISSING}`, {}, { orderId: MISSING }));
      expect(foreign.status).toBe(404);
      expect(foreign).toEqual(missing);
      const own = await getOrderDetail(app.db, b.tenant, bOrderId);
      expect(own.profit.supplierRefunds).toBe('11.11');
      const aList = await listOrders(app.db, a.tenant, { offset: 0, limit: 100 });
      expect(aList.items.some((item) => item.id === bOrderId)).toBe(false);
      expect(aList.items.every((item) => item.profit.supplierRefunds !== '11.11')).toBe(true);
    });

    it('reversing another tenant’s purchase answers 404, identical to an unknown purchase, and does not reveal the refund', async () => {
      const before = await snapshotB();
      const foreign = await snapshot(await call(routes.purchases.reverse, a, `/api/v1/purchases/${bPurchaseId}/reverse`, { method: 'POST', body: { reason: 'hijack' } }, { purchaseId: bPurchaseId }));
      const missing = await snapshot(await call(routes.purchases.reverse, a, `/api/v1/purchases/${MISSING}/reverse`, { method: 'POST', body: { reason: 'hijack' } }, { purchaseId: MISSING }));
      expect(foreign.status).toBe(404);
      expect(foreign).toEqual(missing);
      expect(JSON.stringify(foreign.body)).not.toContain('11.11');
      expect(JSON.stringify(foreign.body)).not.toContain(bRefund.detail.supplierRefund.id);
      expect(await snapshotB()).toEqual(before);
      await expect(reversePurchase(app.db, b.tenant, bPurchaseId, { reason: 'Still blocked' })).rejects.toMatchObject({ code: 'PURCHASE_HAS_SUPPLIER_REFUNDS' });
    });
  });

  describe('API: a foreign purchase answers 422 exactly like an unknown one', () => {
    it('creates nothing for either tenant', async () => {
      const before = await snapshotB();
      const aBefore = await tenantRowCounts(raw, a.tenant.accountId);
      const request = (purchaseId: string) => ({ purchaseId, refundAmount: '5.00', refundDate: SUPPLIER_REFUND_DATE });
      const foreign = await snapshot(await call(routes.supplierRefunds.create, a, '/api/v1/supplier-refunds', { method: 'POST', body: request(bPurchaseId) }));
      const missing = await snapshot(await call(routes.supplierRefunds.create, a, '/api/v1/supplier-refunds', { method: 'POST', body: request(MISSING) }));
      expect(foreign.status).toBe(422);
      expect(foreign.body.error).toMatchObject({ code: 'PURCHASE_NOT_FOUND', fields: ['purchaseId'] });
      expect(foreign).toEqual(missing);
      expect(await tenantRowCounts(raw, a.tenant.accountId)).toEqual(aBefore);
      expect(await snapshotB()).toEqual(before);
    });

    it('rejects forged tenant fields on every write', async () => {
      const own = await makeConfirmedPurchase(app, a);
      const base = { purchaseId: own.purchase.purchase.id, refundAmount: '1.00', refundDate: SUPPLIER_REFUND_DATE };
      const cases: Array<[string, Handler, string, Record<string, unknown>, Record<string, string>]> = [
        ['create accountId', routes.supplierRefunds.create, '/api/v1/supplier-refunds', { ...base, accountId: b.tenant.accountId }, {}],
        ['create tenantId', routes.supplierRefunds.create, '/api/v1/supplier-refunds', { ...base, tenantId: b.tenant.accountId }, {}],
        ['reverse', routes.supplierRefunds.reverse, `/api/v1/supplier-refunds/${bRefund.detail.supplierRefund.id}/reverse`, { reason: 'x', account_id: b.tenant.accountId }, { supplierRefundId: bRefund.detail.supplierRefund.id }],
      ];
      for (const [label, handler, path, body, params] of cases) {
        const response = await call(handler, a, path, { method: 'POST', body }, params);
        const json = await response.json();
        expect(response.status, label).toBe(400);
        expect(JSON.stringify(json), label).not.toContain(b.tenant.accountId);
      }
    });

    it('A’s refund posts only to A’s accounts', async () => {
      const own = await makeConfirmedPurchase(app, a);
      const mine = await makeSupplierRefund(app, a, own.purchase.purchase.id, { refundAmount: '4.00', refundDate: '2026-11-26' });
      const [entry] = await journalOfSupplierRefund(raw, a.tenant.accountId, mine.detail.supplierRefund.id);
      expect(await linesOfEntry(raw, entry?.id as string)).toHaveLength(2);
      expect(await raw`SELECT 1 FROM journal_lines l JOIN financial_accounts fa ON fa.id = l.financial_account_id WHERE l.journal_entry_id = ${entry?.id} AND fa.account_id <> ${a.tenant.accountId}`).toHaveLength(0);
    });
  });

  describe('API: authentication and Origin on every supplier-refund route', () => {
    const everyRoute = (): Array<[string, Handler, 'GET' | 'POST', string, Record<string, string>]> => [
      ['create', routes.supplierRefunds.create, 'POST', '/api/v1/supplier-refunds', {}],
      ['get', routes.supplierRefunds.get, 'GET', `/api/v1/supplier-refunds/${MISSING}`, { supplierRefundId: MISSING }],
      ['reverse', routes.supplierRefunds.reverse, 'POST', `/api/v1/supplier-refunds/${MISSING}/reverse`, { supplierRefundId: MISSING }],
    ];

    it('answers 401 without a session', async () => {
      for (const [label, handler, method, path, params] of everyRoute()) {
        const response = await call(handler, null, path, { method, body: method === 'GET' ? undefined : {} }, params);
        expect(response.status, label).toBe(401);
        expect(response.headers.get('cache-control'), label).toBe('private, no-store');
      }
    });

    it('answers 409 for a signed-in user who has not created a business', async () => {
      const fresh = await registerAndSignIn(app, 'srefiso-fresh');
      for (const [label, handler, method, path, params] of everyRoute()) {
        const response = await callRoute(handler, apiRequest(app, path, { method, cookie: fresh.cookie, body: method === 'GET' ? undefined : {} }), params);
        expect(response.status, label).toBe(409);
      }
    });

    it('answers 403 to a state-changing request from another origin or without one', async () => {
      const before = await snapshotB();
      for (const [label, handler, method, path, params] of everyRoute().filter(([, , method]) => method !== 'GET')) {
        const response = await call(handler, b, path, { method, body: {}, origin: 'https://evil.example' }, params);
        expect(response.status, label).toBe(403);
      }
      const withoutOrigin = await call(routes.supplierRefunds.reverse, b, `/api/v1/supplier-refunds/${bRefund.detail.supplierRefund.id}/reverse`, { method: 'POST', body: { reason: 'x' }, origin: null }, { supplierRefundId: bRefund.detail.supplierRefund.id });
      expect(withoutOrigin.status).toBe(403);
      expect(await snapshotB()).toEqual(before);
    });
  });

  describe('data layer', () => {
    const scopeA = () => tenantScope(app.db, a.tenant);

    async function assertIsolated<T extends TenantTable & { id: never }>(label: string, table: T, id: string, values: TenantUpdate<T>) {
      const idColumn = (table as unknown as { id: Parameters<typeof eq>[0] }).id;
      const target = eq(idColumn, id);
      expect(await scopeA().select(table, target), `${label} select`).toEqual([]);
      expect(await scopeA().update(table, values, target), `${label} update`).toEqual([]);
      expect(await scopeA().delete(table, target), `${label} delete`).toEqual([]);
      expect(await tenantScope(app.db, b.tenant).select(table, target), `${label} still present for its owner`).toHaveLength(1);
    }

    it('supplierRefunds: select, update and delete answer like missing rows', async () => {
      await assertIsolated('supplier refunds', supplierRefunds as never, bRefund.detail.supplierRefund.id, { notes: 'hijack' } as never);
    });

    it('every supplier-refund data-access function never sees another tenant’s rows, and no aggregate leaks', async () => {
      const scope = scopeA();
      const refundDate = new Date('2026-11-21T19:00:00Z');
      expect(await findSupplierRefundForUpdate(scope, bRefund.detail.supplierRefund.id)).toBeNull();
      expect(await findSupplierRefundDetailRow(scope, bRefund.detail.supplierRefund.id)).toBeNull();
      expect(await listSupplierRefundsForPurchase(scope, bPurchaseId)).toEqual([]);
      expect(await findSupplierRefundByReference(scope, bPurchaseId, 'B-REF-1111')).toBeNull();
      expect(await findDuplicateSupplierRefund(scope, bPurchaseId, '11.1100', refundDate)).toBeNull();
      expect(await unreversedSupplierRefundTotal(scope, bPurchaseId)).toBe('0');
      expect((await supplierRefundSummaryByOrder(scope, [bOrderId])).size).toBe(0);
      const own = tenantScope(app.db, b.tenant);
      expect(await findSupplierRefundDetailRow(own, bRefund.detail.supplierRefund.id)).toMatchObject({ id: bRefund.detail.supplierRefund.id, posted: true, reversed: false });
      expect(await listSupplierRefundsForPurchase(own, bPurchaseId)).toHaveLength(2);
      expect(await findDuplicateSupplierRefund(own, bPurchaseId, '11.1100', refundDate)).toBe(bRefund.detail.supplierRefund.id);
      expect(await findSupplierRefundByReference(own, bPurchaseId, 'B-REF-1111')).toBe(bRefund.detail.supplierRefund.id);
      expect(await unreversedSupplierRefundTotal(own, bPurchaseId)).toBe('11.1100');
      expect((await supplierRefundSummaryByOrder(own, [bOrderId])).get(bOrderId)).toEqual({ supplierRefunds: '11.1100' });
    });

    it('INSERT refuses caller-supplied tenant keys and a link to another tenant’s purchase', async () => {
      const forged = { supplierPurchaseId: bPurchaseId, refundDate: new Date(), refundAmount: '1', currency: 'USD', accountId: b.tenant.accountId };
      await expect(scopeA().insert(supplierRefunds, [forged as never])).rejects.toBeInstanceOf(TenantScopeViolationError);
      const own = await makeConfirmedPurchase(app, a);
      const fk = async (run: () => Promise<unknown>) => getPostgresErrorCode(await run().then(() => null, (error: unknown) => error));
      expect(await fk(() => insertSupplierRefund(scopeA(), { supplierPurchaseId: bPurchaseId, refundDate: new Date(), refundAmount: '1', currency: 'USD' }))).toBe(PG_FOREIGN_KEY_VIOLATION);
      const inserted = await insertSupplierRefund(scopeA(), { supplierPurchaseId: own.purchase.purchase.id, refundDate: new Date(), refundAmount: '1', currency: 'USD' });
      expect(inserted.accountId).toBe(a.tenant.accountId);
      await scopeA().delete(supplierRefunds, eq(supplierRefunds.id, inserted.id));
    });
  });
});
