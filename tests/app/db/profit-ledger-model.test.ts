import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type postgres from 'postgres';
import { formatMoney, multiplyByQuantity, parseDbMoney, parseMoneyInput, sumMoney, type Money } from '@/lib/money';
import type { AppContainer } from '@/server/container';
import { changeOrderStatus, getOrderDetail } from '@/server/orders/service';
import { confirmExpense, createExpense, reverseExpense, voidExpense } from '@/server/expenses/service';
import { POSSIBLE_DUPLICATE_REFUND_CODE, REFUND_EXCEEDS_NET_PAYABLE_CODE } from '@/lib/refunds';
import { POSSIBLE_DUPLICATE_SUPPLIER_REFUND_CODE } from '@/lib/supplier-refunds';
import { createRefund, reverseRefund } from '@/server/refunds/service';
import { createSupplierRefund, reverseSupplierRefund } from '@/server/supplier-refunds/service';
import { cancelDraftPurchase, confirmPurchase, createPurchase, reversePurchase } from '@/server/purchases/service';
import { hasTestDatabase } from '../support/database';
import { createTestApp, registerAndOnboard, type OnboardedUser } from '../support/app';
import { makeOrder, makeSupplier, openRaw, PURCHASE_DATE } from '../support/phase2';

// Model-based check: random sequences of purchase, expense and customer refund operations (and a
// possible cancellation of the order, PRODUCT.md D9, ARCHITECTURE.md A38 and A40) are
// replayed against an independent bigint model. After EVERY step the order's profit
// view must equal the model, and at the end the ledger itself (journal
// balances) must agree with the same model, so the profit view and the books
// cannot drift apart unnoticed.

type State = 'DRAFT' | 'CONFIRMED' | 'CANCELLED';
interface ModelExpense { id: string; scope: 'DIRECT' | 'SHARED'; state: 'DRAFT' | 'CONFIRMED' | 'VOIDED'; reversed: boolean; amount: Money }
interface ModelRefund { id: string; amount: Money; date: string; reversed: boolean }
interface ModelSupplierRefund { id: string; purchaseId: string; amount: Money; date: string; reversed: boolean }
interface ModelPurchase { id: string; state: State; reversed: boolean; lines: Array<{ itemId: string; quantity: number; unit: Money }> }

