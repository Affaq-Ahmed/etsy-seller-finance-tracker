import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type postgres from 'postgres';
import { eq } from 'drizzle-orm';
import { refunds } from '@/db/schema';
import type { AppContainer } from '@/server/container';
import { lockOrdersForUpdate } from '@/server/dal/orders';
import { refundSummaryByOrder } from '@/server/dal/order-profit';
import {
  earliestUnreversedRefundDate, findDuplicateRefund, findRefundDetailRow, findRefundForUpdate, insertRefund, listRefundsForOrder,
} from '@/server/dal/refunds';
import { tenantScope, TenantScopeViolationError, type TenantTable, type TenantUpdate } from '@/server/dal/tenant-scope';
import { getPostgresErrorCode, PG_FOREIGN_KEY_VIOLATION } from '@/server/db/errors';
import type { OrderDetail } from '@/server/orders/service';
import { reverseRefund, type CreateRefundResult } from '@/server/refunds/service';
import { hasTestDatabase } from '../support/database';
import { apiRequest, apiRoutes, callRoute, createTestApp, registerAndOnboard, registerAndSignIn, type ApiCallOptions, type OnboardedUser } from '../support/app';
import { linesOfEntry } from '../support/expenses';
import { makeOrder, openRaw } from '../support/phase2';
import { journalOfRefund, makeRefund, REFUND_DATE, tenantRowCounts } from '../support/refunds';

const MISSING = '00000000-0000-4000-8000-0000000000fd';

