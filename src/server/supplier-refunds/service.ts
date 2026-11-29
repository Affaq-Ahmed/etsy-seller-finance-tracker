import 'server-only';
import { z } from 'zod';
import { compareCalendarDates, instantToZonedDate, zonedDateToInstant } from '@/lib/dates';
import { formatDbMoney, parseDbMoney, parseMoneyInput, toDbMoney } from '@/lib/money';
import {
  ACKNOWLEDGE_POSSIBLE_DUPLICATE_FIELD, exceedsPurchaseTotal, POSSIBLE_DUPLICATE_SUPPLIER_REFUND_CODE,
  SUPPLIER_REFUND_REVERSAL_REASON_MAX_LENGTH, supplierRefundEffectiveStatus, type SupplierRefundEffectiveStatus,
} from '@/lib/supplier-refunds';
import { findPiiProblem } from '@/lib/validation';
import type { Database, DbExecutor } from '@/server/db/client';
import type { TenantContext } from '@/server/auth/tenant-context';
import { loadBusinessContext, resolveRecordCurrency } from '@/server/business/context';
import { insertAuditLogs } from '@/server/dal/audit-logs';
import { findFinalizedReversalOf } from '@/server/dal/journal';
import { lockOrdersForUpdate } from '@/server/dal/orders';
import { listPurchaseLines, type PurchaseLineRow } from '@/server/dal/supplier-purchase-items';
import { findPurchaseForUpdate } from '@/server/dal/supplier-purchases';
import {
  findDuplicateSupplierRefund, findSupplierRefundByReference, findSupplierRefundDetailRow, findSupplierRefundForUpdate,
  insertSupplierRefund, unreversedSupplierRefundTotal, type SupplierRefundListRow,
} from '@/server/dal/supplier-refunds';
import { tenantScope, type TenantScope } from '@/server/dal/tenant-scope';
import { conflict, invalidState, notFound, unprocessable } from '@/server/domain/errors';
import { getPostgresConstraintName, getPostgresErrorCode, PG_UNIQUE_VIOLATION } from '@/server/db/errors';
import { runInTransaction } from '@/server/db/transaction';
import { ensureSupplierRefundsReceivableAccount, resolveSupplierCostAccount } from '@/server/ledger/accounts';
import { findSupplierPurchasePosting, findSupplierRefundPosting, postSupplierRefund, reverseSupplierRefundPosting } from '@/server/ledger/posting';
import { calendarDateField, currencyField, moneyField, notesField, referenceField, uuidField } from '@/server/validation/fields';

const REFERENCE_CONSTRAINT = 'supplier_refund_reference_uq';

/** Confirmed purchases, including a stored refunded status the application itself never writes. */
const REFUNDABLE_PURCHASE_STATUSES: ReadonlySet<string> = new Set(['CONFIRMED', 'PARTIALLY_REFUNDED', 'REFUNDED']);

// ---------------------------------------------------------------- input schemas

export const createSupplierRefundSchema = z.strictObject({
  purchaseId: uuidField,
  /** Above zero, at most 2 decimals, as a string (never a JSON number). */
  refundAmount: moneyField,
  currency: currencyField.optional(),
  refundDate: calendarDateField,
  /** The supplier's refund ID. A repeat on this purchase is refused (409), including after a reversal. */
  externalReference: referenceField.nullable().optional(),
  notes: notesField.optional(),
  /** Required (409) when a posted, unreversed refund with the same amount and date already exists on the purchase. */
  acknowledgePossibleDuplicate: z.boolean().optional(),
});
export type CreateSupplierRefundInput = z.output<typeof createSupplierRefundSchema>;

export const reverseSupplierRefundSchema = z.strictObject({
  reason: z.string().trim().min(1).max(SUPPLIER_REFUND_REVERSAL_REASON_MAX_LENGTH).refine((value) => findPiiProblem(value) === null),
});
export type ReverseSupplierRefundInput = z.output<typeof reverseSupplierRefundSchema>;

/**
 * Maps a unique supplier-refund reference violation to 409. Called outside the transaction, after it has rolled back.
 * The service pre-checks the reference, so this is the backstop for a writer that bypasses that check.
 */
export function mapSupplierRefundConflict(error: unknown): never {
  if (getPostgresErrorCode(error) === PG_UNIQUE_VIOLATION && getPostgresConstraintName(error) === REFERENCE_CONSTRAINT) {
    throw conflict('DUPLICATE_SUPPLIER_REFUND_REFERENCE', 'This supplier refund reference is already recorded for this purchase.', ['externalReference']);
  }
  throw error;
}

