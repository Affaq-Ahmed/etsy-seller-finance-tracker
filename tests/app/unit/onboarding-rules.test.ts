import { describe, expect, it } from 'vitest';
import { tenantForOwnedBusiness, TenantOwnershipError } from '@/server/auth/session';
import {
  DEFAULT_PAYOUT_ELIGIBILITY_DELAY_DAYS,
  DEFAULT_PAYOUT_WEEKDAY,
  onboardingInputSchema,
  PAYOUT_ELIGIBILITY_DELAY_DAYS_KEY,
  PAYOUT_WEEKDAY_KEY,
  STARTER_CHART,
} from '@/server/onboarding/service';
import { SHOP_NAME_MAX_LENGTH } from '@/lib/policy';
import { ETSY_REFUNDS_ACCOUNT_NAME, REFUNDS_PAYABLE_ACCOUNT_NAME, SUPPLIER_PAYABLE_ACCOUNT_NAME } from '@/server/ledger/accounts';

describe('onboarding input', () => {
  it('trims the shop name', () => {
    expect(onboardingInputSchema.parse({ shopName: '  Handmade Co  ' })).toEqual({ shopName: 'Handmade Co' });
  });

  it.each([
    [{ shopName: '' }],
    [{ shopName: '   ' }],
    [{ shopName: 'x'.repeat(SHOP_NAME_MAX_LENGTH + 1) }],
    [{}],
    [{ shopName: 42 }],
  ])('rejects %j', (input) => {
    expect(onboardingInputSchema.safeParse(input).success).toBe(false);
  });

  it('accepts the maximum length', () => {
    expect(onboardingInputSchema.safeParse({ shopName: 'x'.repeat(SHOP_NAME_MAX_LENGTH) }).success).toBe(true);
  });

  it.each(['accountId', 'account_id', 'tenantId', 'ownerUserId', 'userId', 'baseCurrency'])('is strict: rejects a "%s" key (T5)', (key) => {
    expect(onboardingInputSchema.safeParse({ shopName: 'Shop', [key]: 'forged' }).success).toBe(false);
  });
});

describe('starter chart (ARCHITECTURE.md §7.2, owner decisions)', () => {
  const assetRoles = ['ETSY_RECEIVABLE', 'ETSY_PAYOUT_CLEARING', 'PAYONEER', 'BANK', 'TRANSFER_CLEARING'];
  const expenseRoles = ['SUPPLIER_COST', 'DIRECT_EXPENSE', 'SHARED_EXPENSE'];

  it('contains exactly the documented roles and currencies', () => {
    const summary = STARTER_CHART.map((spec) => `${spec.accountRole}:${spec.currency}`).sort();
    expect(summary).toEqual([
      'BANK:PKR',
      'DIRECT_EXPENSE:BASE',
      'ETSY_PAYOUT_CLEARING:BASE',
      'ETSY_RECEIVABLE:BASE',
      'PAYONEER:BASE',
      'REFUND:BASE',
      'REVENUE:BASE',
      'SHARED_EXPENSE:BASE',
      'SUPPLIER_COST:BASE',
      'TRANSFER_CLEARING:PKR',
      'TRANSFER_CLEARING:USD',
      'UNCLASSIFIED:BASE',
    ]);
  });

  it('has exactly one REFUND account, the contra-revenue INCOME Etsy Refunds (D5 = A), and no PKR expense accounts', () => {
    expect(STARTER_CHART.filter((spec) => spec.accountRole === 'REFUND')).toEqual([{ name: 'Etsy Refunds', accountType: 'INCOME', accountRole: 'REFUND', currency: 'BASE' }]);
    expect(ETSY_REFUNDS_ACCOUNT_NAME).toBe('Etsy Refunds');
    expect(STARTER_CHART.some((spec) => spec.accountType === 'EXPENSE' && spec.currency !== 'BASE')).toBe(false);
  });

  it('has exactly one role-less account: the Supplier Payable liability (ARCHITECTURE.md A25)', () => {
    const unclassified = STARTER_CHART.filter((spec) => spec.accountRole === 'UNCLASSIFIED');
    expect(unclassified).toEqual([{ name: 'Supplier Payable', accountType: 'LIABILITY', accountRole: 'UNCLASSIFIED', currency: 'BASE' }]);
    expect(SUPPLIER_PAYABLE_ACCOUNT_NAME).toBe('Supplier Payable');
  });

  it('does not seed Etsy Refunds Payable: it is created lazily inside the first refund (A39)', () => {
    expect(REFUNDS_PAYABLE_ACCOUNT_NAME).toBe('Etsy Refunds Payable');
    expect(STARTER_CHART.some((spec) => spec.name === REFUNDS_PAYABLE_ACCOUNT_NAME)).toBe(false);
  });

  it('pairs every role with the account type the database check requires', () => {
    for (const spec of STARTER_CHART) {
      if (assetRoles.includes(spec.accountRole)) expect(spec.accountType).toBe('ASSET');
      else if (expenseRoles.includes(spec.accountRole)) expect(spec.accountType).toBe('EXPENSE');
      else if (spec.accountRole === 'REVENUE' || spec.accountRole === 'REFUND') expect(spec.accountType).toBe('INCOME');
      else expect(spec).toMatchObject({ accountRole: 'UNCLASSIFIED', accountType: 'LIABILITY' });
    }
  });

  it('has unique name/currency pairs (financial_accounts_name_currency_uq)', () => {
    const keys = STARTER_CHART.map((spec) => `${spec.name}|${spec.currency}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('documents the payout settings and defaults', () => {
    expect(PAYOUT_ELIGIBILITY_DELAY_DAYS_KEY).toBe('payout_eligibility_delay_days');
    expect(PAYOUT_WEEKDAY_KEY).toBe('payout_weekday');
    expect(DEFAULT_PAYOUT_ELIGIBILITY_DELAY_DAYS).toBe(14);
    expect(DEFAULT_PAYOUT_WEEKDAY).toBe('MONDAY');
  });
});

describe('tenant derivation for a newly created business', () => {
  const session = { userId: 'owner-1', sessionId: 'session-1' };

  it('brands a business owned by the session user', () => {
    expect(tenantForOwnedBusiness(session, { id: 'biz-1', ownerUserId: 'owner-1' })).toEqual({ ...session, accountId: 'biz-1' });
  });

  it('refuses a business owned by someone else', () => {
    expect(() => tenantForOwnedBusiness(session, { id: 'biz-2', ownerUserId: 'owner-2' })).toThrow(TenantOwnershipError);
  });
});
