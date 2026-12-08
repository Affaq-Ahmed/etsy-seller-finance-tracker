// Payout settings and schedule vocabulary (PRODUCT.md §5 rules 15, 19; Phase 3 S1 & S2).
// Pure and client-safe: forms and server services share it.

import { compareCalendarDates, instantToZonedDate, isValidCalendarDate, isValidTimeZone } from './dates';

/** Stored key for the eligibility delay, in calendar days. */
export const PAYOUT_ELIGIBILITY_DELAY_DAYS_KEY = 'payout_eligibility_delay_days';

/** Stored key for the payout weekday. */
export const PAYOUT_WEEKDAY_KEY = 'payout_weekday';

export const DEFAULT_PAYOUT_ELIGIBILITY_DELAY_DAYS = 14;
export const DEFAULT_PAYOUT_WEEKDAY = 'MONDAY';

/** Inclusive bounds (D20). */
export const MIN_DELAY_DAYS = 0;
export const MAX_DELAY_DAYS = 365;

/** Fixed grace in calendar days before an unpaid/short batch is reported as Missing (D18). */
export const MISSING_PAYOUT_GRACE_DAYS = 7;

/** Chunk size and bounds for on-demand payout evaluation (P11, P12). */
export const EVALUATION_CHUNK_SIZE = 10;
export const MAX_EVALUATION_RESTARTS = 3;
export const EVALUATION_RUN_STALE_AFTER_MINUTES = 15;

/** Microsecond UTC timestamp token formatted in SQL (`YYYY-MM-DDTHH:MM:SS.UUUUUUZ`). */
export const PAYOUT_VERSION_TOKEN_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export const PAYOUT_WEEKDAYS = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'] as const;
export type PayoutWeekday = (typeof PAYOUT_WEEKDAYS)[number];

export const PAYOUT_WEEKDAY_LABELS: Readonly<Record<PayoutWeekday, string>> = {
  MONDAY: 'Monday',
  TUESDAY: 'Tuesday',
  WEDNESDAY: 'Wednesday',
  THURSDAY: 'Thursday',
  FRIDAY: 'Friday',
  SATURDAY: 'Saturday',
  SUNDAY: 'Sunday',
};

/** UTC day-of-week index (`Date.prototype.getUTCDay()`: 0 = Sunday .. 6 = Saturday). */
const WEEKDAY_UTC_INDEX: Readonly<Record<PayoutWeekday, number>> = {
  SUNDAY: 0,
  MONDAY: 1,
  TUESDAY: 2,
  WEDNESDAY: 3,
  THURSDAY: 4,
  FRIDAY: 5,
  SATURDAY: 6,
};

/** The two keys, in `setting_key` order, which is the order their rows are locked. */
export const PAYOUT_SETTING_KEYS = [PAYOUT_ELIGIBILITY_DELAY_DAYS_KEY, PAYOUT_WEEKDAY_KEY] as const;

export type DerivedBatchStatus = 'EXPECTED' | 'SHORT' | 'PAID' | 'MISSING' | 'CANCELLED';
export type EvaluationRunState = 'NEVER_RUN' | 'UP_TO_DATE' | 'SETTINGS_CHANGED' | 'INCOMPLETE' | 'RUNNING';

export interface PayoutSchedule {
  /** Calendar date (`YYYY-MM-DD`) of `deliveredAt` in the business timezone. */
  readonly deliveredDate: string;
  /** Calendar date (`YYYY-MM-DD`) on which the order becomes eligible (`deliveredDate + delayDays`). */
  readonly eligibilityDate: string;
  /** First calendar date (`YYYY-MM-DD`) on or after `eligibilityDate` matching `weekday`. */
  readonly expectedPayoutDate: string;
}

function parseCalendarParts(date: string): { year: number; month: number; day: number } {
  if (!isValidCalendarDate(date)) throw new RangeError(`Invalid calendar date: ${date}`);
  const [y = '0', m = '0', d = '0'] = date.split('-');
  return { year: Number(y), month: Number(m), day: Number(d) };
}

function formatUtcCalendar(utcMs: number): string {
  const probe = new Date(utcMs);
  const year = String(probe.getUTCFullYear()).padStart(4, '0');
  const month = String(probe.getUTCMonth() + 1).padStart(2, '0');
  const day = String(probe.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** Pure calendar-day offset on a validated `YYYY-MM-DD` string (no local timezone or DST drift). */
export function addCalendarDays(date: string, days: number): string {
  if (!Number.isSafeInteger(days)) throw new RangeError('Day offset must be an integer');
  const { year, month, day } = parseCalendarParts(date);
  return formatUtcCalendar(Date.UTC(year, month - 1, day + days));
}

/** First calendar date on or after `date` whose weekday equals `weekday` (D18). */
export function nextOrSameWeekday(date: string, weekday: PayoutWeekday): string {
  if (!(weekday in WEEKDAY_UTC_INDEX)) throw new RangeError(`Invalid payout weekday: ${String(weekday)}`);
  const { year, month, day } = parseCalendarParts(date);
  const currentDow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const targetDow = WEEKDAY_UTC_INDEX[weekday];
  const delta = (targetDow - currentDow + 7) % 7;
  return addCalendarDays(date, delta);
}

/**
 * Shared pure schedule calculator used by both the evaluator and the freeze freshness check
 * (Rev7 §4.3 item 1, RF-7). Returns calendar strings only, never `Date` objects.
 */
export function computePayoutSchedule(input: {
  readonly deliveredAt: Date;
  readonly timeZone: string;
  readonly delayDays: number;
  readonly weekday: PayoutWeekday;
}): PayoutSchedule {
  const { deliveredAt, timeZone, delayDays, weekday } = input;
  if (!(deliveredAt instanceof Date) || Number.isNaN(deliveredAt.getTime())) {
    throw new RangeError('Invalid deliveredAt timestamp');
  }
  if (!isValidTimeZone(timeZone)) {
    throw new RangeError(`Invalid timezone: ${timeZone}`);
  }
  if (!Number.isInteger(delayDays) || delayDays < MIN_DELAY_DAYS || delayDays > MAX_DELAY_DAYS) {
    throw new RangeError(`Delay days must be an integer from ${MIN_DELAY_DAYS} to ${MAX_DELAY_DAYS}`);
  }
  if (!(weekday in WEEKDAY_UTC_INDEX)) {
    throw new RangeError(`Invalid payout weekday: ${String(weekday)}`);
  }
  const deliveredDate = instantToZonedDate(deliveredAt, timeZone);
  const eligibilityDate = addCalendarDays(deliveredDate, delayDays);
  const expectedPayoutDate = nextOrSameWeekday(eligibilityDate, weekday);
  return { deliveredDate, eligibilityDate, expectedPayoutDate };
}

/**
 * Missing payout check (D18): `expectedPayoutDate + MISSING_PAYOUT_GRACE_DAYS` is strictly before
 * `today` while `hasOutstanding` is true (Missing at day 8, not day 7).
 */
export function isBatchMissing(input: {
  readonly expectedPayoutDate: string;
  readonly today: string;
  readonly hasOutstanding: boolean;
}): boolean {
  if (!isValidCalendarDate(input.expectedPayoutDate) || !isValidCalendarDate(input.today)) {
    throw new RangeError('Invalid calendar date for missing-payout check');
  }
  if (!input.hasOutstanding) return false;
  const graceEnd = addCalendarDays(input.expectedPayoutDate, MISSING_PAYOUT_GRACE_DAYS);
  return compareCalendarDates(graceEnd, input.today) < 0;
}
