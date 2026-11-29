import { describe, expect, it } from 'vitest';
import { parseMoneyInput } from '@/lib/money';
import {
  ACKNOWLEDGE_DUPLICATE_FIELD, ACKNOWLEDGE_EXCEEDS_FIELD, exceedsNetPayable, POSSIBLE_DUPLICATE_REFUND_CODE, REFUND_EXCEEDS_NET_PAYABLE_CODE,
  REFUND_REVERSAL_REASON_MAX_LENGTH, REFUND_TYPE_LABELS, REFUND_TYPE_OPTIONS, REFUND_TYPES,
} from '@/lib/refunds';
import type { RefundListRow } from '@/server/dal/refunds';
import { REFUND_SOURCE, refundInitialKey, refundReversalKey } from '@/server/ledger/posting';
import { createRefundSchema, effectiveRefundStatusOf, reverseRefundSchema, toRefundView } from '@/server/refunds/service';

const ID = '3f2b8c1e-5d4a-4b6c-9e7f-0a1b2c3d4e5f';
const OTHER_ID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';

const refund = { orderId: ID, refundType: 'PARTIAL', refundAmount: '25.50', refundDate: '2026-11-23' };
const money = (text: string) => {
  const parsed = parseMoneyInput(text);
  if (parsed === null) throw new Error(`bad money ${text}`);
  return parsed;
};

describe('createRefundSchema', () => {
  it('accepts a minimal refund and optional currency, notes and acknowledgements', () => {
    expect(createRefundSchema.safeParse(refund).success).toBe(true);
    const parsed = createRefundSchema.parse({
      ...refund, currency: 'USD', notes: '  Item damaged in transit  ', acknowledgeExceedsNetPayable: true, acknowledgePossibleDuplicate: false,
    });
    expect(parsed).toMatchObject({ currency: 'USD', notes: 'Item damaged in transit', acknowledgeExceedsNetPayable: true, acknowledgePossibleDuplicate: false });
  });

  it('turns blank notes into null and keeps the acknowledgements optional', () => {
    const parsed = createRefundSchema.parse({ ...refund, notes: '   ' });
    expect(parsed.notes).toBeNull();
    expect(parsed.acknowledgeExceedsNetPayable).toBeUndefined();
    expect(parsed.acknowledgePossibleDuplicate).toBeUndefined();
  });

  it.each(REFUND_TYPES)('accepts the label %s', (refundType) => {
    expect(createRefundSchema.safeParse({ ...refund, refundType }).success).toBe(true);
  });

  it.each([
    ['a JSON number amount', { ...refund, refundAmount: 25.5 }],
    ['three decimals', { ...refund, refundAmount: '1.005' }],
    ['a negative amount', { ...refund, refundAmount: '-1' }],
    ['an exponent', { ...refund, refundAmount: '1e2' }],
    ['a comma', { ...refund, refundAmount: '1,000.00' }],
    ['an empty amount', { ...refund, refundAmount: '' }],
    ['more than the maximum', { ...refund, refundAmount: '1000000000000.00' }],
    ['a missing amount', { ...refund, refundAmount: undefined }],
    ['an impossible date', { ...refund, refundDate: '2026-02-30' }],
    ['a date with a time', { ...refund, refundDate: '2026-11-23T00:00:00Z' }],
    ['a missing date', { ...refund, refundDate: undefined }],
    ['an unknown label', { ...refund, refundType: 'REFUNDED' }],
    ['a lowercase label', { ...refund, refundType: 'full' }],
    ['a missing label', { ...refund, refundType: undefined }],
    ['a non-uuid order', { ...refund, orderId: 'order-1' }],
    ['a missing order', { ...refund, orderId: undefined }],
    ['an email in the notes', { ...refund, notes: 'refund to jane@example.com' }],
    ['a phone number in the notes', { ...refund, notes: 'call +92 300 1234567' }],
    ['notes over 2000 characters', { ...refund, notes: 'x'.repeat(2001) }],
    ['a lowercase currency', { ...refund, currency: 'usd' }],
    ['a string acknowledgement', { ...refund, acknowledgeExceedsNetPayable: 'true' }],
    ['a numeric acknowledgement', { ...refund, acknowledgePossibleDuplicate: 1 }],
    ['an unknown key', { ...refund, status: 'REFUNDED' }],
    ['a forged accountId', { ...refund, accountId: ID }],
    ['a forged tenantId', { ...refund, tenantId: ID }],
    ['a forged ownerUserId', { ...refund, ownerUserId: ID }],
    ['a caller-chosen refund ID', { ...refund, id: OTHER_ID }],
  ])('rejects %s', (_label, body) => {
    expect(createRefundSchema.safeParse(body).success).toBe(false);
  });

  it('accepts amounts with at most two decimals, the exact maximum and zero (the service answers 422 REFUND_AMOUNT_REQUIRED)', () => {
    for (const refundAmount of ['0', '0.01', '5', '5.5', '999999999999.99']) {
      expect(createRefundSchema.safeParse({ ...refund, refundAmount }).success, refundAmount).toBe(true);
    }
  });
});

