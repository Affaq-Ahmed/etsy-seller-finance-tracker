// Customer refund vocabulary and the cumulative-refund check (PRD §3.8; ARCHITECTURE.md A39, A40).
// Pure and client-safe: the form and the server share it.
//
// A refund is the actual seller-side amount Etsy deducted after any fee credit. It is not the buyer's payment and it
// is not compared with the order's net payable as a cap: net payable only decides whether an acknowledgement is needed
// (owner decision D6 = D). FULL, PARTIAL and OTHER are descriptive labels; they never change an amount, a status or
// the ledger.

import type { Money } from './money';

export const REFUND_TYPES = ['FULL', 'PARTIAL', 'OTHER'] as const;
export type RefundType = (typeof REFUND_TYPES)[number];

export const REFUND_TYPE_LABELS: Readonly<Record<RefundType, string>> = {
  FULL: 'Full refund',
  PARTIAL: 'Partial refund',
  OTHER: 'Other (manual) refund',
};

export const REFUND_TYPE_OPTIONS: ReadonlyArray<{ readonly type: RefundType; readonly label: string }> =
  REFUND_TYPES.map((type) => ({ type, label: REFUND_TYPE_LABELS[type] }));

/** Longest reversal reason. */
export const REFUND_REVERSAL_REASON_MAX_LENGTH = 500;

/** 409 codes that an acknowledgement answers. The request field that carries each acknowledgement is named beside it. */
export const REFUND_EXCEEDS_NET_PAYABLE_CODE = 'REFUND_EXCEEDS_NET_PAYABLE';
export const POSSIBLE_DUPLICATE_REFUND_CODE = 'POSSIBLE_DUPLICATE_REFUND';
export const ACKNOWLEDGE_EXCEEDS_FIELD = 'acknowledgeExceedsNetPayable';
export const ACKNOWLEDGE_DUPLICATE_FIELD = 'acknowledgePossibleDuplicate';

/** A refund's state: derived from the ledger, never stored. NOT_POSTED is possible only for a row written outside the application. */
export type RefundEffectiveStatus = 'RECORDED' | 'REVERSED' | 'NOT_POSTED';

/**
 * True when the unreversed refunds of an order, including the one being recorded, are strictly above its net payable.
 * An equal total needs no acknowledgement. Exact scale-4 integers; nothing is rounded.
 */
export function exceedsNetPayable(unreversedRefunds: Money, newRefund: Money, netPayable: Money): boolean {
  return unreversedRefunds + newRefund > netPayable;
}
