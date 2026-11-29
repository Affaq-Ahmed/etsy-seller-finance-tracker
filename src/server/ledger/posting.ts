import 'server-only';
import { toDbMoney, type Money } from '@/lib/money';
import {
  finalizeJournalEntry, findJournalEntryBySource, findFinalizedReversalOf, insertDraftJournalEntry, insertJournalLines,
  reverseJournalEntry, type JournalEntryRow,
} from '@/server/dal/journal';
import type { TenantScope } from '@/server/dal/tenant-scope';

// Deterministic event keys make postings idempotent: a repeat of the same
// event can only collide with itself (unique idempotency key and unique
// source event per tenant), never create a second journal.

export const SUPPLIER_PURCHASE_SOURCE = 'supplier_purchase';
export const INITIAL_EVENT = 'INITIAL';

export const supplierPurchaseInitialKey = (purchaseId: string) => `${SUPPLIER_PURCHASE_SOURCE}:${purchaseId}:${INITIAL_EVENT}`;
export const supplierPurchaseReversalKey = (purchaseId: string) => `${SUPPLIER_PURCHASE_SOURCE}:${purchaseId}:REVERSAL`;

export interface SupplierPurchasePosting {
  readonly purchaseId: string;
  readonly currency: string;
  /** Exact total of the purchase; must be positive. */
  readonly amount: Money;
  /** The purchase date, so the ledger date matches the purchase date. */
  readonly transactionDate: Date;
  readonly costAccountId: string;
  readonly payableAccountId: string;
}

/**
 * Posts a confirmed purchase: DEBIT SUPPLIER_COST, CREDIT Supplier Payable, for
 * the exact purchase total, in one finalized entry. Must run inside the
 * confirmation transaction; the database validates the posting rules, balance
 * and the "confirmation and journal commit together" rule at COMMIT.
 */
export async function postSupplierPurchase(scope: TenantScope, posting: SupplierPurchasePosting): Promise<JournalEntryRow> {
  if (posting.amount <= BigInt(0)) throw new Error('A supplier purchase posting needs a positive amount');
  const amount = toDbMoney(posting.amount);
  const entry = await insertDraftJournalEntry(scope, {
    sourceType: SUPPLIER_PURCHASE_SOURCE,
    sourceId: posting.purchaseId,
    sourceEvent: INITIAL_EVENT,
    currency: posting.currency,
    transactionDate: posting.transactionDate,
    description: 'Supplier purchase confirmed',
    idempotencyKey: supplierPurchaseInitialKey(posting.purchaseId),
  });
  await insertJournalLines(scope, [
    { journalEntryId: entry.id, financialAccountId: posting.costAccountId, debitAmount: amount, creditAmount: '0', currency: posting.currency },
    { journalEntryId: entry.id, financialAccountId: posting.payableAccountId, debitAmount: '0', creditAmount: amount, currency: posting.currency },
  ]);
  await finalizeJournalEntry(scope, entry.id, new Date());
  return entry;
}

export function findSupplierPurchasePosting(scope: TenantScope, purchaseId: string): Promise<JournalEntryRow | null> {
  return findJournalEntryBySource(scope, SUPPLIER_PURCHASE_SOURCE, purchaseId, INITIAL_EVENT);
}

/**
 * Reverses a purchase's INITIAL posting with the exact-opposite database
 * function. The original stays finalized and untouched. Returns the existing
 * reversal when one already exists (idempotent).
 */
export async function reverseSupplierPurchasePosting(
  scope: TenantScope, purchaseId: string, original: JournalEntryRow, reversedAt: Date,
): Promise<{ reversalId: string; alreadyReversed: boolean }> {
  const existing = await findFinalizedReversalOf(scope, original.id);
  if (existing) return { reversalId: existing.id, alreadyReversed: true };
  const reversalId = await reverseJournalEntry(scope, original.id, supplierPurchaseReversalKey(purchaseId), reversedAt);
  return { reversalId, alreadyReversed: false };
}

// ------------------------------------------------------------------- expenses

export const EXPENSE_SOURCE = 'expense';

export const expenseInitialKey = (expenseId: string) => `${EXPENSE_SOURCE}:${expenseId}:${INITIAL_EVENT}`;
export const expenseReversalKey = (expenseId: string) => `${EXPENSE_SOURCE}:${expenseId}:REVERSAL`;

export interface ExpensePosting {
  readonly expenseId: string;
  readonly currency: string;
  /** Exact amount of the expense; must be positive. */
  readonly amount: Money;
  /** The expense date, so the ledger date matches the expense date. */
  readonly transactionDate: Date;
  /** The DIRECT_EXPENSE or SHARED_EXPENSE account (by the expense's type). */
  readonly expenseAccountId: string;
  readonly payableAccountId: string;
}