describe('reverseRefundSchema', () => {
  it('requires a reason, trims it and bounds it', () => {
    expect(reverseRefundSchema.parse({ reason: '  Buyer withdrew the claim  ' })).toEqual({ reason: 'Buyer withdrew the claim' });
    expect(reverseRefundSchema.safeParse({ reason: 'x'.repeat(REFUND_REVERSAL_REASON_MAX_LENGTH) }).success).toBe(true);
    expect(reverseRefundSchema.safeParse({ reason: 'x'.repeat(REFUND_REVERSAL_REASON_MAX_LENGTH + 1) }).success).toBe(false);
    for (const body of [{}, { reason: '' }, { reason: '   ' }, { reason: 5 }]) expect(reverseRefundSchema.safeParse(body).success).toBe(false);
  });

  it('screens the reason for personal data and refuses unknown or forged keys', () => {
    expect(reverseRefundSchema.safeParse({ reason: 'mail jane@example.com' }).success).toBe(false);
    expect(reverseRefundSchema.safeParse({ reason: 'call +92 300 1234567' }).success).toBe(false);
    expect(reverseRefundSchema.safeParse({ reason: 'ok', accountId: ID }).success).toBe(false);
    expect(reverseRefundSchema.safeParse({ reason: 'ok', extra: 1 }).success).toBe(false);
  });
});

describe('exceedsNetPayable (D6 = D: an acknowledgement, never a cap)', () => {
  const net = money('100.00');

  it('is false at or below the net payable, including exactly equal', () => {
    expect(exceedsNetPayable(money('0'), money('60.00'), net)).toBe(false);
    expect(exceedsNetPayable(money('40.00'), money('60.00'), net)).toBe(false);
    expect(exceedsNetPayable(money('0'), money('100.00'), net)).toBe(false);
  });

  it('is true one cent above, counting the refund being recorded and the earlier ones', () => {
    expect(exceedsNetPayable(money('40.00'), money('60.01'), net)).toBe(true);
    expect(exceedsNetPayable(money('0'), money('100.01'), net)).toBe(true);
    expect(exceedsNetPayable(money('100.00'), money('0.01'), net)).toBe(true);
  });

  it('treats a zero net payable like any other: any refund exceeds it', () => {
    expect(exceedsNetPayable(money('0'), money('0.01'), money('0'))).toBe(true);
    expect(exceedsNetPayable(money('0'), money('0'), money('0'))).toBe(false);
  });
});

