import { describe, expect, it } from 'vitest';
import { MAX_DELAY_DAYS, MIN_DELAY_DAYS, PAYOUT_WEEKDAYS } from '@/lib/payouts';
import { updatePayoutSettingsSchema } from '@/server/settings/service';

const version = '2026-11-29T18:00:00.123456Z';
const valid = { expectedVersion: version, payoutEligibilityDelayDays: 14, payoutWeekday: 'MONDAY' as const };

describe('updatePayoutSettingsSchema', () => {
  it('accepts the delay bounds and every weekday', () => {
    expect(updatePayoutSettingsSchema.safeParse({ ...valid, payoutEligibilityDelayDays: MIN_DELAY_DAYS }).success).toBe(true);
    expect(updatePayoutSettingsSchema.safeParse({ ...valid, payoutEligibilityDelayDays: MAX_DELAY_DAYS }).success).toBe(true);
    for (const payoutWeekday of PAYOUT_WEEKDAYS) {
      expect(updatePayoutSettingsSchema.safeParse({ ...valid, payoutWeekday }).success, payoutWeekday).toBe(true);
    }
  });

  it.each([
    ['a delay of -1', { payoutEligibilityDelayDays: -1 }],
    ['a delay of 366', { payoutEligibilityDelayDays: 366 }],
    ['a fractional delay', { payoutEligibilityDelayDays: 1.5 }],
    ['a string delay', { payoutEligibilityDelayDays: '13' }],
    ['an unknown weekday', { payoutWeekday: 'FUNDAY' }],
    ['a lowercase weekday', { payoutWeekday: 'monday' }],
    ['a missing version', { expectedVersion: undefined }],
    ['a version without microseconds', { expectedVersion: '2026-11-29T18:00:00Z' }],
    ['a forged accountId', { accountId: '3f2b8c1e-5d4a-4b6c-9e7f-0a1b2c3d4e5f' }],
    ['a forged tenantId', { tenantId: '3f2b8c1e-5d4a-4b6c-9e7f-0a1b2c3d4e5f' }],
  ])('rejects %s', (_label, patch) => {
    const body = { ...valid, ...patch };
    if ('expectedVersion' in patch && patch.expectedVersion === undefined) delete body.expectedVersion;
    expect(updatePayoutSettingsSchema.safeParse(body).success).toBe(false);
  });
});
