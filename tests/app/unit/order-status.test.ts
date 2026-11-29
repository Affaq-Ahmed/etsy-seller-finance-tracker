import { describe, expect, it } from 'vitest';
import {
  allowedNextStatuses, canTransition, isOrderEditable, ORDER_STATUSES, SETTABLE_ORDER_STATUSES, type OrderStatus,
} from '@/server/orders/status';
import { buildOrderProfit } from '@/server/orders/profit';

describe('order status transitions (owner-approved, Phase 2a)', () => {
  const expected: Record<string, string[]> = {
    NEW: ['SUPPLIER_ORDERED', 'CANCELLED'],
    SUPPLIER_ORDERED: ['SHIPPED', 'CANCELLED'],
    SHIPPED: ['IN_TRANSIT', 'CANCELLED'],
    IN_TRANSIT: ['DELIVERED', 'CANCELLED'],
  };

  it('allows exactly the approved next steps', () => {
    for (const [from, next] of Object.entries(expected)) expect([...allowedNextStatuses(from as OrderStatus)]).toEqual(next);
  });

  it('allows no transition from any other status', () => {
    for (const status of ORDER_STATUSES.filter((s) => !(s in expected))) expect(allowedNextStatuses(status), status).toEqual([]);
  });

  it('checks every ordered pair: only the approved ones are allowed', () => {
    for (const from of ORDER_STATUSES) {
      for (const to of ORDER_STATUSES) {
        expect(canTransition(from, to), `${from} -> ${to}`).toBe((expected[from] ?? []).includes(to));
      }
    }
  });

  it('can never be set to a payout or refund status, or back to NEW', () => {
    const settable: readonly string[] = SETTABLE_ORDER_STATUSES;
    for (const status of ['NEW', 'PAYOUT_ELIGIBLE', 'PAYOUT_SCHEDULED', 'PARTIALLY_PAID', 'PAID', 'REFUNDED', 'PARTIALLY_REFUNDED']) {
      expect(settable).not.toContain(status);
    }
  });

  it('keeps every schema status known, so nothing is silently unhandled', () => {
    expect(ORDER_STATUSES).toHaveLength(12);
  });

  it('allows editing until an order is cancelled', () => {
    expect(isOrderEditable('NEW')).toBe(true);
    expect(isOrderEditable('DELIVERED')).toBe(true);
    expect(isOrderEditable('CANCELLED')).toBe(false);
  });
});