/** Small deterministic PRNG so a failing sequence can be replayed from its seed. */
function mulberry32(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 100 before customer refunds, 160 after them, 220 with supplier refunds. Raised to 300 once forced step-40/75 operations stopped counting toward the random-path minimums. */
const STEPS = 300;
const CANCEL_FROM_STEP = 50;
/** At this step an order that is still open is brought to CANCELLED (reversing its refunds first), so every seed reaches the post-cancel rejections. */
const CHECKPOINT_STEP = 75;
const REFUND_DATES = ['2026-11-22', '2026-11-24'] as const;
/** Per seed: how often each kind of operation must really have happened (not merely been picked). */
const MINIMUM_OPERATIONS: Readonly<Record<string, number>> = {
  create: 3, confirm: 2, cancel: 1, reverse: 1,
  'create-expense': 5, 'confirm-expense': 2, 'void-expense': 1, 'reverse-expense': 1,
  'create-refund': 3, 'reverse-refund': 1, 'rejected-cancel': 1, 'rejected-refund': 1,
  'create-supplier-refund': 2, 'reverse-supplier-refund': 1, 'rejected-reverse': 1, 'rejected-supplier-refund': 1,
};
const MINIMUM_PURCHASE_OPERATIONS = 24;

const total = (purchase: ModelPurchase): Money => sumMoney(purchase.lines.map((line) => multiplyByQuantity(line.unit, line.quantity)));
const money = (cents: number): Money => {
  const parsed = parseMoneyInput(`${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`);
  if (parsed === null) throw new Error('bad cents');
  return parsed;
};

describe.skipIf(!hasTestDatabase)('profit and ledger agree under random operation sequences', () => {
  let app: AppContainer;
  let raw: postgres.Sql;
  let user: OnboardedUser;
  let supplierId: string;

  beforeAll(async () => {
    app = createTestApp();
    raw = openRaw();
    user = await registerAndOnboard(app, 'Model Shop', 'model');
    supplierId = (await makeSupplier(app, user)).id;
  });
  afterAll(async () => {
    await raw?.end();
    await app?.close();
  });

  const confirmedExpenses = (expenses: ModelExpense[], scope: ModelExpense['scope']) =>
    sumMoney(expenses.filter((e) => e.scope === scope && e.state === 'CONFIRMED' && !e.reversed).map((e) => e.amount));

  const refundTotal = (refunds: ModelRefund[]) => sumMoney(refunds.filter((r) => !r.reversed).map((r) => r.amount));
  const supplierRefundTotal = (refunds: ModelSupplierRefund[]) => sumMoney(refunds.filter((r) => !r.reversed).map((r) => r.amount));
  const purchaseRefunded = (refunds: ModelSupplierRefund[], purchaseId: string) =>
    sumMoney(refunds.filter((r) => r.purchaseId === purchaseId && !r.reversed).map((r) => r.amount));

  // A cancelled order counts zero revenue; confirmed, unreversed costs and DIRECT expenses always count, customer
  // refunds are subtracted once, and supplier refunds are added once. SHARED expenses never enter an order's profit.
  const expectedProfit = (net: Money, purchases: ModelPurchase[], expenses: ModelExpense[], refunds: ModelRefund[], supplierRefunds: ModelSupplierRefund[], orderCancelled: boolean) => {
    const confirmed = sumMoney(purchases.filter((p) => p.state === 'CONFIRMED' && !p.reversed).map(total));
    const drafts = sumMoney(purchases.filter((p) => p.state === 'DRAFT').map(total));
    const directConfirmed = confirmedExpenses(expenses, 'DIRECT');
    const directDrafts = sumMoney(expenses.filter((e) => e.scope === 'DIRECT' && e.state === 'DRAFT').map((e) => e.amount));
    const revenue = orderCancelled ? BigInt(0) : net;
    const customerRefunds = refundTotal(refunds);
    const supplierRefunded = supplierRefundTotal(supplierRefunds);
    return {
      netPayable: formatMoney(net), revenue: formatMoney(revenue), revenueExcluded: orderCancelled,
      customerRefunds: formatMoney(customerRefunds), refundsExceedNetPayable: customerRefunds > net,
      confirmedSupplierCosts: formatMoney(confirmed), supplierRefunds: formatMoney(supplierRefunded), draftSupplierCosts: formatMoney(drafts),
      confirmedDirectExpenses: formatMoney(directConfirmed), draftDirectExpenses: formatMoney(directDrafts),
      directProfit: formatMoney(revenue - customerRefunds - confirmed + supplierRefunded - directConfirmed),
      includesExpenses: true, includesCustomerRefunds: true, includesSupplierRefunds: true, includesRefundAdjustments: false,
    };
  };

  const coverage = {
    cancelledSequences: 0, rejectedCreates: 0, rejectedConfirmations: 0, expensesAfterCancellation: 0, reversedExpenses: 0, sharedConfirmed: 0,
    acknowledgedExcess: 0, acknowledgedDuplicates: 0, supplierRefundsAfterCancellation: 0, capRefusals: 0,
  };

  it.each([[1], [7], [2026], [31337], [4242], [99]])('seed %i', async (seed) => {
    const random = mulberry32(seed);
    const pick = <T,>(values: readonly T[]): T => values[Math.floor(random() * values.length)] as T;
    const netCents = 1_000 + Math.floor(random() * 90_000);
    const net = money(netCents);
    const order = await makeOrder(app, user, {
      netPayableAmount: formatMoney(net),
      items: [{ productName: 'A', quantity: 5 }, { productName: 'B', quantity: 5 }, { productName: 'C', quantity: 5 }],
    });
    const purchases: ModelPurchase[] = [];
    const expenses: ModelExpense[] = [];
    const refunds: ModelRefund[] = [];
    const supplierRefunds: ModelSupplierRefund[] = [];
    let orderCancelled = false;
    let applied = 0;

    // Operations that actually happened in this sequence (a step with no candidate is skipped and not counted).
    const done: Record<string, number> = {};
    const count = (kind: string) => { done[kind] = (done[kind] ?? 0) + 1; };

    const verify = async (step: number, operation: string) => {
      const { profit, order: current } = await getOrderDetail(app.db, user.tenant, order.order.id);
      expect(current.status === 'CANCELLED', `seed ${seed}, step ${step}: order status`).toBe(orderCancelled);
      expect(profit, `seed ${seed}, step ${step}, after ${operation}`).toEqual(expectedProfit(net, purchases, expenses, refunds, supplierRefunds, orderCancelled));
    };

    /** Records a refund the way the model predicts: an unacknowledged duplicate or excess is refused first (duplicate review first), then acknowledged. */
    const recordRefund = async (step: number, amount: Money, date: string) => {
      const unreversed = refunds.filter((r) => !r.reversed);
      const duplicate = unreversed.some((r) => r.amount === amount && r.date === date);
      const exceeds = refundTotal(refunds) + amount > net;
      const request = { orderId: order.order.id, refundType: pick(['FULL', 'PARTIAL', 'OTHER'] as const), refundAmount: formatMoney(amount), refundDate: date };
      if (duplicate || exceeds) {
        await expect(createRefund(app.db, user.tenant, request), `seed ${seed}, step ${step}: unacknowledged refund`).rejects.toMatchObject({
          code: duplicate ? POSSIBLE_DUPLICATE_REFUND_CODE : REFUND_EXCEEDS_NET_PAYABLE_CODE,
          fields: [...(duplicate ? ['acknowledgePossibleDuplicate'] : []), ...(exceeds ? ['acknowledgeExceedsNetPayable'] : [])],
        });
        count('rejected-refund-acknowledgement');
        if (duplicate) coverage.acknowledgedDuplicates++;
        if (exceeds) coverage.acknowledgedExcess++;
      }
      const created = await createRefund(app.db, user.tenant, {
        ...request, ...(duplicate ? { acknowledgePossibleDuplicate: true } : {}), ...(exceeds ? { acknowledgeExceedsNetPayable: true } : {}),
      });
      expect(created.exceedsNetPayable, `seed ${seed}, step ${step}: exceeds flag`).toBe(exceeds);
      refunds.push({ id: created.detail.refund.id, amount, date, reversed: false });
      count('create-refund');
    };
    const cancelOrderNow = async () => {
      await changeOrderStatus(app.db, user.tenant, order.order.id, { status: 'CANCELLED' });
      orderCancelled = true;
      count('cancel-order');
      coverage.cancelledSequences++;
    };
    const expectCancelRefused = async (step: number) => {
      await expect(changeOrderStatus(app.db, user.tenant, order.order.id, { status: 'CANCELLED' }), `seed ${seed}, step ${step}: cancel with refunds`)
        .rejects.toMatchObject({ code: 'ORDER_HAS_REFUNDS' });
      count('rejected-cancel');
    };
    const reverseRefundNow = async (target: ModelRefund, step: number) => {
      await reverseRefund(app.db, user.tenant, target.id, { reason: `model step ${step}` });
      target.reversed = true;
      count('reverse-refund');
    };
    const refundableOf = (purchase: ModelPurchase) => total(purchase) - purchaseRefunded(supplierRefunds, purchase.id);
    const ensureConfirmedPurchase = async () => {
      let target = purchases.find((purchase) => purchase.state === 'CONFIRMED' && !purchase.reversed && refundableOf(purchase) >= money(300));
      if (target) return target;
      const [item] = order.items;
      if (!item) throw new Error('order has no items');
      const lines = [{ itemId: item.id, quantity: 1, unit: money(1000) }];
      const created = await createPurchase(app.db, user.tenant, {
        supplierId, purchaseDate: PURCHASE_DATE,
        lines: lines.map((line) => ({ orderItemId: line.itemId, quantity: line.quantity, unitCost: formatMoney(line.unit) })),
      });
      await confirmPurchase(app.db, user.tenant, created.purchase.id);
      target = { id: created.purchase.id, state: 'CONFIRMED', reversed: false, lines };
      purchases.push(target);
      // Helper purchases are not random operations, so they do not count toward the per-seed purchase minimums.
      count('forced-create');
      count('forced-confirm');
      return target;
    };
    /**
     * Records a supplier refund, or counts a cap refusal when the amount would pass the purchase total.
     * `forced` marks the deterministic steps 40 and 75, which must not satisfy the random-path minimums.
     */
    const recordSupplierRefund = async (step: number, purchase: ModelPurchase, amount: Money, date: string, forced = false) => {
      const tally = (kind: string) => count(forced ? `forced-${kind}` : kind);
      const refunded = purchaseRefunded(supplierRefunds, purchase.id);
      const request = { purchaseId: purchase.id, refundAmount: formatMoney(amount), refundDate: date };
      if (refunded + amount > total(purchase)) {
        await expect(createSupplierRefund(app.db, user.tenant, request), `seed ${seed}, step ${step}: over the purchase total`).rejects.toMatchObject({ code: 'SUPPLIER_REFUNDS_EXCEED_PURCHASE' });
        tally('rejected-supplier-refund');
        coverage.capRefusals++;
        return;
      }
      const duplicate = supplierRefunds.some((refund) => refund.purchaseId === purchase.id && !refund.reversed && refund.amount === amount && refund.date === date);
      if (duplicate) {
        await expect(createSupplierRefund(app.db, user.tenant, request), `seed ${seed}, step ${step}: duplicate supplier refund`).rejects.toMatchObject({ code: POSSIBLE_DUPLICATE_SUPPLIER_REFUND_CODE });
      }
      const created = await createSupplierRefund(app.db, user.tenant, { ...request, ...(duplicate ? { acknowledgePossibleDuplicate: true } : {}) });
      supplierRefunds.push({ id: created.detail.supplierRefund.id, purchaseId: purchase.id, amount, date, reversed: false });
      tally('create-supplier-refund');
      if (orderCancelled) coverage.supplierRefundsAfterCancellation++;
    };

    for (let step = 0; step < STEPS; step++) {
      if (step === 40) {
        // Deterministic, before any cancellation: a confirmed purchase, two refunds, a cap refusal and a refused reversal.
        const purchase = await ensureConfirmedPurchase();
        await recordSupplierRefund(step, purchase, money(100), '2026-11-22', true);
        await recordSupplierRefund(step, purchase, money(200), '2026-11-24', true);
        await recordSupplierRefund(step, purchase, total(purchase), '2026-11-25', true);
        await expect(reversePurchase(app.db, user.tenant, purchase.id, { reason: `model step ${step}` }), `seed ${seed}, step ${step}: reverse with refunds`).rejects.toMatchObject({ code: 'PURCHASE_HAS_SUPPLIER_REFUNDS' });
        count('forced-rejected-reverse');
        const first = supplierRefunds.find((refund) => refund.purchaseId === purchase.id && !refund.reversed);
        if (first) {
          await reverseSupplierRefund(app.db, user.tenant, first.id, { reason: `model step ${step}` });
          first.reversed = true;
          count('forced-reverse-supplier-refund');
        }
        await verify(step, 'supplier refund checkpoint');
        continue;
      }
      if (step === CANCEL_FROM_STEP) {
        // Deterministic: the open order has an unreversed refund, so its cancellation is refused (mutual exclusion, A40).
        if (refunds.every((r) => r.reversed)) await recordRefund(step, money(1 + Math.floor(random() * Math.floor(netCents / 10))), pick(REFUND_DATES));
        await expectCancelRefused(step);
        await verify(step, 'refused cancellation');
        continue;
      }
      if (step === CHECKPOINT_STEP) {
        // Deterministic: every refund is reversed, then the order is cancelled (it must succeed), then a refund on the
        // cancelled order is refused, so every seed reaches the post-cancel rejections.
        if (!orderCancelled) {
          await ensureConfirmedPurchase();
          for (const refund of refunds.filter((r) => !r.reversed)) await reverseRefundNow(refund, step);
          await cancelOrderNow();
        }
        await expect(createRefund(app.db, user.tenant, { orderId: order.order.id, refundType: 'FULL', refundAmount: '1.00', refundDate: REFUND_DATES[0] }), `seed ${seed}, step ${step}: refund on a cancelled order`)
          .rejects.toMatchObject({ code: 'ORDER_CANCELLED' });
        count('rejected-refund');
        const refundablePurchase = purchases.find((purchase) => purchase.state === 'CONFIRMED' && !purchase.reversed && refundableOf(purchase) >= money(100));
        if (refundablePurchase) await recordSupplierRefund(step, refundablePurchase, money(100), '2026-11-26', true);
        await verify(step, 'checkpoint');
        continue;
      }
      // The order is never cancelled in the first CANCEL_FROM_STEP steps, so every seed first exercises the open-order
      // rules (purchases and expenses) before the cancelled-order rules.
      const pool = [
        'create', 'create', 'confirm', 'confirm', 'cancel', 'reverse', 'cancel-order',
        'create-expense', 'create-expense', 'confirm-expense', 'confirm-expense', 'void-expense', 'reverse-expense',
        'create-refund', 'create-refund', 'reverse-refund',
        'create-supplier-refund', 'create-supplier-refund', 'create-supplier-refund', 'reverse-supplier-refund',
      ].filter((kind) => kind !== 'cancel-order' || step >= CANCEL_FROM_STEP);
      const operation = purchases.length === 0 ? 'create' : pick(pool);
      if (operation === 'create-expense') {
        // Expenses stay valid on a cancelled order (A38), so this is never rejected.
        const scope = pick(['DIRECT', 'DIRECT', 'SHARED'] as const);
        const amount = money(1 + Math.floor(random() * 20_000));
        const created = await createExpense(app.db, user.tenant, {
          expenseType: scope, ...(scope === 'DIRECT' ? { orderId: order.order.id } : {}),
          categoryType: pick(['SHIPPING', 'ADVERTISING', 'MISCELLANEOUS'] as const), amount: formatMoney(amount), expenseDate: PURCHASE_DATE,
        });
        expenses.push({ id: created.expense.id, scope, state: 'DRAFT', reversed: false, amount });
        count('create-expense');
        if (orderCancelled && scope === 'DIRECT') coverage.expensesAfterCancellation++;
      } else if (operation === 'confirm-expense' || operation === 'void-expense' || operation === 'reverse-expense') {
        const candidates = expenses.filter((e) => (operation === 'reverse-expense' ? e.state === 'CONFIRMED' && !e.reversed : e.state === 'DRAFT'));
        const target = candidates.length > 0 ? pick(candidates) : undefined;
        if (!target) continue;
        if (operation === 'confirm-expense') {
          await confirmExpense(app.db, user.tenant, target.id);
          target.state = 'CONFIRMED';
          count('confirm-expense');
          if (target.scope === 'SHARED') coverage.sharedConfirmed++;
        }
        if (operation === 'void-expense') { await voidExpense(app.db, user.tenant, target.id); target.state = 'VOIDED'; count('void-expense'); }
        if (operation === 'reverse-expense') { await reverseExpense(app.db, user.tenant, target.id, { reason: `model step ${step}` }); target.reversed = true; coverage.reversedExpenses++; count('reverse-expense'); }
      } else if (operation === 'create-refund') {
        if (orderCancelled) {
          // Refund and cancellation are mutually exclusive: a cancelled order accepts no refund, and nothing is created.
          await expect(createRefund(app.db, user.tenant, { orderId: order.order.id, refundType: 'PARTIAL', refundAmount: '1.00', refundDate: REFUND_DATES[1] }), `seed ${seed}, step ${step}`)
            .rejects.toMatchObject({ code: 'ORDER_CANCELLED' });
          count('rejected-refund');
        } else {
          // Up to 60% of the net payable; 1 in 8 repeats an existing refund's amount and date (a possible duplicate).
          const repeatable = refunds.filter((r) => !r.reversed);
          const repeat = repeatable.length > 0 && random() < 1 / 8 ? pick(repeatable) : undefined;
          await recordRefund(step, repeat?.amount ?? money(1 + Math.floor(random() * Math.floor(netCents * 0.6))), repeat?.date ?? pick(REFUND_DATES));
        }
      } else if (operation === 'create-supplier-refund') {
        const candidates = purchases.filter((purchase) => purchase.state === 'CONFIRMED' && !purchase.reversed && refundableOf(purchase) > BigInt(0));
        const target = candidates.length > 0 ? pick(candidates) : undefined;
        if (!target) continue;
        const room = refundableOf(target);
        const repeatable = supplierRefunds.filter((refund) => refund.purchaseId === target.id && !refund.reversed);
        const repeat = repeatable.length > 0 && random() < 1 / 8 ? pick(repeatable) : undefined;
        // One draw in three is one cent over what is still refundable, so the random path produces cap refusals as well as recorded refunds.
        const within = money(1 + Math.floor(random() * Math.max(1, Number(room / BigInt(100)))));
        const amount = repeat?.amount ?? (random() < 1 / 3 ? room + money(1) : within > room ? room : within);
        await recordSupplierRefund(step, target, amount, repeat?.date ?? pick(['2026-11-22', '2026-11-24'] as const));
      } else if (operation === 'reverse-supplier-refund') {
        const candidates = supplierRefunds.filter((refund) => !refund.reversed);
        const target = candidates.length > 0 ? pick(candidates) : undefined;
        if (!target) continue;
        await reverseSupplierRefund(app.db, user.tenant, target.id, { reason: `model step ${step}` });
        target.reversed = true;
        count('reverse-supplier-refund');
      } else if (operation === 'reverse-refund') {
        const candidates = refunds.filter((r) => !r.reversed);
        if (candidates.length === 0) continue;
        await reverseRefundNow(pick(candidates), step);
      } else if (operation === 'cancel-order') {
        if (!orderCancelled) {
          if (refunds.some((r) => !r.reversed)) await expectCancelRefused(step);
          else await cancelOrderNow();
        }
      } else if (operation === 'create') {
        const lines = Array.from({ length: 1 + Math.floor(random() * 3) }, () => ({
          itemId: pick(order.items).id, quantity: 1 + Math.floor(random() * 4), unit: money(1 + Math.floor(random() * 20_000)),
        }));
        const attempt = createPurchase(app.db, user.tenant, {
          supplierId, purchaseDate: PURCHASE_DATE,
          lines: lines.map((line) => ({ orderItemId: line.itemId, quantity: line.quantity, unitCost: formatMoney(line.unit) })),
        });
        if (orderCancelled) {
          // A cancelled order accepts no new purchase, and nothing is created.
          await expect(attempt, `seed ${seed}, step ${step}`).rejects.toMatchObject({ code: 'ORDER_CANCELLED' });
          coverage.rejectedCreates++;
          count('rejected-create');
        } else {
          const created = await attempt;
          purchases.push({ id: created.purchase.id, state: 'DRAFT', reversed: false, lines });
          count('create');
        }
      } else {
        const candidates = purchases.filter((p) => (operation === 'reverse' ? p.state === 'CONFIRMED' && !p.reversed : p.state === 'DRAFT'));
        const target = candidates.length > 0 ? pick(candidates) : undefined;
        if (!target) continue;
        if (operation === 'confirm') {
          if (orderCancelled) {
            // A draft on a cancelled order cannot be confirmed; it stays a draft.
            await expect(confirmPurchase(app.db, user.tenant, target.id), `seed ${seed}, step ${step}`).rejects.toMatchObject({ code: 'ORDER_CANCELLED' });
            coverage.rejectedConfirmations++;
            count('rejected-confirm');
          } else {
            await confirmPurchase(app.db, user.tenant, target.id);
            target.state = 'CONFIRMED';
            count('confirm');
          }
        }
        if (operation === 'cancel') { await cancelDraftPurchase(app.db, user.tenant, target.id); target.state = 'CANCELLED'; count('cancel'); }
        // Confirmed costs of a cancelled order can still be reversed by hand, but only after their supplier refunds are reversed.
        if (operation === 'reverse') {
          const blocking = supplierRefunds.filter((refund) => refund.purchaseId === target.id && !refund.reversed);
          if (blocking.length > 0) {
            await expect(reversePurchase(app.db, user.tenant, target.id, { reason: `model step ${step}` }), `seed ${seed}, step ${step}: reverse with refunds`).rejects.toMatchObject({ code: 'PURCHASE_HAS_SUPPLIER_REFUNDS' });
            count('rejected-reverse');
            for (const refund of blocking) {
              await reverseSupplierRefund(app.db, user.tenant, refund.id, { reason: `model step ${step} unwind` });
              refund.reversed = true;
              count('reverse-supplier-refund');
            }
          }
          await reversePurchase(app.db, user.tenant, target.id, { reason: `model step ${step}` });
          target.reversed = true;
          count('reverse');
        }
      }
      applied++;
      await verify(step, operation);
    }

    // The books agree with the model: for this order's purchases, the SUPPLIER_COST
    // account nets to the confirmed, unreversed total and Supplier Payable mirrors it.
    const ids = purchases.map((p) => p.id);
    const [books] = await raw`
      WITH entries AS (
        SELECT e.id FROM journal_entries e WHERE e.account_id = ${user.tenant.accountId}
          AND ((e.source_type = 'supplier_purchase' AND e.source_id = ANY(${ids}::uuid[]))
            OR (e.reversal_of_entry_id IN (SELECT id FROM journal_entries WHERE source_type = 'supplier_purchase' AND source_id = ANY(${ids}::uuid[]))))
          AND e.status = 'FINALIZED')
      SELECT coalesce(sum(l.debit_amount - l.credit_amount) FILTER (WHERE fa.account_role = 'SUPPLIER_COST'), 0)::text AS cost_balance,
             coalesce(sum(l.credit_amount - l.debit_amount) FILTER (WHERE fa.name = 'Supplier Payable'), 0)::text AS payable_balance,
             coalesce(sum(l.debit_amount), 0)::text AS debits, coalesce(sum(l.credit_amount), 0)::text AS credits
      FROM entries JOIN journal_lines l ON l.journal_entry_id = entries.id JOIN financial_accounts fa ON fa.id = l.financial_account_id`;
    const confirmedTotal = sumMoney(purchases.filter((p) => p.state === 'CONFIRMED' && !p.reversed).map(total));
    // Compared as exact integers: SQL returns a bare 0 (not 0.0000) when the sequence confirmed nothing.
    expect(parseDbMoney(String(books?.cost_balance)), `seed ${seed} supplier cost balance`).toBe(confirmedTotal);
    expect(parseDbMoney(String(books?.payable_balance)), `seed ${seed} supplier payable balance`).toBe(confirmedTotal);
    expect(parseDbMoney(String(books?.debits)), `seed ${seed} debits equal credits`).toBe(parseDbMoney(String(books?.credits)));

    // The expense side of the books: DIRECT_EXPENSE and SHARED_EXPENSE net to the confirmed, unreversed sums of this
    // sequence's expenses, and Expenses Payable mirrors their total exactly. Reversals are recorded as 'adjustment'
    // entries that point at their original, so entries are selected through the original's source.
    const expenseIds = expenses.map((e) => e.id);
    const [expenseBooks] = await raw`
      WITH originals AS (
        SELECT id FROM journal_entries WHERE account_id = ${user.tenant.accountId} AND source_type = 'expense' AND source_id = ANY(${expenseIds}::uuid[])),
      entries AS (
        SELECT e.id FROM journal_entries e WHERE e.account_id = ${user.tenant.accountId} AND e.status = 'FINALIZED'
          AND (e.id IN (SELECT id FROM originals) OR e.reversal_of_entry_id IN (SELECT id FROM originals)))
      SELECT coalesce(sum(l.debit_amount - l.credit_amount) FILTER (WHERE fa.account_role = 'DIRECT_EXPENSE'), 0)::text AS direct_balance,
             coalesce(sum(l.debit_amount - l.credit_amount) FILTER (WHERE fa.account_role = 'SHARED_EXPENSE'), 0)::text AS shared_balance,
             coalesce(sum(l.credit_amount - l.debit_amount) FILTER (WHERE fa.name = 'Expenses Payable'), 0)::text AS payable_balance,
             coalesce(sum(l.debit_amount), 0)::text AS debits, coalesce(sum(l.credit_amount), 0)::text AS credits
      FROM entries JOIN journal_lines l ON l.journal_entry_id = entries.id JOIN financial_accounts fa ON fa.id = l.financial_account_id`;
    const directTotal = confirmedExpenses(expenses, 'DIRECT');
    const sharedTotal = confirmedExpenses(expenses, 'SHARED');
    expect(parseDbMoney(String(expenseBooks?.direct_balance)), `seed ${seed} direct expense balance`).toBe(directTotal);
    expect(parseDbMoney(String(expenseBooks?.shared_balance)), `seed ${seed} shared expense balance`).toBe(sharedTotal);
    expect(parseDbMoney(String(expenseBooks?.payable_balance)), `seed ${seed} expenses payable balance`).toBe(directTotal + sharedTotal);
    expect(parseDbMoney(String(expenseBooks?.debits)), `seed ${seed} expense debits equal credits`).toBe(parseDbMoney(String(expenseBooks?.credits)));
    expect(applied).toBeGreaterThan(3);

    // The refund side of the books: the REFUND account (Etsy Refunds) nets to the unreversed refunds of this sequence,
    // Etsy Refunds Payable mirrors it, and PAYONEER and Etsy Receivable are never touched by a refund.
    const refundIds = refunds.map((r) => r.id);
    const [refundBooks] = await raw`
      WITH originals AS (
        SELECT id FROM journal_entries WHERE account_id = ${user.tenant.accountId} AND source_type = 'refund' AND source_id = ANY(${refundIds}::uuid[])),
      entries AS (
        SELECT e.id FROM journal_entries e WHERE e.account_id = ${user.tenant.accountId} AND e.status = 'FINALIZED'
          AND (e.id IN (SELECT id FROM originals) OR e.reversal_of_entry_id IN (SELECT id FROM originals)))
      SELECT coalesce(sum(l.debit_amount - l.credit_amount) FILTER (WHERE fa.account_role = 'REFUND'), 0)::text AS refund_balance,
             coalesce(sum(l.credit_amount - l.debit_amount) FILTER (WHERE fa.name = 'Etsy Refunds Payable'), 0)::text AS payable_balance,
             count(*) FILTER (WHERE fa.account_role NOT IN ('REFUND') AND fa.name <> 'Etsy Refunds Payable')::int AS other_lines,
             coalesce(sum(l.debit_amount), 0)::text AS debits, coalesce(sum(l.credit_amount), 0)::text AS credits
      FROM entries JOIN journal_lines l ON l.journal_entry_id = entries.id JOIN financial_accounts fa ON fa.id = l.financial_account_id`;
    expect(parseDbMoney(String(refundBooks?.refund_balance)), `seed ${seed} refund balance`).toBe(refundTotal(refunds));
    expect(parseDbMoney(String(refundBooks?.payable_balance)), `seed ${seed} refunds payable balance`).toBe(refundTotal(refunds));
    expect(Number(refundBooks?.other_lines), `seed ${seed}: refunds touch only the two refund accounts`).toBe(0);
    expect(parseDbMoney(String(refundBooks?.debits)), `seed ${seed} refund debits equal credits`).toBe(parseDbMoney(String(refundBooks?.credits)));

    const supplierRefundIds = supplierRefunds.map((refund) => refund.id);
    const [supplierRefundBooks] = await raw`
      WITH originals AS (
        SELECT id FROM journal_entries WHERE account_id = ${user.tenant.accountId} AND source_type = 'supplier_refund' AND source_id = ANY(${supplierRefundIds}::uuid[])),
      entries AS (
        SELECT e.id FROM journal_entries e WHERE e.account_id = ${user.tenant.accountId} AND e.status = 'FINALIZED'
          AND (e.id IN (SELECT id FROM originals) OR e.reversal_of_entry_id IN (SELECT id FROM originals)))
      SELECT coalesce(sum(l.credit_amount - l.debit_amount) FILTER (WHERE fa.account_role = 'SUPPLIER_COST'), 0)::text AS cost_credit,
             coalesce(sum(l.debit_amount - l.credit_amount) FILTER (WHERE fa.name = 'Supplier Refunds Receivable'), 0)::text AS receivable_debit,
             count(*) FILTER (WHERE fa.account_role <> 'SUPPLIER_COST' AND fa.name <> 'Supplier Refunds Receivable')::int AS other_lines,
             coalesce(sum(l.debit_amount), 0)::text AS debits, coalesce(sum(l.credit_amount), 0)::text AS credits
      FROM entries JOIN journal_lines l ON l.journal_entry_id = entries.id JOIN financial_accounts fa ON fa.id = l.financial_account_id`;
    const unreversedSupplierRefunds = supplierRefundTotal(supplierRefunds);
    expect(parseDbMoney(String(supplierRefundBooks?.cost_credit)), `seed ${seed} supplier-refund cost credit`).toBe(unreversedSupplierRefunds);
    expect(parseDbMoney(String(supplierRefundBooks?.receivable_debit)), `seed ${seed} supplier-refund receivable`).toBe(unreversedSupplierRefunds);
    expect(Number(supplierRefundBooks?.other_lines), `seed ${seed}: supplier refunds touch only the two accounts`).toBe(0);
    expect(parseDbMoney(String(supplierRefundBooks?.debits)), `seed ${seed} supplier-refund debits equal credits`).toBe(parseDbMoney(String(supplierRefundBooks?.credits)));
    expect(parseDbMoney(String(books?.cost_balance)) - parseDbMoney(String(supplierRefundBooks?.cost_credit)), `seed ${seed} net supplier cost`).toBe(confirmedTotal - unreversedSupplierRefunds);
    const stored = await raw`SELECT count(*)::int AS n FROM supplier_purchases WHERE id = ANY(${ids}::uuid[]) AND status IN ('PARTIALLY_REFUNDED', 'REFUNDED')`;
    expect(Number(stored[0]?.n), `seed ${seed}: no stored refunded purchase status`).toBe(0);

    // No seed may silently skip an operation kind: every kind happened at least the minimum number of times.
    for (const [kind, minimum] of Object.entries(MINIMUM_OPERATIONS)) {
      expect(done[kind] ?? 0, `seed ${seed}: ${kind} operations (done: ${JSON.stringify(done)})`).toBeGreaterThanOrEqual(minimum);
    }
    // Rejected attempts on a cancelled order are operations too: they exercise the D9 rules.
    const purchaseOperations = (done.create ?? 0) + (done.confirm ?? 0) + (done.cancel ?? 0) + (done.reverse ?? 0) + (done['rejected-create'] ?? 0) + (done['rejected-confirm'] ?? 0);
    expect(purchaseOperations, `seed ${seed}: purchase operations (done: ${JSON.stringify(done)})`).toBeGreaterThanOrEqual(MINIMUM_PURCHASE_OPERATIONS);
  });

  it('the random sequences exercised the cancelled-order rules (cancellation, rejected creates, rejected confirmations)', () => {
    expect(coverage.cancelledSequences).toBeGreaterThan(0);
    expect(coverage.rejectedCreates + coverage.rejectedConfirmations).toBeGreaterThan(0);
  });

  it('the random sequences exercised supplier refunds: a refund after cancellation and a cap refusal happened', () => {
    expect(coverage.supplierRefundsAfterCancellation).toBeGreaterThan(0);
    expect(coverage.capRefusals).toBeGreaterThan(0);
  });

  it('the random sequences exercised the refund rules: acknowledged excess and acknowledged duplicates happened', () => {
    expect(coverage.acknowledgedExcess).toBeGreaterThan(0);
    expect(coverage.acknowledgedDuplicates).toBeGreaterThan(0);
  });

  it('the random sequences exercised expenses: confirmed shared and reversed ones, and direct ones on a cancelled order', () => {
    expect(coverage.sharedConfirmed).toBeGreaterThan(0);
    expect(coverage.reversedExpenses).toBeGreaterThan(0);
    expect(coverage.expensesAfterCancellation).toBeGreaterThan(0);
  });
});
