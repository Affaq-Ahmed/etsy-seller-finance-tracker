import { Suspense } from 'react';
import Link from 'next/link';
import type { Metadata } from 'next';
import { MISSING_PAYOUT_GRACE_DAYS } from '@/lib/payouts';
import {
  Amount,
  EmptyState,
  Notice,
  PageHeader,
  SecondaryLink,
  StatusBadge,
  TABLE_CLASS,
  TD_CLASS,
  TH_CLASS,
} from '@/components/ui/primitives';
import { requireTenant } from '@/server/auth/page-guards';
import { getContainer } from '@/server/container';
import { assertUuidOrNotFound, orNotFound } from '@/server/http/pages';
import { getPayoutBatchDetail } from '@/server/payouts/service';

export const metadata: Metadata = { title: 'Expected payout batch' };

export default function PayoutBatchPage({ params }: { params: Promise<{ batchId: string }> }) {
  return (
    <Suspense fallback={<p>Loading…</p>}>
      <PayoutBatchContent params={params} />
    </Suspense>
  );
}

async function PayoutBatchContent({ params }: { params: Promise<{ batchId: string }> }) {
  const tenant = await requireTenant();
  const batchId = assertUuidOrNotFound((await params).batchId);
  const { batch, items } = await orNotFound(getPayoutBatchDetail(getContainer().db, tenant, batchId));

  return (
    <>
      <PageHeader
        title={`Expected payout ${batch.expectedPayoutDate}`}
        description={`${batch.itemCount} ${batch.itemCount === 1 ? 'order' : 'orders'} in ${batch.currency}.`}
        actions={<SecondaryLink href="/app/payouts">Back to expected payouts</SecondaryLink>}
      />

      <div className="mb-6 flex flex-wrap items-center gap-3">
        <StatusBadge status={batch.effectiveStatus} />
      </div>

      {batch.isMissing ? (
        <div className="mb-6">
          <Notice tone="warning" title="Missing payout">
            More than {MISSING_PAYOUT_GRACE_DAYS} calendar days have passed since {batch.expectedPayoutDate} and <Amount value={batch.outstandingAmount} currency={batch.currency} /> is still outstanding.
          </Notice>
        </div>
      ) : null}

      <section aria-labelledby="batch-summary" className="mb-8">
        <h2 id="batch-summary" className="mb-2 text-lg font-semibold">Summary</h2>
        <dl className="grid max-w-md grid-cols-[1fr_auto] gap-x-6 gap-y-1 text-sm">
          <dt>Expected total</dt>
          <dd className="text-right"><Amount value={batch.expectedTotalAmount} currency={batch.currency} /></dd>
          <dt>Allocated</dt>
          <dd className="text-right"><Amount value={batch.allocatedTotalAmount} currency={batch.currency} /></dd>
          <dt className="border-t border-zinc-400 pt-1 font-semibold">Outstanding</dt>
          <dd className="border-t border-zinc-400 pt-1 text-right font-semibold"><Amount value={batch.outstandingAmount} currency={batch.currency} /></dd>
        </dl>
      </section>

      <section aria-labelledby="batch-items">
        <h2 id="batch-items" className="mb-2 text-lg font-semibold">Batch items</h2>
        {items.length === 0 ? (
          <EmptyState>This batch has no items.</EmptyState>
        ) : (
          <div className="overflow-x-auto">
            <table className={TABLE_CLASS}>
              <caption className="sr-only">Orders grouped into this expected payout batch</caption>
              <thead>
                <tr>
                  <th scope="col" className={TH_CLASS}>Etsy order</th>
                  <th scope="col" className={TH_CLASS}>Delivered</th>
                  <th scope="col" className={TH_CLASS}>Eligible on</th>
                  <th scope="col" className={TH_CLASS}>Freeze</th>
                  <th scope="col" className={`${TH_CLASS} text-right`}>Expected</th>
                  <th scope="col" className={`${TH_CLASS} text-right`}>Allocated</th>
                  <th scope="col" className={`${TH_CLASS} text-right`}>Outstanding</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.id}>
                    <td className={TD_CLASS}>
                      <Link className="underline" href={`/app/orders/${item.orderId}`}>{item.etsyOrderId}</Link>
                    </td>
                    <td className={TD_CLASS}>{item.deliveredDate ?? '—'}</td>
                    <td className={TD_CLASS}>{item.eligibilityDate ?? '—'}</td>
                    <td className={TD_CLASS}><StatusBadge status={item.isFrozen ? 'FROZEN' : 'UNFROZEN'} /></td>
                    <td className={`${TD_CLASS} text-right`}><Amount value={item.expectedAmount} currency={item.currency} /></td>
                    <td className={`${TD_CLASS} text-right`}><Amount value={item.allocatedAmount} currency={item.currency} /></td>
                    <td className={`${TD_CLASS} text-right`}><Amount value={item.outstandingAmount} currency={item.currency} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
