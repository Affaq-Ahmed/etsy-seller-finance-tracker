'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { callApi, describeFailure } from '@/lib/api-client';
import { SIGN_IN_PATH } from '@/lib/paths';
import { FormError } from '@/components/forms/form-shell';

const LABELS = { expectedVersion: 'Eligibility version' };

export function OrderPayoutActions({
  orderId,
  version,
  canHold,
  canRelease,
}: {
  readonly orderId: string;
  readonly version: string | null;
  readonly canHold: boolean;
  readonly canRelease: boolean;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!version || (!canHold && !canRelease)) return null;
  const action = canHold ? 'hold' : 'release';

  async function onClick() {
    if (!version) return;
    setPending(true);
    setError(null);
    const result = await callApi<{ unchanged: boolean }>(
      `/api/v1/payouts/orders/${orderId}/${action}`,
      'POST',
      { expectedVersion: version },
    );
    setPending(false);
    if (!result.ok) {
      if (result.failure.status === 401) {
        router.push(SIGN_IN_PATH);
        return;
      }
      setError(describeFailure(result.failure, LABELS));
      if (result.failure.status === 409) router.refresh();
      return;
    }
    router.refresh();
  }

  return (
    <div className="mt-3 flex flex-col items-start gap-2">
      <button
        type="button"
        onClick={onClick}
        disabled={pending}
        aria-busy={pending}
        className="rounded-md border border-zinc-400 px-3 py-1.5 text-sm font-medium disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 dark:border-zinc-600"
      >
        {pending
          ? (canHold ? 'Placing on hold…' : 'Releasing hold…')
          : (canHold ? 'Place payout on hold' : 'Release payout hold')}
      </button>
      {error ? <FormError message={error} /> : null}
    </div>
  );
}