/**
 * Posts a confirmed expense: DEBIT DIRECT_EXPENSE or SHARED_EXPENSE, CREDIT
 * Expenses Payable, for the exact amount, in one finalized entry. Must run
 * inside the confirmation transaction, AFTER the expense row was set to
 * CONFIRMED (the posted-source guard ignores DRAFT journals, so the update has
 * to come first). The database validates the posting rule and balance at COMMIT.
 * The journal description is fixed text: free text is never copied into the ledger.
 */
export async function postExpense(scope: TenantScope, posting: ExpensePosting): Promise<JournalEntryRow> {
  if (posting.amount <= BigInt(0)) throw new Error('An expense posting needs a positive amount');
  const amount = toDbMoney(posting.amount);
  const entry = await insertDraftJournalEntry(scope, {
    sourceType: EXPENSE_SOURCE,
    sourceId: posting.expenseId,
    sourceEvent: INITIAL_EVENT,
    currency: posting.currency,
    transactionDate: posting.transactionDate,
    description: 'Expense confirmed',
    idempotencyKey: expenseInitialKey(posting.expenseId),
  });
  await insertJournalLines(scope, [
    { journalEntryId: entry.id, financialAccountId: posting.expenseAccountId, debitAmount: amount, creditAmount: '0', currency: posting.currency },
    { journalEntryId: entry.id, financialAccountId: posting.payableAccountId, debitAmount: '0', creditAmount: amount, currency: posting.currency },
  ]);
  await finalizeJournalEntry(scope, entry.id, new Date());
  return entry;
}

export function findExpensePosting(scope: TenantScope, expenseId: string): Promise<JournalEntryRow | null> {
  return findJournalEntryBySource(scope, EXPENSE_SOURCE, expenseId, INITIAL_EVENT);
}

/**
 * Reverses an expense's INITIAL posting with the exact-opposite database
 * function. The original stays finalized and untouched. Returns the existing
 * reversal when one already exists (idempotent).
 */
export async function reverseExpensePosting(
  scope: TenantScope, expenseId: string, original: JournalEntryRow, reversedAt: Date,
): Promise<{ reversalId: string; alreadyReversed: boolean }> {
  const existing = await findFinalizedReversalOf(scope, original.id);
  if (existing) return { reversalId: existing.id, alreadyReversed: true };
  const reversalId = await reverseJournalEntry(scope, original.id, expenseReversalKey(expenseId), reversedAt);
  return { reversalId, alreadyReversed: false };
}

// -------------------------------------------------------------------- refunds

export const REFUND_SOURCE = 'refund';

export const refundInitialKey = (refundId: string) => `${REFUND_SOURCE}:${refundId}:${INITIAL_EVENT}`;
export const refundReversalKey = (refundId: string) => `${REFUND_SOURCE}:${refundId}:REVERSAL`;

export interface RefundPosting {
  readonly refundId: string;
  readonly currency: string;
  /** Exact refund amount; must be positive. */
  readonly amount: Money;
  /** The refund date, so the ledger date matches the refund date. */
  readonly transactionDate: Date;
  /** The Etsy Refunds contra-revenue account (role REFUND). */
  readonly refundAccountId: string;
  /** The Etsy Refunds Payable liability account. */
  readonly payableAccountId: string;
}

/**
 * Posts a customer refund: DEBIT Etsy Refunds (REFUND, INCOME), CREDIT Etsy Refunds Payable, for the exact refund
 * amount, in one finalized entry. Must run inside the refund's transaction, AFTER the refund row was inserted. The
 * refund row is never updated afterwards (the posted-source guard would reject it). The database validates the
 * posting rule and balance at COMMIT. It accepts any ASSET or LIABILITY credit, so only the application and its tests
 * guarantee that PAYONEER and Etsy Receivable are never credited. The journal description is fixed text.
 */
export async function postRefund(scope: TenantScope, posting: RefundPosting): Promise<JournalEntryRow> {
  if (posting.amount <= BigInt(0)) throw new Error('A refund posting needs a positive amount');
  const amount = toDbMoney(posting.amount);
  const entry = await insertDraftJournalEntry(scope, {
    sourceType: REFUND_SOURCE,
    sourceId: posting.refundId,
    sourceEvent: INITIAL_EVENT,
    currency: posting.currency,
    transactionDate: posting.transactionDate,
    description: 'Customer refund recorded',
    idempotencyKey: refundInitialKey(posting.refundId),
  });
  await insertJournalLines(scope, [
    { journalEntryId: entry.id, financialAccountId: posting.refundAccountId, debitAmount: amount, creditAmount: '0', currency: posting.currency },
    { journalEntryId: entry.id, financialAccountId: posting.payableAccountId, debitAmount: '0', creditAmount: amount, currency: posting.currency },
  ]);
  await finalizeJournalEntry(scope, entry.id, new Date());
  return entry;
}

