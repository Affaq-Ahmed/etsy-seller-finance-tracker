import 'server-only';
import { and, desc, eq, sql } from 'drizzle-orm';
import { supplierPurchases, supplierRefunds, suppliers } from '@/db/schema';
import { supplierRefundIsPostedSql, supplierRefundIsReversedSql } from './journal';
import { expectRow, type TenantInsert, type TenantRow, type TenantScope } from './tenant-scope';

export type SupplierRefundRow = TenantRow<typeof supplierRefunds>;
export type SupplierRefundInsert = TenantInsert<typeof supplierRefunds>;

/** A supplier refund with its purchase's supplier name, its derived state and the instant its posting was finalized. */
export interface SupplierRefundListRow extends SupplierRefundRow {
  readonly supplierName: string;
  /** A finalized INITIAL entry exists. */
  readonly posted: boolean;
  /** A finalized reversal of that entry exists. */
  readonly reversed: boolean;
  /** `finalized_at` of the INITIAL journal entry. */
  readonly postedAt: Date | null;
}

/**
 * Inserts the supplier refund. The row is NEVER updated afterwards: once a non-DRAFT journal exists the posted-source
 * trigger rejects any update, and the table has no mutable state. Insert, then post.
 */
export async function insertSupplierRefund(scope: TenantScope, values: SupplierRefundInsert): Promise<SupplierRefundRow> {
  return expectRow(await scope.insert(supplierRefunds, [values]));
}

/**
 * Row-locks the supplier refund for the rest of the transaction (serializes reversals). Lock order (ARCHITECTURE.md
 * A42): supplier refund row, then the purchase row, then the order row, then the first write.
 */
export async function findSupplierRefundForUpdate(scope: TenantScope, id: string): Promise<SupplierRefundRow | null> {
  const [row] = await scope.executor.select().from(supplierRefunds)
    .where(and(scope.tenantEq(supplierRefunds), eq(supplierRefunds.id, id))).for('update');
  return row ?? null;
}

function listSelection() {
  return {
    refund: supplierRefunds,
    supplierName: suppliers.name,
    posted: supplierRefundIsPostedSql(supplierRefunds.accountId, supplierRefunds.id),
    reversed: supplierRefundIsReversedSql(supplierRefunds.accountId, supplierRefunds.id),
    // Raw SQL skips column mapping: the instant arrives as ISO-8601 text.
    postedAt: sql<string | null>`(
      SELECT to_json(posted.finalized_at) #>> '{}' FROM journal_entries posted
      WHERE posted.account_id = ${supplierRefunds.accountId} AND posted.source_type = 'supplier_refund'
        AND posted.source_id = ${supplierRefunds.id} AND posted.source_event = 'INITIAL' AND posted.status = 'FINALIZED')`,
  };
}

type ListSelectionRow = {
  refund: SupplierRefundRow;
  supplierName: string;
  posted: boolean;
  reversed: boolean;
  postedAt: string | null;
};

function toListRow(row: ListSelectionRow): SupplierRefundListRow {
  return {
    ...row.refund,
    supplierName: row.supplierName,
    posted: row.posted,
    reversed: row.reversed,
    postedAt: row.postedAt === null ? null : new Date(row.postedAt),
  };
}

/** Joins constrain every table with the session tenant. */
function listQuery(scope: TenantScope) {
  return scope.executor.select(listSelection()).from(supplierRefunds)
    .innerJoin(supplierPurchases, and(
      eq(supplierPurchases.accountId, supplierRefunds.accountId),
      eq(supplierPurchases.id, supplierRefunds.supplierPurchaseId),
      scope.tenantEq(supplierPurchases),
    ))
    .innerJoin(suppliers, and(
      eq(suppliers.accountId, supplierPurchases.accountId),
      eq(suppliers.id, supplierPurchases.supplierId),
      scope.tenantEq(suppliers),
    ));
}

/** Another tenant's ID yields null, exactly like an ID that does not exist. */
export async function findSupplierRefundDetailRow(scope: TenantScope, id: string): Promise<SupplierRefundListRow | null> {
  const [row] = await listQuery(scope).where(and(scope.tenantEq(supplierRefunds), eq(supplierRefunds.id, id)));
  return row ? toListRow(row) : null;
}

/** The supplier refunds recorded against one purchase, newest refund date first. */
export async function listSupplierRefundsForPurchase(scope: TenantScope, purchaseId: string): Promise<SupplierRefundListRow[]> {
  const rows = await listQuery(scope)
    .where(and(scope.tenantEq(supplierRefunds), eq(supplierRefunds.supplierPurchaseId, purchaseId)))
    .orderBy(desc(supplierRefunds.refundDate), desc(supplierRefunds.createdAt), desc(supplierRefunds.id));
  return rows.map(toListRow);
}

/**
 * Any supplier refund on this purchase that already uses `reference`, reversed or unposted included: the unique index
 * sees every row. Returns its ID, or null. A null reference is never looked up (the index is NULLS DISTINCT).
 */
export async function findSupplierRefundByReference(scope: TenantScope, purchaseId: string, reference: string): Promise<string | null> {
  const [row] = await scope.executor.select({ id: supplierRefunds.id }).from(supplierRefunds)
    .where(and(
      scope.tenantEq(supplierRefunds),
      eq(supplierRefunds.supplierPurchaseId, purchaseId),
      eq(supplierRefunds.externalReference, reference),
    ))
    .limit(1);
  return row?.id ?? null;
}

/**
 * A posted, unreversed supplier refund on the same purchase with exactly the same amount and refund date. Reversed
 * refunds and rows without a finalized posting never match. Returns the matching refund's ID, or null.
 */
export async function findDuplicateSupplierRefund(
  scope: TenantScope, purchaseId: string, amount: string, refundDate: Date,
): Promise<string | null> {
  const [row] = await scope.executor.select({ id: supplierRefunds.id }).from(supplierRefunds)
    .where(and(
      scope.tenantEq(supplierRefunds),
      eq(supplierRefunds.supplierPurchaseId, purchaseId),
      eq(supplierRefunds.refundAmount, amount),
      eq(supplierRefunds.refundDate, refundDate),
      supplierRefundIsPostedSql(supplierRefunds.accountId, supplierRefunds.id),
      sql`NOT ${supplierRefundIsReversedSql(supplierRefunds.accountId, supplierRefunds.id)}`,
    ))
    .orderBy(desc(supplierRefunds.createdAt), desc(supplierRefunds.id))
    .limit(1);
  return row?.id ?? null;
}

/** Posted, unreversed supplier refunds of one purchase, as exact NUMERIC text ("0" when there are none). */
export async function unreversedSupplierRefundTotal(scope: TenantScope, purchaseId: string): Promise<string> {
  const tenant = scope.tenant.accountId;
  const rows = await scope.executor.execute<{ total: string }>(sql`
    SELECT coalesce(sum(sr.refund_amount) FILTER (
      WHERE ${supplierRefundIsPostedSql(sql.raw('sr.account_id'), sql.raw('sr.id'))}
        AND NOT ${supplierRefundIsReversedSql(sql.raw('sr.account_id'), sql.raw('sr.id'))}
    ), 0)::text AS total
    FROM supplier_refunds sr
    WHERE sr.account_id = ${tenant}::uuid AND sr.supplier_purchase_id = ${purchaseId}::uuid`);
  return [...rows][0]?.total ?? '0';
}