describe('order profit (direct profit so far)', () => {
  it('is net payable minus confirmed costs, and labels what it leaves out', () => {
    expect(buildOrderProfit('100.0000', { confirmedCost: '25.2500', draftCost: '8.0000' }, undefined, undefined, 'SUPPLIER_ORDERED')).toEqual({
      netPayable: '100.00', revenue: '100.00', revenueExcluded: false, customerRefunds: '0.00', refundsExceedNetPayable: false, confirmedSupplierCosts: '25.25',
      directProfit: '74.75', draftSupplierCosts: '8.00', confirmedDirectExpenses: '0.00', draftDirectExpenses: '0.00', includesExpenses: true, includesCustomerRefunds: true, supplierRefunds: '0.00', includesSupplierRefunds: true, includesRefundAdjustments: false,
    });
  });

  it('treats a missing summary as no costs', () => {
    expect(buildOrderProfit('87.5000', undefined, undefined, undefined, 'NEW')).toMatchObject({ confirmedSupplierCosts: '0.00', directProfit: '87.50' });
  });

  it('never counts draft costs', () => {
    expect(buildOrderProfit('10.0000', { confirmedCost: '0', draftCost: '999.0000' }, undefined, undefined, 'NEW').directProfit).toBe('10.00');
  });

  it('is exact for fractional cents and shows losses', () => {
    expect(buildOrderProfit('0.3000', { confirmedCost: '0.2000', draftCost: '0' }, undefined, undefined, 'NEW').directProfit).toBe('0.10');
    expect(buildOrderProfit('10.0000', { confirmedCost: '14.7500', draftCost: '0' }, undefined, undefined, 'NEW').directProfit).toBe('-4.75');
    expect(buildOrderProfit('0.0000', { confirmedCost: '0.0050', draftCost: '0' }, undefined, undefined, 'NEW').directProfit).toBe('-0.0050');
  });

  describe('order expenses (ARCHITECTURE.md A38)', () => {
    const costs = { confirmedCost: '25.2500', draftCost: '8.0000' };

    it('subtracts confirmed expenses after supplier costs and shows draft expenses apart', () => {
      expect(buildOrderProfit('100.0000', costs, { confirmedExpenses: '4.2500', draftExpenses: '7.0000' }, undefined, 'SUPPLIER_ORDERED')).toEqual({
        netPayable: '100.00', revenue: '100.00', revenueExcluded: false, customerRefunds: '0.00', refundsExceedNetPayable: false, confirmedSupplierCosts: '25.25', draftSupplierCosts: '8.00',
        confirmedDirectExpenses: '4.25', draftDirectExpenses: '7.00', directProfit: '70.50', includesExpenses: true, includesCustomerRefunds: true, supplierRefunds: '0.00', includesSupplierRefunds: true, includesRefundAdjustments: false,
      });
    });

    it('never counts draft expenses, and treats a missing summary as none', () => {
      expect(buildOrderProfit('10.0000', undefined, { confirmedExpenses: '0', draftExpenses: '999.0000' }, undefined, 'NEW').directProfit).toBe('10.00');
      expect(buildOrderProfit('10.0000', undefined, undefined, undefined, 'NEW')).toMatchObject({ confirmedDirectExpenses: '0.00', draftDirectExpenses: '0.00' });
    });

    it('is exact with fractional cents: 0.10 + 0.20 on a 0.30 order is exactly 0', () => {
      expect(buildOrderProfit('0.3000', undefined, { confirmedExpenses: '0.3000', draftExpenses: '0' }, undefined, 'NEW').directProfit).toBe('0.00');
      expect(buildOrderProfit('0.3000', { confirmedCost: '0.1000', draftCost: '0' }, { confirmedExpenses: '0.2100', draftExpenses: '0' }, undefined, 'NEW').directProfit).toBe('-0.01');
      expect(buildOrderProfit('0.0000', undefined, { confirmedExpenses: '0.0050', draftExpenses: '0' }, undefined, 'NEW').directProfit).toBe('-0.0050');
    });

    it('still counts expenses on a cancelled order, whose revenue is zero, so it shows the loss', () => {
      expect(buildOrderProfit('100.0000', undefined, { confirmedExpenses: '4.2500', draftExpenses: '1.0000' }, undefined, 'CANCELLED')).toMatchObject({
        revenue: '0.00', revenueExcluded: true, confirmedDirectExpenses: '4.25', draftDirectExpenses: '1.00', directProfit: '-4.25',
      });
      expect(buildOrderProfit('100.0000', costs, { confirmedExpenses: '4.2500', draftExpenses: '0' }, undefined, 'CANCELLED').directProfit).toBe('-29.50');
    });
  });

  describe('customer refunds (ARCHITECTURE.md A40): contra-revenue, subtracted once', () => {
    const costs = { confirmedCost: '25.2500', draftCost: '8.0000' };
    const expenses = { confirmedExpenses: '4.2500', draftExpenses: '7.0000' };

    it('subtracts the unreversed refunds from revenue and says what the figure still leaves out', () => {
      expect(buildOrderProfit('100.0000', undefined, undefined, { unreversedRefunds: '30.0000', unreversedCount: 1 }, 'DELIVERED')).toEqual({
        netPayable: '100.00', revenue: '100.00', revenueExcluded: false, customerRefunds: '30.00', refundsExceedNetPayable: false,
        confirmedSupplierCosts: '0.00', draftSupplierCosts: '0.00', confirmedDirectExpenses: '0.00', draftDirectExpenses: '0.00',
        directProfit: '70.00', includesExpenses: true, includesCustomerRefunds: true, supplierRefunds: '0.00', includesSupplierRefunds: true, includesRefundAdjustments: false,
      });
    });

    it('combines with supplier costs and expenses without counting any of them twice', () => {
      expect(buildOrderProfit('100.0000', costs, expenses, { unreversedRefunds: '10.0000', unreversedCount: 1 }, 'SUPPLIER_ORDERED').directProfit).toBe('60.50');
    });

    it('treats a missing refund summary as no refunds', () => {
      expect(buildOrderProfit('100.0000', undefined, undefined, undefined, 'NEW')).toMatchObject({ customerRefunds: '0.00', refundsExceedNetPayable: false, directProfit: '100.00' });
    });

    it('shows a loss when refunds and costs exceed revenue, exactly', () => {
      expect(buildOrderProfit('10.0000', { confirmedCost: '4.0000', draftCost: '0' }, undefined, { unreversedRefunds: '8.0000', unreversedCount: 1 }, 'NEW').directProfit).toBe('-2.00');
      expect(buildOrderProfit('0.3000', undefined, undefined, { unreversedRefunds: '0.1000', unreversedCount: 1 }, 'NEW').directProfit).toBe('0.20');
      expect(buildOrderProfit('0.3000', { confirmedCost: '0.1000', draftCost: '0' }, { confirmedExpenses: '0.0900', draftExpenses: '0' }, { unreversedRefunds: '0.1000', unreversedCount: 1 }, 'NEW').directProfit).toBe('0.01');
    });

    it('flags refunds above the net payable without capping them, and an exactly equal total is not flagged', () => {
      expect(buildOrderProfit('100.0000', undefined, undefined, { unreversedRefunds: '100.0000', unreversedCount: 2 }, 'NEW')).toMatchObject({ refundsExceedNetPayable: false, directProfit: '0.00' });
      expect(buildOrderProfit('100.0000', undefined, undefined, { unreversedRefunds: '100.0100', unreversedCount: 2 }, 'NEW')).toMatchObject({ refundsExceedNetPayable: true, directProfit: '-0.01' });
    });

    it('never shows a refund as the stored net payable changing: the recorded net payable stays as entered', () => {
      expect(buildOrderProfit('100.0000', undefined, undefined, { unreversedRefunds: '30.0000', unreversedCount: 1 }, 'NEW')).toMatchObject({ netPayable: '100.00', revenue: '100.00' });
    });
  });

  describe('supplier refunds (ARCHITECTURE.md A41): added once, costs stay gross', () => {
    const costs = { confirmedCost: '25.2500', draftCost: '8.0000' };

    it('adds supplier refunds on an open order and keeps confirmed costs gross', () => {
      expect(buildOrderProfit('100.0000', costs, undefined, undefined, 'SUPPLIER_ORDERED', { supplierRefunds: '10.0000' })).toMatchObject({
        confirmedSupplierCosts: '25.25', supplierRefunds: '10.00', directProfit: '84.75', includesSupplierRefunds: true,
      });
    });

    it('reduces the loss on a cancelled order and is never netted against a customer refund', () => {
      const profit = buildOrderProfit(
        '100.0000', costs, undefined, { unreversedRefunds: '30.0000', unreversedCount: 1 }, 'CANCELLED', { supplierRefunds: '10.0000' },
      );
      expect(profit).toMatchObject({ revenue: '0.00', customerRefunds: '30.00', confirmedSupplierCosts: '25.25', supplierRefunds: '10.00', directProfit: '-45.25' });
      expect(profit.customerRefunds).not.toBe(profit.supplierRefunds);
    });

    it('a full supplier refund brings the cost back to zero', () => {
      expect(buildOrderProfit('100.0000', costs, undefined, undefined, 'DELIVERED', { supplierRefunds: '25.2500' }).directProfit).toBe('100.00');
    });

    it('treats a missing supplier-refund summary as none', () => {
      expect(buildOrderProfit('100.0000', costs, undefined, undefined, 'NEW')).toMatchObject({ supplierRefunds: '0.00', directProfit: '74.75' });
    });
  });

  describe('cancelled orders count no revenue (PRODUCT.md D9)', () => {
    it('shows the recorded net payable but counts zero of it', () => {
      expect(buildOrderProfit('100.0000', undefined, undefined, undefined, 'CANCELLED')).toEqual({
        netPayable: '100.00', revenue: '0.00', revenueExcluded: true, customerRefunds: '0.00', refundsExceedNetPayable: false, confirmedSupplierCosts: '0.00',
        directProfit: '0.00', draftSupplierCosts: '0.00', confirmedDirectExpenses: '0.00', draftDirectExpenses: '0.00', includesExpenses: true, includesCustomerRefunds: true, supplierRefunds: '0.00', includesSupplierRefunds: true, includesRefundAdjustments: false,
      });
    });

    it('keeps confirmed costs, so the order shows a loss, exactly', () => {
      expect(buildOrderProfit('100.0000', { confirmedCost: '25.2500', draftCost: '0' }, undefined, undefined, 'CANCELLED').directProfit).toBe('-25.25');
      expect(buildOrderProfit('0.3000', { confirmedCost: '0.2000', draftCost: '0' }, undefined, undefined, 'CANCELLED').directProfit).toBe('-0.20');
    });

    it('still never counts draft costs', () => {
      expect(buildOrderProfit('50.0000', { confirmedCost: '0', draftCost: '12.0000' }, undefined, undefined, 'CANCELLED')).toMatchObject({ directProfit: '0.00', draftSupplierCosts: '12.00' });
    });

    it('excludes revenue for CANCELLED only, never for any other status', () => {
      for (const status of ORDER_STATUSES) {
        const profit = buildOrderProfit('10.0000', { confirmedCost: '4.0000', draftCost: '0' }, undefined, undefined, status);
        expect(profit.revenueExcluded, status).toBe(status === 'CANCELLED');
        expect(profit.directProfit, status).toBe(status === 'CANCELLED' ? '-4.00' : '6.00');
      }
    });
  });
});
