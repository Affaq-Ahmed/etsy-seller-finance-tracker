'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { callApi, describeFailure } from '@/lib/api-client';
import { SIGN_IN_PATH } from '@/lib/paths';
import { MAX_DELAY_DAYS, MIN_DELAY_DAYS, PAYOUT_WEEKDAY_LABELS, PAYOUT_WEEKDAYS, type PayoutWeekday } from '@/lib/payouts';
import { SelectField } from '@/components/forms/fields';
import { FormError, SubmitButton } from '@/components/forms/form-shell';
import { TextField } from '@/components/forms/text-field';

const LABELS = { payoutEligibilityDelayDays: 'Eligibility delay', payoutWeekday: 'Payout weekday', expectedVersion: 'Settings version' };

export function PayoutSettingsForm({ delayDays, weekday, version }: {
  readonly delayDays: number;
  readonly weekday: PayoutWeekday;
  readonly version: string;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const delay = Number(String(data.get('payoutEligibilityDelayDays') ?? ''));
    setPending(true);
    setError(null);
    const result = await callApi<{ unchanged: boolean }>('/api/v1/settings/payouts', 'PATCH', {
      expectedVersion: String(data.get('expectedVersion') ?? ''),
      payoutEligibilityDelayDays: delay,
      payoutWeekday: String(data.get('payoutWeekday') ?? ''),
    });
    setPending(false);
    if (!result.ok) {
      if (result.failure.status === 401) {
        router.push(SIGN_IN_PATH);
        return;
      }
      setError(describeFailure(result.failure, LABELS));
      if (result.failure.status === 409 && result.failure.code === 'SETTINGS_VERSION_CONFLICT') router.refresh();
      return;
    }
    router.refresh();
  }

  return (
    <form key={version} onSubmit={onSubmit} className="flex max-w-lg flex-col gap-4" aria-busy={pending}>
      <FormError message={error} />
      <input type="hidden" name="expectedVersion" value={version} />
      <TextField id="payout-delay" name="payoutEligibilityDelayDays" label="Eligibility delay (days)" type="number" inputMode="numeric" required
        min={MIN_DELAY_DAYS} max={MAX_DELAY_DAYS} step={1} defaultValue={delayDays} disabled={pending}
        hint="Whole days from 0 to 365. A change applies to eligibility that has not been allocated yet. Allocated batches are not moved." />
      <SelectField id="payout-weekday" name="payoutWeekday" label="Payout weekday" defaultValue={weekday} disabled={pending}
        hint="The weekday an expected batch is grouped on.">
        {PAYOUT_WEEKDAYS.map((day) => <option key={day} value={day}>{PAYOUT_WEEKDAY_LABELS[day]}</option>)}
      </SelectField>
      <SubmitButton pending={pending}>{pending ? 'Saving…' : 'Save payout settings'}</SubmitButton>
    </form>
  );
}
