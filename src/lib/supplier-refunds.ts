// Supplier refund vocabulary and the purchase-total cap (PRODUCT.md D13; ARCHITECTURE.md A41, A42).
// Pure and client-safe: the form and the server share it.
//
// A supplier refund reduces the confirmed supplier cost of one single-order purchase. It posts immediately (there is
// no draft). Cumulative unreversed refunds may not exceed the purchase total. PARTIALLY_REFUNDED and REFUNDED are
// derived labels; the application never writes those purchase statuses.

import { EXPENSE_REFERENCE_INPUT_PATTERN, EXPENSE_REFERENCE_MAX_LENGTH } from './expenses';
import type { Money } from './money';

/** Longest supplier refund reference accepted by the form and by REFERENCE_PATTERN (the column allows 180). */
export const SUPPLIER_REFUND_REFERENCE_MAX_LENGTH = EXPENSE_REFERENCE_MAX_LENGTH;

/**
 * The HTML `pattern` for the reference input. The same value as the expense reference pattern (browsers compile it
 * with the `v` flag). Not a rename of that constant.
 */
export const SUPPLIER_REFUND_REFERENCE_INPUT_PATTERN = EXPENSE_REFERENCE_INPUT_PATTERN;

/** Longest reversal reason. */
export const SUPPLIER_REFUND_REVERSAL_REASON_MAX_LENGTH = 500;

/** 409 when a posted, unreversed refund on the same purchase already has this amount and date. */
export const POSSIBLE_DUPLICATE_SUPPLIER_REFUND_CODE = 'POSSIBLE_DUPLICATE_SUPPLIER_REFUND';
export const ACKNOWLEDGE_POSSIBLE_DUPLICATE_FIELD = 'acknowledgePossibleDuplicate';

/** A supplier refund's state: derived from the ledger, never stored. NOT_POSTED exists only for a row written outside the application. */
export type SupplierRefundEffectiveStatus = 'RECORDED' | 'REVERSED' | 'NOT_POSTED';

/** What a confirmed purchase shows once its unreversed supplier refunds are known. Stored status is ignored. */
export type DerivedPurchaseRefundStatus = 'CONFIRMED' | 'PARTIALLY_REFUNDED' | 'REFUNDED';

export function supplierRefundEffectiveStatus(posted: boolean, reversed: boolean): SupplierRefundEffectiveStatus {
  if (!posted) return 'NOT_POSTED';
  return reversed ? 'REVERSED' : 'RECORDED';
}

/**
 * True when the unreversed supplier refunds of a purchase, including the one being recorded, are strictly above its
 * total. An equal total is allowed. Exact scale-4 integers; nothing is rounded.
 */
export function exceedsPurchaseTotal(unreversedBefore: Money, newRefund: Money, purchaseTotal: Money): boolean {
  return unreversedBefore + newRefund > purchaseTotal;
}

/**
 * CONFIRMED when nothing is refunded, REFUNDED when the unreversed refunds equal the total, otherwise
 * PARTIALLY_REFUNDED. Equality is exact: a total that is exceeded (raw SQL only; the application caps it) stays
 * PARTIALLY_REFUNDED.
 */
export function purchaseRefundState(total: Money, refunded: Money): DerivedPurchaseRefundStatus {
  if (refunded <= BigInt(0)) return 'CONFIRMED';
  if (refunded === total) return 'REFUNDED';
  return 'PARTIALLY_REFUNDED';
}
