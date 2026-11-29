import 'server-only';
import { z } from 'zod';
import { compareCalendarDates, instantToZonedDate, zonedDateToInstant } from '@/lib/dates';
import { formatDbMoney, parseDbMoney, parseMoneyInput, toDbMoney } from '@/lib/money';
import {
  ACKNOWLEDGE_DUPLICATE_FIELD, ACKNOWLEDGE_EXCEEDS_FIELD, exceedsNetPayable, POSSIBLE_DUPLICATE_REFUND_CODE, REFUND_EXCEEDS_NET_PAYABLE_CODE,
  REFUND_REVERSAL_REASON_MAX_LENGTH, REFUND_TYPES, type RefundEffectiveStatus, type RefundType,
} from '@/lib/refunds';
import { findPiiProblem } from '@/lib/validation';
import type { Database, DbExecutor } from '@/server/db/client';
import type { TenantContext } from '@/server/auth/tenant-context';
import { loadBusinessContext, resolveRecordCurrency } from '@/server/business/context';
import { insertAuditLogs } from '@/server/dal/audit-logs';
import { lockOrdersForUpdate } from '@/server/dal/orders';
import { refundSummaryByOrder } from '@/server/dal/order-profit';
import {
  findDuplicateRefund, findRefundDetailRow, findRefundForUpdate, insertRefund, type RefundListRow,
} from '@/server/dal/refunds';
import { tenantScope, type TenantScope } from '@/server/dal/tenant-scope';
import { conflict, invalidState, notFound, unprocessable } from '@/server/domain/errors';
import { runInTransaction } from '@/server/db/transaction';
import { ensureEtsyRefundsAccount, ensureRefundsPayableAccount } from '@/server/ledger/accounts';
import { findRefundPosting, postRefund, reverseRefundPosting } from '@/server/ledger/posting';
import { calendarDateField, currencyField, moneyField, notesField, uuidField } from '@/server/validation/fields';

// ---------------------------------------------------------------- input schemas

export const createRefundSchema = z.strictObject({
  orderId: uuidField,
  /** A descriptive label only (ARCHITECTURE.md A40): never compared with the net payable. */
  refundType: z.enum(REFUND_TYPES),
  /** Above zero, at most 2 decimals, as a string (never a JSON number). The seller-side amount Etsy actually deducted, after any fee credit. */
  refundAmount: moneyField,
  currency: currencyField.optional(),
  refundDate: calendarDateField,
  notes: notesField.optional(),
  /** Required (409) when the unreversed refunds plus this one would exceed the net payable. */
  acknowledgeExceedsNetPayable: z.boolean().optional(),
  /** Required (409) when a posted, unreversed refund with the same amount and date already exists on the order. */
  acknowledgePossibleDuplicate: z.boolean().optional(),
});
export type CreateRefundInput = z.output<typeof createRefundSchema>;

export const reverseRefundSchema = z.strictObject({
  reason: z.string().trim().min(1).max(REFUND_REVERSAL_REASON_MAX_LENGTH).refine((value) => findPiiProblem(value) === null),
});
export type ReverseRefundInput = z.output<typeof reverseRefundSchema>;

// ---------------------------------------------------------------------- views

export interface RefundView {
  readonly id: string;
  readonly orderId: string;
  readonly etsyOrderId: string;
  /** A descriptive label only. */
  readonly refundType: RefundType;
  readonly refundAmount: string;
  readonly currency: string;
  /** Calendar date in the business timezone. */
  readonly refundDate: string;
  readonly notes: string | null;
  /** What users see: RECORDED, or REVERSED once its posting has been reversed (derived from the ledger). */
  readonly effectiveStatus: RefundEffectiveStatus;
  /** The recording instant: the INITIAL journal entry's finalization time. */
  readonly recordedAt: string | null;
  /** The recording's calendar date in the business timezone (use this for display). */
  readonly recordedDate: string | null;
  readonly createdAt: string;
}

export interface RefundDetail {
  readonly refund: RefundView;
  readonly canReverse: boolean;
}

export function effectiveRefundStatusOf(row: Pick<RefundListRow, 'posted' | 'reversed'>): RefundEffectiveStatus {
  if (!row.posted) return 'NOT_POSTED';
  return row.reversed ? 'REVERSED' : 'RECORDED';
}

