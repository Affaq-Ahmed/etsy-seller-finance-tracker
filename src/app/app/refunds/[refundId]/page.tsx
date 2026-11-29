import { Suspense } from 'react';
import Link from 'next/link';
import type { Metadata } from 'next';
import { REFUND_TYPE_LABELS } from '@/lib/refunds';
import { RefundActions } from '@/components/refunds/refund-actions';
import { Amount, Notice, PageHeader, StatusBadge } from '@/components/ui/primitives';
import { requireTenant } from '@/server/auth/page-guards';
import { getContainer } from '@/server/container';
import { assertUuidOrNotFound, orNotFound } from '@/server/http/pages';
import { getRefundDetail } from '@/server/refunds/service';

export const metadata: Metadata = { title: 'Refund' };

export default function RefundPage({ params }: { params: Promise<{ refundId: string }> }) {
  return (
    <Suspense fallback={<p>Loading…</p>}>
      <RefundContent params={params} />
    </Suspense>
  );
}

async function RefundContent({ params }: { params: Promise<{ refundId: string }> }) {
  const tenant = await requireTenant();
  const refundId = assertUuidOrNotFound((await params).refundId);
  const detail = await orNotFound(getRefundDetail(getContainer().db, tenant, refundId));
  const { refund } = detail;
  return (
    <>
      <PageHeader
        title={`${REFUND_TYPE_LABELS[refund.refundType]} for order ${refund.etsyOrderId}`}
        description={`Refund date ${refund.refundDate}.`}
      />
      <div className="mb-6 flex flex-wrap items-center gap-3">
        <StatusBadge status={refund.effectiveStatus} />
        <span className="text-sm">Amount <Amount value={refund.refundAmount} currency={refund.currency} /></span>
        <span className="text-sm">Order <Link className="underline" href={`/app/orders/${refund.orderId}`}>{refund.etsyOrderId}</Link></span>
      </div>

      {refund.effectiveStatus === 'RECORDED' ? (
        <div className="mb-6">
          <Notice>
            Recorded {refund.recordedDate}: this amount is subtracted once from the order&apos;s profit and is recorded in the ledger as owed to Etsy until a later phase settles it. The label is descriptive only.
          </Notice>
        </div>
      ) : null}
      {refund.effectiveStatus === 'REVERSED' ? <div className="mb-6"><Notice tone="warning" title="Reversed">This refund was reversed with an exact opposite entry and no longer counts toward profit. The original entry is kept for the record.</Notice></div> : null}
      {refund.effectiveStatus === 'NOT_POSTED' ? <div className="mb-6"><Notice tone="warning" title="Not posted">This refund has no posting in the ledger, so it is not counted and cannot be reversed.</Notice></div> : null}

      {refund.notes ? <div className="mb-6"><Notice title="Notes"><span className="whitespace-pre-line">{refund.notes}</span></Notice></div> : null}

      <RefundActions refundId={refund.id} canReverse={detail.canReverse} />
    </>
  );
}
