import type postgres from 'postgres';
import type { AppContainer } from '@/server/container';
import type { OrderDetail } from '@/server/orders/service';
import { confirmPurchase, createPurchase, type PurchaseDetail } from '@/server/purchases/service';
import { createSupplierRefund, type CreateSupplierRefundInput, type CreateSupplierRefundResult } from '@/server/supplier-refunds/service';
import { makeDraftPurchase, makeOrder, makeSupplier, PURCHASE_DATE } from './phase2';
import type { OnboardedUser } from './app';

export const SUPPLIER_REFUND_DATE = '2026-11-23';

/** A confirmed single-order purchase (default total 25.25) and the order it covers. */
export async function makeConfirmedPurchase(app: AppContainer, user: OnboardedUser, order?: OrderDetail): Promise<{ order: OrderDetail; purchase: PurchaseDetail }> {
  const covered = order ?? await makeOrder(app, user);
  const supplier = await makeSupplier(app, user);
  const draft = await makeDraftPurchase(app, user, supplier.id, covered);
  const confirmed = await confirmPurchase(app.db, user.tenant, draft.purchase.id);
  return { order: covered, purchase: confirmed.detail };
}

/** A posted supplier refund of 10.00 unless overridden. */
export function makeSupplierRefund(
  app: AppContainer, user: OnboardedUser, purchaseId: string, overrides: Partial<CreateSupplierRefundInput> = {},
): Promise<CreateSupplierRefundResult> {
  return createSupplierRefund(app.db, user.tenant, {
    purchaseId, refundAmount: '10.00', refundDate: SUPPLIER_REFUND_DATE, ...overrides,
  });
}

/** All journal entries of a supplier refund (INITIAL and its reversal), oldest first. */
export function journalOfSupplierRefund(raw: postgres.Sql, tenantId: string, supplierRefundId: string) {
  return raw`SELECT * FROM journal_entries WHERE account_id = ${tenantId}
    AND ((source_type = 'supplier_refund' AND source_id = ${supplierRefundId})
      OR reversal_of_entry_id IN (SELECT id FROM journal_entries WHERE account_id = ${tenantId} AND source_type = 'supplier_refund' AND source_id = ${supplierRefundId}))
    ORDER BY created_at, id`;
}

/** Counts the rows a refused supplier refund must not change. Compared only after COMMIT or ROLLBACK. */
export async function tenantRowCounts(raw: postgres.Sql, tenantId: string) {
  const count = async (query: Promise<postgres.RowList<postgres.Row[]>>) => Number((await query)[0]?.n);
  return {
    supplierRefunds: await count(raw`SELECT count(*)::int AS n FROM supplier_refunds WHERE account_id = ${tenantId}`),
    journals: await count(raw`SELECT count(*)::int AS n FROM journal_entries WHERE account_id = ${tenantId}`),
    audits: await count(raw`SELECT count(*)::int AS n FROM audit_logs WHERE account_id = ${tenantId}`),
    accounts: await count(raw`SELECT count(*)::int AS n FROM financial_accounts WHERE account_id = ${tenantId}`),
    purchases: await count(raw`SELECT count(*)::int AS n FROM supplier_purchases WHERE account_id = ${tenantId}`),
  };
}

/** A second order's item, so a purchase can be built across two orders. */
export async function makeTwoOrderPurchase(app: AppContainer, user: OnboardedUser): Promise<{ orders: [OrderDetail, OrderDetail]; purchase: PurchaseDetail }> {
  const first = await makeOrder(app, user);
  const second = await makeOrder(app, user);
  const supplier = await makeSupplier(app, user);
  const [firstItem] = first.items;
  const [secondItem] = second.items;
  if (!firstItem || !secondItem) throw new Error('orders need items');
  const draft = await createPurchase(app.db, user.tenant, {
    supplierId: supplier.id, purchaseDate: PURCHASE_DATE,
    lines: [
      { orderItemId: firstItem.id, quantity: 1, unitCost: '10.00' },
      { orderItemId: secondItem.id, quantity: 1, unitCost: '5.00' },
    ],
  });
  const confirmed = await confirmPurchase(app.db, user.tenant, draft.purchase.id);
  return { orders: [first, second], purchase: confirmed.detail };
}
