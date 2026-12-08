import 'server-only';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { auditLogs } from '@/db/schema';
import type { TenantRow, TenantScope } from './tenant-scope';

export type AuditLogRow = TenantRow<typeof auditLogs>;

export interface AuditEntry {
  readonly entityType: string;
  readonly entityId: string;
  readonly action: string;
  readonly beforeData: unknown;
  readonly afterData: unknown;
}

/**
 * Writes audit entries for the session user. The actor always comes from the
 * tenant context; the composite FK `audit_logs_owner_tenant_fk` additionally
 * requires it to be the owner of `account_id`.
 *
 * `audit_logs` is append-only in application code: rows are never updated or deleted.
 */
export function insertAuditLogs(scope: TenantScope, entries: readonly AuditEntry[]): Promise<AuditLogRow[]> {
  return scope.insert(auditLogs, entries.map((entry) => ({ ...entry, userId: scope.tenant.userId })));
}

export function listAuditLogs(scope: TenantScope): Promise<AuditLogRow[]> {
  return scope.select(auditLogs);
}

/** Reads `FREEZE` audit markers for the requested batch item IDs (Phase 3 P1). */
export function listFreezeMarkersForItems(scope: TenantScope, itemIds: readonly string[]): Promise<AuditLogRow[]> {
  if (itemIds.length === 0) return Promise.resolve([]);
  return scope.executor
    .select()
    .from(auditLogs)
    .where(and(
      scope.tenantEq(auditLogs),
      eq(auditLogs.entityType, 'payout_batch_item'),
      eq(auditLogs.action, 'FREEZE'),
      inArray(auditLogs.entityId, [...itemIds]),
    ))
    .orderBy(asc(auditLogs.createdAt), asc(auditLogs.id));
}

/** Order IDs in `orderIds` that already recorded `PAYOUT_EXCLUDED_ZERO_NET` (Q4a idempotency). */
export async function findZeroNetExcludedOrderIds(scope: TenantScope, orderIds: readonly string[]): Promise<Set<string>> {
  if (orderIds.length === 0) return new Set();
  const rows = await scope.executor
    .select({ entityId: auditLogs.entityId })
    .from(auditLogs)
    .where(and(
      scope.tenantEq(auditLogs),
      eq(auditLogs.entityType, 'order'),
      eq(auditLogs.action, 'PAYOUT_EXCLUDED_ZERO_NET'),
      inArray(auditLogs.entityId, [...orderIds]),
    ));
  const ids = new Set<string>();
  for (const row of rows) {
    if (row.entityId) ids.add(row.entityId);
  }
  return ids;
}

export interface PayoutEvaluationAuditRecord {
  readonly id: string;
  readonly entityId: string | null;
  readonly action: string;
  readonly afterData: unknown;
  readonly createdAt: Date;
  /** Computed in SQL against `clock_timestamp()` for `RUN_STARTED` rows. */
  readonly isStartedStale: boolean;
}

/** Current database UTC instant formatted with 6 fractional digits (`YYYY-MM-DDTHH:MM:SS.UUUUUUZ`). */
export async function readClockTimestampToken(scope: TenantScope): Promise<{ token: string; instant: Date }> {
  const rows = await scope.executor.execute<{ token: string; iso: string }>(sql`
    SELECT
      to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS token,
      (to_json(clock_timestamp()) #>> '{}') AS iso
    FROM business_accounts
    WHERE id = ${scope.tenant.accountId}::uuid`);
  const first = [...rows][0];
  if (!first) throw new Error('Tenant clock timestamp unavailable');
  return { token: first.token, instant: new Date(first.iso) };
}

/**
 * Reads all `payout_evaluation` run records of the session tenant, evaluating `RUN_STARTED`
 * staleness in SQL against `clock_timestamp()` (`staleMinutes` threshold, P11/P12).
 */
export async function listPayoutEvaluationAuditRecords(
  scope: TenantScope,
  staleMinutes: number,
): Promise<PayoutEvaluationAuditRecord[]> {
  const tenant = scope.tenant.accountId;
  const rows = await scope.executor.execute<{
    id: string;
    entity_id: string | null;
    action: string;
    after_data: unknown;
    created_at: string;
    is_started_stale: boolean;
  }>(sql`
    SELECT
      a.id AS id,
      a.entity_id AS entity_id,
      a.action AS action,
      a.after_data AS after_data,
      (to_json(a.created_at) #>> '{}') AS created_at,
      CASE
        WHEN a.action = 'RUN_STARTED'
          AND jsonb_typeof(a.after_data) = 'object'
          AND (a.after_data ->> 'startedAt') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z$'
        THEN ((a.after_data ->> 'startedAt')::timestamptz <= clock_timestamp() - (${staleMinutes}::int * interval '1 minute'))
        ELSE (a.created_at <= clock_timestamp() - (${staleMinutes}::int * interval '1 minute'))
      END AS is_started_stale
    FROM audit_logs a
    WHERE a.account_id = ${tenant}::uuid AND a.entity_type = 'payout_evaluation'
    ORDER BY a.created_at ASC, a.id ASC`);
  return [...rows].map((row) => ({
    id: row.id,
    entityId: row.entity_id,
    action: row.action,
    afterData: row.after_data,
    createdAt: new Date(row.created_at),
    isStartedStale: row.is_started_stale === true,
  }));
}
