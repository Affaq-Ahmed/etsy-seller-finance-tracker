'use client';

import { useState, type ChangeEvent, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { callApi, describeFailure } from '@/lib/api-client';
import { formatMoney, parseDbMoney, parseMoneyInput } from '@/lib/money';
import { SIGN_IN_PATH } from '@/lib/paths';
import {
  ACKNOWLEDGE_DUPLICATE_FIELD, ACKNOWLEDGE_EXCEEDS_FIELD, exceedsNetPayable, POSSIBLE_DUPLICATE_REFUND_CODE, REFUND_EXCEEDS_NET_PAYABLE_CODE, REFUND_TYPE_OPTIONS,
} from '@/lib/refunds';
import { NOTES_MAX_LENGTH, PII_WARNING } from '@/lib/validation';
import { DateField, MoneyField, SelectField, TextAreaField } from '@/components/forms/fields';
import { FormError, SubmitButton } from '@/components/forms/form-shell';
import { Notice } from '@/components/ui/primitives';

const LABELS = { refundType: 'Label', refundAmount: 'Refund amount', refundDate: 'Refund date', notes: 'Notes', orderId: 'Order', currency: 'Currency' };

interface Acknowledgements { readonly exceeds: boolean; readonly duplicate: boolean }
const NONE: Acknowledgements = { exceeds: false, duplicate: false };

/**
 * Records a customer refund on one order. The refund posts immediately (there is no draft), so the form states what the
 * amount means. A 409 reveals the matching acknowledgement checkbox; changing the amount or the date clears every
 * acknowledgement, so one is never carried over to figures the user has not seen.
 */
export function RefundForm({ orderId, etsyOrderId, currency, netPayable, unreversedRefunds, defaultDate }: {
  readonly orderId: string; readonly etsyOrderId: string; readonly currency: string;
  /** Display amounts ("100.00") exactly as the server formatted them. */
  readonly netPayable: string; readonly unreversedRefunds: string; readonly defaultDate: string;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [amountText, setAmountText] = useState('');
  const [needs, setNeeds] = useState<Acknowledgements>(NONE);
  const [acks, setAcks] = useState<Acknowledgements>(NONE);

  const entered = parseMoneyInput(amountText);
  const unreversed = parseDbMoney(unreversedRefunds);
  const net = parseDbMoney(netPayable);
  const cumulative = entered === null ? null : unreversed + entered;
  const wouldExceed = entered !== null && exceedsNetPayable(unreversed, entered, net);

  function clearAcknowledgements() {
    setNeeds(NONE);
    setAcks(NONE);
    setError(null);
  }

  function onAmountChange(event: ChangeEvent<HTMLInputElement>) {
    setAmountText(event.target.value);
    clearAcknowledgements();
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const text = (name: string) => String(data.get(name) ?? '').trim();
    setPending(true);
    setError(null);
    const result = await callApi<{ refund: { id: string } }>('/api/v1/refunds', 'POST', {
      orderId,
      refundType: text('refundType'),
      refundAmount: text('refundAmount'),
      refundDate: text('refundDate'),
      notes: text('notes'),
      ...(needs.exceeds ? { acknowledgeExceedsNetPayable: acks.exceeds } : {}),
      ...(needs.duplicate ? { acknowledgePossibleDuplicate: acks.duplicate } : {}),
    });
    if (!result.ok) {
      setPending(false);
      const { failure } = result;
      if (failure.status === 401) {
        router.push(SIGN_IN_PATH);
        return;
      }
      if (failure.status === 409 && (failure.code === REFUND_EXCEEDS_NET_PAYABLE_CODE || failure.code === POSSIBLE_DUPLICATE_REFUND_CODE)) {
        // Reveal every acknowledgement the server asked for, unchecked, and refresh the order figures shown above the form.
        setNeeds((current) => ({
          exceeds: current.exceeds || failure.fields.includes(ACKNOWLEDGE_EXCEEDS_FIELD),
          duplicate: current.duplicate || failure.fields.includes(ACKNOWLEDGE_DUPLICATE_FIELD),
        }));
        setError(failure.message);
        router.refresh();
        return;
      }
      setError(describeFailure(failure, LABELS));
      // The order changed elsewhere (cancelled, refunded): re-render with the real state. A stale form is replaced by the page's own notice.
      if (failure.status === 409 || failure.code === 'ORDER_CANCELLED') router.refresh();
      return;
    }
    // The refund page shows the recorded (posted) state and links back to the order.
    router.push(`/app/refunds/${result.data.refund.id}`);
  }

  return (
    <form onSubmit={onSubmit} className="flex max-w-2xl flex-col gap-5" aria-busy={pending}>
      <FormError message={error} />
      <Notice title={`Refund for Etsy order ${etsyOrderId}`}>
        Saving records the refund and posts it to the ledger immediately. There is no draft. A recorded refund cannot be edited: reverse it with a reason, then record a corrected one. {PII_WARNING}
      </Notice>
      <dl className="grid max-w-md grid-cols-[1fr_auto] gap-x-6 gap-y-1 text-sm">
        <dt>Etsy net payable</dt><dd className="text-right tabular-nums">{netPayable} {currency}</dd>
        <dt>Refunds already recorded (not reversed)</dt><dd className="text-right tabular-nums">{unreversedRefunds} {currency}</dd>
      </dl>
      <div className="grid gap-4 sm:grid-cols-2">
        <SelectField id="refundType" name="refundType" label="Label" required defaultValue="" disabled={pending}
          hint="Descriptive only. It changes no amount and no status.">
          <option value="" disabled>Choose a label</option>
          {REFUND_TYPE_OPTIONS.map((option) => <option key={option.type} value={option.type}>{option.label}</option>)}
        </SelectField>
        <MoneyField id="refundAmount" name="refundAmount" label={`Refund amount (${currency})`} required disabled={pending}
          value={amountText} onChange={onAmountChange}
          hint="The amount Etsy actually deducted from you for this refund, after any fee credit. Not the buyer's payment, and not the net payable. Above zero, at most 2 decimals." />
        <DateField id="refundDate" name="refundDate" label="Refund date" required defaultValue={defaultDate} disabled={pending} onChange={clearAcknowledgements} />
      </div>
      {cumulative !== null ? (
        <p aria-live="polite" className="text-sm text-zinc-700 dark:text-zinc-300">
          With this refund the refunds on this order total {formatMoney(cumulative)} {currency} against a net payable of {netPayable} {currency}.{wouldExceed ? ' That is above the net payable, so you will be asked to confirm.' : ''}
        </p>
      ) : null}
      {needs.exceeds ? (
        <label className="flex items-start gap-2 rounded-md border border-amber-700 p-3 text-sm dark:border-amber-400">
          <input type="checkbox" required checked={acks.exceeds} disabled={pending} onChange={(event) => setAcks({ ...acks, exceeds: event.target.checked })} className="mt-1" />
          <span>
            I confirm that Etsy actually deducted this amount. Refunds on this order would total {cumulative === null ? 'more than' : `${formatMoney(cumulative)} ${currency}, above`} its net payable of {netPayable} {currency} (already recorded: {unreversedRefunds} {currency}).
          </span>
        </label>
      ) : null}
      {needs.duplicate ? (
        <label className="flex items-start gap-2 rounded-md border border-amber-700 p-3 text-sm dark:border-amber-400">
          <input type="checkbox" required checked={acks.duplicate} disabled={pending} onChange={(event) => setAcks({ ...acks, duplicate: event.target.checked })} className="mt-1" />
          <span>A refund of {entered === null ? amountText.trim() : formatMoney(entered)} {currency} on this date is already recorded on this order. I confirm this is a separate refund, not a repeat.</span>
        </label>
      ) : null}
      <TextAreaField id="refund-notes" name="notes" label="Notes (optional)" maxLength={NOTES_MAX_LENGTH} disabled={pending} />
      <ul className="list-disc pl-5 text-sm text-zinc-600 dark:text-zinc-400">
        <li>Return postage and other costs caused by the refund are order expenses, not part of this amount. Enter them as an order expense, not here.</li>
        <li>Etsy fees are already deducted from the net payable, and a fee credit is already reflected in the amount Etsy deducted, so do not subtract them again.</li>
        <li>A refund counts against this order&apos;s profit once. An order with refunds that are not reversed cannot be cancelled.</li>
      </ul>
      <SubmitButton pending={pending}>{pending ? 'Recording…' : 'Record refund'}</SubmitButton>
    </form>
  );
}