describe.skipIf(!hasTestDatabase)('refunds tenant isolation', () => {
  let app: AppContainer;
  let raw: postgres.Sql;
  let routes: ReturnType<typeof apiRoutes>;
  let a: OnboardedUser;
  let b: OnboardedUser;
  let bOrder: OrderDetail;
  let bRefund: CreateRefundResult;
  let bReversed: CreateRefundResult;

  beforeAll(async () => {
    app = createTestApp();
    raw = openRaw();
    routes = apiRoutes(app);
    a = await registerAndOnboard(app, 'Refund Isolation A', 'refiso-a');
    b = await registerAndOnboard(app, 'Refund Isolation B', 'refiso-b');
    bOrder = await makeOrder(app, b, { netPayableAmount: '100.00' });
    bRefund = await makeRefund(app, b, bOrder, { refundAmount: '11.11', refundDate: '2026-11-22' });
    bReversed = await makeRefund(app, b, bOrder, { refundAmount: '22.22', refundDate: '2026-11-23' });
    await reverseRefund(app.db, b.tenant, bReversed.detail.refund.id, { reason: 'Setup reversal' });
    // A has its own data, so "empty" is never the reason a request looks isolated.
    await makeRefund(app, a, await makeOrder(app, a), { refundAmount: '9.99' });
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

  const snapshotBState = async () => ({
    refunds: await raw`SELECT id, order_id, refund_amount::text AS amount, notes FROM refunds WHERE account_id = ${b.tenant.accountId} ORDER BY id`,
    accounts: await raw`SELECT id, name, is_active FROM financial_accounts WHERE account_id = ${b.tenant.accountId} ORDER BY id`,
    journals: Number((await raw`SELECT count(*)::int AS n FROM journal_entries WHERE account_id = ${b.tenant.accountId}`)[0]?.n),
    audits: Number((await raw`SELECT count(*)::int AS n FROM audit_logs WHERE account_id = ${b.tenant.accountId}`)[0]?.n),
  });

  describe('API: another tenant looks exactly like a missing record', () => {
    it('reads', async () => {
      for (const id of [bRefund.detail.refund.id, bReversed.detail.refund.id]) {
        const foreign = await snapshot(await call(routes.refunds.get, a, `/api/v1/refunds/${id}`, {}, { refundId: id }));
        const missing = await snapshot(await call(routes.refunds.get, a, `/api/v1/refunds/${MISSING}`, {}, { refundId: MISSING }));
        expect(foreign.status).toBe(404);
        expect(foreign).toEqual(missing);
      }
    });

    it('reverse changes nothing and answers like a missing record', async () => {
      for (const id of [bRefund.detail.refund.id, bReversed.detail.refund.id]) {
        const before = await snapshotBState();
        const foreign = await snapshot(await call(routes.refunds.reverse, a, `/api/v1/refunds/${id}/reverse`, { method: 'POST', body: { reason: 'hijack' } }, { refundId: id }));
        const missing = await snapshot(await call(routes.refunds.reverse, a, `/api/v1/refunds/${MISSING}/reverse`, { method: 'POST', body: { reason: 'hijack' } }, { refundId: MISSING }));
        expect(foreign.status).toBe(404);
        expect(foreign).toEqual(missing);
        expect(await snapshotBState()).toEqual(before);
      }
    });

    it('the order detail never shows another tenant’s refunds, and the owner sees them', async () => {
      const foreignOrder = await snapshot(await call(routes.orders.get, a, `/api/v1/orders/${bOrder.order.id}`, {}, { orderId: bOrder.order.id }));
      const missingOrder = await snapshot(await call(routes.orders.get, a, `/api/v1/orders/${MISSING}`, {}, { orderId: MISSING }));
      expect(foreignOrder.status).toBe(404);
      expect(foreignOrder).toEqual(missingOrder);
      const own = await (await call(routes.orders.get, b, `/api/v1/orders/${bOrder.order.id}`, {}, { orderId: bOrder.order.id })).json();
      expect(own.refunds.map((refund: { refundId: string }) => refund.refundId).sort()).toEqual([bRefund.detail.refund.id, bReversed.detail.refund.id].sort());
      expect(own.profit).toMatchObject({ customerRefunds: '11.11', directProfit: '88.89' });
      // A cannot change B's order status either (and so cannot cancel around B's refund rules).
      const cancel = await snapshot(await call(routes.orders.status, a, `/api/v1/orders/${bOrder.order.id}/status`, { method: 'POST', body: { status: 'CANCELLED' } }, { orderId: bOrder.order.id }));
      expect(cancel).toEqual(await snapshot(await call(routes.orders.status, a, `/api/v1/orders/${MISSING}/status`, { method: 'POST', body: { status: 'CANCELLED' } }, { orderId: MISSING })));
      expect(cancel.status).toBe(404);
    });

    it('the order list shows only the caller’s own refund totals', async () => {
      const aList = await (await call(routes.orders.list, a, '/api/v1/orders', { query: '?limit=100' })).json();
      expect(aList.items.some((item: { id: string }) => item.id === bOrder.order.id)).toBe(false);
      expect(aList.items.some((item: { profit: { customerRefunds: string } }) => item.profit.customerRefunds === '9.99')).toBe(true);
      expect(aList.items.every((item: { profit: { customerRefunds: string } }) => item.profit.customerRefunds !== '11.11')).toBe(true);
    });
  });

  describe('API: references to another tenant’s records are rejected like unknown IDs', () => {
    it('a refund on another tenant’s order answers 422 exactly like an unknown order, and creates nothing for either tenant', async () => {
      const before = await snapshotBState();
      const aBefore = await tenantRowCounts(raw, a.tenant.accountId);
      const request = (orderId: string) => ({ orderId, refundType: 'FULL', refundAmount: '5.00', refundDate: REFUND_DATE });
      const foreign = await snapshot(await call(routes.refunds.create, a, '/api/v1/refunds', { method: 'POST', body: request(bOrder.order.id) }));
      const missing = await snapshot(await call(routes.refunds.create, a, '/api/v1/refunds', { method: 'POST', body: request(MISSING) }));
      expect(foreign.status).toBe(422);
      expect(foreign.body.error).toMatchObject({ code: 'ORDER_NOT_FOUND', fields: ['orderId'] });
      expect(foreign).toEqual(missing);
      expect(await tenantRowCounts(raw, a.tenant.accountId)).toEqual(aBefore);
      expect(await snapshotBState()).toEqual(before);
    });

    it('rejects forged tenant fields on every write endpoint with 400, never echoing the other tenant', async () => {
      const own = await makeRefund(app, a, await makeOrder(app, a), { refundAmount: '1.23' });
      const base = { orderId: bOrder.order.id, refundType: 'FULL', refundAmount: '1.00', refundDate: REFUND_DATE };
      const cases: Array<[string, Handler, string, Record<string, unknown>, Record<string, string>]> = [
        ['create accountId', routes.refunds.create, '/api/v1/refunds', { ...base, accountId: b.tenant.accountId }, {}],
        ['create tenantId', routes.refunds.create, '/api/v1/refunds', { ...base, tenantId: b.tenant.accountId }, {}],
        ['create ownerUserId', routes.refunds.create, '/api/v1/refunds', { ...base, ownerUserId: b.session.userId }, {}],
        ['create journalEntryId', routes.refunds.create, '/api/v1/refunds', { ...base, journalEntryId: MISSING }, {}],
        ['reverse', routes.refunds.reverse, `/api/v1/refunds/${own.detail.refund.id}/reverse`, { reason: 'x', account_id: b.tenant.accountId }, { refundId: own.detail.refund.id }],
      ];
      for (const [label, handler, path, body, params] of cases) {
        const response = await call(handler, a, path, { method: 'POST', body }, params);
        const json = await response.json();
        expect(response.status, label).toBe(400);
        expect(JSON.stringify(json.error.fields), label).toMatch(/accountId|tenantId|ownerUserId|account_id|journalEntryId/);
        expect(JSON.stringify(json), label).not.toContain(b.tenant.accountId);
      }
    });

    it('A’s refund posts only to A’s own accounts, never to B’s', async () => {
      const aOrder = await makeOrder(app, a);
      const mine = await makeRefund(app, a, aOrder, { refundAmount: '4.00' });
      const [entry] = await journalOfRefund(raw, a.tenant.accountId, mine.detail.refund.id);
      expect(await linesOfEntry(raw, entry?.id as string)).toHaveLength(2);
      expect(await raw`SELECT 1 FROM journal_lines l JOIN financial_accounts fa ON fa.id = l.financial_account_id WHERE l.journal_entry_id = ${entry?.id} AND fa.account_id <> ${a.tenant.accountId}`).toHaveLength(0);
      const accounts = await raw`SELECT account_id, id FROM financial_accounts WHERE name IN ('Etsy Refunds', 'Etsy Refunds Payable') AND account_id IN (${a.tenant.accountId}, ${b.tenant.accountId})`;
      expect(accounts).toHaveLength(4);
      expect(new Set(accounts.map((row) => row.id)).size).toBe(4);
    });
  });

  describe('API: authentication and Origin on every refund route', () => {
    const everyRoute = (): Array<[string, Handler, 'GET' | 'POST', string, Record<string, string>]> => [
      ['refund create', routes.refunds.create, 'POST', '/api/v1/refunds', {}],
      ['refund get', routes.refunds.get, 'GET', `/api/v1/refunds/${MISSING}`, { refundId: MISSING }],
      ['refund reverse', routes.refunds.reverse, 'POST', `/api/v1/refunds/${MISSING}/reverse`, { refundId: MISSING }],
    ];

    it('answers 401 without a session', async () => {
      for (const [label, handler, method, path, params] of everyRoute()) {
        const response = await call(handler, null, path, { method, body: method === 'GET' ? undefined : {} }, params);
        expect(response.status, label).toBe(401);
        expect(response.headers.get('cache-control'), label).toBe('private, no-store');
      }
    });

    it('answers 409 for a signed-in user who has not created a business', async () => {
      const fresh = await registerAndSignIn(app, 'refiso-fresh');
      for (const [label, handler, method, path, params] of everyRoute()) {
        const response = await callRoute(handler, apiRequest(app, path, { method, cookie: fresh.cookie, body: method === 'GET' ? undefined : {} }), params);
        expect(response.status, label).toBe(409);
      }
    });

    it('answers 403 to a state-changing request from another origin or without one, and changes nothing', async () => {
      const before = await snapshotBState();
      for (const [label, handler, method, path, params] of everyRoute().filter(([, , method]) => method !== 'GET')) {
        const response = await call(handler, b, path, { method, body: {}, origin: 'https://evil.example' }, params);
        expect(response.status, label).toBe(403);
      }
      const withoutOrigin = await call(routes.refunds.reverse, b, `/api/v1/refunds/${bRefund.detail.refund.id}/reverse`, { method: 'POST', body: { reason: 'x' }, origin: null }, { refundId: bRefund.detail.refund.id });
      expect(withoutOrigin.status).toBe(403);
      expect(await snapshotBState()).toEqual(before);
    });
  });

  describe('data layer: SELECT, UPDATE, DELETE and INSERT across tenants', () => {
    const scopeA = () => tenantScope(app.db, a.tenant);

    async function assertIsolated<T extends TenantTable & { id: never }>(label: string, table: T, id: string, values: TenantUpdate<T>) {
      const idColumn = (table as unknown as { id: Parameters<typeof eq>[0] }).id;
      const target = eq(idColumn, id);
      expect(await scopeA().select(table, target), `${label} select`).toEqual([]);
      expect(await scopeA().update(table, values, target), `${label} update`).toEqual([]);
      expect(await scopeA().delete(table, target), `${label} delete`).toEqual([]);
      expect(await tenantScope(app.db, b.tenant).select(table, target), `${label} still present for its owner`).toHaveLength(1);
    }

    it('refunds: select, update and delete answer like missing rows', async () => {
      await assertIsolated('refunds', refunds as never, bRefund.detail.refund.id, { notes: 'hijack' } as never);
      await assertIsolated('refunds (reversed)', refunds as never, bReversed.detail.refund.id, { notes: 'hijack' } as never);
      expect((await raw`SELECT notes FROM refunds WHERE id = ${bRefund.detail.refund.id}`)[0]?.notes).toBeNull();
    });

    it('every refund data-access function never sees or locks another tenant’s rows', async () => {
      const scope = scopeA();
      const refundDate = new Date('2026-11-21T19:00:00Z'); // 2026-11-22 in Asia/Karachi
      expect(await findRefundForUpdate(scope, bRefund.detail.refund.id)).toBeNull();
      expect(await findRefundDetailRow(scope, bRefund.detail.refund.id)).toBeNull();
      expect(await listRefundsForOrder(scope, bOrder.order.id)).toEqual([]);
      expect(await findDuplicateRefund(scope, bOrder.order.id, '11.1100', refundDate)).toBeNull();
      expect(await earliestUnreversedRefundDate(scope, bOrder.order.id)).toBeNull();
      expect((await refundSummaryByOrder(scope, [bOrder.order.id])).size).toBe(0);
      expect(await lockOrdersForUpdate(scope, [bOrder.order.id])).toEqual([]);
      // The owner sees the same rows, so "nothing" above is isolation and not emptiness.
      const own = tenantScope(app.db, b.tenant);
      expect(await findRefundDetailRow(own, bRefund.detail.refund.id)).toMatchObject({ id: bRefund.detail.refund.id, etsyOrderId: bOrder.order.etsyOrderId, posted: true, reversed: false });
      expect(await findRefundDetailRow(own, bReversed.detail.refund.id)).toMatchObject({ posted: true, reversed: true });
      expect(await listRefundsForOrder(own, bOrder.order.id)).toHaveLength(2);
      expect(await findDuplicateRefund(own, bOrder.order.id, '11.1100', refundDate)).toBe(bRefund.detail.refund.id);
      expect(await earliestUnreversedRefundDate(own, bOrder.order.id)).toEqual(refundDate);
      expect((await refundSummaryByOrder(own, [bOrder.order.id])).get(bOrder.order.id)).toEqual({ unreversedRefunds: '11.1100', unreversedCount: 1 });
    });

    it('INSERT: caller-supplied tenant keys are refused', async () => {
      const forged = { orderId: bOrder.order.id, refundDate: new Date(), refundAmount: '1', currency: 'USD', refundType: 'FULL', accountId: b.tenant.accountId };
      await expect(scopeA().insert(refunds, [forged as never])).rejects.toBeInstanceOf(TenantScopeViolationError);
    });

    it('INSERT: the database refuses refunds that link to another tenant’s order or to a different currency (composite FKs)', async () => {
      const ownOrder = await makeOrder(app, a);
      const fk = async (run: () => Promise<unknown>) => getPostgresErrorCode(await run().then(() => null, (error: unknown) => error));
      const base = { refundDate: new Date(), refundAmount: '1', refundType: 'FULL' as const };
      expect(await fk(() => insertRefund(scopeA(), { ...base, orderId: bOrder.order.id, currency: 'USD' }))).toBe(PG_FOREIGN_KEY_VIOLATION);
      expect(await fk(() => insertRefund(scopeA(), { ...base, orderId: ownOrder.order.id, currency: 'PKR' }))).toBe(PG_FOREIGN_KEY_VIOLATION);
      // Control: the same insert with A's own order and currency succeeds, so the failures above are the tenant and currency boundaries.
      const inserted = await insertRefund(scopeA(), { ...base, orderId: ownOrder.order.id, currency: 'USD' });
      expect(inserted.accountId).toBe(a.tenant.accountId);
      await scopeA().delete(refunds, eq(refunds.id, inserted.id));
    });
  });
});
