import 'server-only';
import { zonedDateToInstant } from '@/lib/dates';
import { computePayoutSchedule, type PayoutSchedule, type PayoutWeekday } from '@/lib/payouts';
import { payoutItemScheduleMatchesSql } from '@/server/dal/payout-batches';
import type { TenantScope } from '@/server/dal/tenant-scope';

export { computePayoutSchedule, type PayoutSchedule };

/**
 * Converts a computed `eligibilityDate` calendar string (`YYYY-MM-DD`) in `timeZone` to the
 * `timestamptz` stored in `payout_eligibility.eligibility_date`.
 *
 * For application deliveries (`deliveredAt` = local midnight) and for any `delayDays >= 1`, this is
 * exact local midnight of `eligibilityDate`. When `delayDays === 0` and a raw-SQL `deliveredAt`
 * falls later on that same local calendar day, clamping to `deliveredAt` satisfies the database
 * `eligibility_date >= delivered_at` CHECK while preserving the identical local calendar date.
 */
export function eligibilityInstantForOrder(
  eligibilityDate: string,
  timeZone: string,
  deliveredAt: Date,
): Date {
  const localMidnight = zonedDateToInstant(eligibilityDate, timeZone);
  return localMidnight.getTime() >= deliveredAt.getTime() ? localMidnight : deliveredAt;
}

/**
 * Recomputes an item's expected payout schedule from locked inputs and verifies all five SQL
 * freshness conditions on the locked rows (Rev7 §4.3 item 1, RF-7).
 */
export async function verifyLockedPayoutItemSchedule(
  scope: TenantScope,
  params: {
    readonly itemId: string;
    readonly deliveredAt: Date;
    readonly timeZone: string;
    readonly delayDays: number;
    readonly weekday: PayoutWeekday;
  },
): Promise<{ readonly matches: boolean; readonly schedule: PayoutSchedule }> {
  const schedule = computePayoutSchedule({
    deliveredAt: params.deliveredAt,
    timeZone: params.timeZone,
    delayDays: params.delayDays,
    weekday: params.weekday,
  });
  const matches = await payoutItemScheduleMatchesSql(scope, {
    itemId: params.itemId,
    expectedPayoutDate: schedule.expectedPayoutDate,
    eligibilityDate: schedule.eligibilityDate,
    timeZone: params.timeZone,
  });
  return { matches, schedule };
}
