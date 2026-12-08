import 'server-only';
import { eq, sql } from 'drizzle-orm';
import { orders, payoutBatchItems, payoutBatches, payoutEligibility } from '@/db/schema';
import type { TenantRow, TenantScope } from './tenant-scope';

export type PayoutEligibilityRow = TenantRow<typeof payoutEligibility>;
export type PayoutEligibilityStatus = PayoutEligibilityRow['status'];

export interface PayoutEligibilityRecord {
  readonly id: string;
  readonly orderId: string;
  readonly deliveredAt: Date;
  readonly eligibilityDate: Date;
  readonly status: PayoutEligibilityStatus;
  /** Exact SQL-formatted microsecond token of `evaluated_at` (null only if raw-inserted null). */
  readonly version: string | null;
}

type RawEligibilityRow = {
  readonly id: string;
  readonly order_id: string;
  readonly delivered_at: string;
  readonly eligibility_date: string;
  readonly status: PayoutEligibilityStatus;
  readonly version: string | null;
};

function mapRawEligibility(row: RawEligibilityRow): PayoutEligibilityRecord {
  return {
    id: row.id,
    orderId: row.order_id,
    deliveredAt: new Date(row.delivered_at),
    eligibilityDate: new Date(row.eligibility_date),
    status: row.status,
    version: row.version,
  };
}

/** Lists all `payout_eligibility` rows of the session tenant. */
export function listPayoutEligibility(scope: TenantScope): Promise<PayoutEligibilityRow[]> {
  return scope.select(payoutEligibility);
}

/** Finds one order's `payout_eligibility` row and its exact SQL-formatted `evaluated_at` version token. */
export async function findPayoutEligibilityByOrderId(
  scope: TenantScope,
  orderId: string,
): Promise<PayoutEligibilityRecord | null> {
  const map = await findPayoutEligibilityByOrderIds(scope, [orderId]);
  return map.get(orderId) ?? null;
}

/** Finds `payout_eligibility` rows for several orders, keyed by `orderId`. */
export async function findPayoutEligibilityByOrderIds(
  scope: TenantScope,
  orderIds: readonly string[],
): Promise<Map<string, PayoutEligibilityRecord>> {
  if (orderIds.length === 0) return new Map();
  const tenant = scope.tenant.accountId;
  const ids = sql.join(orderIds.map((id) => sql`${id}::uuid`), sql`, `);
  const rows = await scope.executor.execute<RawEligibilityRow>(sql`
    SELECT
      pe.id AS id,
      pe.order_id AS order_id,
      (to_json(pe.delivered_at) #>> '{}') AS delivered_at,
      (to_json(pe.eligibility_date) #>> '{}') AS eligibility_date,
      pe.status AS status,
      CASE
        WHEN pe.evaluated_at IS NULL THEN NULL
        ELSE to_char(pe.evaluated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      END AS version
    FROM payout_eligibility pe
    WHERE pe.account_id = ${tenant}::uuid AND pe.order_id IN (${ids})`);
  return new Map([...rows].map((row) => [row.order_id, mapRawEligibility(row)]));
}

/** Exact SQL comparison of `payout_eligibility.evaluated_at` against `expectedVersion` (RF-10). */
export async function payoutEligibilityVersionMatches(
  scope: TenantScope,
  orderId: string,
  expectedVersion: string,
): Promise<boolean> {
  const tenant = scope.tenant.accountId;
  const rows = await scope.executor.execute<{ matches: boolean }>(sql`
    SELECT (pe.evaluated_at IS NOT NULL AND pe.evaluated_at = ${expectedVersion}::timestamptz) AS matches
    FROM payout_eligibility pe
    WHERE pe.account_id = ${tenant}::uuid AND pe.order_id = ${orderId}::uuid`);
  return [...rows][0]?.matches === true;
}

/**
 * Inserts or updates `payout_eligibility` for an order, advancing `evaluated_at` monotonically
 * (`GREATEST(clock_timestamp(), coalesce(evaluated_at, '-infinity') + interval '1 microsecond')`,
 * Rev7 §4.1, RF-10). Caller must already hold R0b, R5, and R9.
 */
export async function upsertPayoutEligibility(
  scope: TenantScope,
  values: {
    readonly orderId: string;
    readonly deliveredAt: Date;
    readonly eligibilityDate: Date;
    readonly status: PayoutEligibilityStatus;
  },
): Promise<PayoutEligibilityRecord & { readonly version: string }> {
  const tenant = scope.tenant.accountId;
  const rows = await scope.executor.execute<RawEligibilityRow>(sql`
    INSERT INTO payout_eligibility (account_id, order_id, delivered_at, eligibility_date, status, evaluated_at)
    VALUES (
      ${tenant}::uuid,
      ${values.orderId}::uuid,
      ${values.deliveredAt.toISOString()}::timestamptz,
      ${values.eligibilityDate.toISOString()}::timestamptz,
      ${values.status},
      clock_timestamp()
    )
    ON CONFLICT (account_id, order_id) DO UPDATE SET
      delivered_at = EXCLUDED.delivered_at,
      eligibility_date = EXCLUDED.eligibility_date,
      status = EXCLUDED.status,
      evaluated_at = GREATEST(
        clock_timestamp(),
        coalesce(payout_eligibility.evaluated_at, '-infinity'::timestamptz) + interval '1 microsecond'
      )
    RETURNING
      id,
      order_id,
      (to_json(delivered_at) #>> '{}') AS delivered_at,
      (to_json(eligibility_date) #>> '{}') AS eligibility_date,
      status,
      to_char(evaluated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version`);
  const first = [...rows][0];
  if (!first || !first.version) throw new Error('Upsert payout_eligibility did not return a versioned row');
  return { ...mapRawEligibility(first), version: first.version };
}

/** Removes an unfrozen `payout_eligibility` row (e.g. if an order is zero-net under Q4a). */
export async function deletePayoutEligibilityByOrderId(scope: TenantScope, orderId: string): Promise<boolean> {
  const deleted = await scope.delete(payoutEligibility, eq(payoutEligibility.orderId, orderId));
  return deleted.length > 0;
}

/**
 * Candidate order IDs for an evaluation run, sorted in ascending ID order: every DELIVERED order
 * of the tenant plus any order that currently holds a `payout_eligibility` row or an active
 * `payout_batch_items` row. Every table is constrained to the session tenant.
 */
export async function listEvaluationCandidateOrderIds(scope: TenantScope): Promise<string[]> {
  const tenant = scope.tenant.accountId;
  const rows = await scope.executor.execute<{ id: string }>(sql`
    SELECT o.id AS id
    FROM ${orders} o
    WHERE o.account_id = ${tenant}::uuid
      AND (
        o.status = 'DELIVERED'
        OR EXISTS (
          SELECT 1 FROM ${payoutEligibility} pe
          WHERE pe.account_id = ${tenant}::uuid AND pe.order_id = o.id
        )
        OR EXISTS (
          SELECT 1 FROM ${payoutBatchItems} pbi
          JOIN ${payoutBatches} pb ON pb.account_id = pbi.account_id AND pb.id = pbi.payout_batch_id
          WHERE pbi.account_id = ${tenant}::uuid AND pb.account_id = ${tenant}::uuid
            AND pbi.order_id = o.id AND pb.status <> 'CANCELLED'
        )
      )
    ORDER BY o.id ASC`);
  return [...rows].map((row) => row.id);
}