// ---------------------------------------------------------------------- views

export interface SupplierRefundView {
  readonly id: string;
  readonly purchaseId: string;
  readonly supplierName: string;
  /** The purchase's single order. Null only for a raw row whose purchase does not cover exactly one order. */
  readonly orderId: string | null;
  readonly etsyOrderId: string | null;
  readonly refundAmount: string;
  readonly currency: string;
  /** Calendar date in the business timezone. */
  readonly refundDate: string;
  readonly externalReference: string | null;
  readonly notes: string | null;
  /** What users see: RECORDED, or REVERSED once its posting has been reversed (derived from the ledger). */
  readonly effectiveStatus: SupplierRefundEffectiveStatus;
  /** The recording instant: the INITIAL journal entry's finalization time. */
  readonly recordedAt: string | null;
  /** The recording's calendar date in the business timezone (use this for display). */
  readonly recordedDate: string | null;
  readonly createdAt: string;
}

export interface SupplierRefundDetail {
  readonly supplierRefund: SupplierRefundView;
  readonly canReverse: boolean;
}

export function toSupplierRefundView(
  row: SupplierRefundListRow, order: { readonly orderId: string; readonly etsyOrderId: string } | null, timeZone: string,
): SupplierRefundView {
  const effectiveStatus = supplierRefundEffectiveStatus(row.posted, row.reversed);
  return {
    id: row.id,
    purchaseId: row.supplierPurchaseId,
    supplierName: row.supplierName,
    orderId: order?.orderId ?? null,
    etsyOrderId: order?.etsyOrderId ?? null,
    refundAmount: formatDbMoney(row.refundAmount),
    currency: row.currency,
    refundDate: instantToZonedDate(row.refundDate, timeZone),
    externalReference: row.externalReference,
    notes: row.notes,
    effectiveStatus,
    recordedAt: row.postedAt ? row.postedAt.toISOString() : null,
    recordedDate: row.postedAt ? instantToZonedDate(row.postedAt, timeZone) : null,
    createdAt: row.createdAt.toISOString(),
  };
}

/** The purchase's one order, or null when it does not cover exactly one (fail closed; raw SQL only). */
export function singleOrderOf(lines: readonly PurchaseLineRow[]): { orderId: string; etsyOrderId: string } | null {
  const ids = [...new Set(lines.map((line) => line.orderId))];
  if (ids.length !== 1) return null;
  const line = lines.find((item) => item.orderId === ids[0]);
  return line ? { orderId: line.orderId, etsyOrderId: line.etsyOrderId } : null;
}

export async function buildSupplierRefundDetail(scope: TenantScope, supplierRefundId: string, timeZone: string): Promise<SupplierRefundDetail> {
  const row = await findSupplierRefundDetailRow(scope, supplierRefundId);
  if (!row) throw notFound('Supplier refund');
  const order = singleOrderOf(await listPurchaseLines(scope, row.supplierPurchaseId));
  const supplierRefund = toSupplierRefundView(row, order, timeZone);
  return { supplierRefund, canReverse: supplierRefund.effectiveStatus === 'RECORDED' };
}

function requireMoney(text: string) {
  const parsed = parseMoneyInput(text);
  if (parsed === null) throw new Error('Money input escaped validation');
  return parsed;
}

// ------------------------------------------------------------------ operations

export interface CreateSupplierRefundResult {
  readonly detail: SupplierRefundDetail;
  readonly journalEntryId: string;
}

/**
 * Records a supplier refund and posts it immediately (there is no draft): the refund row, the finalized journal
 * (DEBIT Supplier Refunds Receivable, CREDIT Supplier Costs) and the audit trail commit together or not at all.
 * Resolves only after COMMIT.
 *
 * Lock order (ARCHITECTURE.md A35, A42): the purchase row, then its order row, then the first write. Every INSERT or
 * UPDATE counts as a write: the lazily created receivable and its audit row, the refund insert, the journal and the
 * audit insert. Every 409 and every 422 except LEDGER_ACCOUNT_UNAVAILABLE is raised before the first write; that one
 * can only come from the receivable lookup and rolls back, so a refused request leaves nothing behind.
 *
 * PURCHASE_NOT_CONFIRMED is 422 here. Reversing a purchase uses the same code as 409 (invalid state). That split
 * matches Slice 2, where ORDER_CANCELLED is 422 on create and a different code answers a conflicting cancellation.
 */
