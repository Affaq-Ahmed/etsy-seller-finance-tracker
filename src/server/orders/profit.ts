import 'server-only';
import { formatMoney, parseDbMoney } from '@/lib/money';
import type { OrderCostSummary, OrderExpenseSummary, OrderRefundSummary, OrderSupplierRefundSummary } from '@/server/dal/order-profit';
import type { OrderStatus } from './status';

/**
 * "Direct profit so far" (owner decisions, Phase 2a, Phase 2b Slices 1 and 2):
 *
 *   Etsy net payable (zero when the order is cancelled)
 *     - unreversed customer refunds            (contra-revenue, D5 = A, ARCHITECTURE.md A39, A40)
 *     - confirmed, unreversed supplier costs on the order's items
 *     + unreversed supplier refunds            (they reduce that cost; A41, A42)
 *     - confirmed, unreversed DIRECT expenses on the order
 *
 * A CANCELLED order counts **zero** Etsy revenue (owner decision D9): Etsy will
 * not pay for it. Supplier costs that were already confirmed stay recorded and
 * keep counting, and so do DIRECT expenses (PRODUCT.md §6.3, ARCHITECTURE.md
 * A38), so a cancelled order with costs or expenses shows a loss. A supplier
 * refund on that order reduces the loss. Nothing is reversed automatically when
 * an order is cancelled. A cancelled order has no unreversed customer refunds:
 * customer refunds and cancellation are mutually exclusive (A40). Supplier
 * refunds are a separate event and are never netted against customer refunds.
 *
 * Confirmed supplier costs stay gross. Supplier refunds are added once from
 * their own query. Draft, cancelled, voided and reversed records are excluded.
 * SHARED expenses are never part of an order's profit. The `includes...` flags
 * say what the figure does not contain yet, so no client can present it as
 * final profit: refund adjustments arrive in a later slice.
 * The name stays `directProfit` across slices; only the flags change.
 * All arithmetic is exact (scale-4 integers); nothing is rounded.
 */
export interface OrderProfitView {
  /** The recorded Etsy net payable. Shown for every order, including cancelled ones. */
  readonly netPayable: string;
  /** What counts toward profit: the net payable, or 0 when the order is cancelled. */
  readonly revenue: string;
  readonly revenueExcluded: boolean;
  /** Posted, unreversed customer refunds. Subtracted once (contra-revenue). */
  readonly customerRefunds: string;
  /** True when the unreversed refunds are above the recorded net payable (informational; there is no cap). */
  readonly refundsExceedNetPayable: boolean;
  readonly confirmedSupplierCosts: string;
  /** Posted, unreversed supplier refunds on this order's single-order purchases. Added once. */
  readonly supplierRefunds: string;
  /** Draft purchase lines for this order. Shown for information; never counted. */
  readonly draftSupplierCosts: string;
  readonly confirmedDirectExpenses: string;
  /** Draft DIRECT expenses for this order. Shown for information; never counted. */
  readonly draftDirectExpenses: string;
  readonly directProfit: string;
  readonly includesExpenses: true;
  readonly includesCustomerRefunds: true;
  readonly includesSupplierRefunds: true;
  readonly includesRefundAdjustments: false;
}

const NO_COSTS: OrderCostSummary = { confirmedCost: '0', draftCost: '0' };
const NO_EXPENSES: OrderExpenseSummary = { confirmedExpenses: '0', draftExpenses: '0' };
const NO_REFUNDS: OrderRefundSummary = { unreversedRefunds: '0', unreversedCount: 0 };
const NO_SUPPLIER_REFUNDS: OrderSupplierRefundSummary = { supplierRefunds: '0' };

export function buildOrderProfit(
  netPayableAmount: string, summary: OrderCostSummary | undefined, expenseSummary: OrderExpenseSummary | undefined,
  refundSummary: OrderRefundSummary | undefined, status: OrderStatus,
  supplierRefundSummary?: OrderSupplierRefundSummary,
): OrderProfitView {
  const costs = summary ?? NO_COSTS;
  const expenses = expenseSummary ?? NO_EXPENSES;
  const refunds = refundSummary ?? NO_REFUNDS;
  const supplierRefunds = parseDbMoney((supplierRefundSummary ?? NO_SUPPLIER_REFUNDS).supplierRefunds);
  const net = parseDbMoney(netPayableAmount);
  const confirmedCosts = parseDbMoney(costs.confirmedCost);
  const confirmedExpenses = parseDbMoney(expenses.confirmedExpenses);
  const customerRefunds = parseDbMoney(refunds.unreversedRefunds);
  const revenueExcluded = status === 'CANCELLED';
  const revenue = revenueExcluded ? BigInt(0) : net;
  return {
    netPayable: formatMoney(net),
    revenue: formatMoney(revenue),
    revenueExcluded,
    customerRefunds: formatMoney(customerRefunds),
    refundsExceedNetPayable: customerRefunds > net,
    confirmedSupplierCosts: formatMoney(confirmedCosts),
    supplierRefunds: formatMoney(supplierRefunds),
    draftSupplierCosts: formatMoney(parseDbMoney(costs.draftCost)),
    confirmedDirectExpenses: formatMoney(confirmedExpenses),
    draftDirectExpenses: formatMoney(parseDbMoney(expenses.draftExpenses)),
    directProfit: formatMoney(revenue - customerRefunds - confirmedCosts + supplierRefunds - confirmedExpenses),
    includesExpenses: true,
    includesCustomerRefunds: true,
    includesSupplierRefunds: true,
    includesRefundAdjustments: false,
  };
}
