import { describe, expect, it } from 'vitest';
import { EXPENSE_REFERENCE_INPUT_PATTERN } from '@/lib/expenses';
import { parseMoneyInput } from '@/lib/money';
import { REFERENCE_PATTERN } from '@/lib/validation';
import {
  ACKNOWLEDGE_POSSIBLE_DUPLICATE_FIELD, exceedsPurchaseTotal, POSSIBLE_DUPLICATE_SUPPLIER_REFUND_CODE, purchaseRefundState,
  SUPPLIER_REFUND_REFERENCE_INPUT_PATTERN, SUPPLIER_REFUND_REVERSAL_REASON_MAX_LENGTH, supplierRefundEffectiveStatus,
} from '@/lib/supplier-refunds';
import type { SupplierRefundListRow } from '@/server/dal/supplier-refunds';
import { SUPPLIER_REFUND_SOURCE, supplierRefundInitialKey, supplierRefundReversalKey } from '@/server/ledger/posting';
import { createSupplierRefundSchema, reverseSupplierRefundSchema, toSupplierRefundView } from '@/server/supplier-refunds/service';

const ID = '3f2b8c1e-5d4a-4b6c-9e7f-0a1b2c3d4e5f';
const OTHER_ID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const refund = { purchaseId: ID, refundAmount: '25.50', refundDate: '2026-11-23' };
const money = (text: string) => {
  const parsed = parseMoneyInput(text);
  if (parsed === null) throw new Error(`bad money ${text}`);
  return parsed;
};

describe('createSupplierRefundSchema', () => {
  it('accepts a minimal refund and optional currency, reference, notes and acknowledgement', () => {
    expect(createSupplierRefundSchema.safeParse(refund).success).toBe(true);
    const parsed = createSupplierRefundSchema.parse({
      ...refund, currency: 'USD', externalReference: '  REF-1  ', notes: '  Parcel returned  ', acknowledgePossibleDuplicate: true,
    });
    expect(parsed).toMatchObject({ currency: 'USD', externalReference: 'REF-1', notes: 'Parcel returned', acknowledgePossibleDuplicate: true });
  });

  it('turns blank notes into null and keeps the reference and acknowledgement optional', () => {
    const parsed = createSupplierRefundSchema.parse({ ...refund, notes: '   ' });
    expect(parsed.notes).toBeNull();
    expect(parsed.externalReference).toBeUndefined();
    expect(parsed.acknowledgePossibleDuplicate).toBeUndefined();
  });

  it('accepts a null reference', () => {
    expect(createSupplierRefundSchema.parse({ ...refund, externalReference: null }).externalReference).toBeNull();
  });

  it.each([
    ['a JSON number amount', { ...refund, refundAmount: 25.5 }],
    ['three decimals', { ...refund, refundAmount: '1.005' }],
    ['a negative amount', { ...refund, refundAmount: '-1' }],
    ['an exponent', { ...refund, refundAmount: '1e2' }],
    ['an empty amount', { ...refund, refundAmount: '' }],
    ['an impossible date', { ...refund, refundDate: '2026-02-30' }],
    ['a date with a time', { ...refund, refundDate: '2026-11-23T00:00:00Z' }],
    ['a non-uuid purchase', { ...refund, purchaseId: 'purchase-1' }],
    ['an email in the notes', { ...refund, notes: 'refund to jane@example.com' }],
    ['a phone number in the notes', { ...refund, notes: 'call +92 300 1234567' }],
    ['a reference with a space', { ...refund, externalReference: 'REF 1' }],
    ['a string acknowledgement', { ...refund, acknowledgePossibleDuplicate: 'true' }],
    ['an unknown key', { ...refund, status: 'REFUNDED' }],
    ['a forged accountId', { ...refund, accountId: ID }],
    ['a forged tenantId', { ...refund, tenantId: ID }],
    ['a forged ownerUserId', { ...refund, ownerUserId: ID }],
    ['a caller-chosen refund ID', { ...refund, id: OTHER_ID }],
  ])('rejects %s', (_label, body) => {
    expect(createSupplierRefundSchema.safeParse(body).success).toBe(false);
  });

  it('accepts amounts with at most two decimals and zero (the service answers 422 SUPPLIER_REFUND_AMOUNT_REQUIRED)', () => {
    for (const refundAmount of ['0', '0.01', '5', '5.5']) {
      expect(createSupplierRefundSchema.safeParse({ ...refund, refundAmount }).success, refundAmount).toBe(true);
    }
  });
});