export async function createSupplierRefund(db: Database, tenant: TenantContext, input: CreateSupplierRefundInput): Promise<CreateSupplierRefundResult> {
  try {
    return await runInTransaction(db, (tx) => createSupplierRefundInTransaction(tx, tenant, input));
  } catch (error) {
    return mapSupplierRefundConflict(error);
  }
}

export async function createSupplierRefundInTransaction(
  tx: DbExecutor, tenant: TenantContext, input: CreateSupplierRefundInput,
): Promise<CreateSupplierRefundResult> {
  const scope = tenantScope(tx, tenant);
  const business = await loadBusinessContext(tx, tenant);
  const currency = resolveRecordCurrency(input.currency, business);
  const amount = requireMoney(input.refundAmount);
  if (amount <= BigInt(0)) throw unprocessable('SUPPLIER_REFUND_AMOUNT_REQUIRED', 'A supplier refund amount must be above zero.', ['refundAmount']);
  const refundInstant = zonedDateToInstant(input.refundDate, business.timeZone);

  // A foreign tenant's purchase is simply absent: it answers like an unknown one.
  const purchase = await findPurchaseForUpdate(scope, input.purchaseId);
  if (!purchase) throw unprocessable('PURCHASE_NOT_FOUND', 'Purchase not found.', ['purchaseId']);
  if (purchase.confirmedAt === null || purchase.purchaseDate === null || !REFUNDABLE_PURCHASE_STATUSES.has(purchase.status)) {
    throw unprocessable('PURCHASE_NOT_CONFIRMED', 'Only a confirmed purchase can be refunded.', ['purchaseId']);
  }
  const original = await findSupplierPurchasePosting(scope, purchase.id);
  if (!original || original.status !== 'FINALIZED') {
    throw unprocessable('PURCHASE_NOT_CONFIRMED', 'Only a confirmed purchase can be refunded.', ['purchaseId']);
  }
  const purchaseReversal = await findFinalizedReversalOf(scope, original.id);
  if (purchaseReversal) throw unprocessable('PURCHASE_REVERSED', 'A reversed purchase cannot be refunded.', ['purchaseId']);
  if (purchase.currency !== currency) {
    throw unprocessable('CURRENCY_MISMATCH', 'A supplier refund and its purchase must use the same currency.', ['currency']);
  }

  const lines = await listPurchaseLines(scope, purchase.id);
  const order = singleOrderOf(lines);
  if (!order) {
    throw unprocessable('PURCHASE_COVERS_SEVERAL_ORDERS', 'A supplier refund can be recorded only when the purchase covers exactly one order.', ['purchaseId']);
  }
  // The order is locked before the first write so a concurrent cancellation, edit, expense or customer refund serializes
  // with this refund. A cancelled order is valid: the refund reduces the loss (PRODUCT.md D9).
  await lockOrdersForUpdate(scope, [order.orderId]);

  if (compareCalendarDates(input.refundDate, instantToZonedDate(purchase.purchaseDate, business.timeZone)) < 0) {
    throw unprocessable('SUPPLIER_REFUND_BEFORE_PURCHASE', 'The refund date cannot be before the purchase date.', ['refundDate']);
  }
  const reference = input.externalReference ?? null;
  if (reference !== null && await findSupplierRefundByReference(scope, purchase.id, reference)) {
    throw conflict('DUPLICATE_SUPPLIER_REFUND_REFERENCE', 'This supplier refund reference is already recorded for this purchase.', ['externalReference']);
  }

  const refundAmount = toDbMoney(amount);
  const unreversedBefore = parseDbMoney(await unreversedSupplierRefundTotal(scope, purchase.id));
  if (exceedsPurchaseTotal(unreversedBefore, amount, parseDbMoney(purchase.totalAmount))) {
    throw unprocessable(
      'SUPPLIER_REFUNDS_EXCEED_PURCHASE',
      'The supplier refunds on this purchase would exceed its total. Check whether this refund is already recorded.',
      ['refundAmount'],
    );
  }
  const duplicateOf = await findDuplicateSupplierRefund(scope, purchase.id, refundAmount, refundInstant);
  if (duplicateOf !== null && input.acknowledgePossibleDuplicate !== true) {
    throw conflict(
      POSSIBLE_DUPLICATE_SUPPLIER_REFUND_CODE,
      'A supplier refund with the same amount and date is already recorded on this purchase. Confirm that this is a separate refund.',
      [ACKNOWLEDGE_POSSIBLE_DUPLICATE_FIELD],
    );
  }

  // Reads only. Resolved before the receivable, which is the first possible write, and in the purchase currency.
  const costAccount = await resolveSupplierCostAccount(scope, purchase.currency);
  const receivableAccount = await ensureSupplierRefundsReceivableAccount(scope, purchase.currency);

  const refund = await insertSupplierRefund(scope, {
    supplierPurchaseId: purchase.id,
    refundDate: refundInstant,
    refundAmount,
    currency: purchase.currency,
    externalReference: reference,
    notes: input.notes ?? null,
  });
  const entry = await postSupplierRefund(scope, {
    supplierRefundId: refund.id,
    currency: purchase.currency,
    amount,
    transactionDate: refundInstant,
    receivableAccountId: receivableAccount.id,
    costAccountId: costAccount.id,
  });
  // Notes and the supplier reference are free text and are never copied into audit data or the ledger.
  await insertAuditLogs(scope, [{
    entityType: 'supplier_refund', entityId: refund.id, action: 'CREATE', beforeData: null,
    afterData: {
      purchaseId: purchase.id,
      orderId: order.orderId,
      refundAmount: refund.refundAmount,
      currency: purchase.currency,
      refundDate: input.refundDate,
      journalEntryId: entry.id,
      purchaseTotal: purchase.totalAmount,
      unreversedRefundsBefore: toDbMoney(unreversedBefore),
      cumulativeRefunds: toDbMoney(unreversedBefore + amount),
      possibleDuplicateOf: duplicateOf,
      acknowledgedPossibleDuplicate: input.acknowledgePossibleDuplicate === true,
    },
  }]);
  return { detail: await buildSupplierRefundDetail(scope, refund.id, business.timeZone), journalEntryId: entry.id };
}

