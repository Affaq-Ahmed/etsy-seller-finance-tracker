import { Suspense } from 'react';
import Link from 'next/link';
import type { Metadata } from 'next';
import { SupplierRefundActions } from '@/components/supplier-refunds/supplier-refund-actions';
import { Amount, Notice, PageHeader, StatusBadge } from '@/components/ui/primitives';
import { requireTenant } from '@/server/auth/page-guards';
import { getContainer } from '@/server/container';
import { assertUuidOrNotFound, orNotFound } from '@/server/http/pages';
import { getSupplierRefundDetail } from '@/server/supplier-refunds/service';

export const metadata: Metadata = { title: 'Supplier refund' };

export default function SupplierRefundPage({ params }: { params: Promise<{ supplierRefundId: string }> }) {
  return (
    <Suspense fallback={<p>Loading…</p>}>
      <SupplierRefundContent params={params} />
    </Suspense>
  );
}

async function SupplierRefundContent({ params }: { params: Promise<{ supplierRefundId: string }> }) {
  const tenant = await requireTenant();
  const supplierRefundId = assertUuidOrNotFound((await params).supplierRefundId);
  const detail = await orNotFound(getSupplierRefundDetail(getContainer().db, tenant, supplierRefundId));
  const { supplierRefund } = detail;
  return (
    <>
      <PageHeader
        title={`Supplier refund from ${supplierRefund.supplierName}`}
        description={`Refund date ${supplierRefund.refundDate}.`}
      />
      <div className="mb-6 flex flex-wrap items-center gap-3">
        <StatusBadge status={supplierRefund.effectiveStatus} />
        <span className="text-sm">Amount <Amount value={supplierRefund.refundAmount} currency={supplierRefund.currency} /></span>
        <span className="text-sm">Purchase <Link className="underline" href={`/app/purchases/${supplierRefund.purchaseId}`}>{supplierRefund.supplierName}</Link></span>
        {supplierRefund.orderId && supplierRefund.etsyOrderId ? (
          <span className="text-sm">Order <Link className="underline" href={`/app/orders/${supplierRefund.orderId}`}>{supplierRefund.etsyOrderId}</Link></span>
        ) : null}
      </div>

      {supplierRefund.effectiveStatus === 'RECORDED' ? (
        <div className="mb-6">
          <Notice>
            Recorded {supplierRefund.recordedDate}: this amount reduces the order&apos;s supplier cost once and is recorded as owed to you until a later phase. It is not a customer refund.
          </Notice>
        </div>
      ) : null}
      {supplierRefund.effectiveStatus === 'REVERSED' ? <div className="mb-6"><Notice tone="warning" title="Reversed">This supplier refund was reversed with an exact opposite entry and no longer counts toward profit. The original entry is kept for the record.</Notice></div> : null}
      {supplierRefund.effectiveStatus === 'NOT_POSTED' ? <div className="mb-6"><Notice tone="warning" title="Not posted">This supplier refund has no posting in the ledger, so it is not counted and cannot be reversed.</Notice></div> : null}

      {supplierRefund.externalReference ? <p className="mb-6 text-sm">Supplier reference: {supplierRefund.externalReference}</p> : null}
      {supplierRefund.notes ? <div className="mb-6"><Notice title="Notes"><span className="whitespace-pre-line">{supplierRefund.notes}</span></Notice></div> : null}

      <SupplierRefundActions supplierRefundId={supplierRefund.id} canReverse={detail.canReverse} />
    </>
  );
}
