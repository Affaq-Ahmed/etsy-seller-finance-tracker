import { Suspense } from 'react';
import Link from 'next/link';
import type { Metadata } from 'next';
import { instantToZonedDate } from '@/lib/dates';
import { RefundForm } from '@/components/refunds/refund-form';
import { Notice, PageHeader } from '@/components/ui/primitives';
import { requireTenant } from '@/server/auth/page-guards';
import { loadBusinessContext } from '@/server/business/context';
import { getContainer } from '@/server/container';
import { assertUuidOrNotFound, orNotFound } from '@/server/http/pages';
import { getOrderDetail } from '@/server/orders/service';

export const metadata: Metadata = { title: 'Record refund' };

export default function NewRefundPage({ params }: { params: Promise<{ orderId: string }> }) {
  return (
    <Suspense fallback={<p>Loading…</p>}>
      <NewRefundContent params={params} />
    </Suspense>
  );
}

async function NewRefundContent({ params }: { params: Promise<{ orderId: string }> }) {
  const tenant = await requireTenant();
  const orderId = assertUuidOrNotFound((await params).orderId);
  const { db } = getContainer();
  const [detail, business] = await Promise.all([orNotFound(getOrderDetail(db, tenant, orderId)), loadBusinessContext(db, tenant)]);
  const { order, profit } = detail;
  const today = instantToZonedDate(new Date(), business.timeZone);
  return (
    <>
      <PageHeader
        title="Record customer refund"
        description="Record what Etsy actually deducted from you for a refund to the buyer. It counts once against this order's profit."
      />
      {detail.canRecordRefund ? (
        <RefundForm
          orderId={order.id} etsyOrderId={order.etsyOrderId} currency={order.currency}
          netPayable={profit.netPayable} unreversedRefunds={profit.customerRefunds} defaultDate={today}
        />
      ) : (
        <Notice title="This order is cancelled">A cancelled order cannot be refunded: Etsy will not pay for it, so there is nothing to refund.</Notice>
      )}
      <p className="mt-6 text-sm"><Link className="underline" href={`/app/orders/${order.id}`}>Back to the order</Link></p>
    </>
  );
}
