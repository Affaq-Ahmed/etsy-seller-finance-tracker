import { Suspense } from 'react';
import Link from 'next/link';
import type { Metadata } from 'next';
import { instantToZonedDate } from '@/lib/dates';
import { SupplierRefundForm } from '@/components/supplier-refunds/supplier-refund-form';
import { Notice, PageHeader } from '@/components/ui/primitives';
import { requireTenant } from '@/server/auth/page-guards';
import { loadBusinessContext } from '@/server/business/context';
import { getContainer } from '@/server/container';
import { assertUuidOrNotFound, orNotFound } from '@/server/http/pages';
import { getPurchaseDetail } from '@/server/purchases/service';

export const metadata: Metadata = { title: 'Record supplier refund' };

export default function NewSupplierRefundPage({ params }: { params: Promise<{ purchaseId: string }> }) {
  return (
    <Suspense fallback={<p>Loading…</p>}>
      <NewSupplierRefundContent params={params} />
    </Suspense>
  );
}

async function NewSupplierRefundContent({ params }: { params: Promise<{ purchaseId: string }> }) {
  const tenant = await requireTenant();
  const purchaseId = assertUuidOrNotFound((await params).purchaseId);
  const { db } = getContainer();
  const [detail, business] = await Promise.all([orNotFound(getPurchaseDetail(db, tenant, purchaseId)), loadBusinessContext(db, tenant)]);
  const { purchase } = detail;
  const today = instantToZonedDate(new Date(), business.timeZone);
  return (
    <>
      <PageHeader
        title="Record supplier refund"
        description="Record money a supplier returned against one confirmed purchase. It reduces that order's supplier cost once."
      />
      {detail.canRecordSupplierRefund ? (
        <SupplierRefundForm
          purchaseId={purchase.id} supplierName={purchase.supplierName} currency={purchase.currency}
          purchaseTotal={purchase.totalAmount} supplierRefunded={purchase.supplierRefunded} refundableAmount={detail.refundableAmount}
          defaultDate={today}
        />
      ) : (
        <Notice title="This purchase cannot take a supplier refund">
          {detail.supplierRefundBlockedReason === 'MULTIPLE_ORDERS'
            ? 'This purchase covers more than one order, so a supplier refund cannot be recorded on it.'
            : 'A supplier refund can be recorded only on a confirmed purchase that covers one order and still has an amount left to refund.'}
        </Notice>
      )}
      <p className="mt-6 text-sm"><Link className="underline" href={`/app/purchases/${purchase.id}`}>Back to the purchase</Link></p>
    </>
  );
}
