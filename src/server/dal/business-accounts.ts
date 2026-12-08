import 'server-only';
import { and, eq, sql } from 'drizzle-orm';
import { businessAccounts } from '@/db/schema';
import type { DbExecutor } from '@/server/db/client';
import type { TenantContext } from '@/server/auth/tenant-context';
import type { TenantScope } from './tenant-scope';

// `business_accounts` is the tenant root: it has no `account_id`. It is keyed by
// the session user (`owner_user_id`) for resolution, and by the session-derived
// tenant *and* owner for reads, so a mismatched pair can never return a row.

export type BusinessAccountRow = typeof businessAccounts.$inferSelect;

/** Tenant resolution: the business owned by the authenticated user, if any. */
export async function findBusinessIdByOwner(db: DbExecutor, ownerUserId: string): Promise<string | null> {
  const [row] = await db
    .select({ id: businessAccounts.id })
    .from(businessAccounts)
    .where(eq(businessAccounts.ownerUserId, ownerUserId))
    .limit(1);
  return row?.id ?? null;
}

export async function findBusinessByOwner(db: DbExecutor, ownerUserId: string): Promise<BusinessAccountRow | null> {
  const [row] = await db.select().from(businessAccounts).where(eq(businessAccounts.ownerUserId, ownerUserId)).limit(1);
  return row ?? null;
}

/**
 * Inserts the owner's business unless one exists. Relies on the unique
 * `business_accounts_owner_uq` index: a concurrent or repeated insert returns
 * null instead of raising, so the caller's transaction stays usable.
 */
export async function insertBusinessIfAbsent(
  db: DbExecutor,
  ownerUserId: string,
  values: { readonly shopName: string },
): Promise<BusinessAccountRow | null> {
  const [row] = await db
    .insert(businessAccounts)
    .values({ ownerUserId, shopName: values.shopName })
    .onConflictDoNothing({ target: businessAccounts.ownerUserId })
    .returning();
  return row ?? null;
}

/**
 * Explicit tenant write lock (Phase 3 rank R9). `business_accounts` is the tenant root, so the
 * session tenant is its primary key, paired with the session owner. Callers take every lower-rank
 * row lock first.
 */
export async function lockTenantForWrite(scope: TenantScope): Promise<boolean> {
  const rows = await scope.executor.execute<{ id: string }>(sql`
    SELECT id FROM business_accounts
    WHERE id = ${scope.tenant.accountId}::uuid AND owner_user_id = ${scope.tenant.userId}
    FOR UPDATE`);
  return [...rows].length === 1;
}

export async function getTenantBusiness(db: DbExecutor, tenant: TenantContext): Promise<BusinessAccountRow | null> {
  const { accountId, userId } = tenant;
  const [row] = await db
    .select()
    .from(businessAccounts)
    .where(and(eq(businessAccounts.id, accountId), eq(businessAccounts.ownerUserId, userId)))
    .limit(1);
  return row ?? null;
}
