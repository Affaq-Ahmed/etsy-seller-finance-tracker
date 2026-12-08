import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { addCalendarDays, PAYOUT_WEEKDAYS, type PayoutWeekday } from '@/lib/payouts';
import type { AppContainer } from '@/server/container';
import { changeOrderStatus, type CreateOrderInput, type OrderDetail } from '@/server/orders/service';
import type { OnboardedUser } from './app';
import { makeOrder } from './phase2';

const UTC_DOW_TO_WEEKDAY: Readonly<Record<number, PayoutWeekday>> = {
  0: 'SUNDAY',
  1: 'MONDAY',
  2: 'TUESDAY',
  3: 'WEDNESDAY',
  4: 'THURSDAY',
  5: 'FRIDAY',
  6: 'SATURDAY',
};

export function weekdayOfCalendarDate(date: string): PayoutWeekday {
  const [y = 0, m = 0, d = 0] = date.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return UTC_DOW_TO_WEEKDAY[dow] ?? PAYOUT_WEEKDAYS[0];
}

export async function dbTodayInZone(raw: postgres.Sql, timeZone = 'Asia/Karachi'): Promise<string> {
  const [row] = await raw`SELECT (clock_timestamp() AT TIME ZONE ${timeZone})::date::text AS today`;
  return String(row?.today);
}

/** Walks an order through Phase 2a's required status sequence to DELIVERED. */
export async function deliverOrder(
  app: AppContainer,
  user: OnboardedUser,
  orderId: string,
  deliveredDate: string,
): Promise<OrderDetail> {
  await changeOrderStatus(app.db, user.tenant, orderId, { status: 'SUPPLIER_ORDERED' });
  await changeOrderStatus(app.db, user.tenant, orderId, { status: 'SHIPPED' });
  await changeOrderStatus(app.db, user.tenant, orderId, { status: 'IN_TRANSIT' });
  return changeOrderStatus(app.db, user.tenant, orderId, { status: 'DELIVERED', deliveredDate });
}

export async function makeDeliveredOrder(
  app: AppContainer,
  user: OnboardedUser,
  deliveredDate: string,
  overrides: Partial<CreateOrderInput> = {},
): Promise<OrderDetail> {
  const orderDate = overrides.orderDate ?? addCalendarDays(deliveredDate, -3);
  const created = await makeOrder(app, user, { orderDate, ...overrides });
  return deliverOrder(app, user, created.order.id, deliveredDate);
}

/** Raw-inserts a valid P1 FREEZE audit marker for a batch item (used in S2 tests before S4 writes markers). */
export async function insertRawFreezeMarker(
  raw: postgres.Sql,
  params: {
    readonly tenantId: string;
    readonly userId: string;
    readonly itemId: string;
    readonly batchId: string;
    readonly orderId: string;
    readonly expectedPayoutDate: string;
    readonly netPayable: string;
    readonly nettedRefundIds?: readonly string[];
    readonly nettedRefundTotal?: string;
    readonly expectedAmount: string;
    readonly cause?: string;
    readonly causeId?: string;
  },
): Promise<string> {
  const afterData = {
    batchId: params.batchId,
    orderId: params.orderId,
    expectedPayoutDate: params.expectedPayoutDate,
    netPayable: params.netPayable,
    nettedRefundIds: params.nettedRefundIds ?? [],
    nettedRefundTotal: params.nettedRefundTotal ?? '0.0000',
    expectedAmount: params.expectedAmount,
    cause: params.cause ?? 'ALLOCATION',
    causeId: params.causeId ?? randomUUID(),
  };
  const [row] = await raw`
    INSERT INTO audit_logs (account_id, user_id, entity_type, entity_id, action, before_data, after_data)
    VALUES (
      ${params.tenantId}::uuid,
      ${params.userId},
      'payout_batch_item',
      ${params.itemId}::uuid,
      'FREEZE',
      NULL,
      ${JSON.stringify(afterData)}::text::jsonb
    )
    RETURNING id::text AS id`;
  return String(row?.id);
}

/** Raw-inserts an `etsy_payouts` row and an `etsy_payout_allocations` row (S2 test fixture until S4). */
export async function insertRawPayoutAndAllocation(
  raw: postgres.Sql,
  params: {
    readonly tenantId: string;
    readonly itemId: string;
    readonly payoutAmount: string;
    readonly allocatedAmount: string;
    readonly currency?: string;
  },
): Promise<{ readonly payoutId: string; readonly allocationId: string }> {
  const currency = params.currency ?? 'USD';
  const [payout] = await raw`
    INSERT INTO etsy_payouts (account_id, payout_date, actual_amount, currency, status)
    VALUES (${params.tenantId}::uuid, clock_timestamp(), ${params.payoutAmount}::numeric, ${currency}, 'RECORDED')
    RETURNING id::text AS id`;
  const payoutId = String(payout?.id);
  const [allocation] = await raw`
    INSERT INTO etsy_payout_allocations (account_id, etsy_payout_id, payout_batch_item_id, allocated_amount, currency)
    VALUES (${params.tenantId}::uuid, ${payoutId}::uuid, ${params.itemId}::uuid, ${params.allocatedAmount}::numeric, ${currency})
    RETURNING id::text AS id`;
  return { payoutId, allocationId: String(allocation?.id) };
}
