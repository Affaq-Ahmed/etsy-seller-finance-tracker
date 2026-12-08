import { describe, expect, it } from 'vitest';
import { instantToZonedDate } from '@/lib/dates';
import {
  addCalendarDays,
  computePayoutSchedule,
  isBatchMissing,
  MAX_DELAY_DAYS,
  MIN_DELAY_DAYS,
  MISSING_PAYOUT_GRACE_DAYS,
  nextOrSameWeekday,
  PAYOUT_WEEKDAYS,
  type PayoutWeekday,
} from '@/lib/payouts';
import { deriveEvaluationStatusFromRecords } from '@/server/payouts/service';
import { eligibilityInstantForOrder } from '@/server/payouts/schedule';

const WEEKDAY_NAMES: Readonly<Record<number, PayoutWeekday>> = {
  0: 'SUNDAY',
  1: 'MONDAY',
  2: 'TUESDAY',
  3: 'WEDNESDAY',
  4: 'THURSDAY',
  5: 'FRIDAY',
  6: 'SATURDAY',
};

function referenceWeekdayOf(date: string): PayoutWeekday {
  const [y = 0, m = 0, d = 0] = date.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return WEEKDAY_NAMES[dow]!;
}

describe('payout schedule arithmetic (D18, D20, RF-7)', () => {
  it('adds calendar days across month, leap-year and year boundaries', () => {
    expect(addCalendarDays('2026-11-29', 0)).toBe('2026-11-29');
    expect(addCalendarDays('2026-11-29', 2)).toBe('2026-12-01');
    expect(addCalendarDays('2026-12-20', 14)).toBe('2027-01-03');
    expect(addCalendarDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addCalendarDays('2026-02-28', 1)).toBe('2026-03-01');
    expect(() => addCalendarDays('not-a-date', 1)).toThrow(RangeError);
    expect(() => addCalendarDays('2026-12-01', 1.5)).toThrow(RangeError);
  });

  it('selects the same date when eligibility already lands on the configured weekday (on-or-after)', () => {
    // 2026-12-14 is a Monday.
    expect(nextOrSameWeekday('2026-12-14', 'MONDAY')).toBe('2026-12-14');
    expect(nextOrSameWeekday('2026-12-15', 'MONDAY')).toBe('2026-12-21');
    expect(nextOrSameWeekday('2026-12-14', 'WEDNESDAY')).toBe('2026-12-16');
    expect(nextOrSameWeekday('2026-12-14', 'SUNDAY')).toBe('2026-12-20');
  });

  it('computes the worked Rev7 §5.1 schedule in Asia/Karachi', () => {
    // Order A delivered 2026-12-01 local midnight Asia/Karachi (+05:00 = 2026-11-30T19:00:00Z)
    const orderA = computePayoutSchedule({
      deliveredAt: new Date('2026-11-30T19:00:00.000Z'),
      timeZone: 'Asia/Karachi',
      delayDays: 14,
      weekday: 'MONDAY',
    });
    expect(orderA).toEqual({
      deliveredDate: '2026-12-01',
      eligibilityDate: '2026-12-15',
      expectedPayoutDate: '2026-12-21',
    });

    // Order B delivered 2026-12-02 local midnight Asia/Karachi (+05:00 = 2026-12-01T19:00:00Z)
    const orderB = computePayoutSchedule({
      deliveredAt: new Date('2026-12-01T19:00:00.000Z'),
      timeZone: 'Asia/Karachi',
      delayDays: 14,
      weekday: 'MONDAY',
    });
    expect(orderB).toEqual({
      deliveredDate: '2026-12-02',
      eligibilityDate: '2026-12-16',
      expectedPayoutDate: '2026-12-21',
    });
  });

  it('handles DST spring-forward in America/New_York and clamps delay-0 instant without shifting the local day', () => {
    // 2026-03-08 06:30 UTC is 01:30 EST on 2026-03-08 (right before 02:00 -> 03:00 EDT spring forward).
    const deliveredAt = new Date('2026-03-08T06:30:00.000Z');
    const delayZero = computePayoutSchedule({
      deliveredAt,
      timeZone: 'America/New_York',
      delayDays: 0,
      weekday: 'SUNDAY',
    });
    expect(delayZero).toEqual({
      deliveredDate: '2026-03-08',
      eligibilityDate: '2026-03-08',
      expectedPayoutDate: '2026-03-08',
    });
    const clampedInstant = eligibilityInstantForOrder(delayZero.eligibilityDate, 'America/New_York', deliveredAt);
    expect(clampedInstant.getTime()).toBeGreaterThanOrEqual(deliveredAt.getTime());
    expect(instantToZonedDate(clampedInstant, 'America/New_York')).toBe('2026-03-08');
  });

  it('enforces delayDays bounds 0..365 and valid weekday/timezone inputs', () => {
    const valid = new Date('2026-12-01T00:00:00.000Z');
    expect(() => computePayoutSchedule({ deliveredAt: valid, timeZone: 'UTC', delayDays: MIN_DELAY_DAYS - 1, weekday: 'MONDAY' })).toThrow(RangeError);
    expect(() => computePayoutSchedule({ deliveredAt: valid, timeZone: 'UTC', delayDays: MAX_DELAY_DAYS + 1, weekday: 'MONDAY' })).toThrow(RangeError);
    expect(() => computePayoutSchedule({ deliveredAt: valid, timeZone: 'UTC', delayDays: 2.5, weekday: 'MONDAY' })).toThrow(RangeError);
    expect(() => computePayoutSchedule({ deliveredAt: valid, timeZone: 'Invalid/Zone', delayDays: 14, weekday: 'MONDAY' })).toThrow(RangeError);
    expect(() => computePayoutSchedule({ deliveredAt: new Date('invalid'), timeZone: 'UTC', delayDays: 14, weekday: 'MONDAY' })).toThrow(RangeError);
  });

  it('agrees with an independent day-by-day oracle across 240 generated inputs (zones, delays 0..365, weekdays)', () => {
    const zones = ['Asia/Karachi', 'America/New_York', 'UTC', 'Europe/London', 'Pacific/Auckland', 'America/Los_Angeles'];
    // Deterministic LCG so the 240 cases are reproducible and span all zones, delays 0..365, and weekdays.
    let state = 20261129;
    const nextRand = () => {
      state = (state * 1664525 + 1013904223) >>> 0;
      return state;
    };

    const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    for (let i = 0; i < 240; i += 1) {
      const timeZone = zones[i % zones.length]!;
      const weekday = PAYOUT_WEEKDAYS[i % PAYOUT_WEEKDAYS.length]!;
      const delayDays = i < 20 ? i : (i === 239 ? 365 : nextRand() % 366);
      const offsetMinutes = nextRand() % (365 * 24 * 60);
      const deliveredAt = new Date(baseMs + offsetMinutes * 60_000);

      const result = computePayoutSchedule({ deliveredAt, timeZone, delayDays, weekday });

      // Independent step-by-step oracle: walk 1 day at a time for delayDays, then walk 0..6 days until weekday matches.
      let expectedElig = instantToZonedDate(deliveredAt, timeZone);
      for (let d = 0; d < delayDays; d += 1) {
        expectedElig = addCalendarDays(expectedElig, 1);
      }
      let expectedBatchDate = expectedElig;
      let stepsToWeekday = 0;
      while (referenceWeekdayOf(expectedBatchDate) !== weekday) {
        expectedBatchDate = addCalendarDays(expectedBatchDate, 1);
        stepsToWeekday += 1;
        expect(stepsToWeekday).toBeLessThan(7);
      }

      expect(result.eligibilityDate).toBe(expectedElig);
      expect(result.expectedPayoutDate).toBe(expectedBatchDate);
      expect(referenceWeekdayOf(result.expectedPayoutDate)).toBe(weekday);
      expect(result.expectedPayoutDate >= result.eligibilityDate).toBe(true);

      const eligInstant = eligibilityInstantForOrder(result.eligibilityDate, timeZone, deliveredAt);
      expect(eligInstant.getTime()).toBeGreaterThanOrEqual(deliveredAt.getTime());
      expect(instantToZonedDate(eligInstant, timeZone)).toBe(result.eligibilityDate);
    }
  });

  it('flags a batch as Missing at day 8 after expectedPayoutDate, and not at day 7 (D18)', () => {
    expect(MISSING_PAYOUT_GRACE_DAYS).toBe(7);
    expect(isBatchMissing({ expectedPayoutDate: '2026-12-01', today: '2026-12-01', hasOutstanding: true })).toBe(false);
    expect(isBatchMissing({ expectedPayoutDate: '2026-12-01', today: '2026-12-08', hasOutstanding: true })).toBe(false);
    expect(isBatchMissing({ expectedPayoutDate: '2026-12-01', today: '2026-12-09', hasOutstanding: true })).toBe(true);
    expect(isBatchMissing({ expectedPayoutDate: '2026-12-01', today: '2026-12-30', hasOutstanding: false })).toBe(false);
  });
});

