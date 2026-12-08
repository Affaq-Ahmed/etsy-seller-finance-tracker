import 'server-only';
import { and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import { orders, payoutBatchItems, payoutBatches, payoutEligibility, refunds } from '@/db/schema';
import { countTenantRows, expectRow, type PageRequest, type TenantRow, type TenantScope } from './tenant-scope';

export type PayoutBatchRow = TenantRow<typeof payoutBatches>;
export type PayoutBatchItemRow = TenantRow<typeof payoutBatchItems>;
export type PayoutBatchStatus = PayoutBatchRow['status'];

export interface ActiveOrderBatchItem {
  readonly item: PayoutBatchItemRow;
  readonly batch: PayoutBatchRow;
}

export interface BatchItemSummary {
  readonly itemCount: number;
  readonly totalExpectedAmount: string;
}

export interface BatchListRow {
  readonly batch: PayoutBatchRow;
  readonly itemCount: number;
  readonly allocatedTotal: string;
}

export interface BatchDetailItemRow {
  readonly item: PayoutBatchItemRow;
  readonly etsyOrderId: string;
  readonly orderDate: Date;
  readonly deliveredAt: Date | null;
  readonly netPayableAmount: string;
  readonly orderStatus: string;
  readonly eligibilityDate: Date | null;
  readonly eligibilityStatus: string | null;
  readonly allocatedAmount: string;
}

/** Lists all `payout_batches` rows of the session tenant (used by isolation tests and summaries). */
export function listAllPayoutBatches(scope: TenantScope): Promise<PayoutBatchRow[]> {
  return scope.select(payoutBatches);
}

/** Lists all `payout_batch_items` rows of the session tenant (used by isolation tests). */
export function listAllPayoutBatchItems(scope: TenantScope): Promise<PayoutBatchItemRow[]> {
  return scope.select(payoutBatchItems);
}

/** Another tenant's ID yields null, indistinguishable from an unknown ID. */
export async function findPayoutBatchById(scope: TenantScope, batchId: string): Promise<PayoutBatchRow | null> {
  const [row] = await scope.select(payoutBatches, eq(payoutBatches.id, batchId));
  return row ?? null;
}

/**
 * Locks `payout_batches` rows for the rest of the transaction (rank R7), sorted by
 * `(expected_payout_date ASC, id ASC)` so reschedules never deadlock on batch locks.
 */
export function lockPayoutBatchesForUpdate(scope: TenantScope, batchIds: readonly string[]): Promise<PayoutBatchRow[]> {
  if (batchIds.length === 0) return Promise.resolve([]);
  return scope.executor
    .select()
    .from(payoutBatches)
    .where(and(scope.tenantEq(payoutBatches), inArray(payoutBatches.id, [...batchIds])))
    .orderBy(asc(payoutBatches.expectedPayoutDate), asc(payoutBatches.id))
    .for('update');
}

/**
 * Locks `payout_batch_items` rows for the rest of the transaction (rank R8), sorted by `id ASC`.
 */
export function lockPayoutBatchItemsForUpdate(scope: TenantScope, itemIds: readonly string[]): Promise<PayoutBatchItemRow[]> {
  if (itemIds.length === 0) return Promise.resolve([]);
  return scope.executor
    .select()
    .from(payoutBatchItems)
    .where(and(scope.tenantEq(payoutBatchItems), inArray(payoutBatchItems.id, [...itemIds])))
    .orderBy(asc(payoutBatchItems.id))
    .for('update');
}

/**
 * Active (`payout_batches.status <> 'CANCELLED'`) batch items for the given orders, keyed by `orderId`.
 * Every table is constrained to the session tenant.
 */
export async function findActiveItemsForOrders(
  scope: TenantScope,
  orderIds: readonly string[],
): Promise<Map<string, ActiveOrderBatchItem>> {
  if (orderIds.length === 0) return new Map();
  const rows = await scope.executor
    .select({ item: payoutBatchItems, batch: payoutBatches })
    .from(payoutBatchItems)
    .innerJoin(
      payoutBatches,
      and(
        eq(payoutBatches.accountId, payoutBatchItems.accountId),
        eq(payoutBatches.id, payoutBatchItems.payoutBatchId),
        scope.tenantEq(payoutBatches),
      ),
    )
    .where(and(
      scope.tenantEq(payoutBatchItems),
      inArray(payoutBatchItems.orderId, [...orderIds]),
      ne(payoutBatches.status, 'CANCELLED'),
    ))
    .orderBy(asc(payoutBatchItems.id));
  return new Map(rows.map((row) => [row.item.orderId, row]));
}

/** Active (`status <> 'CANCELLED'`) batches matching any of the target `(expectedPayoutDate, currency)` pairs. */
export async function findActiveBatchesForSchedules(
  scope: TenantScope,
  targets: readonly { readonly expectedPayoutDate: string; readonly currency: string }[],
): Promise<PayoutBatchRow[]> {
  if (targets.length === 0) return [];
  const dates = [...new Set(targets.map((target) => target.expectedPayoutDate))];
  const currencies = [...new Set(targets.map((target) => target.currency))];
  const rows = await scope.executor
    .select()
    .from(payoutBatches)
    .where(and(
      scope.tenantEq(payoutBatches),
      ne(payoutBatches.status, 'CANCELLED'),
      inArray(payoutBatches.expectedPayoutDate, dates),
      inArray(payoutBatches.currency, currencies),
    ))
    .orderBy(asc(payoutBatches.expectedPayoutDate), asc(payoutBatches.id));
  const wanted = new Set(targets.map((target) => `${target.expectedPayoutDate}|${target.currency}`));
  return rows.filter((row) => wanted.has(`${row.expectedPayoutDate}|${row.currency}`));
}

/**
 * Inserts a new `EXPECTED` batch (`expected_total_amount = '0.0000'`), using `ON CONFLICT DO NOTHING`
 * on the partial unique schedule index `payout_batches_schedule_uq`. Zero rows returned means
 * another transaction created an active batch for `(expectedPayoutDate, currency)` and the caller
 * must roll back and restart with that batch locked at R7 (Rev7 §7.2).
 */
export async function insertPayoutBatchIfAbsent(
  scope: TenantScope,
  values: { readonly expectedPayoutDate: string; readonly currency: string },
): Promise<PayoutBatchRow | null> {
  const tenant = scope.tenant.accountId;
  const rows = await scope.executor.execute<{
    id: string;
    account_id: string;
    expected_payout_date: string;
    status: PayoutBatchStatus;
    expected_total_amount: string;
    currency: string;
    created_at: string;
  }>(sql`
    INSERT INTO payout_batches (account_id, expected_payout_date, status, expected_total_amount, currency)
    VALUES (${tenant}::uuid, ${values.expectedPayoutDate}::date, 'EXPECTED', '0.0000', ${values.currency})
    ON CONFLICT (account_id, expected_payout_date, currency) WHERE status <> 'CANCELLED' DO NOTHING
    RETURNING
      id,
      account_id,
      expected_payout_date::text AS expected_payout_date,
      status,
      expected_total_amount::text AS expected_total_amount,
      currency,
      (to_json(created_at) #>> '{}') AS created_at`);
  const row = [...rows][0];
  if (!row) return null;
  return {
    id: row.id,
    accountId: row.account_id,
    expectedPayoutDate: row.expected_payout_date,
    status: row.status,
    expectedTotalAmount: row.expected_total_amount,
    currency: row.currency,
    createdAt: new Date(row.created_at),
  };
}

export async function insertPayoutBatchItem(
  scope: TenantScope,
  values: {
    readonly payoutBatchId: string;
    readonly orderId: string;
    readonly expectedAmount: string;
    readonly currency: string;
  },
): Promise<PayoutBatchItemRow> {
  return expectRow(await scope.insert(payoutBatchItems, [values]));
}

/**
 * Updates an unfrozen item in place (including moving its `payout_batch_id`), preserving `item.id`
 * so identity never changes on a reschedule (Rev7 §4.3 item 8, §7.2).
 */
export async function updatePayoutBatchItem(
  scope: TenantScope,
  itemId: string,
  values: { readonly payoutBatchId: string; readonly expectedAmount: string },
): Promise<PayoutBatchItemRow> {
  return expectRow(await scope.update(payoutBatchItems, values, eq(payoutBatchItems.id, itemId)));
}

export async function deletePayoutBatchItem(scope: TenantScope, itemId: string): Promise<void> {
  await scope.delete(payoutBatchItems, eq(payoutBatchItems.id, itemId));
}

/** Item count and exact sum of `expected_amount` for one batch of the session tenant. */
export async function summarizePayoutBatchItems(scope: TenantScope, batchId: string): Promise<BatchItemSummary> {
  const tenant = scope.tenant.accountId;
  const rows = await scope.executor.execute<{ item_count: number; total_amount: string }>(sql`
    SELECT
      count(*)::int AS item_count,
      coalesce(sum(i.expected_amount), 0)::text AS total_amount
    FROM payout_batch_items i
    WHERE i.account_id = ${tenant}::uuid AND i.payout_batch_id = ${batchId}::uuid`);
  const row = [...rows][0];
  return {
    itemCount: Number(row?.item_count ?? 0),
    totalExpectedAmount: row?.total_amount ?? '0',
  };
}

/** All items currently belonging to a batch (used to check freeze retention before cancelling a batch). */
export function listItemsInBatch(scope: TenantScope, batchId: string): Promise<PayoutBatchItemRow[]> {
  return scope.executor
    .select()
    .from(payoutBatchItems)
    .where(and(scope.tenantEq(payoutBatchItems), eq(payoutBatchItems.payoutBatchId, batchId)))
    .orderBy(asc(payoutBatchItems.id));
}

export async function updatePayoutBatchState(
  scope: TenantScope,
  batchId: string,
  values: { readonly status: 'EXPECTED' | 'CANCELLED'; readonly expectedTotalAmount: string },
): Promise<PayoutBatchRow> {
  return expectRow(await scope.update(payoutBatches, values, eq(payoutBatches.id, batchId)));
}

/**
 * Allocation count and sum per item ID (freeze evidence (b) and derived paid/short/outstanding state).
 * Queried via tenant-scoped SQL because `etsy_payout_allocations` becomes a first-class DAL table in S4.
 */
export async function allocationEvidenceByItemIds(
  scope: TenantScope,
  itemIds: readonly string[],
): Promise<Map<string, { readonly count: number; readonly allocatedAmount: string }>> {
  if (itemIds.length === 0) return new Map();
  const tenant = scope.tenant.accountId;
  const ids = sql.join(itemIds.map((id) => sql`${id}::uuid`), sql`, `);
  const rows = await scope.executor.execute<{ item_id: string; alloc_count: number; alloc_total: string }>(sql`
    SELECT
      a.payout_batch_item_id AS item_id,
      count(*)::int AS alloc_count,
      coalesce(sum(a.allocated_amount), 0)::text AS alloc_total
    FROM etsy_payout_allocations a
    WHERE a.account_id = ${tenant}::uuid AND a.payout_batch_item_id IN (${ids})
    GROUP BY a.payout_batch_item_id`);
  return new Map([...rows].map((row) => [
    row.item_id,
    { count: Number(row.alloc_count), allocatedAmount: row.alloc_total },
  ]));
}

/**
 * Finalized item-linked settlement journals (reversed or not) carrying `:I:<itemId>` in their
 * `idempotency_key` (freeze evidence (c), Rev7 §4.3 item 7, §5.3).
 */
export async function settlementJournalCountByItemIds(
  scope: TenantScope,
  itemIds: readonly string[],
): Promise<Map<string, number>> {
  if (itemIds.length === 0) return new Map();
  const tenant = scope.tenant.accountId;
  const values = sql.join(itemIds.map((id) => sql`(${id}::uuid, ${id}::text)`), sql`, `);
  const rows = await scope.executor.execute<{ item_id: string; journal_count: number }>(sql`
    SELECT
      t.item_id AS item_id,
      count(je.id)::int AS journal_count
    FROM (VALUES ${values}) AS t(item_id, item_text)
    JOIN journal_entries je
      ON je.account_id = ${tenant}::uuid
     AND je.status = 'FINALIZED'
     AND (
       je.idempotency_key LIKE ('settlement:%:I:' || t.item_text)
       OR je.idempotency_key LIKE ('settlement:%:I:' || t.item_text || ':REVERSAL')
     )
    WHERE je.account_id = ${tenant}::uuid
    GROUP BY t.item_id`);
  return new Map([...rows].map((row) => [row.item_id, Number(row.journal_count)]));
}

/**
 * Refund amounts for `(tenant, orderId, refundIds)` used to validate a `FREEZE` marker's
 * `nettedRefundIds` sum against `nettedRefundTotal` (Rev7 §4.3 item 7).
 */
export async function findOrderRefundAmountsByIds(
  scope: TenantScope,
  orderId: string,
  refundIds: readonly string[],
): Promise<Map<string, string>> {
  if (refundIds.length === 0) return new Map();
  const rows = await scope.executor
    .select({ id: refunds.id, refundAmount: refunds.refundAmount })
    .from(refunds)
    .where(and(
      scope.tenantEq(refunds),
      eq(refunds.orderId, orderId),
      inArray(refunds.id, [...refundIds]),
    ));
  return new Map(rows.map((row) => [row.id, row.refundAmount]));
}

/**
 * Exact 5-condition SQL schedule freshness check on locked rows (Rev7 §4.3 item 1, RF-7):
 * 1. `payout_batches.expected_payout_date = $expectedPayoutDate::date`
 * 2. `payout_batches.status = 'EXPECTED'`
 * 3. `payout_batches.currency = orders.currency`
 * 4. `payout_eligibility.status = 'ELIGIBLE'`
 * 5. `payout_eligibility.delivered_at = orders.delivered_at` and
 *    `(payout_eligibility.eligibility_date AT TIME ZONE $tz)::date = $eligibilityDate::date`
 */
export async function payoutItemScheduleMatchesSql(
  scope: TenantScope,
  params: {
    readonly itemId: string;
    readonly expectedPayoutDate: string;
    readonly eligibilityDate: string;
    readonly timeZone: string;
  },
): Promise<boolean> {
  const tenant = scope.tenant.accountId;
  const rows = await scope.executor.execute<{ matches: boolean }>(sql`
    SELECT (
      pb.expected_payout_date = ${params.expectedPayoutDate}::date
      AND pb.status = 'EXPECTED'
      AND pb.currency = o.currency
      AND pe.status = 'ELIGIBLE'
      AND pe.delivered_at = o.delivered_at
      AND (pe.eligibility_date AT TIME ZONE ${params.timeZone})::date = ${params.eligibilityDate}::date
    ) AS matches
    FROM payout_batch_items pbi
    JOIN payout_batches pb ON pb.account_id = pbi.account_id AND pb.id = pbi.payout_batch_id
    JOIN orders o ON o.account_id = pbi.account_id AND o.id = pbi.order_id
    JOIN payout_eligibility pe ON pe.account_id = o.account_id AND pe.order_id = o.id
    WHERE pbi.account_id = ${tenant}::uuid
      AND pb.account_id = ${tenant}::uuid
      AND o.account_id = ${tenant}::uuid
      AND pe.account_id = ${tenant}::uuid
      AND pbi.id = ${params.itemId}::uuid`);
  return [...rows][0]?.matches === true;
}

export function countPayoutBatches(scope: TenantScope, includeCancelled = false): Promise<number> {
  return countTenantRows(scope, payoutBatches, includeCancelled ? undefined : ne(payoutBatches.status, 'CANCELLED'));
}

export async function listPayoutBatchRows(
  scope: TenantScope,
  page: PageRequest,
  includeCancelled = false,
): Promise<BatchListRow[]> {
  const tenant = scope.tenant.accountId;
  const batches = await scope.executor
    .select()
    .from(payoutBatches)
    .where(includeCancelled ? scope.tenantEq(payoutBatches) : and(scope.tenantEq(payoutBatches), ne(payoutBatches.status, 'CANCELLED')))
    .orderBy(desc(payoutBatches.expectedPayoutDate), desc(payoutBatches.id))
    .limit(page.limit)
    .offset(page.offset);
  if (batches.length === 0) return [];
  const batchIds = sql.join(batches.map((b) => sql`${b.id}::uuid`), sql`, `);
  const sums = await scope.executor.execute<{
    batch_id: string;
    item_count: number;
    allocated_total: string;
  }>(sql`
    SELECT
      i.payout_batch_id AS batch_id,
      count(i.id)::int AS item_count,
      coalesce(sum(alloc.item_allocated), 0)::text AS allocated_total
    FROM payout_batch_items i
    LEFT JOIN (
      SELECT a.account_id AS account_id, a.payout_batch_item_id AS item_id, sum(a.allocated_amount) AS item_allocated
      FROM etsy_payout_allocations a
      WHERE a.account_id = ${tenant}::uuid
      GROUP BY a.account_id, a.payout_batch_item_id
    ) alloc ON alloc.account_id = i.account_id AND alloc.item_id = i.id
    WHERE i.account_id = ${tenant}::uuid AND i.payout_batch_id IN (${batchIds})
    GROUP BY i.payout_batch_id`);
  const byBatch = new Map([...sums].map((row) => [
    row.batch_id,
    { itemCount: Number(row.item_count), allocatedTotal: row.allocated_total },
  ]));
  return batches.map((batch) => {
    const summary = byBatch.get(batch.id);
    return {
      batch,
      itemCount: summary?.itemCount ?? 0,
      allocatedTotal: summary?.allocatedTotal ?? '0',
    };
  });
}

export async function listPayoutBatchDetailItems(
  scope: TenantScope,
  batchId: string,
): Promise<BatchDetailItemRow[]> {
  const rows = await scope.executor
    .select({
      item: payoutBatchItems,
      etsyOrderId: orders.etsyOrderId,
      orderDate: orders.orderDate,
      deliveredAt: orders.deliveredAt,
      netPayableAmount: orders.netPayableAmount,
      orderStatus: orders.status,
      eligibilityDate: payoutEligibility.eligibilityDate,
      eligibilityStatus: payoutEligibility.status,
    })
    .from(payoutBatchItems)
    .innerJoin(
      orders,
      and(eq(orders.accountId, payoutBatchItems.accountId), eq(orders.id, payoutBatchItems.orderId), scope.tenantEq(orders)),
    )
    .leftJoin(
      payoutEligibility,
      and(
        eq(payoutEligibility.accountId, orders.accountId),
        eq(payoutEligibility.orderId, orders.id),
        scope.tenantEq(payoutEligibility),
      ),
    )
    .where(and(scope.tenantEq(payoutBatchItems), eq(payoutBatchItems.payoutBatchId, batchId)))
    .orderBy(asc(orders.orderDate), asc(orders.id));
  const allocations = await allocationEvidenceByItemIds(scope, rows.map((row) => row.item.id));
  return rows.map((row) => ({
    ...row,
    allocatedAmount: allocations.get(row.item.id)?.allocatedAmount ?? '0',
  }));
}