export async function getSupplierRefundDetail(db: Database, tenant: TenantContext, supplierRefundId: string): Promise<SupplierRefundDetail> {
  const scope = tenantScope(db, tenant);
  const business = await loadBusinessContext(db, tenant);
  return buildSupplierRefundDetail(scope, supplierRefundId, business.timeZone);
}

export interface ReverseSupplierRefundResult {
  readonly detail: SupplierRefundDetail;
  /** True when the refund had already been reversed; nothing was posted by this call. */
  readonly alreadyReversed: boolean;
}

/**
 * Corrects a recorded supplier refund by reversing its posting with the exact opposite entry. The original journal
 * and the refund row are never edited. The refund then shows as REVERSED and leaves actual profit. A reversal is
 * allowed whatever the order or purchase state is.
 *
 * Lock order (A42): supplier refund row, then the purchase row, then the order row, then the first write
 * (`reverse_journal_entry` takes the tenant lock; the audit insert takes a key-share lock on it).
 */
export function reverseSupplierRefund(
  db: Database, tenant: TenantContext, supplierRefundId: string, input: ReverseSupplierRefundInput,
): Promise<ReverseSupplierRefundResult> {
  return runInTransaction(db, (tx) => reverseSupplierRefundInTransaction(tx, tenant, supplierRefundId, input));
}

export async function reverseSupplierRefundInTransaction(
  tx: DbExecutor, tenant: TenantContext, supplierRefundId: string, input: ReverseSupplierRefundInput,
): Promise<ReverseSupplierRefundResult> {
  const scope = tenantScope(tx, tenant);
  const business = await loadBusinessContext(tx, tenant);
  const refund = await findSupplierRefundForUpdate(scope, supplierRefundId);
  if (!refund) throw notFound('Supplier refund');
  const purchase = await findPurchaseForUpdate(scope, refund.supplierPurchaseId);
  if (!purchase) throw notFound('Purchase');
  const lines = await listPurchaseLines(scope, purchase.id);
  await lockOrdersForUpdate(scope, [...new Set(lines.map((line) => line.orderId))]);

  const original = await findSupplierRefundPosting(scope, refund.id);
  if (!original || original.status !== 'FINALIZED') {
    throw invalidState('SUPPLIER_REFUND_HAS_NO_POSTING', 'This supplier refund has no posting to reverse.');
  }
  const { reversalId, alreadyReversed } = await reverseSupplierRefundPosting(scope, refund.id, original, new Date());
  if (!alreadyReversed) {
    await insertAuditLogs(scope, [{
      entityType: 'supplier_refund', entityId: refund.id, action: 'REVERSE', beforeData: { journalEntryId: original.id },
      afterData: { reversalEntryId: reversalId, reason: input.reason },
    }]);
  }
  return { detail: await buildSupplierRefundDetail(scope, refund.id, business.timeZone), alreadyReversed };
}