describe('payout evaluation status derivation (§7.4)', () => {
  const v1 = '2026-12-01T10:00:00.000000Z';
  const v2 = '2026-12-01T11:00:00.000000Z';
  const run1 = '00000000-0000-4000-8000-000000000001';
  const run2 = '00000000-0000-4000-8000-000000000002';

  it('returns NEVER_RUN when no evaluation audit rows exist', () => {
    expect(deriveEvaluationStatusFromRecords([], v1).state).toBe('NEVER_RUN');
  });

  it('returns UP_TO_DATE when the latest run completed under the current settings version, and SETTINGS_CHANGED otherwise', () => {
    const records = [
      {
        id: 'a1',
        entityId: run1,
        action: 'RUN_STARTED',
        afterData: { runId: run1, settingsVersion: v1, startedAt: '2026-12-01T10:05:00.000000Z' },
        createdAt: new Date('2026-12-01T10:05:00Z'),
        isStartedStale: false,
      },
      {
        id: 'a2',
        entityId: run1,
        action: 'RUN_COMPLETED',
        afterData: { runId: run1, settingsVersion: v1, chunks: '2', orders: '15' },
        createdAt: new Date('2026-12-01T10:05:01Z'),
        isStartedStale: false,
      },
    ];
    expect(deriveEvaluationStatusFromRecords(records, v1).state).toBe('UP_TO_DATE');
    expect(deriveEvaluationStatusFromRecords(records, v2).state).toBe('SETTINGS_CHANGED');
  });

  it('returns INCOMPLETE with committedChunks and completedThroughOrderId for RUN_INCOMPLETE or a stale RUN_STARTED, and RUNNING when fresh', () => {
    const freshRunning = [{
      id: 'b1',
      entityId: run2,
      action: 'RUN_STARTED',
      afterData: { runId: run2, settingsVersion: v1, startedAt: '2026-12-01T12:00:00.000000Z' },
      createdAt: new Date('2026-12-01T12:00:00Z'),
      isStartedStale: false,
    }];
    expect(deriveEvaluationStatusFromRecords(freshRunning, v1).state).toBe('RUNNING');

    const staleLost = [
      { ...freshRunning[0]!, isStartedStale: true },
      {
        id: 'b2',
        entityId: run2,
        action: 'RUN_PROGRESS',
        afterData: { runId: run2, chunkIndex: '0', firstOrderId: 'o1', lastOrderId: 'o10', settingsVersion: v1, restarts: '0' },
        createdAt: new Date('2026-12-01T12:00:01Z'),
        isStartedStale: true,
      },
    ];
    expect(deriveEvaluationStatusFromRecords(staleLost, v1)).toMatchObject({
      state: 'INCOMPLETE',
      committedChunks: '1',
      completedThroughOrderId: 'o10',
    });
  });
});
