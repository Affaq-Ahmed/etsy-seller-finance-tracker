import 'server-only';
import { isValidCalendarDate } from '@/lib/dates';
import { parseDbMoney, sumMoney } from '@/lib/money';
import { listFreezeMarkersForItems, type AuditLogRow } from '@/server/dal/audit-logs';
import {
  allocationEvidenceByItemIds,
  findOrderRefundAmountsByIds,
  settlementJournalCountByItemIds,
  type PayoutBatchItemRow,
} from '@/server/dal/payout-batches';
import type { TenantScope } from '@/server/dal/tenant-scope';

const ZERO = BigInt(0);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ValidFreezeMarker {
  readonly auditId: string;
  readonly batchId: string;
  readonly orderId: string;
  readonly expectedPayoutDate: string;
  readonly netPayable: string;
  readonly nettedRefundIds: readonly string[];
  readonly nettedRefundTotal: string;
  readonly expectedAmount: string;
  readonly cause: string;
  readonly causeId: string;
}

export type FreezeEvidenceStatus =
  | 'UNFROZEN'
  | 'FROZEN_VALID'
  | 'FROZEN_DUPLICATE_MARKER'
  | 'FROZEN_MALFORMED_MARKER'
  | 'FROZEN_MISSING_MARKER';

export interface ItemFreezeInspection {
  readonly itemId: string;
  /**
   * Fail-closed freeze predicate (Rev7 §4.3 item 7): true whenever any marker row (valid, duplicate,
   * or malformed), any allocation, or any finalized item-linked settlement journal exists.
   */
  readonly isFrozen: boolean;
  readonly status: FreezeEvidenceStatus;
  readonly markerCount: number;
  readonly allocationCount: number;
  readonly settlementJournalCount: number;
  readonly marker: ValidFreezeMarker | null;
}

function tryParseMoney(value: unknown): bigint | null {
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  try {
    const parsed = parseDbMoney(value);
    return parsed >= ZERO ? parsed : null;
  } catch {
    return null;
  }
}

async function validateSingleMarker(
  scope: TenantScope,
  item: PayoutBatchItemRow,
  auditRow: AuditLogRow,
): Promise<ValidFreezeMarker | null> {
  const raw = auditRow.afterData;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const data = raw as Record<string, unknown>;

  const batchId = data.batchId;
  const orderId = data.orderId;
  const expectedPayoutDate = data.expectedPayoutDate;
  const netPayableText = data.netPayable;
  const nettedRefundIdsRaw = data.nettedRefundIds;
  const nettedRefundTotalText = data.nettedRefundTotal;
  const expectedAmountText = data.expectedAmount;
  const cause = data.cause;
  const causeId = data.causeId;

  if (typeof batchId !== 'string' || batchId !== item.payoutBatchId) return null;
  if (typeof orderId !== 'string' || orderId !== item.orderId) return null;
  if (typeof expectedPayoutDate !== 'string' || !isValidCalendarDate(expectedPayoutDate)) return null;
  if (typeof cause !== 'string' || cause.trim().length === 0) return null;
  if (typeof causeId !== 'string' || causeId.trim().length === 0) return null;
  if (!Array.isArray(nettedRefundIdsRaw)) return null;

  const refundIds: string[] = [];
  const seen = new Set<string>();
  for (const id of nettedRefundIdsRaw) {
    if (typeof id !== 'string' || !UUID_PATTERN.test(id) || seen.has(id)) return null;
    seen.add(id);
    refundIds.push(id);
  }

  const netPayable = tryParseMoney(netPayableText);
  const nettedRefundTotal = tryParseMoney(nettedRefundTotalText);
  const markerExpected = tryParseMoney(expectedAmountText);
  if (netPayable === null || nettedRefundTotal === null || markerExpected === null) return null;

  const itemExpected = parseDbMoney(item.expectedAmount);
  if (markerExpected !== itemExpected) return null;

  const expectedFromBasis = netPayable > nettedRefundTotal ? netPayable - nettedRefundTotal : ZERO;
  if (markerExpected !== expectedFromBasis) return null;

  if (refundIds.length === 0) {
    if (nettedRefundTotal !== ZERO) return null;
  } else {
    const refundAmounts = await findOrderRefundAmountsByIds(scope, item.orderId, refundIds);
    if (refundAmounts.size !== refundIds.length) return null;
    const summed = sumMoney(refundIds.map((id) => parseDbMoney(refundAmounts.get(id) ?? '0')));
    if (summed !== nettedRefundTotal) return null;
  }

  return {
    auditId: auditRow.id,
    batchId,
    orderId,
    expectedPayoutDate,
    netPayable: netPayableText as string,
    nettedRefundIds: refundIds,
    nettedRefundTotal: nettedRefundTotalText as string,
    expectedAmount: expectedAmountText as string,
    cause,
    causeId,
  };
}

