import postgres from 'postgres';
import { getPostgresErrorCode } from '@/server/db/errors';
import { testDatabaseUrl } from './database';

// Lock-order proofs shared by the cancelled-order suites (ARCHITECTURE.md A35, A38, A40). Rows an open transaction has
// written are invisible to other connections, so "nothing written yet" is proven with pg_locks, never with row counts.

export const PG_LOCK_NOT_AVAILABLE = '55P03';

/** The tables every financial operation could write first. A superset: `supplier_refunds` and `supplier_purchases` are added. */
export const WRITE_TABLES = [
  'expenses', 'expense_categories', 'refunds', 'supplier_refunds', 'supplier_purchases', 'financial_accounts', 'journal_entries', 'journal_lines', 'audit_logs', 'orders', 'business_accounts', 'account_settings', 'payout_eligibility', 'payout_batches', 'payout_batch_items',
] as const;

/** A second connection that holds locks the way a concurrent request would. Close it with `end()`. */
export function openHolder(): postgres.Sql {
  return postgres(testDatabaseUrl(), { max: 1, onnotice: () => undefined });
}

/**
 * Waits until some backend is blocked BY THE HOLDER (pg_blocking_pids contains the holder's backend pid), so the wait
 * is proven to be on the lock the test holds and not on any other lock in the database. Returns the waiter's pid.
 */
export async function waitForLockWait(raw: postgres.Sql, holder: postgres.Sql): Promise<number> {
  const [holderRow] = await holder`SELECT pg_backend_pid() AS pid`;
  const holderPid = Number(holderRow?.pid);
  for (let attempt = 0; attempt < 100; attempt++) {
    const [row] = await raw`SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND ${holderPid}::int = ANY(pg_blocking_pids(pid))`;
    if (row) return Number(row.pid);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('the operation never waited on the lock held by the test');
}

/**
 * The tables the backend has already WRITTEN in its open transaction. INSERT, UPDATE and DELETE take a RowExclusiveLock
 * on the table, and a read or a row lock (SELECT ... FOR UPDATE) does not, so an empty result proves that the waiting
 * backend has not reached its first write.
 */
export async function tablesWrittenBy(raw: postgres.Sql, pid: number, tables: readonly string[] = WRITE_TABLES): Promise<string[]> {
  const rows = await raw`
    SELECT DISTINCT c.relname AS name FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
    WHERE l.pid = ${pid} AND l.granted AND l.mode = 'RowExclusiveLock' AND c.relname = ANY(${tables as string[]})
    ORDER BY 1`;
  return rows.map((row) => String(row.name));
}

/** True when nobody holds the tenant row lock, which every financial write takes. */
export async function tenantLockIsFree(raw: postgres.Sql, tenantId: string): Promise<boolean> {
  try {
    await raw`SELECT id FROM business_accounts WHERE id = ${tenantId} FOR UPDATE NOWAIT`;
    return true;
  } catch (error) {
    if (getPostgresErrorCode(error) === PG_LOCK_NOT_AVAILABLE) return false;
    throw error;
  }
}

/** True when another transaction holds a row lock on the row (NOWAIT is refused). */
export async function rowIsLocked(
  raw: postgres.Sql,
  table: 'expenses' | 'refunds' | 'orders' | 'supplier_refunds' | 'supplier_purchases' | 'payout_eligibility' | 'payout_batches' | 'payout_batch_items',
  id: string,
): Promise<boolean> {
  try {
    if (table === 'expenses') await raw`SELECT id FROM expenses WHERE id = ${id} FOR UPDATE NOWAIT`;
    else if (table === 'refunds') await raw`SELECT id FROM refunds WHERE id = ${id} FOR UPDATE NOWAIT`;
    else if (table === 'supplier_refunds') await raw`SELECT id FROM supplier_refunds WHERE id = ${id} FOR UPDATE NOWAIT`;
    else if (table === 'supplier_purchases') await raw`SELECT id FROM supplier_purchases WHERE id = ${id} FOR UPDATE NOWAIT`;
    else if (table === 'payout_eligibility') await raw`SELECT id FROM payout_eligibility WHERE id = ${id} FOR UPDATE NOWAIT`;
    else if (table === 'payout_batches') await raw`SELECT id FROM payout_batches WHERE id = ${id} FOR UPDATE NOWAIT`;
    else if (table === 'payout_batch_items') await raw`SELECT id FROM payout_batch_items WHERE id = ${id} FOR UPDATE NOWAIT`;
    else await raw`SELECT id FROM orders WHERE id = ${id} FOR UPDATE NOWAIT`;
    return false;
  } catch (error) {
    if (getPostgresErrorCode(error) === PG_LOCK_NOT_AVAILABLE) return true;
    throw error;
  }
}

/**
 * Waits until a backend is blocked by the holder specifically on a row of `table`. Postgres records that wait as a
 * granted tuple lock on the relation plus an ungranted transactionid lock on the holder's transaction. Returns the
 * waiter's pid.
 */
export async function waitForRowLockWait(raw: postgres.Sql, holder: postgres.Sql, table: string | { readonly table: string }): Promise<number> {
  const relation = typeof table === 'string' ? table : table.table;
  const [holderRow] = await holder`SELECT pg_backend_pid() AS pid`;
  const holderPid = Number(holderRow?.pid);
  for (let attempt = 0; attempt < 100; attempt++) {
    const [row] = await raw`
      SELECT waiter.pid AS pid
      FROM pg_stat_activity waiter
      WHERE waiter.datname = current_database()
        AND waiter.pid <> ${holderPid}
        AND ${holderPid}::int = ANY(pg_blocking_pids(waiter.pid))
        AND EXISTS (
          SELECT 1 FROM pg_locks tuple
          JOIN pg_class relation ON relation.oid = tuple.relation
          WHERE tuple.pid = waiter.pid AND tuple.locktype = 'tuple' AND tuple.granted AND relation.relname = ${relation}
        )
        AND EXISTS (
          SELECT 1 FROM pg_locks waiting
          WHERE waiting.pid = waiter.pid AND waiting.locktype = 'transactionid' AND NOT waiting.granted
            AND waiting.transactionid = (
              SELECT held.transactionid FROM pg_locks held
              WHERE held.pid = ${holderPid} AND held.locktype = 'transactionid' AND held.granted AND held.mode = 'ExclusiveLock'
              LIMIT 1
            )
        )`;
    if (row) return Number(row.pid);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`the operation never waited on a row of ${relation} held by the test`);
}

/** Postgres' own deadlock counter for the test database. Compare a before and an after value. */
export async function deadlockCount(raw: postgres.Sql): Promise<number> {
  return Number((await raw`SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()`)[0]?.deadlocks);
}
