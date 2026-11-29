import 'server-only';
import { insertAuditLogs } from '@/server/dal/audit-logs';
import {
  insertFinancialAccountIfAbsent, listActiveAccountsByName, listActiveAccountsByRole, type FinancialAccountRow,
} from '@/server/dal/financial-accounts';
import type { ExpenseRow } from '@/server/dal/expenses';
import type { TenantScope } from '@/server/dal/tenant-scope';
import { unprocessable } from '@/server/domain/errors';

/**
 * Supplier Payable (ARCHITECTURE.md A25): a LIABILITY account with the existing
 * UNCLASSIFIED role. Confirming a purchase debits SUPPLIER_COST and credits this
 * account, so the cost is recognized once and the obligation to pay stays open.
 * Phase 3 settles it from the Payoneer or bank payment (debit Supplier Payable,
 * credit the paying asset) and must never post the supplier cost again.
 *
 * No new account role exists; the account is found by exact name, type and
 * currency. The application never renames or retypes accounts.
 */
export const SUPPLIER_PAYABLE_ACCOUNT_NAME = 'Supplier Payable';

const UNAVAILABLE = 'LEDGER_ACCOUNT_UNAVAILABLE';

/** The tenant's single active SUPPLIER_COST account in `currency`; ambiguity fails closed. */
export async function resolveSupplierCostAccount(scope: TenantScope, currency: string): Promise<FinancialAccountRow> {
  const accounts = await listActiveAccountsByRole(scope, 'SUPPLIER_COST', currency);
  const [account] = accounts;
  if (!account) {
    throw unprocessable(UNAVAILABLE, `No active ${currency} supplier cost account is set up for this business.`);
  }
  if (accounts.length > 1) {
    throw unprocessable(UNAVAILABLE, `More than one active ${currency} supplier cost account exists; the posting account is ambiguous.`);
  }
  return account;
}

/**
 * The tenant's Supplier Payable account in `currency`. Businesses onboarded
 * before this account existed get it created here, inside the caller's
 * transaction (idempotent and race-safe through the unique name/currency index).
 */
export async function ensureSupplierPayableAccount(scope: TenantScope, currency: string): Promise<FinancialAccountRow> {
  const find = () => listActiveAccountsByName(scope, SUPPLIER_PAYABLE_ACCOUNT_NAME, 'LIABILITY', currency);
  let accounts = await find();
  if (accounts.length === 0) {
    const created = await insertFinancialAccountIfAbsent(scope, {
      name: SUPPLIER_PAYABLE_ACCOUNT_NAME, accountType: 'LIABILITY', accountRole: 'UNCLASSIFIED', currency,
    });
    if (created) {
      await insertAuditLogs(scope, [{
        entityType: 'financial_account', entityId: created.id, action: 'CREATE', beforeData: null,
        afterData: { name: created.name, accountType: created.accountType, accountRole: created.accountRole, currency: created.currency, reason: 'supplier_payable_backfill' },
      }]);
    }
    accounts = await find();
  }
  const [account] = accounts;
  if (!account) {
    // A same-named account of another type or an inactive one blocks creation.
    throw unprocessable(UNAVAILABLE, `No active ${currency} ${SUPPLIER_PAYABLE_ACCOUNT_NAME} liability account is available.`);
  }
  if (accounts.length > 1) throw unprocessable(UNAVAILABLE, `More than one active ${currency} ${SUPPLIER_PAYABLE_ACCOUNT_NAME} account exists.`);
  return account;
}

/**
 * Expenses Payable (ARCHITECTURE.md A36): a LIABILITY account with the existing
 * UNCLASSIFIED role. Confirming an expense debits DIRECT_EXPENSE or
 * SHARED_EXPENSE and credits this account, so the expense is recognized once and
 * the obligation to pay stays open. Phase 3 settles it (debit Expenses Payable,
 * credit the paying asset; PRODUCT.md D14) and must never post the expense again.
 * It never credits PAYONEER, Supplier Payable or any other asset, so a later
 * Payoneer or payout import cannot double-count the payment.
 *
 * Found by exact name, type and currency; never renamed or retyped.
 */
export const EXPENSES_PAYABLE_ACCOUNT_NAME = 'Expenses Payable';

export type ExpenseScope = ExpenseRow['expenseType'];

