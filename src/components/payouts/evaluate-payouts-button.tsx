'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { callApi, describeFailure } from '@/lib/api-client';
import { SIGN_IN_PATH } from '@/lib/paths';
import { FormError } from '@/components/forms/form-shell';

interface EvaluateSummary {
  readonly runId: string;
  readonly chunks: string;
  readonly orders: string;
}

export function EvaluatePayoutsButton({ label = 'Evaluate payouts' }: { readonly label?: string }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onEvaluate() {
    setPending(true);
    setError(null);
    const result = await callApi<EvaluateSummary>('/api/v1/payouts/evaluate', 'POST', {});
    setPending(false);
    if (!result.ok) {
      if (result.failure.status === 401) {
        router.push(SIGN_IN_PATH);
        return;
      }
      setError(describeFailure(result.failure));
      router.refresh();
      return;
    }
    router.refresh();
  }

  return (
    <div className="flex flex-col items-end gap-2">
      <button
        type="button"
        onClick={onEvaluate}
        disabled={pending}
        aria-busy={pending}
        className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 dark:bg-zinc-100 dark:text-zinc-900"
      >
        {pending ? 'Evaluating…' : label}
      </button>
      {error ? <FormError message={error} /> : null}
    </div>
  );
}
