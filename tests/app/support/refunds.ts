import type postgres from 'postgres';
import { resolveTenant } from '@/server/auth/session';
import type { AppContainer } from '@/server/container';
import { onboardBusiness, STARTER_CHART } from '@/server/onboarding/service';
import type { OrderDetail } from '@/server/orders/service';
import { createRefund, type CreateRefundInput, type CreateRefundResult } from '@/server/refunds/service';
import { cookieHeaders, registerAndSignIn, type OnboardedUser } from './app';

export const REFUND_DATE = '2026-11-23';

/** A posted FULL refund of 10.00 on an order unless overridden (refunds post immediately; there is no draft). */
export function makeRefund(app: AppContainer, user: OnboardedUser, order: OrderDetail, overrides: Partial<CreateRefundInput> = {}): Promise<CreateRefundResult> {
  return createRefund(app.db, user.tenant, {
    orderId: order.order.id, refundType: 'PARTIAL', refundAmount: '10.00', refundDate: REFUND_DATE, ...overrides,
  });
}

/**
 * A business onboarded BEFORE the refund slice: its starter chart has no REFUND account. Built through the onboarding
 * service with a chart that lacks Etsy Refunds, which reproduces exactly how a legacy tenant looks (the onboarding
 * audit rows describe the accounts it really has).
 */
export async function onboardLegacyTenant(app: AppContainer, shopName: string, label?: string): Promise<OnboardedUser> {
  const user = await registerAndSignIn(app, label);
  await onboardBusiness(app.db, user.session, { shopName }, { starterChart: STARTER_CHART.filter((spec) => spec.accountRole !== 'REFUND') });
  const resolution = await resolveTenant(app, cookieHeaders(user.cookie));
  if (resolution.status !== 'ok') throw new Error(`tenant did not resolve: ${resolution.status}`);
  return { ...user, tenant: resolution.tenant };
}

/** All journal entries of a refund (INITIAL and its reversal), oldest first. */
export function journalOfRefund(raw: postgres.Sql, tenantId: string, refundId: string) {
  // A reversal is recorded as an 'adjustment' entry that points at its original through reversal_of_entry_id.
  return raw`SELECT * FROM journal_entries WHERE account_id = ${tenantId}
    AND ((source_type = 'refund' AND source_id = ${refundId})
      OR reversal_of_entry_id IN (SELECT id FROM journal_entries WHERE account_id = ${tenantId} AND source_type = 'refund' AND source_id = ${refundId}))
    ORDER BY created_at, id`;
}

/** Counts rows of one table for a tenant (a readable "nothing was written" assertion). */
export async function tenantRowCounts(raw: postgres.Sql, tenantId: string) {
  const count = async (query: Promise<postgres.RowList<postgres.Row[]>>) => Number((await query)[0]?.n);
  return {
    refunds: await count(raw`SELECT count(*)::int AS n FROM refunds WHERE account_id = ${tenantId}`),
    journals: await count(raw`SELECT count(*)::int AS n FROM journal_entries WHERE account_id = ${tenantId}`),
    audits: await count(raw`SELECT count(*)::int AS n FROM audit_logs WHERE account_id = ${tenantId}`),
    accounts: await count(raw`SELECT count(*)::int AS n FROM financial_accounts WHERE account_id = ${tenantId}`),
  };
}
