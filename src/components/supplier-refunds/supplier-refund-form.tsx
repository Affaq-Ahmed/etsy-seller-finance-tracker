'use client';

import { useState, type ChangeEvent, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { callApi, describeFailure } from '@/lib/api-client';
import { formatMoney, parseDbMoney, parseMoneyInput } from '@/lib/money';
import { SIGN_IN_PATH } from '@/lib/paths';
import {
  ACKNOWLEDGE_POSSIBLE_DUPLICATE_FIELD, exceedsPurchaseTotal, POSSIBLE_DUPLICATE_SUPPLIER_REFUND_CODE,
  SUPPLIER_REFUND_REFERENCE_INPUT_PATTERN, SUPPLIER_REFUND_REFERENCE_MAX_LENGTH,
} from '@/lib/supplier-refunds';
import { NOTES_MAX_LENGTH, PII_WARNING } from '@/lib/validation';
import { TextField } from '@/components/forms/text-field';
import { DateField, MoneyField, TextAreaField } from '@/components/forms/fields';
import { FormError, SubmitButton } from '@/components/forms/form-shell';
import { Notice } from '@/components/ui/primitives';

const LABELS = {
  refundAmount: 'Refund amount', refundDate: 'Refund date', externalReference: 'Supplier reference', notes: 'Notes',
  purchaseId: 'Purchase', currency: 'Currency',
};

/**
 * Records a supplier refund on one confirmed single-order purchase. The refund posts immediately (there is no draft).
 * A 409 duplicate review reveals the acknowledgement checkbox; changing the amount or the date clears it. A repeated
 * reference is a field error. A refund that would pass the purchase total refreshes the figures shown above the form.
 */
export function SupplierRefundForm({ purchaseId, supplierName, currency, purchaseTotal, supplierRefunded, refundableAmount, defaultDate }: {
  readonly purchaseId: string; readonly supplierName: string; readonly currency: string;
  readonly purchaseTotal: string; readonly supplierRefunded: string; readonly refundableAmount: string; readonly defaultDate: string;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [referenceError, setReferenceError] = useState<string | null>(null);
  const [amountText, setAmountText] = useState('');
  const [needsDuplicate, setNeedsDuplicate] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);

  const entered = parseMoneyInput(amountText);
  const refunded = parseDbMoney(supplierRefunded);
  const total = parseDbMoney(purchaseTotal);
  const cumulative = entered === null ? null : refunded + entered;
  const wouldExceed = entered !== null && exceedsPurchaseTotal(refunded, entered, total);

  function clearDuplicate() {
    setNeedsDuplicate(false);
    setAcknowledged(false);
    setError(null);
  }

  function onAmountChange(event: ChangeEvent<HTMLInputElement>) {
    setAmountText(event.target.value);
    clearDuplicate();
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const text = (name: string) => String(data.get(name) ?? '').trim();
    const reference = text('externalReference');
    setPending(true);
    setError(null);
    setReferenceError(null);
    const result = await callApi<{ supplierRefund: { id: string } }>('/api/v1/supplier-refunds', 'POST', {
      purchaseId,
      refundAmount: text('refundAmount'),
      refundDate: text('refundDate'),
      externalReference: reference === '' ? null : reference,
      notes: text('notes'),
      ...(needsDuplicate ? { acknowledgePossibleDuplicate: acknowledged } : {}),
    });
    if (!result.ok) {
      setPending(false);
      const { failure } = result;
      if (failure.status === 401) {
        router.push(SIGN_IN_PATH);
        return;
      }
      if (failure.status === 409 && failure.code === POSSIBLE_DUPLICATE_SUPPLIER_REFUND_CODE && failure.fields.includes(ACKNOWLEDGE_POSSIBLE_DUPLICATE_FIELD)) {
        setNeedsDuplicate(true);
        setAcknowledged(false);
        setError(failure.message);
        router.refresh();
        return;
      }
      if (failure.status === 409 && failure.code === 'DUPLICATE_SUPPLIER_REFUND_REFERENCE') {
        setReferenceError(failure.message);
        return;
      }
      setError(describeFailure(failure, LABELS));
      if (failure.status === 422 && failure.code === 'SUPPLIER_REFUNDS_EXCEED_PURCHASE') router.refresh();
      if (failure.status === 409 || failure.status === 422) router.refresh();
      return;
    }
    router.push(`/app/supplier-refunds/${result.data.supplierRefund.id}`);
  }

  return (
    <form onSubmit={onSubmit} className="flex max-w-2xl flex-col gap-5" aria-busy={pending}>
      <FormError message={error} />
      <Notice title={`Supplier refund from ${supplierName}`}>
        Saving records the refund and posts it to the ledger immediately. There is no draft. It reduces this order&apos;s supplier cost once and stays owed to you until a later phase records the receipt. A recorded refund cannot be edited: reverse it with a reason, then record a corrected one. Customer refunds belong on the order, not here. {PII_WARNING}
      </Notice>
      <dl className="grid max-w-md grid-cols-[1fr_auto] gap-x-6 gap-y-1 text-sm">
        <dt>Purchase total</dt><dd className="text-right tabular-nums">{purchaseTotal} {currency}</dd>
        <dt>Refunded so far (not reversed)</dt><dd className="text-right tabular-nums">{supplierRefunded} {currency}</dd>
        <dt>Still refundable</dt><dd className="text-right tabular-nums">{refundableAmount} {currency}</dd>
      </dl>
      <div className="grid gap-4 sm:grid-cols-2">
        <MoneyField id="refundAmount" name="refundAmount" label={`Refund amount (${currency})`} required disabled={pending}
          value={amountText} onChange={onAmountChange}
          hint="Above zero, at most 2 decimals, and not more than the amount still refundable." />
        <DateField id="refundDate" name="refundDate" label="Refund date" required defaultValue={defaultDate} disabled={pending} onChange={clearDuplicate} />
        <TextField id="externalReference" name="externalReference" label="Supplier reference (optional)" maxLength={SUPPLIER_REFUND_REFERENCE_MAX_LENGTH}
          pattern={SUPPLIER_REFUND_REFERENCE_INPUT_PATTERN} disabled={pending} onChange={() => setReferenceError(null)}
          hint="The supplier's refund ID. The same reference cannot be used twice on this purchase, even after a reversal." />
      </div>
      {referenceError ? <p role="alert" className="text-sm text-red-700 dark:text-red-400">{referenceError}</p> : null}
      {cumulative !== null ? (
        <p aria-live="polite" className="text-sm text-zinc-700 dark:text-zinc-300">
          With this refund the refunds on this purchase total {formatMoney(cumulative)} {currency} against a purchase total of {purchaseTotal} {currency}.{wouldExceed ? ' That is above the purchase total, so it cannot be recorded.' : ''}
        </p>
      ) : null}
      {needsDuplicate ? (
        <label className="flex items-start gap-2 rounded-md border border-amber-700 p-3 text-sm dark:border-amber-400">
          <input type="checkbox" required checked={acknowledged} disabled={pending} onChange={(event) => setAcknowledged(event.target.checked)} className="mt-1" />
          <span>A supplier refund of {entered === null ? amountText.trim() : formatMoney(entered)} {currency} on this date is already recorded on this purchase. I confirm this is a separate refund, not a repeat.</span>
        </label>
      ) : null}
      <TextAreaField id="supplier-refund-notes" name="notes" label="Notes (optional)" maxLength={NOTES_MAX_LENGTH} disabled={pending} />
      <ul className="list-disc pl-5 text-sm text-zinc-600 dark:text-zinc-400">
        <li>This reduces the order&apos;s supplier cost once. It is money the supplier owes you until you record receiving it in a later phase.</li>
        <li>A customer refund is a different event. Record that on the order, not here. The two are never combined.</li>
      </ul>
      <SubmitButton pending={pending}>{pending ? 'Recording…' : 'Record supplier refund'}</SubmitButton>
    </form>
  );
}