describe('reverseSupplierRefundSchema', () => {
  it('trims a reason and accepts the length boundaries', () => {
    expect(reverseSupplierRefundSchema.parse({ reason: '  supplier returned the item  ' }).reason).toBe('supplier returned the item');
    expect(reverseSupplierRefundSchema.safeParse({ reason: 'x' }).success).toBe(true);
    expect(reverseSupplierRefundSchema.safeParse({ reason: 'x'.repeat(SUPPLIER_REFUND_REVERSAL_REASON_MAX_LENGTH) }).success).toBe(true);
  });

  it.each([
    ['empty', ''],
    ['whitespace', '   '],
    ['501 characters', 'x'.repeat(SUPPLIER_REFUND_REVERSAL_REASON_MAX_LENGTH + 1)],
    ['an email', 'sent to jane@example.com'],
    ['a phone number', 'call +92 300 1234567'],
    ['a forged accountId', { reason: 'ok', accountId: ID }],
  ])('rejects %s', (_label, reason) => {
    const body = typeof reason === 'string' ? { reason } : reason;
    expect(reverseSupplierRefundSchema.safeParse(body).success).toBe(false);
  });
});

describe('supplier refund rules', () => {
  it('caps at the purchase total and allows an equal total', () => {
    const total = money('25.25');
    expect(exceedsPurchaseTotal(money('0'), total, total)).toBe(false);
    expect(exceedsPurchaseTotal(money('10'), money('15.25'), total)).toBe(false);
    expect(exceedsPurchaseTotal(money('10'), money('15.26'), total)).toBe(true);
    expect(exceedsPurchaseTotal(total, money('0.01'), total)).toBe(true);
  });

  it('derives REFUNDED only when the refunded amount equals the total', () => {
    const total = money('25.25');
    expect(purchaseRefundState(total, money('0'))).toBe('CONFIRMED');
    expect(purchaseRefundState(total, money('10'))).toBe('PARTIALLY_REFUNDED');
    expect(purchaseRefundState(total, total)).toBe('REFUNDED');
    expect(purchaseRefundState(total, money('25.26'))).toBe('PARTIALLY_REFUNDED');
  });

  it('uses the expense reference pattern, and that pattern compiles under the browser v flag and matches the server rule', () => {
    expect(SUPPLIER_REFUND_REFERENCE_INPUT_PATTERN).toBe(EXPENSE_REFERENCE_INPUT_PATTERN);
    const browser = new RegExp(SUPPLIER_REFUND_REFERENCE_INPUT_PATTERN, 'v');
    expect(browser.test('REF-1')).toBe(true);
    expect(browser.test('a/b#c.d:e_f')).toBe(true);
    expect(REFERENCE_PATTERN.test('REF-1')).toBe(true);
    expect(REFERENCE_PATTERN.test('has space')).toBe(false);
    expect(POSSIBLE_DUPLICATE_SUPPLIER_REFUND_CODE).toBe('POSSIBLE_DUPLICATE_SUPPLIER_REFUND');
    expect(ACKNOWLEDGE_POSSIBLE_DUPLICATE_FIELD).toBe('acknowledgePossibleDuplicate');
  });

  it('builds event keys from the supplier refund id', () => {
    expect(supplierRefundInitialKey(ID)).toBe(`${SUPPLIER_REFUND_SOURCE}:${ID}:INITIAL`);
    expect(supplierRefundReversalKey(ID)).toBe(`${SUPPLIER_REFUND_SOURCE}:${ID}:REVERSAL`);
  });

  it('shows the refund date in the business timezone and derives the state', () => {
    const row = {
      id: ID, accountId: ID, supplierPurchaseId: OTHER_ID, refundDate: new Date('2026-11-22T19:00:00Z'), refundAmount: '10.0000',
      currency: 'USD', externalReference: 'R-1', notes: 'kept on the row', createdAt: new Date('2026-11-23T00:00:00Z'),
      supplierName: 'Supplier', posted: true, reversed: false, postedAt: new Date('2026-11-23T01:00:00Z'),
    } satisfies SupplierRefundListRow;
    const view = toSupplierRefundView(row, { orderId: ID, etsyOrderId: '100' }, 'Asia/Karachi');
    expect(view).toMatchObject({ refundDate: '2026-11-23', effectiveStatus: 'RECORDED', recordedDate: '2026-11-23', orderId: ID, etsyOrderId: '100' });
    expect(supplierRefundEffectiveStatus(false, false)).toBe('NOT_POSTED');
    expect(supplierRefundEffectiveStatus(true, true)).toBe('REVERSED');
    expect(toSupplierRefundView({ ...row, posted: true, reversed: true }, null, 'UTC').orderId).toBeNull();
  });
});