export function toRefundView(row: RefundListRow, timeZone: string): RefundView {
  return {
    id: row.id,
    orderId: row.orderId,
    etsyOrderId: row.etsyOrderId,
    refundType: row.refundType,
    refundAmount: formatDbMoney(row.refundAmount),
    currency: row.currency,
    refundDate: instantToZonedDate(row.refundDate, timeZone),
    notes: row.notes,
    effectiveStatus: effectiveRefundStatusOf(row),
    recordedAt: row.postedAt ? row.postedAt.toISOString() : null,
    recordedDate: row.postedAt ? instantToZonedDate(row.postedAt, timeZone) : null,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function buildRefundDetail(scope: TenantScope, refundId: string, timeZone: string): Promise<RefundDetail> {
  const row = await findRefundDetailRow(scope, refundId);
  if (!row) throw notFound('Refund');
  return { refund: toRefundView(row, timeZone), canReverse: effectiveRefundStatusOf(row) === 'RECORDED' };
}

function requireMoney(text: string) {
  const parsed = parseMoneyInput(text);
  if (parsed === null) throw new Error('Money input escaped validation');
  return parsed;
}

// ------------------------------------------------------------------ operations

export interface CreateRefundResult {
  readonly detail: RefundDetail;
  readonly journalEntryId: string;
  /** True when the unreversed refunds including this one are above the order's net payable (an acknowledgement was given). */
  readonly exceedsNetPayable: boolean;
}

/**
 * Records a customer refund and posts it immediately (there is no draft): the refund row, the finalized journal
 * (DEBIT Etsy Refunds, CREDIT Etsy Refunds Payable) and the audit trail commit together or not at all. Resolves only
 * after COMMIT, when the database re-validates balance and the posting rule.
 *
 * Lock order (ARCHITECTURE.md A35, A40): the order row is locked FIRST, before the first write. Every write counts as
 * the first write: the lazily created accounts (and their audit rows), the refund insert, the journal and the audit
 * insert all take the tenant lock or a key-share lock on the tenant row. Every 409 and every 422 except
 * LEDGER_ACCOUNT_UNAVAILABLE is raised before the first write; that one can only come from the account lookups and
 * rolls back the accounts created earlier in the same transaction, so a refused request leaves nothing behind.
 */
export function createRefund(db: Database, tenant: TenantContext, input: CreateRefundInput): Promise<CreateRefundResult> {
  return runInTransaction(db, (tx) => createRefundInTransaction(tx, tenant, input));
}

export async function createRefundInTransaction(tx: DbExecutor, tenant: TenantContext, input: CreateRefundInput): Promise<CreateRefundResult> {
  const scope = tenantScope(tx, tenant);
  const business = await loadBusinessContext(tx, tenant);
  const currency = resolveRecordCurrency(input.currency, business);
  const amount = requireMoney(input.refundAmount);
  if (amount <= BigInt(0)) throw unprocessable('REFUND_AMOUNT_REQUIRED', 'A refund amount must be above zero.', ['refundAmount']);
  const refundInstant = zonedDateToInstant(input.refundDate, business.timeZone);

  // A foreign tenant's order is simply absent from the tenant-scoped lock query: it answers like an unknown one.
  const [order] = await lockOrdersForUpdate(scope, [input.orderId]);
  if (!order) throw unprocessable('ORDER_NOT_FOUND', 'Order not found.', ['orderId']);
  if (order.status === 'CANCELLED') throw unprocessable('ORDER_CANCELLED', 'A cancelled order cannot be refunded.', ['orderId']);
  if (order.currency !== currency) throw unprocessable('CURRENCY_MISMATCH', 'A refund and its order must use the same currency.', ['currency']);
  if (compareCalendarDates(input.refundDate, instantToZonedDate(order.orderDate, business.timeZone)) < 0) {
    throw unprocessable('REFUND_BEFORE_ORDER', 'The refund date cannot be before the order date.', ['refundDate']);
  }

  const refundAmount = toDbMoney(amount);
  const summary = (await refundSummaryByOrder(scope, [order.id])).get(order.id);
  const unreversedBefore = parseDbMoney(summary?.unreversedRefunds ?? '0');
  const netPayable = parseDbMoney(order.netPayableAmount);
  const exceeds = exceedsNetPayable(unreversedBefore, amount, netPayable);
  const duplicateOf = await findDuplicateRefund(scope, order.id, refundAmount, refundInstant);

  // Every missing acknowledgement is reported at once; the code is the first one (duplicate review first).
  const missing: Array<{ readonly code: string; readonly field: string; readonly message: string }> = [];
  if (duplicateOf !== null && input.acknowledgePossibleDuplicate !== true) {
    missing.push({
      code: POSSIBLE_DUPLICATE_REFUND_CODE, field: ACKNOWLEDGE_DUPLICATE_FIELD,
      message: 'A refund with the same amount and date is already recorded on this order. Confirm that this is a separate refund.',
    });
  }
  if (exceeds && input.acknowledgeExceedsNetPayable !== true) {
    missing.push({
      code: REFUND_EXCEEDS_NET_PAYABLE_CODE, field: ACKNOWLEDGE_EXCEEDS_FIELD,
      message: 'The refunds on this order would exceed its Etsy net payable. Confirm that the amount is what Etsy actually deducted.',
    });
  }
  const [firstMissing] = missing;
  if (firstMissing) throw conflict(firstMissing.code, firstMissing.message, missing.map((item) => item.field));

  const refundAccount = await ensureEtsyRefundsAccount(scope, currency);
  const payableAccount = await ensureRefundsPayableAccount(scope, currency);

  const refund = await insertRefund(scope, {
    orderId: order.id,
    refundDate: refundInstant,
    refundAmount,
    currency,
    refundType: input.refundType,
    notes: input.notes ?? null,
  });
  const entry = await postRefund(scope, {
    refundId: refund.id,
    currency,
    amount,
    transactionDate: refundInstant,
    refundAccountId: refundAccount.id,
    payableAccountId: payableAccount.id,
  });
  // Notes are free text and are never copied into audit data or the ledger.
  await insertAuditLogs(scope, [{
    entityType: 'refund', entityId: refund.id, action: 'CREATE', beforeData: null,
    afterData: {
      orderId: order.id,
      refundType: refund.refundType,
      refundAmount: refund.refundAmount,
      currency,
      refundDate: input.refundDate,
      journalEntryId: entry.id,
      netPayable: order.netPayableAmount,
      unreversedRefundsBefore: toDbMoney(unreversedBefore),
      cumulativeRefunds: toDbMoney(unreversedBefore + amount),
      exceedsNetPayable: exceeds,
      acknowledgedExceedsNetPayable: input.acknowledgeExceedsNetPayable === true,
      possibleDuplicateOf: duplicateOf,
      acknowledgedPossibleDuplicate: input.acknowledgePossibleDuplicate === true,
    },
  }]);
  return { detail: await buildRefundDetail(scope, refund.id, business.timeZone), journalEntryId: entry.id, exceedsNetPayable: exceeds };
}

export async function getRefundDetail(db: Database, tenant: TenantContext, refundId: string): Promise<RefundDetail> {
  const scope = tenantScope(db, tenant);
  const business = await loadBusinessContext(db, tenant);
  return buildRefundDetail(scope, refundId, business.timeZone);
}

export interface ReverseRefundResult {
  readonly detail: RefundDetail;
  /** True when the refund had already been reversed; nothing was posted by this call. */
  readonly alreadyReversed: boolean;
}

/**
 * Corrects a recorded refund by reversing its posting with the exact opposite entry. The original journal and the
 * refund row are never edited. The refund then shows as REVERSED and leaves actual profit; a corrected refund is
 * entered as a new one. A refund can be reversed whatever the order's status is.
 *
 * Lock order (A35, A40): refund row, then the order row, then the first write (`reverse_journal_entry` takes the
 * tenant lock; the audit insert takes a key-share lock on it).
 */
export function reverseRefund(db: Database, tenant: TenantContext, refundId: string, input: ReverseRefundInput): Promise<ReverseRefundResult> {
  return runInTransaction(db, (tx) => reverseRefundInTransaction(tx, tenant, refundId, input));
}

export async function reverseRefundInTransaction(tx: DbExecutor, tenant: TenantContext, refundId: string, input: ReverseRefundInput): Promise<ReverseRefundResult> {
  const scope = tenantScope(tx, tenant);
  const business = await loadBusinessContext(tx, tenant);
  const refund = await findRefundForUpdate(scope, refundId);
  if (!refund) throw notFound('Refund');
  // The order is locked before anything is written, so a concurrent cancellation, order edit or refund serializes with this reversal.
  await lockOrdersForUpdate(scope, [refund.orderId]);
  const original = await findRefundPosting(scope, refund.id);
  if (!original || original.status !== 'FINALIZED') throw invalidState('REFUND_HAS_NO_POSTING', 'This refund has no posting to reverse.');

  const { reversalId, alreadyReversed } = await reverseRefundPosting(scope, refund.id, original, new Date());
  if (!alreadyReversed) {
    await insertAuditLogs(scope, [{
      entityType: 'refund', entityId: refund.id, action: 'REVERSE', beforeData: { journalEntryId: original.id },
      afterData: { reversalEntryId: reversalId, reason: input.reason },
    }]);
  }
  return { detail: await buildRefundDetail(scope, refund.id, business.timeZone), alreadyReversed };
}
