import 'server-only';
import { and, desc, eq, sql } from 'drizzle-orm';
import { orders, refunds } from '@/db/schema';
import { refundIsPostedSql, refundIsReversedSql } from './journal';
import { expectRow, type TenantInsert, type TenantRow, type TenantScope } from './tenant-scope';

export type RefundRow = TenantRow<typeof refunds>;
export type RefundInsert = TenantInsert<typeof refunds>;

/** A refund with its order's Etsy ID, its derived state and the instant its posting was finalized. */
export interface RefundListRow extends RefundRow {
  readonly etsyOrderId: string;
  /** A finalized INITIAL entry exists. */
  readonly posted: boolean;
  /** A finalized reversal of that entry exists. */
  readonly reversed: boolean;
  /** `finalized_at` of the INITIAL journal entry. */
  readonly postedAt: Date | null;
}

/**
 * Inserts the refund. The row is NEVER updated afterwards: once a non-DRAFT journal exists the posted-source trigger
 * rejects any update, and the table has no mutable state. Insert, then post.
 */
export async function insertRefund(scope: TenantScope, values: RefundInsert): Promise<RefundRow> {
  return expectRow(await scope.insert(refunds, [values]));
}

/**
 * Row-locks the refund for the rest of the transaction (serializes reversals). Lock order (ARCHITECTURE.md A35, A40):
 * refund row, then the order row, then the first write.
 */
export async function findRefundForUpdate(scope: TenantScope, id: string): Promise<RefundRow | null> {
  const [row] = await scope.executor.select().from(refunds)
    .where(and(scope.tenantEq(refunds), eq(refunds.id, id))).for('update');
  return row ?? null;
}

function listSelection() {
  return {
    refund: refunds,
    etsyOrderId: orders.etsyOrderId,
    posted: refundIsPostedSql(refunds.accountId, refunds.id),
    reversed: refundIsReversedSql(refunds.accountId, refunds.id),
    // Raw SQL skips column mapping: the instant arrives as ISO-8601 text.
    postedAt: sql<string | null>`(
      SELECT to_json(posted.finalized_at) #>> '{}' FROM journal_entries posted
      WHERE posted.account_id = ${refunds.accountId} AND posted.source_type = 'refund'
        AND posted.source_id = ${refunds.id} AND posted.source_event = 'INITIAL' AND posted.status = 'FINALIZED')`,
  };
}

type ListSelectionRow = { refund: RefundRow; etsyOrderId: string; posted: boolean; reversed: boolean; postedAt: string | null };

function toListRow(row: ListSelectionRow): RefundListRow {
  return {
    ...row.refund,
    etsyOrderId: row.etsyOrderId,
    posted: row.posted,
    reversed: row.reversed,
    postedAt: row.postedAt === null ? null : new Date(row.postedAt),
  };
}

/** Joins constrain every table with the session tenant. */
function listQuery(scope: TenantScope) {
  return scope.executor.select(listSelection()).from(refunds)
    .innerJoin(orders, and(eq(orders.accountId, refunds.accountId), eq(orders.id, refunds.orderId), scope.tenantEq(orders)));
}

/** Another tenant's ID yields null, exactly like an ID that does not exist. */
export async function findRefundDetailRow(scope: TenantScope, id: string): Promise<RefundListRow | null> {
  const [row] = await listQuery(scope).where(and(scope.tenantEq(refunds), eq(refunds.id, id)));
  return row ? toListRow(row) : null;
}

/** The refunds recorded against one order, newest refund date first. */
export async function listRefundsForOrder(scope: TenantScope, orderId: string): Promise<RefundListRow[]> {
  const rows = await listQuery(scope)
    .where(and(scope.tenantEq(refunds), eq(refunds.orderId, orderId)))
    .orderBy(desc(refunds.refundDate), desc(refunds.createdAt), desc(refunds.id));
  return rows.map(toListRow);
}

/**
 * A posted, unreversed refund on the same order with exactly the same amount and refund date: the duplicate review of
 * PRODUCT.md §6.2. Reversed refunds and rows without a finalized posting never match. Returns the matching refund's
 * ID, or null.
 */
export async function findDuplicateRefund(scope: TenantScope, orderId: string, amount: string, refundDate: Date): Promise<string | null> {
  const [row] = await scope.executor.select({ id: refunds.id }).from(refunds)
    .where(and(
      scope.tenantEq(refunds), eq(refunds.orderId, orderId), eq(refunds.refundAmount, amount), eq(refunds.refundDate, refundDate),
      refundIsPostedSql(refunds.accountId, refunds.id), sql`NOT ${refundIsReversedSql(refunds.accountId, refunds.id)}`,
    ))
    .orderBy(desc(refunds.createdAt), desc(refunds.id)).limit(1);
  return row?.id ?? null;
}

/** The earliest refund date among the order's posted, unreversed refunds (null when there are none). */
export async function earliestUnreversedRefundDate(scope: TenantScope, orderId: string): Promise<Date | null> {
  const [row] = await scope.executor.select({ earliest: sql<string | null>`to_json(min(${refunds.refundDate})) #>> '{}'` }).from(refunds)
    .where(and(
      scope.tenantEq(refunds), eq(refunds.orderId, orderId),
      refundIsPostedSql(refunds.accountId, refunds.id), sql`NOT ${refundIsReversedSql(refunds.accountId, refunds.id)}`,
    ));
  return row?.earliest ? new Date(row.earliest) : null;
}
