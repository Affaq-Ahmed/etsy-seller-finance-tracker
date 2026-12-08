import { Suspense } from 'react';
import Link from 'next/link';
import type { Metadata } from 'next';
import { PAYOUT_WEEKDAY_LABELS } from '@/lib/payouts';
import { EvaluatePayoutsButton } from '@/components/payouts/evaluate-payouts-button';
import {
  Amount,
  EmptyState,
  Notice,
  PageHeader,
  Pager,
  SecondaryLink,
  StatusBadge,
  TABLE_CLASS,
  TD_CLASS,
  TH_CLASS,
} from '@/components/ui/primitives';
import { requireTenant } from '@/server/auth/page-guards';
import { getContainer } from '@/server/container';
import { pageFromSearchParams, type SearchParams } from '@/server/http/page-search';
import { listPayoutBatches } from '@/server/payouts/service';

export const metadata: Metadata = { title: 'Expected payouts' };

export default function PayoutsPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <Suspense fallback={<p>Loading…</p>}>
      <PayoutsContent searchParams={searchParams} />
    </Suspense>
  );
}

async function PayoutsContent({ searchParams }: { searchParams: SearchParams }) {
  const tenant = await requireTenant();
  const request = await pageFromSearchParams(searchParams);
  const { batches, evaluationStatus, settings } = await listPayoutBatches(getContainer().db, tenant, request);
  const weekdayLabel = PAYOUT_WEEKDAY_LABELS[settings.payoutWeekday];

  return (
    <>
      <PageHeader
        title="Expected payouts"
        description={`Delivered orders become eligible after ${settings.payoutEligibilityDelayDays} calendar days and group onto the next ${weekdayLabel}. Expected amounts net unreversed customer refunds until an item is frozen.`}
        actions={(
          <>
            <SecondaryLink href="/app/settings">Payout settings</SecondaryLink>
            <EvaluatePayoutsButton
              label={evaluationStatus.state === 'INCOMPLETE' ? 'Resume evaluation' : 'Evaluate payouts'}
            />
          </>
        )}
      />

      <div className="mb-6">
        {evaluationStatus.state === 'INCOMPLETE' ? (
          <Notice tone="warning" title="Evaluation incomplete: run again">
            The last evaluation stopped before finishing all chunks (committed chunks: {evaluationStatus.committedChunks ?? '0'}
            {evaluationStatus.completedThroughOrderId ? `, completed through order ${evaluationStatus.completedThroughOrderId}` : ', completed through order none'}).
            Run evaluation again to finish updating remaining orders.
          </Notice>
        ) : evaluationStatus.state === 'SETTINGS_CHANGED' ? (
          <Notice tone="warning" title="Settings changed: run again">
            Payout settings changed since the last completed evaluation. Run evaluation again to reschedule unfrozen items.
          </Notice>
        ) : evaluationStatus.state === 'RUNNING' ? (
          <Notice title="Running">
            An evaluation run is currently in progress.
          </Notice>
        ) : evaluationStatus.state === 'NEVER_RUN' ? (
          <Notice title="Not evaluated yet">
            Run evaluation to compute eligibility dates and group eligible delivered orders into expected payout batches.
          </Notice>
        ) : (
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Evaluation status: <strong className="font-medium text-zinc-900 dark:text-zinc-100">Up to date</strong> for current payout settings.
          </p>
        )}
      </div>

      {batches.items.length === 0 ? (
        <EmptyState>No active expected payout batches. Deliver orders and run evaluation when they become eligible.</EmptyState>
      ) : (
        <div className="overflow-x-auto">
          <table className={TABLE_CLASS}>
            <caption className="sr-only">Expected payout batches, newest date first</caption>
            <thead>
              <tr>
                <th scope="col" className={TH_CLASS}>Expected payout date</th>
                <th scope="col" className={TH_CLASS}>Status</th>
                <th scope="col" className={`${TH_CLASS} text-right`}>Orders</th>
                <th scope="col" className={`${TH_CLASS} text-right`}>Expected total</th>
                <th scope="col" className={`${TH_CLASS} text-right`}>Allocated</th>
                <th scope="col" className={`${TH_CLASS} text-right`}>Outstanding</th>
              </tr>
            </thead>
            <tbody>
              {batches.items.map((batch) => (
                <tr key={batch.id}>
                  <td className={TD_CLASS}>
                    <Link className="underline" href={`/app/payouts/${batch.id}`}>{batch.expectedPayoutDate}</Link>
                  </td>
                  <td className={TD_CLASS}><StatusBadge status={batch.effectiveStatus} /></td>
                  <td className={`${TD_CLASS} text-right`}>{batch.itemCount}</td>
                  <td className={`${TD_CLASS} text-right`}><Amount value={batch.expectedTotalAmount} currency={batch.currency} /></td>
                  <td className={`${TD_CLASS} text-right`}><Amount value={batch.allocatedTotalAmount} currency={batch.currency} /></td>
                  <td className={`${TD_CLASS} text-right`}><Amount value={batch.outstandingAmount} currency={batch.currency} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Pager basePath="/app/payouts" offset={batches.page.offset} limit={batches.page.limit} total={batches.page.total} />
    </>
  );
}