/** The tenant's single active DIRECT_EXPENSE or SHARED_EXPENSE account in `currency`; ambiguity fails closed. */
export async function resolveExpenseAccount(scope: TenantScope, expenseType: ExpenseScope, currency: string): Promise<FinancialAccountRow> {
  const role = expenseType === 'DIRECT' ? 'DIRECT_EXPENSE' : 'SHARED_EXPENSE';
  const label = expenseType === 'DIRECT' ? 'direct expense' : 'shared expense';
  const accounts = await listActiveAccountsByRole(scope, role, currency);
  const [account] = accounts;
  if (!account) throw unprocessable(UNAVAILABLE, `No active ${currency} ${label} account is set up for this business.`);
  if (accounts.length > 1) throw unprocessable(UNAVAILABLE, `More than one active ${currency} ${label} account exists; the posting account is ambiguous.`);
  return account;
}

/**
 * The tenant's Expenses Payable account in `currency`. Created lazily, once and
 * audited, inside the first confirmation's transaction (idempotent and
 * race-safe through the unique name/currency index). A rolled-back confirmation
 * rolls the account and its audit entry back with it.
 */
export async function ensureExpensesPayableAccount(scope: TenantScope, currency: string): Promise<FinancialAccountRow> {
  const find = () => listActiveAccountsByName(scope, EXPENSES_PAYABLE_ACCOUNT_NAME, 'LIABILITY', currency);
  let accounts = await find();
  if (accounts.length === 0) {
    const created = await insertFinancialAccountIfAbsent(scope, {
      name: EXPENSES_PAYABLE_ACCOUNT_NAME, accountType: 'LIABILITY', accountRole: 'UNCLASSIFIED', currency,
    });
    if (created) {
      await insertAuditLogs(scope, [{
        entityType: 'financial_account', entityId: created.id, action: 'CREATE', beforeData: null,
        afterData: { name: created.name, accountType: created.accountType, accountRole: created.accountRole, currency: created.currency, reason: 'expenses_payable_backfill' },
      }]);
    }
    accounts = await find();
  }
  const [account] = accounts;
  if (!account) {
    // A same-named account of another type or an inactive one blocks creation.
    throw unprocessable(UNAVAILABLE, `No active ${currency} ${EXPENSES_PAYABLE_ACCOUNT_NAME} liability account is available.`);
  }
  if (accounts.length > 1) throw unprocessable(UNAVAILABLE, `More than one active ${currency} ${EXPENSES_PAYABLE_ACCOUNT_NAME} account exists.`);
  return account;
}

/**
 * Etsy Refunds (ARCHITECTURE.md A34, A39): the contra-revenue INCOME account with the REFUND role (owner decision
 * D5 = A). Recording a customer refund debits it. Resolved by ROLE, never by name: a business onboarded before the
 * refund slice gets it created, once and audited, inside its first refund's transaction (idempotent and race-safe
 * through the unique name/currency index). It fails closed when the role is missing after the insert (a same-named
 * account of another role or an inactive one blocked it), when several active REFUND accounts exist, and when the
 * REFUND account is not an INCOME account (D5 = A requires a contra-revenue account). Roles are never assigned to
 * existing accounts and accounts are never renamed or retyped.
 */
export const ETSY_REFUNDS_ACCOUNT_NAME = 'Etsy Refunds';

export async function ensureEtsyRefundsAccount(scope: TenantScope, currency: string): Promise<FinancialAccountRow> {
  const find = () => listActiveAccountsByRole(scope, 'REFUND', currency);
  let accounts = await find();
  if (accounts.length === 0) {
    const created = await insertFinancialAccountIfAbsent(scope, {
      name: ETSY_REFUNDS_ACCOUNT_NAME, accountType: 'INCOME', accountRole: 'REFUND', currency,
    });
    if (created) {
      await insertAuditLogs(scope, [{
        entityType: 'financial_account', entityId: created.id, action: 'CREATE', beforeData: null,
        afterData: { name: created.name, accountType: created.accountType, accountRole: created.accountRole, currency: created.currency, reason: 'etsy_refunds_backfill' },
      }]);
    }
    accounts = await find();
  }
  const [account] = accounts;
  if (!account) throw unprocessable(UNAVAILABLE, `No active ${currency} refund account is available.`);
  if (accounts.length > 1) throw unprocessable(UNAVAILABLE, `More than one active ${currency} refund account exists; the posting account is ambiguous.`);
  if (account.accountType !== 'INCOME') throw unprocessable(UNAVAILABLE, `The active ${currency} refund account is not a contra-revenue income account.`);
  return account;
}

