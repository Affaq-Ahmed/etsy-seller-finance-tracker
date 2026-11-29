'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { callApi, describeFailure } from '@/lib/api-client';
import { SIGN_IN_PATH } from '@/lib/paths';
import { REFUND_REVERSAL_REASON_MAX_LENGTH } from '@/lib/refunds';
import { SMALL_BUTTON, TextAreaField } from '@/components/forms/fields';
import { FormError } from '@/components/forms/form-shell';

export function RefundActions({ refundId, canReverse }: { readonly refundId: string; readonly canReverse: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!canReverse) return null;

  async function onReverse(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const reason = String(new FormData(event.currentTarget).get('reason') ?? '').trim();
    setPending(true);
    setError(null);
    const result = await callApi(`/api/v1/refunds/${refundId}/reverse`, 'POST', { reason });
    setPending(false);
    if (!result.ok) {
      if (result.failure.status === 401) {
        router.push(SIGN_IN_PATH);
      } else {
        setError(describeFailure(result.failure, { reason: 'Reason' }));
        // 409: the refund changed elsewhere. Close the panel, which belongs to the old state, and re-render with the real state.
        if (result.failure.status === 409) {
          setOpen(false);
          router.refresh();
        }
      }
      return;
    }
    setOpen(false);
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-3">
      <FormError message={error} />
      <div className="flex flex-wrap gap-2">
        <button type="button" className={SMALL_BUTTON} disabled={pending} onClick={() => setOpen(true)}>Reverse refund</button>
      </div>
      <p className="text-sm text-zinc-600 dark:text-zinc-400">A recorded refund cannot be edited. To correct it, reverse it, then record a new refund.</p>
      {open ? (
        <form onSubmit={(event) => void onReverse(event)} aria-busy={pending} className="flex flex-col gap-2 rounded-md border border-amber-700 p-3 text-sm dark:border-amber-400">
          <p>Reversing posts the exact opposite entry and removes this refund from profit. The original entry is kept. Record a corrected refund afterwards if needed.</p>
          <TextAreaField id="reverse-reason" name="reason" label="Reason (required)" required maxLength={REFUND_REVERSAL_REASON_MAX_LENGTH} disabled={pending} />
          <div className="flex gap-2">
            <button type="submit" className={SMALL_BUTTON} disabled={pending}>{pending ? 'Reversing…' : 'Reverse refund'}</button>
            <button type="button" className={SMALL_BUTTON} onClick={() => setOpen(false)}>Back</button>
          </div>
        </form>
      ) : null}
    </div>
  );
}