describe('labels, codes and keys', () => {
  it('offers exactly the three descriptive labels', () => {
    expect(REFUND_TYPES).toEqual(['FULL', 'PARTIAL', 'OTHER']);
    expect(REFUND_TYPE_OPTIONS.map((option) => option.type)).toEqual([...REFUND_TYPES]);
    expect(Object.keys(REFUND_TYPE_LABELS).sort()).toEqual([...REFUND_TYPES].sort());
  });

  it('names the acknowledgement codes and request fields once, for the client and the server', () => {
    expect([REFUND_EXCEEDS_NET_PAYABLE_CODE, POSSIBLE_DUPLICATE_REFUND_CODE]).toEqual(['REFUND_EXCEEDS_NET_PAYABLE', 'POSSIBLE_DUPLICATE_REFUND']);
    expect([ACKNOWLEDGE_EXCEEDS_FIELD, ACKNOWLEDGE_DUPLICATE_FIELD]).toEqual(['acknowledgeExceedsNetPayable', 'acknowledgePossibleDuplicate']);
    // The schema accepts exactly those fields.
    expect(createRefundSchema.safeParse({ ...refund, [ACKNOWLEDGE_EXCEEDS_FIELD]: true, [ACKNOWLEDGE_DUPLICATE_FIELD]: true }).success).toBe(true);
  });

  it('event keys are deterministic and distinct per event', () => {
    expect(REFUND_SOURCE).toBe('refund');
    expect(refundInitialKey(ID)).toBe(`refund:${ID}:INITIAL`);
    expect(refundReversalKey(ID)).toBe(`refund:${ID}:REVERSAL`);
    expect(refundInitialKey(ID)).not.toBe(refundReversalKey(ID));
    expect(refundInitialKey(ID)).not.toBe(refundInitialKey(OTHER_ID));
  });

  it('shares the reversal reason limit with the schema', () => {
    expect(REFUND_REVERSAL_REASON_MAX_LENGTH).toBe(500);
  });
});

function refundRow(overrides: Partial<RefundListRow>): RefundListRow {
  return {
    id: ID, accountId: OTHER_ID, orderId: OTHER_ID, refundDate: new Date('2026-11-22T19:00:00Z'), refundAmount: '25.5000', currency: 'USD',
    refundType: 'PARTIAL', notes: null, createdAt: new Date('2026-11-26T00:00:00Z'), etsyOrderId: '1234567890', posted: true, reversed: false, postedAt: null, ...overrides,
  };
}

describe('refund view', () => {
  it('derives the three states from the ledger: RECORDED, REVERSED and NOT_POSTED', () => {
    expect(effectiveRefundStatusOf({ posted: true, reversed: false })).toBe('RECORDED');
    expect(effectiveRefundStatusOf({ posted: true, reversed: true })).toBe('REVERSED');
    expect(effectiveRefundStatusOf({ posted: false, reversed: false })).toBe('NOT_POSTED');
    // A row without a posting is never "reversed" into counting: it stays NOT_POSTED whatever the reversed flag says.
    expect(effectiveRefundStatusOf({ posted: false, reversed: true })).toBe('NOT_POSTED');
    expect(toRefundView(refundRow({ posted: false }), 'UTC').effectiveStatus).toBe('NOT_POSTED');
  });

  it('shows dates in the business timezone, not in UTC', () => {
    // 20:00 UTC on the 26th is already the 27th in Karachi (UTC+5) but still the 26th in New York.
    const postedAt = new Date('2026-11-26T20:00:00Z');
    const view = toRefundView(refundRow({ postedAt }), 'Asia/Karachi');
    expect(view.refundDate).toBe('2026-11-23');
    expect(view.recordedDate).toBe('2026-11-27');
    expect(view.recordedAt).toBe('2026-11-26T20:00:00.000Z');
    expect(toRefundView(refundRow({ postedAt }), 'America/New_York').recordedDate).toBe('2026-11-26');
    expect(toRefundView(refundRow({}), 'Asia/Karachi')).toMatchObject({ recordedAt: null, recordedDate: null });
  });

  it('never rounds the amount and carries the label and the order', () => {
    expect(toRefundView(refundRow({ refundAmount: '0.0050' }), 'UTC').refundAmount).toBe('0.0050');
    expect(toRefundView(refundRow({ refundAmount: '1234.5000' }), 'UTC').refundAmount).toBe('1234.50');
    expect(toRefundView(refundRow({ refundType: 'OTHER' }), 'UTC')).toMatchObject({ refundType: 'OTHER', etsyOrderId: '1234567890', orderId: OTHER_ID });
  });
});
