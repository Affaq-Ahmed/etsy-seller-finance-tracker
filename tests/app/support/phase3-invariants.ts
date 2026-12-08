import { expect } from 'vitest';
import type postgres from 'postgres';
import { isValidCalendarDate } from '@/lib/dates';
import { parseDbMoney, sumMoney } from '@/lib/money';

const ZERO = BigInt(0);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface Phase3InvariantOptions {
  /** Check only these tenant IDs when provided; otherwise check all app-created tenants (those with audit_logs). */
  readonly tenantIds?: readonly string[];
  /** Exclude tenants intentionally seeded with raw-SQL corrupt fixtures. */
  readonly excludeTenantIds?: readonly string[];
}

export interface Phase3InvariantReport {
  readonly batchTotalMismatches: readonly string[];
  readonly invalidBatchStatuses: readonly string[];
  readonly duplicateActiveOrderBatches: readonly string[];
  readonly nonPositiveActiveBatchItems: readonly string[];
  readonly zeroNetOrdersWithPayoutRows: readonly string[];
  readonly cancelledBatchesWithFrozenItems: readonly string[];
  readonly invalidFreezeMarkers: readonly string[];
  readonly invalidEvaluationRuns: readonly string[];
}

function tryParseNonNegative(value: unknown): bigint | null {
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  try {
    const parsed = parseDbMoney(value);
    return parsed >= ZERO ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Evaluates Phase 3 SQL invariants (created in S2; extended by later Phase 3 slices, Rev7 §10).
 */
export async function checkPhase3Invariants(
  raw: postgres.Sql,
  options: Phase3InvariantOptions = {},
): Promise<Phase3InvariantReport> {
  const explicit = options.tenantIds ? [...options.tenantIds] : null;
  const excluded = new Set(options.excludeTenantIds ?? []);

  const tenantRows = explicit
    ? explicit.filter((id) => !excluded.has(id))
    : (await raw`
        SELECT DISTINCT b.id AS id
        FROM business_accounts b
        WHERE EXISTS (SELECT 1 FROM audit_logs a WHERE a.account_id = b.id)`).map((row) => String(row.id)).filter((id) => !excluded.has(id));

  if (tenantRows.length === 0) {
    return {
      batchTotalMismatches: [],
      invalidBatchStatuses: [],
      duplicateActiveOrderBatches: [],
      nonPositiveActiveBatchItems: [],
      zeroNetOrdersWithPayoutRows: [],
      cancelledBatchesWithFrozenItems: [],
      invalidFreezeMarkers: [],
      invalidEvaluationRuns: [],
    };
  }

  const batchMismatches = await raw`
    SELECT b.id::text AS id
    FROM payout_batches b
    WHERE b.account_id = ANY(${tenantRows}::uuid[])
      AND (
        (SELECT coalesce(sum(i.expected_amount), 0) FROM payout_batch_items i WHERE i.account_id = b.account_id AND i.payout_batch_id = b.id) <> b.expected_total_amount
        OR (b.status = 'CANCELLED' AND (
          b.expected_total_amount <> 0
          OR EXISTS (SELECT 1 FROM payout_batch_items i WHERE i.account_id = b.account_id AND i.payout_batch_id = b.id)
        ))
      )`;

  const invalidStatuses = await raw`
    SELECT b.id::text AS id, b.status::text AS status
    FROM payout_batches b
    WHERE b.account_id = ANY(${tenantRows}::uuid[])
      AND b.status NOT IN ('EXPECTED', 'CANCELLED')`;

  const dupActive = await raw`
    SELECT i.order_id::text AS order_id
    FROM payout_batch_items i
    JOIN payout_batches b ON b.account_id = i.account_id AND b.id = i.payout_batch_id
    WHERE i.account_id = ANY(${tenantRows}::uuid[])
      AND b.status <> 'CANCELLED'
    GROUP BY i.account_id, i.order_id
    HAVING count(*) > 1`;

  const nonPositiveItems = await raw`
    SELECT i.id::text AS id
    FROM payout_batch_items i
    JOIN payout_batches b ON b.account_id = i.account_id AND b.id = i.payout_batch_id
    WHERE i.account_id = ANY(${tenantRows}::uuid[])
      AND b.status <> 'CANCELLED'
      AND i.expected_amount <= 0`;

  const zeroNetPayouts = await raw`
    SELECT o.id::text AS id
    FROM orders o
    WHERE o.account_id = ANY(${tenantRows}::uuid[])
      AND o.net_payable_amount = 0
      AND (
        EXISTS (SELECT 1 FROM payout_eligibility pe WHERE pe.account_id = o.account_id AND pe.order_id = o.id)
        OR EXISTS (SELECT 1 FROM payout_batch_items pbi WHERE pbi.account_id = o.account_id AND pbi.order_id = o.id)
      )`;

  const cancelledWithFrozen = await raw`
    SELECT b.id::text AS id
    FROM payout_batches b
    JOIN payout_batch_items i ON i.account_id = b.account_id AND i.payout_batch_id = b.id
    WHERE b.account_id = ANY(${tenantRows}::uuid[])
      AND b.status = 'CANCELLED'
      AND (
        EXISTS (
          SELECT 1 FROM audit_logs a
          WHERE a.account_id = i.account_id AND a.entity_type = 'payout_batch_item'
            AND a.entity_id = i.id AND a.action = 'FREEZE'
        )
        OR EXISTS (
          SELECT 1 FROM etsy_payout_allocations pa
          WHERE pa.account_id = i.account_id AND pa.payout_batch_item_id = i.id
        )
        OR EXISTS (
          SELECT 1 FROM journal_entries je
          WHERE je.account_id = i.account_id AND je.status = 'FINALIZED'
            AND (
              je.idempotency_key LIKE ('settlement:%:I:' || i.id::text)
              OR je.idempotency_key LIKE ('settlement:%:I:' || i.id::text || ':REVERSAL')
            )
        )
      )`;

  // Freeze marker invariant (§4.3 item 8): every item with freeze evidence (marker, allocation, or linked settlement)
  // must have exactly one valid FREEZE marker satisfying expectedAmount = item.expected_amount = max(0, netPayable - nettedRefundTotal)
  // and nettedRefundIds summing to nettedRefundTotal.
  const frozenItems = await raw`
    SELECT
      i.id::text AS id,
      i.account_id::text AS account_id,
      i.payout_batch_id::text AS batch_id,
      i.order_id::text AS order_id,
      i.expected_amount::text AS expected_amount
    FROM payout_batch_items i
    WHERE i.account_id = ANY(${tenantRows}::uuid[])
      AND (
        EXISTS (
          SELECT 1 FROM audit_logs a
          WHERE a.account_id = i.account_id AND a.entity_type = 'payout_batch_item'
            AND a.entity_id = i.id AND a.action = 'FREEZE'
        )
        OR EXISTS (
          SELECT 1 FROM etsy_payout_allocations pa
          WHERE pa.account_id = i.account_id AND pa.payout_batch_item_id = i.id
        )
        OR EXISTS (
          SELECT 1 FROM journal_entries je
          WHERE je.account_id = i.account_id AND je.status = 'FINALIZED'
            AND (
              je.idempotency_key LIKE ('settlement:%:I:' || i.id::text)
              OR je.idempotency_key LIKE ('settlement:%:I:' || i.id::text || ':REVERSAL')
            )
        )
      )`;

  const invalidFreezeMarkers: string[] = [];
  for (const item of frozenItems) {
    const markers = await raw`
      SELECT after_data
      FROM audit_logs
      WHERE account_id = ${item.account_id}::uuid
        AND entity_type = 'payout_batch_item'
        AND entity_id = ${item.id}::uuid
        AND action = 'FREEZE'`;
    if (markers.length !== 1) {
      invalidFreezeMarkers.push(`${item.id}:expected-1-marker-got-${markers.length}`);
      continue;
    }
    const data = markers[0]?.after_data as Record<string, unknown> | null;
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      invalidFreezeMarkers.push(`${item.id}:non-object-after-data`);
      continue;
    }
    if (data.batchId !== item.batch_id || data.orderId !== item.order_id) {
      invalidFreezeMarkers.push(`${item.id}:batch-or-order-mismatch`);
      continue;
    }
    if (typeof data.expectedPayoutDate !== 'string' || !isValidCalendarDate(data.expectedPayoutDate)) {
      invalidFreezeMarkers.push(`${item.id}:invalid-expected-payout-date`);
      continue;
    }
    if (typeof data.cause !== 'string' || !data.cause || typeof data.causeId !== 'string' || !data.causeId) {
      invalidFreezeMarkers.push(`${item.id}:missing-cause`);
      continue;
    }
    const netPayable = tryParseNonNegative(data.netPayable);
    const nettedTotal = tryParseNonNegative(data.nettedRefundTotal);
    const markerExpected = tryParseNonNegative(data.expectedAmount);
    const itemExpected = parseDbMoney(String(item.expected_amount));
    if (netPayable === null || nettedTotal === null || markerExpected === null) {
      invalidFreezeMarkers.push(`${item.id}:invalid-money-fields`);
      continue;
    }
    const computedExpected = netPayable > nettedTotal ? netPayable - nettedTotal : ZERO;
    if (markerExpected !== itemExpected || markerExpected !== computedExpected) {
      invalidFreezeMarkers.push(`${item.id}:expected-amount-basis-mismatch`);
      continue;
    }
    if (!Array.isArray(data.nettedRefundIds)) {
      invalidFreezeMarkers.push(`${item.id}:missing-netted-refund-ids`);
      continue;
    }
    const refundIds = data.nettedRefundIds;
    if (!refundIds.every((id): id is string => typeof id === 'string' && UUID_PATTERN.test(id)) || new Set(refundIds).size !== refundIds.length) {
      invalidFreezeMarkers.push(`${item.id}:invalid-netted-refund-ids`);
      continue;
    }
    if (refundIds.length === 0) {
      if (nettedTotal !== ZERO) invalidFreezeMarkers.push(`${item.id}:non-zero-refund-total-with-empty-ids`);
    } else {
      const refundRows = await raw`
        SELECT id::text AS id, refund_amount::text AS refund_amount
        FROM refunds
        WHERE account_id = ${item.account_id}::uuid
          AND order_id = ${item.order_id}::uuid
          AND id = ANY(${refundIds}::uuid[])`;
      if (refundRows.length !== refundIds.length) {
        invalidFreezeMarkers.push(`${item.id}:unknown-or-foreign-refund-id`);
        continue;
      }
      const sum = sumMoney(refundRows.map((row) => parseDbMoney(String(row.refund_amount))));
      if (sum !== nettedTotal) {
        invalidFreezeMarkers.push(`${item.id}:refund-ids-sum-mismatch`);
      }
    }
  }

  // Evaluation run-record invariant (§7.4): every run has exactly 1 RUN_STARTED and at most 1 terminal row.
  const invalidRuns = await raw`
    SELECT entity_id::text AS run_id
    FROM audit_logs
    WHERE account_id = ANY(${tenantRows}::uuid[])
      AND entity_type = 'payout_evaluation'
    GROUP BY account_id, entity_id
    HAVING
      entity_id IS NULL
      OR count(*) FILTER (WHERE action = 'RUN_STARTED') <> 1
      OR count(*) FILTER (WHERE action IN ('RUN_COMPLETED', 'RUN_INCOMPLETE')) > 1`;

  return {
    batchTotalMismatches: batchMismatches.map((row) => String(row.id)),
    invalidBatchStatuses: invalidStatuses.map((row) => `${row.id}:${row.status}`),
    duplicateActiveOrderBatches: dupActive.map((row) => String(row.order_id)),
    nonPositiveActiveBatchItems: nonPositiveItems.map((row) => String(row.id)),
    zeroNetOrdersWithPayoutRows: zeroNetPayouts.map((row) => String(row.id)),
    cancelledBatchesWithFrozenItems: cancelledWithFrozen.map((row) => String(row.id)),
    invalidFreezeMarkers,
    invalidEvaluationRuns: invalidRuns.map((row) => String(row.run_id)),
  };
}

export async function assertPhase3Invariants(
  raw: postgres.Sql,
  options: Phase3InvariantOptions = {},
): Promise<void> {
  const report = await checkPhase3Invariants(raw, options);
  expect(report).toEqual({
    batchTotalMismatches: [],
    invalidBatchStatuses: [],
    duplicateActiveOrderBatches: [],
    nonPositiveActiveBatchItems: [],
    zeroNetOrdersWithPayoutRows: [],
    cancelledBatchesWithFrozenItems: [],
    invalidFreezeMarkers: [],
    invalidEvaluationRuns: [],
  });
}