/**
 * Etsy Refunds Payable (ARCHITECTURE.md A39): a LIABILITY account with the existing UNCLASSIFIED role. Recording a
 * refund credits it, so the refund is recognized once (as contra-revenue) and the obligation stays open: Etsy deducts
 * it from a payout or balance later. Phase 3 settles it (PRODUCT.md D15: debit Etsy Refunds Payable, credit the
 * receivable or clearing account that absorbs the deduction) and must never post the refund again. PAYONEER, Etsy
 * Receivable, Supplier Payable and Expenses Payable are never credited by a refund.
 *
 * Found by exact name, type and currency; created lazily, once and audited, inside the first refund's transaction;
 * never renamed or retyped. It is not part of the starter chart.
 */
export const REFUNDS_PAYABLE_ACCOUNT_NAME = 'Etsy Refunds Payable';

/**
 * Supplier Refunds Receivable (ARCHITECTURE.md A41): an ASSET account with the existing UNCLASSIFIED role. Recording a
 * supplier refund debits it and credits SUPPLIER_COST, so the cost is reduced once and the amount the supplier owes
 * stays open. Phase 3 settles it (PRODUCT.md D16, proposed) and must never credit SUPPLIER_COST again. No role is
 * assigned and nothing is renamed. It is not part of the starter chart: every business gets it lazily.
 *
 * Found by exact name, type and currency in the purchase currency; created once and audited inside the first
 * refund's transaction (idempotent and race-safe through the unique name/currency index). It fails closed on a
 * same-named account of another type, an inactive account, several active ones, or an active asset of that name
 * whose role is not UNCLASSIFIED (QA-S3-01: a PAYONEER or BANK asset must not be debited).
 */
export const SUPPLIER_REFUNDS_RECEIVABLE_ACCOUNT_NAME = 'Supplier Refunds Receivable';

export async function ensureSupplierRefundsReceivableAccount(scope: TenantScope, currency: string): Promise<FinancialAccountRow> {
  const find = () => listActiveAccountsByName(scope, SUPPLIER_REFUNDS_RECEIVABLE_ACCOUNT_NAME, 'ASSET', currency);
  let accounts = await find();
  if (accounts.length === 0) {
    const created = await insertFinancialAccountIfAbsent(scope, {
      name: SUPPLIER_REFUNDS_RECEIVABLE_ACCOUNT_NAME, accountType: 'ASSET', accountRole: 'UNCLASSIFIED', currency,
    });
    if (created) {
      await insertAuditLogs(scope, [{
        entityType: 'financial_account', entityId: created.id, action: 'CREATE', beforeData: null,
        afterData: { name: created.name, accountType: created.accountType, accountRole: created.accountRole, currency: created.currency, reason: 'supplier_refunds_receivable_backfill' },
      }]);
    }
    accounts = await find();
  }
  const [account] = accounts;
  if (!account || account.accountRole !== 'UNCLASSIFIED') {
    throw unprocessable(UNAVAILABLE, `No active ${currency} ${SUPPLIER_REFUNDS_RECEIVABLE_ACCOUNT_NAME} unclassified asset account is available.`);
  }
  if (accounts.length > 1) throw unprocessable(UNAVAILABLE, `More than one active ${currency} ${SUPPLIER_REFUNDS_RECEIVABLE_ACCOUNT_NAME} account exists.`);
  return account;
}

export async function ensureRefundsPayableAccount(scope: TenantScope, currency: string): Promise<FinancialAccountRow> {
  const find = () => listActiveAccountsByName(scope, REFUNDS_PAYABLE_ACCOUNT_NAME, 'LIABILITY', currency);
  let accounts = await find();
  if (accounts.length === 0) {
    const created = await insertFinancialAccountIfAbsent(scope, {
      name: REFUNDS_PAYABLE_ACCOUNT_NAME, accountType: 'LIABILITY', accountRole: 'UNCLASSIFIED', currency,
    });
    if (created) {
      await insertAuditLogs(scope, [{
        entityType: 'financial_account', entityId: created.id, action: 'CREATE', beforeData: null,
        afterData: { name: created.name, accountType: created.accountType, accountRole: created.accountRole, currency: created.currency, reason: 'etsy_refunds_payable_backfill' },
      }]);
    }
    accounts = await find();
  }
  const [account] = accounts;
  if (!account) throw unprocessable(UNAVAILABLE, `No active ${currency} ${REFUNDS_PAYABLE_ACCOUNT_NAME} liability account is available.`);
  if (accounts.length > 1) throw unprocessable(UNAVAILABLE, `More than one active ${currency} ${REFUNDS_PAYABLE_ACCOUNT_NAME} account exists.`);
  return account;
}