/**
 * Inspects freeze evidence for a set of batch items under the session tenant (Rev7 §4.3 items 7–8).
 * Callers that mutate items or batches must hold the R8 item locks and R9 tenant lock first.
 */
export async function inspectItemsFreeze(
  scope: TenantScope,
  items: readonly PayoutBatchItemRow[],
): Promise<Map<string, ItemFreezeInspection>> {
  if (items.length === 0) return new Map();
  const itemIds = items.map((item) => item.id);
  const [markerRows, allocations, settlements] = await Promise.all([
    listFreezeMarkersForItems(scope, itemIds),
    allocationEvidenceByItemIds(scope, itemIds),
    settlementJournalCountByItemIds(scope, itemIds),
  ]);

  const markersByItem = new Map<string, AuditLogRow[]>();
  for (const row of markerRows) {
    if (!row.entityId) continue;
    const list = markersByItem.get(row.entityId) ?? [];
    list.push(row);
    markersByItem.set(row.entityId, list);
  }

  const out = new Map<string, ItemFreezeInspection>();
  for (const item of items) {
    const itemMarkers = markersByItem.get(item.id) ?? [];
    const markerCount = itemMarkers.length;
    const allocationCount = allocations.get(item.id)?.count ?? 0;
    const settlementJournalCount = settlements.get(item.id) ?? 0;

    if (markerCount === 0 && allocationCount === 0 && settlementJournalCount === 0) {
      out.set(item.id, {
        itemId: item.id,
        isFrozen: false,
        status: 'UNFROZEN',
        markerCount: 0,
        allocationCount: 0,
        settlementJournalCount: 0,
        marker: null,
      });
      continue;
    }

    if (markerCount === 0) {
      out.set(item.id, {
        itemId: item.id,
        isFrozen: true,
        status: 'FROZEN_MISSING_MARKER',
        markerCount: 0,
        allocationCount,
        settlementJournalCount,
        marker: null,
      });
      continue;
    }

    if (markerCount > 1) {
      out.set(item.id, {
        itemId: item.id,
        isFrozen: true,
        status: 'FROZEN_DUPLICATE_MARKER',
        markerCount,
        allocationCount,
        settlementJournalCount,
        marker: null,
      });
      continue;
    }

    const firstMarker = itemMarkers[0];
    const validated = firstMarker ? await validateSingleMarker(scope, item, firstMarker) : null;
    out.set(item.id, {
      itemId: item.id,
      isFrozen: true,
      status: validated ? 'FROZEN_VALID' : 'FROZEN_MALFORMED_MARKER',
      markerCount: 1,
      allocationCount,
      settlementJournalCount,
      marker: validated,
    });
  }
  return out;
}

export async function inspectItemFreeze(
  scope: TenantScope,
  item: PayoutBatchItemRow,
): Promise<ItemFreezeInspection> {
  const map = await inspectItemsFreeze(scope, [item]);
  const found = map.get(item.id);
  if (!found) throw new Error('Missing freeze inspection result');
  return found;
}