export function findRefundPosting(scope: TenantScope, refundId: string): Promise<JournalEntryRow | null> {
  return findJournalEntryBySource(scope, REFUND_SOURCE, refundId, INITIAL_EVENT);
}

/**
 * Reverses a refund's INITIAL posting with the exact-opposite database function. The original stays finalized and
 * untouched. Returns the existing reversal when one already exists (idempotent).
 */
export async function reverseRefundPosting(
  scope: TenantScope, refundId: string, original: JournalEntryRow, reversedAt: Date,
): Promise<{ reversalId: string; alreadyReversed: boolean }> {
  const existing = await findFinalizedReversalOf(scope, original.id);
  if (existing) return { reversalId: existing.id, alreadyReversed: true };
  const reversalId = await reverseJournalEntry(scope, original.id, refundReversalKey(refundId), reversedAt);
  return { reversalId, alreadyReversed: false };
}

// ------------------------------------------------------------ supplier refunds

export const SUPPLIER_REFUND_SOURCE = 'supplier_refund';

export const supplierRefundInitialKey = (refundId: string) => `${SUPPLIER_REFUND_SOURCE}:${refundId}:${INITIAL_EVENT}`;
export const supplierRefundReversalKey = (refundId: string) => `${SUPPLIER_REFUND_SOURCE}:${refundId}:REVERSAL`;

export interface SupplierRefundPosting {
  readonly supplierRefundId: string;
  readonly currency: string;
  /** Exact refund amount; must be positive. */
  readonly amount: Money;
  /** The refund date, so the ledger date matches the refund date. */
  readonly transactionDate: Date;
  /** Supplier Refunds Receivable (ASSET, UNCLASSIFIED), in the purchase currency. */
  readonly receivableAccountId: string;
  /** The SUPPLIER_COST account, in the purchase currency. */
  readonly costAccountId: string;
}

/**
 * Posts a supplier refund: DEBIT Supplier Refunds Receivable, CREDIT SUPPLIER_COST, for the exact amount, in one
 * finalized entry. Must run inside the refund's transaction, AFTER the refund row was inserted. The refund row is
 * never updated afterwards. The database accepts any ASSET debit, so only the application and its tests guarantee
 * that PAYONEER, BANK, Etsy Receivable and clearing accounts are never debited. The journal description is fixed text.
 */
export async function postSupplierRefund(scope: TenantScope, posting: SupplierRefundPosting): Promise<JournalEntryRow> {
  if (posting.amount <= BigInt(0)) throw new Error('A supplier refund posting needs a positive amount');
  const amount = toDbMoney(posting.amount);
  const entry = await insertDraftJournalEntry(scope, {
    sourceType: SUPPLIER_REFUND_SOURCE,
    sourceId: posting.supplierRefundId,
    sourceEvent: INITIAL_EVENT,
    currency: posting.currency,
    transactionDate: posting.transactionDate,
    description: 'Supplier refund recorded',
    idempotencyKey: supplierRefundInitialKey(posting.supplierRefundId),
  });
  await insertJournalLines(scope, [
    { journalEntryId: entry.id, financialAccountId: posting.receivableAccountId, debitAmount: amount, creditAmount: '0', currency: posting.currency },
    { journalEntryId: entry.id, financialAccountId: posting.costAccountId, debitAmount: '0', creditAmount: amount, currency: posting.currency },
  ]);
  await finalizeJournalEntry(scope, entry.id, new Date());
  return entry;
}

export function findSupplierRefundPosting(scope: TenantScope, supplierRefundId: string): Promise<JournalEntryRow | null> {
  return findJournalEntryBySource(scope, SUPPLIER_REFUND_SOURCE, supplierRefundId, INITIAL_EVENT);
}

/**
 * Reverses a supplier refund's INITIAL posting with the exact-opposite database function. The original stays
 * finalized and untouched. Returns the existing reversal when one already exists (idempotent).
 */
export async function reverseSupplierRefundPosting(
  scope: TenantScope, supplierRefundId: string, original: JournalEntryRow, reversedAt: Date,
): Promise<{ reversalId: string; alreadyReversed: boolean }> {
  const existing = await findFinalizedReversalOf(scope, original.id);
  if (existing) return { reversalId: existing.id, alreadyReversed: true };
  const reversalId = await reverseJournalEntry(scope, original.id, supplierRefundReversalKey(supplierRefundId), reversedAt);
  return { reversalId, alreadyReversed: false };
}
