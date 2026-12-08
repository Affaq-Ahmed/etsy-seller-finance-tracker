import 'server-only';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { compareCalendarDates, instantToZonedDate } from '@/lib/dates';
import { formatDbMoney, formatMoney, parseDbMoney, toDbMoney } from '@/lib/money';
import {
  EVALUATION_CHUNK_SIZE,
  EVALUATION_RUN_STALE_AFTER_MINUTES,
  isBatchMissing,
  MAX_EVALUATION_RESTARTS,
  PAYOUT_ELIGIBILITY_DELAY_DAYS_KEY,
  PAYOUT_VERSION_TOKEN_PATTERN,
  PAYOUT_WEEKDAYS,
  PAYOUT_WEEKDAY_KEY,
  type DerivedBatchStatus,
  type EvaluationRunState,
  type PayoutWeekday,
} from '@/lib/payouts';
import type { Database } from '@/server/db/client';
import type { TenantContext } from '@/server/auth/tenant-context';
import { loadBusinessContext } from '@/server/business/context';
import {
  lockPayoutSettingsForShare,
  payoutSettingsVersionMatches,
  readPayoutSettingRows,
  readPayoutSettingsVersion,
  type AccountSettingRow,
} from '@/server/dal/account-settings';
import {
  findZeroNetExcludedOrderIds,
  insertAuditLogs,
  listPayoutEvaluationAuditRecords,
  readClockTimestampToken,
  type AuditEntry,
  type PayoutEvaluationAuditRecord,
} from '@/server/dal/audit-logs';
import { lockTenantForWrite } from '@/server/dal/business-accounts';
import { refundSummaryByOrder } from '@/server/dal/order-profit';
import { findOrderById, findOrderForUpdate, lockOrdersForUpdate, type OrderRow } from '@/server/dal/orders';
import {
  allocationEvidenceByItemIds,
  countPayoutBatches,
  deletePayoutBatchItem,
  findActiveBatchesForSchedules,
  findActiveItemsForOrders,
  findPayoutBatchById,
  insertPayoutBatchIfAbsent,
  insertPayoutBatchItem,
  listItemsInBatch,
  listPayoutBatchDetailItems,
  listPayoutBatchRows,
  lockPayoutBatchesForUpdate,
  lockPayoutBatchItemsForUpdate,
  summarizePayoutBatchItems,
  updatePayoutBatchItem,
  updatePayoutBatchState,
  type PayoutBatchItemRow,
  type PayoutBatchRow,
} from '@/server/dal/payout-batches';
import {
  deletePayoutEligibilityByOrderId,
  findPayoutEligibilityByOrderId,
  findPayoutEligibilityByOrderIds,
  listEvaluationCandidateOrderIds,
  payoutEligibilityVersionMatches,
  upsertPayoutEligibility,
  type PayoutEligibilityStatus,
} from '@/server/dal/payout-eligibility';
import { tenantScope, type PageRequest, type TenantScope } from '@/server/dal/tenant-scope';
import { DomainError, conflict, notFound, unprocessable } from '@/server/domain/errors';
import { runInTransaction } from '@/server/db/transaction';
import { toPage, type Page } from '@/server/http/pagination';
import { inspectItemFreeze, inspectItemsFreeze, type FreezeEvidenceStatus } from './freeze';
import { computePayoutSchedule, eligibilityInstantForOrder } from './schedule';

const ZERO = BigInt(0);

export const payoutHoldReleaseSchema = z.strictObject({
  /** `payout_eligibility.evaluated_at` formatted in SQL with 6 fractional digits (RF-10). */
  expectedVersion: z.string().regex(PAYOUT_VERSION_TOKEN_PATTERN),
});
export type PayoutHoldReleaseInput = z.output<typeof payoutHoldReleaseSchema>;

/** Thrown internally to roll back a chunk or hold/release transaction cleanly before restarting. */
class ChunkRestartSignal extends Error {
  readonly kind: 'contended' | 'settings_changed';

  constructor(kind: 'contended' | 'settings_changed') {
    super(`Payout transaction restart (${kind})`);
    this.name = 'ChunkRestartSignal';
    this.kind = kind;
  }
}

/**
 * Explicit 409 error when an evaluation run exhausts its restart budget after 0 or more committed
 * chunks (Rev7 §7.4, RF-1b). Carries the structured progress fields required on the 409 response.
 */
export class EvaluationIncompleteError extends DomainError {
  readonly runId: string;
  readonly settingsVersion: string;
  readonly committedChunks: string;
  readonly completedThroughOrderId: string | null;
  readonly restarts: string;
  readonly incomplete = true as const;

  constructor(params: {
    readonly code: 'EVALUATION_CONTENDED_RETRY' | 'SETTINGS_CHANGED_RETRY';
    readonly message: string;
    readonly runId: string;
    readonly settingsVersion: string;
    readonly committedChunks: number;
    readonly completedThroughOrderId: string | null;
    readonly restarts: number;
  }) {
    super('conflict', params.code, params.message);
    this.name = 'EvaluationIncompleteError';
    this.runId = params.runId;
    this.settingsVersion = params.settingsVersion;
    this.committedChunks = String(params.committedChunks);
    this.completedThroughOrderId = params.completedThroughOrderId;
    this.restarts = String(params.restarts);
  }
}

export interface PayoutEvaluationSummary {
  readonly runId: string;
  readonly settingsVersion: string;
  readonly chunks: string;
  readonly orders: string;
  readonly restarts: string;
  readonly incomplete: false;
}

export interface PayoutEvaluationStatusView {
  readonly state: EvaluationRunState;
  readonly currentSettingsVersion: string;
  readonly runId: string | null;
  readonly runSettingsVersion: string | null;
  readonly startedAt: string | null;
  readonly committedChunks: string | null;
  readonly completedThroughOrderId: string | null;
  readonly reason: string | null;
}

export interface PayoutBatchListItem {
  readonly id: string;
  readonly expectedPayoutDate: string;
  readonly storedStatus: 'EXPECTED' | 'CANCELLED' | string;
  readonly effectiveStatus: DerivedBatchStatus;
  readonly isMissing: boolean;
  readonly currency: string;
  readonly itemCount: number;
  readonly expectedTotalAmount: string;
  readonly allocatedTotalAmount: string;
  readonly outstandingAmount: string;
}

export interface PayoutBatchItemView {
  readonly id: string;
  readonly orderId: string;
  readonly etsyOrderId: string;
  readonly orderDate: string;
  readonly deliveredDate: string | null;
  readonly eligibilityDate: string | null;
  readonly netPayableAmount: string;
  readonly expectedAmount: string;
  readonly allocatedAmount: string;
  readonly outstandingAmount: string;
  readonly currency: string;
  readonly isFrozen: boolean;
  readonly freezeStatus: FreezeEvidenceStatus;
}

export interface PayoutBatchDetailView {
  readonly batch: PayoutBatchListItem;
  readonly items: readonly PayoutBatchItemView[];
}

export type OrderPayoutHeadlineStatus =
  | 'NOT_DELIVERED'
  | 'EXCLUDED_ZERO_NET'
  | 'NOT_EVALUATED'
  | 'PENDING_DELAY'
  | 'ON_HOLD'
  | 'ZERO_EXPECTED_AMOUNT'
  | 'SCHEDULED'
  | 'SHORT'
  | 'PAID'
  | 'MISSING';

export interface OrderPayoutStateView {
  readonly orderId: string;
  readonly headlineStatus: OrderPayoutHeadlineStatus;
  readonly eligibilityStatus: PayoutEligibilityStatus | null;
  readonly eligibilityDate: string | null;
  /** Exact `payout_eligibility.evaluated_at` token for hold/release, or null if not evaluated. */
  readonly version: string | null;
  readonly batchId: string | null;
  readonly expectedPayoutDate: string | null;
  readonly batchEffectiveStatus: DerivedBatchStatus | null;
  readonly isMissing: boolean;
  readonly expectedAmount: string | null;
  readonly allocatedAmount: string;
  readonly outstandingAmount: string | null;
  readonly currency: string;
  readonly isFrozen: boolean;
  readonly freezeStatus: FreezeEvidenceStatus;
  readonly canHold: boolean;
  readonly canRelease: boolean;
  readonly holdBlockedReason: string | null;
  readonly unchanged: boolean;
}

interface ParsedPayoutSettings {
  readonly delayDays: number;
  readonly weekday: PayoutWeekday;
}

function parseSettingsRows(rows: readonly AccountSettingRow[]): ParsedPayoutSettings {
  const delay = rows.find((row) => row.settingKey === PAYOUT_ELIGIBILITY_DELAY_DAYS_KEY);
  const weekday = rows.find((row) => row.settingKey === PAYOUT_WEEKDAY_KEY);
  if (!delay || !weekday || rows.length !== 2) {
    throw unprocessable('SETTINGS_UNAVAILABLE', 'Payout settings are not available.');
  }
  if (typeof delay.settingValue !== 'number' || !Number.isInteger(delay.settingValue)) {
    throw unprocessable('SETTINGS_UNAVAILABLE', 'Payout settings are not available.');
  }
  if (typeof weekday.settingValue !== 'string' || !(PAYOUT_WEEKDAYS as readonly string[]).includes(weekday.settingValue)) {
    throw unprocessable('SETTINGS_UNAVAILABLE', 'Payout settings are not available.');
  }
  return { delayDays: delay.settingValue, weekday: weekday.settingValue as PayoutWeekday };
}

function deriveBatchFigures(params: {
  readonly storedStatus: string;
  readonly expectedPayoutDate: string;
  readonly expectedTotalRaw: string;
  readonly allocatedTotalRaw: string;
  readonly today: string;
}): {
  readonly effectiveStatus: DerivedBatchStatus;
  readonly isMissing: boolean;
  readonly expectedTotalAmount: string;
  readonly allocatedTotalAmount: string;
  readonly outstandingAmount: string;
} {
  const expected = parseDbMoney(params.expectedTotalRaw);
  const allocated = parseDbMoney(params.allocatedTotalRaw);
  const outstanding = expected > allocated ? expected - allocated : ZERO;

  if (params.storedStatus === 'CANCELLED') {
    return {
      effectiveStatus: 'CANCELLED',
      isMissing: false,
      expectedTotalAmount: formatMoney(expected),
      allocatedTotalAmount: formatMoney(allocated),
      outstandingAmount: formatMoney(ZERO),
    };
  }

  const hasOutstanding = outstanding > ZERO;
  const missing = isBatchMissing({
    expectedPayoutDate: params.expectedPayoutDate,
    today: params.today,
    hasOutstanding,
  });

  let effectiveStatus: DerivedBatchStatus;
  if (!hasOutstanding && expected > ZERO) {
    effectiveStatus = 'PAID';
  } else if (missing) {
    effectiveStatus = 'MISSING';
  } else if (allocated > ZERO && hasOutstanding) {
    effectiveStatus = 'SHORT';
  } else {
    effectiveStatus = 'EXPECTED';
  }

  return {
    effectiveStatus,
    isMissing: missing,
    expectedTotalAmount: formatMoney(expected),
    allocatedTotalAmount: formatMoney(allocated),
    outstandingAmount: formatMoney(outstanding),
  };
}

// ------------------------------------------------ evaluation run status (§7.4)

interface RunAccumulator {
  readonly runId: string;
  startedAt: string | null;
  startedSettingsVersion: string | null;
  isStartedStale: boolean;
  createdAtMs: number;
  progressChunks: Map<number, { lastOrderId: string }>;
  completed: { settingsVersion: string; chunks: string; orders: string } | null;
  incomplete: { reason: string | null; committedChunks: string; completedThroughOrderId: string | null } | null;
}

function stringField(data: unknown, key: string): string | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const val = (data as Record<string, unknown>)[key];
  return typeof val === 'string' ? val : null;
}

export function deriveEvaluationStatusFromRecords(
  records: readonly PayoutEvaluationAuditRecord[],
  currentSettingsVersion: string,
): PayoutEvaluationStatusView {
  const runs = new Map<string, RunAccumulator>();
  for (const record of records) {
    if (!record.entityId) continue;
    let acc = runs.get(record.entityId);
    if (!acc) {
      acc = {
        runId: record.entityId,
        startedAt: null,
        startedSettingsVersion: null,
        isStartedStale: false,
        createdAtMs: record.createdAt.getTime(),
        progressChunks: new Map(),
        completed: null,
        incomplete: null,
      };
      runs.set(record.entityId, acc);
    }
    if (record.action === 'RUN_STARTED') {
      acc.startedAt = stringField(record.afterData, 'startedAt');
      acc.startedSettingsVersion = stringField(record.afterData, 'settingsVersion');
      acc.isStartedStale = record.isStartedStale;
      acc.createdAtMs = record.createdAt.getTime();
    } else if (record.action === 'RUN_PROGRESS') {
      const idxText = stringField(record.afterData, 'chunkIndex');
      const lastOrderId = stringField(record.afterData, 'lastOrderId');
      if (idxText !== null && /^\d+$/.test(idxText) && lastOrderId !== null) {
        acc.progressChunks.set(Number(idxText), { lastOrderId });
      }
    } else if (record.action === 'RUN_COMPLETED') {
      acc.completed = {
        settingsVersion: stringField(record.afterData, 'settingsVersion') ?? acc.startedSettingsVersion ?? '',
        chunks: stringField(record.afterData, 'chunks') ?? String(acc.progressChunks.size),
        orders: stringField(record.afterData, 'orders') ?? '0',
      };
    } else if (record.action === 'RUN_INCOMPLETE') {
      acc.incomplete = {
        reason: stringField(record.afterData, 'reason'),
        committedChunks: stringField(record.afterData, 'committedChunks') ?? String(acc.progressChunks.size),
        completedThroughOrderId: stringField(record.afterData, 'completedThroughOrderId'),
      };
    }
  }

  const ordered = [...runs.values()].filter((run) => run.startedAt !== null || run.completed !== null || run.incomplete !== null);
  if (ordered.length === 0) {
    return {
      state: 'NEVER_RUN',
      currentSettingsVersion,
      runId: null,
      runSettingsVersion: null,
      startedAt: null,
      committedChunks: null,
      completedThroughOrderId: null,
      reason: null,
    };
  }

  ordered.sort((a, b) => {
    if (a.startedAt && b.startedAt && a.startedAt !== b.startedAt) {
      return a.startedAt > b.startedAt ? -1 : 1;
    }
    return b.createdAtMs - a.createdAtMs;
  });

  const latest = ordered[0]!;
  if (latest.completed) {
    const upToDate = latest.completed.settingsVersion === currentSettingsVersion;
    return {
      state: upToDate ? 'UP_TO_DATE' : 'SETTINGS_CHANGED',
      currentSettingsVersion,
      runId: latest.runId,
      runSettingsVersion: latest.completed.settingsVersion,
      startedAt: latest.startedAt,
      committedChunks: latest.completed.chunks,
      completedThroughOrderId: null,
      reason: null,
    };
  }

  if (latest.incomplete) {
    return {
      state: 'INCOMPLETE',
      currentSettingsVersion,
      runId: latest.runId,
      runSettingsVersion: latest.startedSettingsVersion,
      startedAt: latest.startedAt,
      committedChunks: latest.incomplete.committedChunks,
      completedThroughOrderId: latest.incomplete.completedThroughOrderId,
      reason: latest.incomplete.reason,
    };
  }

  // `RUN_STARTED` with neither `RUN_COMPLETED` nor `RUN_INCOMPLETE`.
  const highestChunk = latest.progressChunks.size === 0 ? -1 : Math.max(...latest.progressChunks.keys());
  const derivedCommitted = String(latest.progressChunks.size);
  const derivedLastOrder = highestChunk >= 0 ? (latest.progressChunks.get(highestChunk)?.lastOrderId ?? null) : null;

  if (latest.isStartedStale) {
    return {
      state: 'INCOMPLETE',
      currentSettingsVersion,
      runId: latest.runId,
      runSettingsVersion: latest.startedSettingsVersion,
      startedAt: latest.startedAt,
      committedChunks: derivedCommitted,
      completedThroughOrderId: derivedLastOrder,
      reason: 'STALE_WITHOUT_TERMINAL',
    };
  }

  return {
    state: 'RUNNING',
    currentSettingsVersion,
    runId: latest.runId,
    runSettingsVersion: latest.startedSettingsVersion,
    startedAt: latest.startedAt,
    committedChunks: derivedCommitted,
    completedThroughOrderId: derivedLastOrder,
    reason: null,
  };
}

export async function getPayoutEvaluationStatus(
  db: Database,
  tenant: TenantContext,
): Promise<PayoutEvaluationStatusView> {
  const scope = tenantScope(db, tenant);
  const [version, records] = await Promise.all([
    readPayoutSettingsVersion(scope),
    listPayoutEvaluationAuditRecords(scope, EVALUATION_RUN_STALE_AFTER_MINUTES),
  ]);
  if (!version) throw unprocessable('SETTINGS_UNAVAILABLE', 'Payout settings are not available.');
  return deriveEvaluationStatusFromRecords(records, version);
}

// ------------------------------------------------ batch total maintenance

interface TouchedBatchRecord {
  readonly batch: PayoutBatchRow;
  readonly createdInTx: boolean;
}

/**
 * Recomputes each touched batch's `expected_total_amount` from its remaining items.
 * A batch left with 0 items is marked `CANCELLED` with `expected_total_amount = '0.0000'` (RF-1a),
 * freeing its `(expected_payout_date, currency)` slot. Refuses to cancel any batch holding a frozen item.
 */
async function reconcileTouchedBatches(
  scope: TenantScope,
  touched: ReadonlyMap<string, TouchedBatchRecord>,
  audits: AuditEntry[],
): Promise<void> {
  const entries = [...touched.values()].sort((a, b) => (
    a.batch.expectedPayoutDate !== b.batch.expectedPayoutDate
      ? (a.batch.expectedPayoutDate < b.batch.expectedPayoutDate ? -1 : 1)
      : (a.batch.id < b.batch.id ? -1 : a.batch.id > b.batch.id ? 1 : 0)
  ));

  for (const { batch, createdInTx } of entries) {
    const summary = await summarizePayoutBatchItems(scope, batch.id);
    const totalScaled = parseDbMoney(summary.totalExpectedAmount);
    const nextTotal = toDbMoney(totalScaled);

    if (summary.itemCount === 0) {
      const remaining = await listItemsInBatch(scope, batch.id);
      const freezeMap = await inspectItemsFreeze(scope, remaining);
      for (const inspection of freezeMap.values()) {
        if (inspection.isFrozen) {
          throw conflict('PAYOUT_BATCH_HAS_FROZEN_ITEMS', 'A batch holding a frozen item cannot be cancelled.');
        }
      }
      await updatePayoutBatchState(scope, batch.id, { status: 'CANCELLED', expectedTotalAmount: toDbMoney(ZERO) });
      if (!createdInTx) {
        audits.push({
          entityType: 'payout_batch',
          entityId: batch.id,
          action: 'CANCEL',
          beforeData: { status: batch.status, expectedTotalAmount: batch.expectedTotalAmount },
          afterData: { status: 'CANCELLED', expectedTotalAmount: toDbMoney(ZERO) },
        });
      }
      continue;
    }

    if (createdInTx) {
      await updatePayoutBatchState(scope, batch.id, { status: 'EXPECTED', expectedTotalAmount: nextTotal });
      audits.push({
        entityType: 'payout_batch',
        entityId: batch.id,
        action: 'CREATE',
        beforeData: null,
        afterData: {
          expectedPayoutDate: batch.expectedPayoutDate,
          status: 'EXPECTED',
          expectedTotalAmount: nextTotal,
          currency: batch.currency,
        },
      });
    } else if (parseDbMoney(batch.expectedTotalAmount) !== totalScaled) {
      await updatePayoutBatchState(scope, batch.id, { status: 'EXPECTED', expectedTotalAmount: nextTotal });
      audits.push({
        entityType: 'payout_batch',
        entityId: batch.id,
        action: 'UPDATE',
        beforeData: { expectedTotalAmount: batch.expectedTotalAmount },
        afterData: { expectedTotalAmount: nextTotal },
      });
    }
  }
}

// ------------------------------------------------ evaluator (§7.2, §7.4)

interface OrderTargetPlan {
  readonly order: OrderRow;
  readonly targetSchedule: { readonly deliveredDate: string; readonly eligibilityDate: string; readonly expectedPayoutDate: string } | null;
  readonly expectedAmount: bigint;
  readonly netPayable: bigint;
}

function planOrdersForLocks(
  lockedOrders: readonly OrderRow[],
  refundTotals: ReadonlyMap<string, { readonly unreversedRefunds: string }>,
  eligibilityMap: ReadonlyMap<string, { readonly status: PayoutEligibilityStatus }>,
  settings: ParsedPayoutSettings,
  timeZone: string,
  today: string,
): {
  readonly plans: readonly OrderTargetPlan[];
  readonly destinationTargets: readonly { readonly expectedPayoutDate: string; readonly currency: string }[];
} {
  const plans: OrderTargetPlan[] = [];
  const destMap = new Map<string, { readonly expectedPayoutDate: string; readonly currency: string }>();

  for (const order of lockedOrders) {
    const netPayable = parseDbMoney(order.netPayableAmount);
    if (order.status !== 'DELIVERED') {
      plans.push({ order, targetSchedule: null, expectedAmount: ZERO, netPayable });
      continue;
    }
    if (!order.deliveredAt) {
      throw unprocessable('ORDER_DELIVERED_AT_MISSING', 'Delivered order is missing a delivery timestamp.');
    }
    if (netPayable === ZERO) {
      plans.push({ order, targetSchedule: null, expectedAmount: ZERO, netPayable: ZERO });
      continue;
    }
    const schedule = computePayoutSchedule({
      deliveredAt: order.deliveredAt,
      timeZone,
      delayDays: settings.delayDays,
      weekday: settings.weekday,
    });
    const refunds = parseDbMoney(refundTotals.get(order.id)?.unreversedRefunds ?? '0');
    const expectedAmount = netPayable > refunds ? netPayable - refunds : ZERO;
    plans.push({ order, targetSchedule: schedule, expectedAmount, netPayable });

    const existingElig = eligibilityMap.get(order.id);
    const willBeEligible = existingElig?.status !== 'ON_HOLD' && compareCalendarDates(today, schedule.eligibilityDate) >= 0;
    if (willBeEligible && expectedAmount > ZERO) {
      const key = `${schedule.expectedPayoutDate}|${order.currency}`;
      destMap.set(key, { expectedPayoutDate: schedule.expectedPayoutDate, currency: order.currency });
    }
  }

  return { plans, destinationTargets: [...destMap.values()] };
}

async function runSingleEvaluationChunk(params: {
  readonly db: Database;
  readonly tenant: TenantContext;
  readonly runId: string;
  readonly runSettingsVersion: string;
  readonly today: string;
  readonly chunkIndex: number;
  readonly totalChunks: number;
  readonly totalOrders: number;
  readonly chunkOrderIds: readonly string[];
  readonly chunkRestarts: number;
}): Promise<{ readonly lastOrderId: string }> {
  const {
    db, tenant, runId, runSettingsVersion, today, chunkIndex, totalChunks, totalOrders, chunkOrderIds, chunkRestarts,
  } = params;
  const firstOrderId = chunkOrderIds[0]!;
  const lastOrderId = chunkOrderIds[chunkOrderIds.length - 1]!;

  await runInTransaction(db, async (tx) => {
    const scope = tenantScope(tx, tenant);

    // 1. Rank R0b: payout settings FOR SHARE + exact SQL version check.
    const settingRows = await lockPayoutSettingsForShare(scope);
    const settings = parseSettingsRows(settingRows);
    if (!await payoutSettingsVersionMatches(scope, runSettingsVersion)) {
      throw new ChunkRestartSignal('settings_changed');
    }

    // 2. Rank R5: orders FOR UPDATE in ascending ID order.
    const lockedOrders = await lockOrdersForUpdate(scope, chunkOrderIds);
    const lockedOrderIds = lockedOrders.map((order) => order.id);
    const business = await loadBusinessContext(tx, tenant);

    // Plain reads under R0b + R5 to collect the complete R7 (source ∪ destination) and R8 lock sets.
    const [preRefunds, preEligibility, preActiveItems] = await Promise.all([
      refundSummaryByOrder(scope, lockedOrderIds),
      findPayoutEligibilityByOrderIds(scope, lockedOrderIds),
      findActiveItemsForOrders(scope, lockedOrderIds),
    ]);
    const prePlan = planOrdersForLocks(lockedOrders, preRefunds, preEligibility, settings, business.timeZone, today);
    const preDestBatches = await findActiveBatchesForSchedules(scope, prePlan.destinationTargets);

    const batchIdsToLock = new Set<string>();
    const itemIdsToLock = new Set<string>();
    for (const active of preActiveItems.values()) {
      batchIdsToLock.add(active.batch.id);
      itemIdsToLock.add(active.item.id);
    }
    for (const dest of preDestBatches) {
      batchIdsToLock.add(dest.id);
    }

    // 3. Rank R7: union of source and destination batches FOR UPDATE in (expected_payout_date, id) order.
    const lockedBatches = await lockPayoutBatchesForUpdate(scope, [...batchIdsToLock]);
    const lockedBatchesById = new Map(lockedBatches.map((batch) => [batch.id, batch]));

    // 4. Rank R8: current items FOR UPDATE in id order.
    const lockedItems = await lockPayoutBatchItemsForUpdate(scope, [...itemIdsToLock]);
    const lockedItemIds = new Set(lockedItems.map((item) => item.id));

    // 5. Rank R9: explicit tenant write lock BEFORE any re-read check or write.
    if (!await lockTenantForWrite(scope)) throw notFound('Business');

    // 6. Post-R9 re-read: verify no batch or item appeared or moved outside our locked R7/R8 sets (§7.2).
    const [postRefunds, postEligibility, postActiveItems] = await Promise.all([
      refundSummaryByOrder(scope, lockedOrderIds),
      findPayoutEligibilityByOrderIds(scope, lockedOrderIds),
      findActiveItemsForOrders(scope, lockedOrderIds),
    ]);
    const postPlan = planOrdersForLocks(lockedOrders, postRefunds, postEligibility, settings, business.timeZone, today);
    const postDestBatches = await findActiveBatchesForSchedules(scope, postPlan.destinationTargets);

    for (const locked of lockedBatches) {
      if (locked.status === 'CANCELLED') throw new ChunkRestartSignal('contended');
    }
    for (const active of postActiveItems.values()) {
      if (!lockedItemIds.has(active.item.id) || !lockedBatchesById.has(active.batch.id)) {
        throw new ChunkRestartSignal('contended');
      }
    }
    const activeBatchesBySchedule = new Map<string, PayoutBatchRow>();
    for (const dest of postDestBatches) {
      if (!lockedBatchesById.has(dest.id)) {
        throw new ChunkRestartSignal('contended');
      }
      if (dest.status !== 'EXPECTED') {
        throw conflict('PAYOUT_BATCH_INVALID_STATUS', 'Target payout batch has an invalid stored status.');
      }
      activeBatchesBySchedule.set(`${dest.expectedPayoutDate}|${dest.currency}`, dest);
    }

    // 7. Inspect freeze evidence on locked items and Q4a audit history.
    const currentItemsList = [...postActiveItems.values()].map((entry) => entry.item);
    const freezeByItemId = await inspectItemsFreeze(scope, currentItemsList);
    const zeroNetOrderIds = postPlan.plans
      .filter((plan) => plan.order.status === 'DELIVERED' && plan.netPayable === ZERO)
      .map((plan) => plan.order.id);
    const alreadyZeroNetAudited = await findZeroNetExcludedOrderIds(scope, zeroNetOrderIds);

    const touchedBatches = new Map<string, TouchedBatchRecord>();
    const markBatchTouched = (batch: PayoutBatchRow, createdInTx = false) => {
      const existing = touchedBatches.get(batch.id);
      touchedBatches.set(batch.id, { batch, createdInTx: (existing?.createdInTx ?? false) || createdInTx });
    };
    const audits: AuditEntry[] = [];

    for (const plan of postPlan.plans) {
      const { order, targetSchedule, expectedAmount, netPayable } = plan;
      const activeEntry = postActiveItems.get(order.id);
      const currentItem = activeEntry?.item ?? null;
      const currentBatch = activeEntry?.batch ?? null;

      // Frozen items are skipped completely (D19, D20, Q7b, P1).
      if (currentItem && (freezeByItemId.get(currentItem.id)?.isFrozen ?? false)) {
        continue;
      }

      const existingElig = postEligibility.get(order.id) ?? null;

      // Non-delivered orders: remove any unfrozen item; mark eligibility CANCELLED if order is CANCELLED.
      if (order.status !== 'DELIVERED') {
        if (currentItem && currentBatch) {
          await deletePayoutBatchItem(scope, currentItem.id);
          markBatchTouched(currentBatch);
          audits.push({
            entityType: 'payout_batch_item',
            entityId: currentItem.id,
            action: 'DELETE',
            beforeData: { batchId: currentBatch.id, orderId: order.id, expectedAmount: currentItem.expectedAmount },
            afterData: { reason: 'ORDER_NOT_DELIVERED' },
          });
        }
        if (existingElig && order.status === 'CANCELLED' && existingElig.status !== 'CANCELLED') {
          const updatedElig = await upsertPayoutEligibility(scope, {
            orderId: order.id,
            deliveredAt: existingElig.deliveredAt,
            eligibilityDate: existingElig.eligibilityDate,
            status: 'CANCELLED',
          });
          audits.push({
            entityType: 'payout_eligibility',
            entityId: updatedElig.id,
            action: 'UPDATE',
            beforeData: { status: existingElig.status },
            afterData: { orderId: order.id, status: 'CANCELLED' },
          });
        }
        continue;
      }

      // Q4a: zero-net delivered orders generate no eligibility row and no batch item, with an audit entry.
      if (netPayable === ZERO) {
        if (currentItem && currentBatch) {
          await deletePayoutBatchItem(scope, currentItem.id);
          markBatchTouched(currentBatch);
          audits.push({
            entityType: 'payout_batch_item',
            entityId: currentItem.id,
            action: 'DELETE',
            beforeData: { batchId: currentBatch.id, orderId: order.id, expectedAmount: currentItem.expectedAmount },
            afterData: { reason: 'ZERO_NET_PAYABLE' },
          });
        }
        if (existingElig) {
          await deletePayoutEligibilityByOrderId(scope, order.id);
          audits.push({
            entityType: 'payout_eligibility',
            entityId: existingElig.id,
            action: 'DELETE',
            beforeData: { orderId: order.id, status: existingElig.status },
            afterData: { reason: 'ZERO_NET_PAYABLE' },
          });
        }
        if (!alreadyZeroNetAudited.has(order.id)) {
          audits.push({
            entityType: 'order',
            entityId: order.id,
            action: 'PAYOUT_EXCLUDED_ZERO_NET',
            beforeData: null,
            afterData: {
              orderId: order.id,
              netPayableAmount: toDbMoney(ZERO),
              currency: order.currency,
              reason: 'ZERO_NET_PAYABLE',
            },
          });
        }
        continue;
      }

      const schedule = targetSchedule!;
      const deliveredAt = order.deliveredAt!;
      const eligibilityInstant = eligibilityInstantForOrder(schedule.eligibilityDate, business.timeZone, deliveredAt);

      let nextEligStatus: PayoutEligibilityStatus;
      if (existingElig?.status === 'ON_HOLD') {
        nextEligStatus = 'ON_HOLD';
      } else if (compareCalendarDates(today, schedule.eligibilityDate) >= 0) {
        nextEligStatus = 'ELIGIBLE';
      } else {
        nextEligStatus = 'PENDING';
      }

      const eligChanged = !existingElig
        || existingElig.status !== nextEligStatus
        || existingElig.deliveredAt.getTime() !== deliveredAt.getTime()
        || existingElig.eligibilityDate.getTime() !== eligibilityInstant.getTime()
        || existingElig.version === null;

      if (eligChanged) {
        const writtenElig = await upsertPayoutEligibility(scope, {
          orderId: order.id,
          deliveredAt,
          eligibilityDate: eligibilityInstant,
          status: nextEligStatus,
        });
        audits.push({
          entityType: 'payout_eligibility',
          entityId: writtenElig.id,
          action: existingElig ? 'UPDATE' : 'CREATE',
          beforeData: existingElig
            ? { status: existingElig.status, eligibilityDate: instantToZonedDate(existingElig.eligibilityDate, business.timeZone) }
            : null,
          afterData: { orderId: order.id, status: nextEligStatus, eligibilityDate: schedule.eligibilityDate },
        });
      }

      const shouldBeBatched = nextEligStatus === 'ELIGIBLE' && expectedAmount > ZERO;
      if (!shouldBeBatched) {
        // Not yet eligible, ON_HOLD, or Q4b zero expected amount: remove any unfrozen item.
        if (currentItem && currentBatch) {
          await deletePayoutBatchItem(scope, currentItem.id);
          markBatchTouched(currentBatch);
          audits.push({
            entityType: 'payout_batch_item',
            entityId: currentItem.id,
            action: 'DELETE',
            beforeData: { batchId: currentBatch.id, orderId: order.id, expectedAmount: currentItem.expectedAmount },
            afterData: {
              reason: nextEligStatus === 'ON_HOLD'
                ? 'ON_HOLD'
                : expectedAmount === ZERO
                  ? 'ZERO_EXPECTED_AMOUNT'
                  : 'NOT_YET_ELIGIBLE',
            },
          });
        }
        continue;
      }

      // Resolve or create destination batch D.
      const scheduleKey = `${schedule.expectedPayoutDate}|${order.currency}`;
      let destBatch = activeBatchesBySchedule.get(scheduleKey);
      if (!destBatch) {
        const created = await insertPayoutBatchIfAbsent(scope, {
          expectedPayoutDate: schedule.expectedPayoutDate,
          currency: order.currency,
        });
        if (!created) throw new ChunkRestartSignal('contended');
        destBatch = created;
        activeBatchesBySchedule.set(scheduleKey, created);
        markBatchTouched(created, true);
      }

      const expectedDb = toDbMoney(expectedAmount);
      if (!currentItem) {
        const inserted = await insertPayoutBatchItem(scope, {
          payoutBatchId: destBatch.id,
          orderId: order.id,
          expectedAmount: expectedDb,
          currency: order.currency,
        });
        markBatchTouched(destBatch);
        audits.push({
          entityType: 'payout_batch_item',
          entityId: inserted.id,
          action: 'CREATE',
          beforeData: null,
          afterData: {
            batchId: destBatch.id,
            orderId: order.id,
            expectedPayoutDate: schedule.expectedPayoutDate,
            expectedAmount: expectedDb,
            currency: order.currency,
          },
        });
      } else if (
        currentItem.payoutBatchId !== destBatch.id
        || parseDbMoney(currentItem.expectedAmount) !== expectedAmount
      ) {
        // Move or recompute in place, keeping `currentItem.id` (RF-1a, RF-6).
        await updatePayoutBatchItem(scope, currentItem.id, {
          payoutBatchId: destBatch.id,
          expectedAmount: expectedDb,
        });
        if (currentBatch) markBatchTouched(currentBatch);
        markBatchTouched(destBatch);
        audits.push({
          entityType: 'payout_batch_item',
          entityId: currentItem.id,
          action: 'UPDATE',
          beforeData: { batchId: currentItem.payoutBatchId, expectedAmount: currentItem.expectedAmount },
          afterData: {
            batchId: destBatch.id,
            expectedPayoutDate: schedule.expectedPayoutDate,
            expectedAmount: expectedDb,
          },
        });
      }
    }

    await reconcileTouchedBatches(scope, touchedBatches, audits);

    audits.push({
      entityType: 'payout_evaluation',
      entityId: runId,
      action: 'RUN_PROGRESS',
      beforeData: null,
      afterData: {
        runId,
        chunkIndex: String(chunkIndex),
        firstOrderId,
        lastOrderId,
        settingsVersion: runSettingsVersion,
        restarts: String(chunkRestarts),
      },
    });

    if (chunkIndex === totalChunks - 1) {
      audits.push({
        entityType: 'payout_evaluation',
        entityId: runId,
        action: 'RUN_COMPLETED',
        beforeData: null,
        afterData: {
          runId,
          settingsVersion: runSettingsVersion,
          chunks: String(totalChunks),
          orders: String(totalOrders),
        },
      });
    }

    await insertAuditLogs(scope, audits);
  });

  return { lastOrderId };
}

async function recordRunIncompleteSafely(params: {
  readonly db: Database;
  readonly tenant: TenantContext;
  readonly runId: string;
  readonly reason: string;
  readonly committedChunks: number;
  readonly completedThroughOrderId: string | null;
  readonly restarts: number;
}): Promise<void> {
  try {
    await runInTransaction(params.db, async (tx) => {
      const scope = tenantScope(tx, params.tenant);
      if (!await lockTenantForWrite(scope)) return;
      await insertAuditLogs(scope, [{
        entityType: 'payout_evaluation',
        entityId: params.runId,
        action: 'RUN_INCOMPLETE',
        beforeData: null,
        afterData: {
          runId: params.runId,
          reason: params.reason,
          committedChunks: String(params.committedChunks),
          completedThroughOrderId: params.completedThroughOrderId,
          restarts: String(params.restarts),
        },
      }]);
    });
  } catch {
    // Rev7 §7.4: if even RUN_INCOMPLETE cannot be written, readers treat RUN_STARTED without a terminal row as incomplete once stale or superseded.
  }
}

async function readRunSnapshot(db: Database, tenant: TenantContext): Promise<{
  readonly settingsVersion: string;
  readonly today: string;
  readonly orderIds: readonly string[];
}> {
  return runInTransaction(db, async (tx) => {
    const scope = tenantScope(tx, tenant);
    const settingRows = await lockPayoutSettingsForShare(scope);
    parseSettingsRows(settingRows);
    const [settingsVersion, business, clock, orderIds] = await Promise.all([
      readPayoutSettingsVersion(scope),
      loadBusinessContext(tx, tenant),
      readClockTimestampToken(scope),
      listEvaluationCandidateOrderIds(scope),
    ]);
    if (!settingsVersion) throw unprocessable('SETTINGS_UNAVAILABLE', 'Payout settings are not available.');
    return {
      settingsVersion,
      today: instantToZonedDate(clock.instant, business.timeZone),
      orderIds,
    };
  });
}

/**
 * On-demand payout eligibility and batch evaluation (D21, P11, Rev7 §7.2 & §7.4).
 */
export async function evaluatePayouts(db: Database, tenant: TenantContext): Promise<PayoutEvaluationSummary> {
  const runId = randomUUID();

  // `RUN_STARTED` in its own short transaction: R0b SHARE → R9 → insert (§7.4).
  const initial = await runInTransaction(db, async (tx) => {
    const scope = tenantScope(tx, tenant);
    const settingRows = await lockPayoutSettingsForShare(scope);
    parseSettingsRows(settingRows);
    if (!await lockTenantForWrite(scope)) throw notFound('Business');
    const [settingsVersion, business, clock, orderIds] = await Promise.all([
      readPayoutSettingsVersion(scope),
      loadBusinessContext(tx, tenant),
      readClockTimestampToken(scope),
      listEvaluationCandidateOrderIds(scope),
    ]);
    if (!settingsVersion) throw unprocessable('SETTINGS_UNAVAILABLE', 'Payout settings are not available.');
    await insertAuditLogs(scope, [{
      entityType: 'payout_evaluation',
      entityId: runId,
      action: 'RUN_STARTED',
      beforeData: null,
      afterData: { runId, settingsVersion, startedAt: clock.token },
    }]);
    return {
      settingsVersion,
      today: instantToZonedDate(clock.instant, business.timeZone),
      orderIds,
    };
  });

  let runSettingsVersion = initial.settingsVersion;
  let today = initial.today;
  let orderIds: readonly string[] = initial.orderIds;
  let totalRestarts = 0;
  const committedChunkIndices = new Set<number>();
  let completedThroughOrderId: string | null = null;

  try {
    // Full-pass loop: restarts from chunk 0 when payout settings change mid-run (§7.4).
    for (;;) {
      if (orderIds.length === 0) {
        try {
          await runInTransaction(db, async (tx) => {
            const scope = tenantScope(tx, tenant);
            const settingRows = await lockPayoutSettingsForShare(scope);
            parseSettingsRows(settingRows);
            if (!await payoutSettingsVersionMatches(scope, runSettingsVersion)) {
              throw new ChunkRestartSignal('settings_changed');
            }
            if (!await lockTenantForWrite(scope)) throw notFound('Business');
            await insertAuditLogs(scope, [{
              entityType: 'payout_evaluation',
              entityId: runId,
              action: 'RUN_COMPLETED',
              beforeData: null,
              afterData: { runId, settingsVersion: runSettingsVersion, chunks: '0', orders: '0' },
            }]);
          });
          return {
            runId,
            settingsVersion: runSettingsVersion,
            chunks: '0',
            orders: '0',
            restarts: String(totalRestarts),
            incomplete: false,
          };
        } catch (error) {
          if (error instanceof ChunkRestartSignal && error.kind === 'settings_changed') {
            if (totalRestarts >= MAX_EVALUATION_RESTARTS) {
              throw new EvaluationIncompleteError({
                code: 'SETTINGS_CHANGED_RETRY',
                message: 'Payout settings changed repeatedly during evaluation. Please run evaluation again.',
                runId,
                settingsVersion: runSettingsVersion,
                committedChunks: committedChunkIndices.size,
                completedThroughOrderId,
                restarts: totalRestarts,
              });
            }
            totalRestarts += 1;
            const refreshed = await readRunSnapshot(db, tenant);
            runSettingsVersion = refreshed.settingsVersion;
            today = refreshed.today;
            orderIds = refreshed.orderIds;
            continue;
          }
          throw error;
        }
      }

      const chunks: string[][] = [];
      for (let offset = 0; offset < orderIds.length; offset += EVALUATION_CHUNK_SIZE) {
        chunks.push(orderIds.slice(offset, offset + EVALUATION_CHUNK_SIZE));
      }

      let restartWholePass = false;
      for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
        const chunkOrderIds = chunks[chunkIndex]!;
        let chunkRestarts = 0;

        for (;;) {
          try {
            const done = await runSingleEvaluationChunk({
              db,
              tenant,
              runId,
              runSettingsVersion,
              today,
              chunkIndex,
              totalChunks: chunks.length,
              totalOrders: orderIds.length,
              chunkOrderIds,
              chunkRestarts,
            });
            committedChunkIndices.add(chunkIndex);
            if (!completedThroughOrderId || done.lastOrderId > completedThroughOrderId) {
              completedThroughOrderId = done.lastOrderId;
            }
            break;
          } catch (error) {
            if (error instanceof ChunkRestartSignal) {
              if (totalRestarts >= MAX_EVALUATION_RESTARTS) {
                const code = error.kind === 'settings_changed'
                  ? 'SETTINGS_CHANGED_RETRY'
                  : 'EVALUATION_CONTENDED_RETRY';
                const message = code === 'SETTINGS_CHANGED_RETRY'
                  ? 'Payout settings changed repeatedly during evaluation. Please run evaluation again.'
                  : 'Concurrent payout activity contended with evaluation. Please run evaluation again.';
                throw new EvaluationIncompleteError({
                  code,
                  message,
                  runId,
                  settingsVersion: runSettingsVersion,
                  committedChunks: committedChunkIndices.size,
                  completedThroughOrderId,
                  restarts: totalRestarts,
                });
              }
              totalRestarts += 1;
              chunkRestarts += 1;
              if (error.kind === 'settings_changed') {
                const refreshed = await readRunSnapshot(db, tenant);
                runSettingsVersion = refreshed.settingsVersion;
                today = refreshed.today;
                orderIds = refreshed.orderIds;
                restartWholePass = true;
                break;
              }
              continue;
            }
            throw error;
          }
        }

        if (restartWholePass) break;
      }

      if (!restartWholePass) {
        return {
          runId,
          settingsVersion: runSettingsVersion,
          chunks: String(chunks.length),
          orders: String(orderIds.length),
          restarts: String(totalRestarts),
          incomplete: false,
        };
      }
    }
  } catch (error) {
    const reason = error instanceof DomainError ? error.code : 'EVALUATION_FAILED';
    await recordRunIncompleteSafely({
      db,
      tenant,
      runId,
      reason,
      committedChunks: committedChunkIndices.size,
      completedThroughOrderId,
      restarts: totalRestarts,
    });
    throw error;
  }
}

// ------------------------------------------------ hold & release (§7.2, §8.1 RF-10)

async function buildOrderPayoutStateInScope(
  scope: TenantScope,
  order: OrderRow,
  timeZone: string,
  today: string,
  unchanged: boolean,
): Promise<OrderPayoutStateView> {
  const netPayable = parseDbMoney(order.netPayableAmount);
  if (order.status !== 'DELIVERED') {
    return {
      orderId: order.id,
      headlineStatus: 'NOT_DELIVERED',
      eligibilityStatus: null,
      eligibilityDate: null,
      version: null,
      batchId: null,
      expectedPayoutDate: null,
      batchEffectiveStatus: null,
      isMissing: false,
      expectedAmount: null,
      allocatedAmount: '0.00',
      outstandingAmount: null,
      currency: order.currency,
      isFrozen: false,
      freezeStatus: 'UNFROZEN',
      canHold: false,
      canRelease: false,
      holdBlockedReason: null,
      unchanged,
    };
  }

  if (netPayable === ZERO) {
    return {
      orderId: order.id,
      headlineStatus: 'EXCLUDED_ZERO_NET',
      eligibilityStatus: null,
      eligibilityDate: null,
      version: null,
      batchId: null,
      expectedPayoutDate: null,
      batchEffectiveStatus: null,
      isMissing: false,
      expectedAmount: null,
      allocatedAmount: '0.00',
      outstandingAmount: null,
      currency: order.currency,
      isFrozen: false,
      freezeStatus: 'UNFROZEN',
      canHold: false,
      canRelease: false,
      holdBlockedReason: 'Zero-net orders do not join payout batches.',
      unchanged,
    };
  }

  const [eligibility, activeItems, refundTotals] = await Promise.all([
    findPayoutEligibilityByOrderId(scope, order.id),
    findActiveItemsForOrders(scope, [order.id]),
    refundSummaryByOrder(scope, [order.id]),
  ]);

  if (!eligibility) {
    return {
      orderId: order.id,
      headlineStatus: 'NOT_EVALUATED',
      eligibilityStatus: null,
      eligibilityDate: null,
      version: null,
      batchId: null,
      expectedPayoutDate: null,
      batchEffectiveStatus: null,
      isMissing: false,
      expectedAmount: null,
      allocatedAmount: '0.00',
      outstandingAmount: null,
      currency: order.currency,
      isFrozen: false,
      freezeStatus: 'UNFROZEN',
      canHold: false,
      canRelease: false,
      holdBlockedReason: 'Evaluate payouts first to compute eligibility.',
      unchanged,
    };
  }

  const eligibilityDate = instantToZonedDate(eligibility.eligibilityDate, timeZone);
  const active = activeItems.get(order.id) ?? null;

  if (!active) {
    const refunds = parseDbMoney(refundTotals.get(order.id)?.unreversedRefunds ?? '0');
    const liveExpected = netPayable > refunds ? netPayable - refunds : ZERO;
    const headlineStatus: OrderPayoutHeadlineStatus = eligibility.status === 'ON_HOLD'
      ? 'ON_HOLD'
      : eligibility.status === 'PENDING'
        ? 'PENDING_DELAY'
        : liveExpected === ZERO
          ? 'ZERO_EXPECTED_AMOUNT'
          : 'NOT_EVALUATED';
    return {
      orderId: order.id,
      headlineStatus,
      eligibilityStatus: eligibility.status,
      eligibilityDate,
      version: eligibility.version,
      batchId: null,
      expectedPayoutDate: null,
      batchEffectiveStatus: null,
      isMissing: false,
      expectedAmount: liveExpected === ZERO ? '0.00' : formatMoney(liveExpected),
      allocatedAmount: '0.00',
      outstandingAmount: null,
      currency: order.currency,
      isFrozen: false,
      freezeStatus: 'UNFROZEN',
      canHold: eligibility.status !== 'ON_HOLD' && eligibility.version !== null,
      canRelease: eligibility.status === 'ON_HOLD' && eligibility.version !== null,
      holdBlockedReason: null,
      unchanged,
    };
  }

  const [freeze, allocations, batchItems] = await Promise.all([
    inspectItemFreeze(scope, active.item),
    allocationEvidenceByItemIds(scope, [active.item.id]),
    listPayoutBatchDetailItems(scope, active.batch.id),
  ]);
  const itemExpected = parseDbMoney(active.item.expectedAmount);
  const itemAllocated = parseDbMoney(allocations.get(active.item.id)?.allocatedAmount ?? '0');
  const itemOutstanding = itemExpected > itemAllocated ? itemExpected - itemAllocated : ZERO;

  let batchAllocatedScaled = ZERO;
  for (const row of batchItems) {
    batchAllocatedScaled += parseDbMoney(row.allocatedAmount);
  }
  const batchFigures = deriveBatchFigures({
    storedStatus: active.batch.status,
    expectedPayoutDate: active.batch.expectedPayoutDate,
    expectedTotalRaw: active.batch.expectedTotalAmount,
    allocatedTotalRaw: toDbMoney(batchAllocatedScaled),
    today,
  });

  let headlineStatus: OrderPayoutHeadlineStatus;
  if (itemOutstanding === ZERO && itemExpected > ZERO) {
    headlineStatus = 'PAID';
  } else if (batchFigures.isMissing && itemOutstanding > ZERO) {
    headlineStatus = 'MISSING';
  } else if (itemAllocated > ZERO && itemOutstanding > ZERO) {
    headlineStatus = 'SHORT';
  } else {
    headlineStatus = 'SCHEDULED';
  }

  return {
    orderId: order.id,
    headlineStatus,
    eligibilityStatus: eligibility.status,
    eligibilityDate,
    version: eligibility.version,
    batchId: active.batch.id,
    expectedPayoutDate: active.batch.expectedPayoutDate,
    batchEffectiveStatus: batchFigures.effectiveStatus,
    isMissing: batchFigures.isMissing && itemOutstanding > ZERO,
    expectedAmount: formatDbMoney(active.item.expectedAmount),
    allocatedAmount: formatMoney(itemAllocated),
    outstandingAmount: formatMoney(itemOutstanding),
    currency: active.item.currency,
    isFrozen: freeze.isFrozen,
    freezeStatus: freeze.status,
    canHold: !freeze.isFrozen && eligibility.status !== 'ON_HOLD' && eligibility.version !== null,
    canRelease: !freeze.isFrozen && eligibility.status === 'ON_HOLD' && eligibility.version !== null,
    holdBlockedReason: freeze.isFrozen ? 'This payout item is already frozen and cannot be placed on hold.' : null,
    unchanged,
  };
}

async function mutateOrderHoldState(
  db: Database,
  tenant: TenantContext,
  orderId: string,
  input: PayoutHoldReleaseInput,
  mode: 'HOLD' | 'RELEASE',
): Promise<OrderPayoutStateView> {
  let restarts = 0;
  for (;;) {
    try {
      return await runInTransaction(db, async (tx) => {
        const scope = tenantScope(tx, tenant);

        // 1. Rank R0b SHARE
        const settingRows = await lockPayoutSettingsForShare(scope);
        const settings = parseSettingsRows(settingRows);

        // 2. Rank R5 order FOR UPDATE
        const order = await findOrderForUpdate(scope, orderId);
        if (!order) throw notFound('Order');

        const business = await loadBusinessContext(tx, tenant);
        const clock = await readClockTimestampToken(scope);
        const today = instantToZonedDate(clock.instant, business.timeZone);

        if (order.status !== 'DELIVERED') {
          throw unprocessable('ORDER_NOT_DELIVERED', 'Only delivered orders participate in payout eligibility.');
        }
        if (!order.deliveredAt) {
          throw unprocessable('ORDER_DELIVERED_AT_MISSING', 'Delivered order is missing a delivery timestamp.');
        }
        const netPayable = parseDbMoney(order.netPayableAmount);
        if (netPayable === ZERO) {
          throw unprocessable('ORDER_ZERO_NET_PAYABLE', 'Zero-net orders do not join payout batches.');
        }

        const schedule = computePayoutSchedule({
          deliveredAt: order.deliveredAt,
          timeZone: business.timeZone,
          delayDays: settings.delayDays,
          weekday: settings.weekday,
        });

        const preActive = await findActiveItemsForOrders(scope, [order.id]);
        const preEntry = preActive.get(order.id) ?? null;
        const destTargets = mode === 'RELEASE'
          ? [{ expectedPayoutDate: schedule.expectedPayoutDate, currency: order.currency }]
          : [];
        const preDestBatches = await findActiveBatchesForSchedules(scope, destTargets);

        const batchIdsToLock = new Set<string>();
        const itemIdsToLock = new Set<string>();
        if (preEntry) {
          batchIdsToLock.add(preEntry.batch.id);
          itemIdsToLock.add(preEntry.item.id);
        }
        for (const dest of preDestBatches) batchIdsToLock.add(dest.id);

        // 3. Rank R7 batches FOR UPDATE in (expected_payout_date, id) order
        const lockedBatches = await lockPayoutBatchesForUpdate(scope, [...batchIdsToLock]);
        const lockedBatchIds = new Set(lockedBatches.map((batch) => batch.id));

        // 4. Rank R8 items FOR UPDATE
        const lockedItems = await lockPayoutBatchItemsForUpdate(scope, [...itemIdsToLock]);
        const lockedItemIds = new Set(lockedItems.map((item) => item.id));

        // 5. Rank R9 explicit tenant write lock
        if (!await lockTenantForWrite(scope)) throw notFound('Business');

        // 6. Post-R9 re-read verification
        const [eligibility, postActive, postDestBatches, refundTotals] = await Promise.all([
          findPayoutEligibilityByOrderId(scope, order.id),
          findActiveItemsForOrders(scope, [order.id]),
          findActiveBatchesForSchedules(scope, destTargets),
          refundSummaryByOrder(scope, [order.id]),
        ]);

        for (const locked of lockedBatches) {
          if (locked.status === 'CANCELLED') throw new ChunkRestartSignal('contended');
        }
        const activeEntry = postActive.get(order.id) ?? null;
        if (activeEntry && (!lockedItemIds.has(activeEntry.item.id) || !lockedBatchIds.has(activeEntry.batch.id))) {
          throw new ChunkRestartSignal('contended');
        }
        for (const dest of postDestBatches) {
          if (!lockedBatchIds.has(dest.id)) throw new ChunkRestartSignal('contended');
          if (dest.status !== 'EXPECTED') {
            throw conflict('PAYOUT_BATCH_INVALID_STATUS', 'Target payout batch has an invalid stored status.');
          }
        }

        if (!eligibility || !eligibility.version) {
          throw conflict('PAYOUT_ELIGIBILITY_NOT_EVALUATED', 'Evaluate payouts before holding or releasing this order.');
        }

        // Q7f: a hold (or release) on an already-frozen batch item answers 409 and writes nothing.
        if (activeEntry) {
          const freeze = await inspectItemFreeze(scope, activeEntry.item);
          if (freeze.isFrozen) {
            throw conflict('PAYOUT_ITEM_FROZEN', 'This payout item is already frozen and cannot be placed on hold.');
          }
        }

        const alreadyInTargetState = mode === 'HOLD'
          ? (eligibility.status === 'ON_HOLD' && activeEntry === null)
          : (eligibility.status !== 'ON_HOLD');

        if (alreadyInTargetState) {
          return buildOrderPayoutStateInScope(scope, order, business.timeZone, today, true);
        }

        const versionMatches = await payoutEligibilityVersionMatches(scope, order.id, input.expectedVersion);
        if (!versionMatches) {
          throw conflict(
            'PAYOUT_HOLD_VERSION_CONFLICT',
            'This order’s payout eligibility changed. Reload the order and try again.',
            ['expectedVersion'],
          );
        }

        const eligibilityInstant = eligibilityInstantForOrder(schedule.eligibilityDate, business.timeZone, order.deliveredAt);
        const touchedBatches = new Map<string, TouchedBatchRecord>();
        const markBatchTouched = (batch: PayoutBatchRow, createdInTx = false) => {
          const existing = touchedBatches.get(batch.id);
          touchedBatches.set(batch.id, { batch, createdInTx: (existing?.createdInTx ?? false) || createdInTx });
        };
        const audits: AuditEntry[] = [];

        if (mode === 'HOLD') {
          const updatedElig = await upsertPayoutEligibility(scope, {
            orderId: order.id,
            deliveredAt: order.deliveredAt,
            eligibilityDate: eligibilityInstant,
            status: 'ON_HOLD',
          });
          audits.push({
            entityType: 'payout_eligibility',
            entityId: updatedElig.id,
            action: 'HOLD',
            beforeData: { status: eligibility.status, eligibilityDate: instantToZonedDate(eligibility.eligibilityDate, business.timeZone) },
            afterData: { orderId: order.id, status: 'ON_HOLD', eligibilityDate: schedule.eligibilityDate },
          });

          if (activeEntry) {
            await deletePayoutBatchItem(scope, activeEntry.item.id);
            markBatchTouched(activeEntry.batch);
            audits.push({
              entityType: 'payout_batch_item',
              entityId: activeEntry.item.id,
              action: 'DELETE',
              beforeData: { batchId: activeEntry.batch.id, orderId: order.id, expectedAmount: activeEntry.item.expectedAmount },
              afterData: { reason: 'ON_HOLD' },
            });
          }
        } else {
          const nextStatus: PayoutEligibilityStatus = compareCalendarDates(today, schedule.eligibilityDate) >= 0
            ? 'ELIGIBLE'
            : 'PENDING';
          const updatedElig = await upsertPayoutEligibility(scope, {
            orderId: order.id,
            deliveredAt: order.deliveredAt,
            eligibilityDate: eligibilityInstant,
            status: nextStatus,
          });
          audits.push({
            entityType: 'payout_eligibility',
            entityId: updatedElig.id,
            action: 'RELEASE',
            beforeData: { status: eligibility.status },
            afterData: { orderId: order.id, status: nextStatus, eligibilityDate: schedule.eligibilityDate },
          });

          const refunds = parseDbMoney(refundTotals.get(order.id)?.unreversedRefunds ?? '0');
          const expectedAmount = netPayable > refunds ? netPayable - refunds : ZERO;
          const shouldBatch = nextStatus === 'ELIGIBLE' && expectedAmount > ZERO;

          if (!shouldBatch) {
            if (activeEntry) {
              await deletePayoutBatchItem(scope, activeEntry.item.id);
              markBatchTouched(activeEntry.batch);
              audits.push({
                entityType: 'payout_batch_item',
                entityId: activeEntry.item.id,
                action: 'DELETE',
                beforeData: { batchId: activeEntry.batch.id, orderId: order.id, expectedAmount: activeEntry.item.expectedAmount },
                afterData: { reason: expectedAmount === ZERO ? 'ZERO_EXPECTED_AMOUNT' : 'NOT_YET_ELIGIBLE' },
              });
            }
          } else {
            let destBatch = postDestBatches.find(
              (batch) => batch.expectedPayoutDate === schedule.expectedPayoutDate && batch.currency === order.currency,
            );
            if (!destBatch) {
              const created = await insertPayoutBatchIfAbsent(scope, {
                expectedPayoutDate: schedule.expectedPayoutDate,
                currency: order.currency,
              });
              if (!created) throw new ChunkRestartSignal('contended');
              destBatch = created;
              markBatchTouched(created, true);
            }

            const expectedDb = toDbMoney(expectedAmount);
            if (!activeEntry) {
              const inserted = await insertPayoutBatchItem(scope, {
                payoutBatchId: destBatch.id,
                orderId: order.id,
                expectedAmount: expectedDb,
                currency: order.currency,
              });
              markBatchTouched(destBatch);
              audits.push({
                entityType: 'payout_batch_item',
                entityId: inserted.id,
                action: 'CREATE',
                beforeData: null,
                afterData: {
                  batchId: destBatch.id,
                  orderId: order.id,
                  expectedPayoutDate: schedule.expectedPayoutDate,
                  expectedAmount: expectedDb,
                  currency: order.currency,
                },
              });
            } else if (
              activeEntry.item.payoutBatchId !== destBatch.id
              || parseDbMoney(activeEntry.item.expectedAmount) !== expectedAmount
            ) {
              await updatePayoutBatchItem(scope, activeEntry.item.id, {
                payoutBatchId: destBatch.id,
                expectedAmount: expectedDb,
              });
              markBatchTouched(activeEntry.batch);
              markBatchTouched(destBatch);
              audits.push({
                entityType: 'payout_batch_item',
                entityId: activeEntry.item.id,
                action: 'UPDATE',
                beforeData: { batchId: activeEntry.item.payoutBatchId, expectedAmount: activeEntry.item.expectedAmount },
                afterData: { batchId: destBatch.id, expectedPayoutDate: schedule.expectedPayoutDate, expectedAmount: expectedDb },
              });
            }
          }
        }

        await reconcileTouchedBatches(scope, touchedBatches, audits);
        await insertAuditLogs(scope, audits);
        return buildOrderPayoutStateInScope(scope, order, business.timeZone, today, false);
      });
    } catch (error) {
      if (error instanceof ChunkRestartSignal) {
        if (restarts >= MAX_EVALUATION_RESTARTS) {
          throw conflict('EVALUATION_CONTENDED_RETRY', 'Concurrent payout activity contended with this action. Please try again.');
        }
        restarts += 1;
        continue;
      }
      throw error;
    }
  }
}

export function holdOrderPayout(
  db: Database,
  tenant: TenantContext,
  orderId: string,
  input: PayoutHoldReleaseInput,
): Promise<OrderPayoutStateView> {
  return mutateOrderHoldState(db, tenant, orderId, input, 'HOLD');
}

export function releaseOrderPayout(
  db: Database,
  tenant: TenantContext,
  orderId: string,
  input: PayoutHoldReleaseInput,
): Promise<OrderPayoutStateView> {
  return mutateOrderHoldState(db, tenant, orderId, input, 'RELEASE');
}

// ------------------------------------------------ read queries

export async function getOrderPayoutState(
  db: Database,
  tenant: TenantContext,
  orderId: string,
): Promise<OrderPayoutStateView> {
  const scope = tenantScope(db, tenant);
  const [business, order, clock] = await Promise.all([
    loadBusinessContext(db, tenant),
    findOrderById(scope, orderId),
    readClockTimestampToken(scope),
  ]);
  if (!order) throw notFound('Order');
  const today = instantToZonedDate(clock.instant, business.timeZone);
  return buildOrderPayoutStateInScope(scope, order, business.timeZone, today, false);
}

export interface PayoutBatchesListResponse {
  readonly batches: Page<PayoutBatchListItem>;
  readonly evaluationStatus: PayoutEvaluationStatusView;
  readonly settings: {
    readonly payoutEligibilityDelayDays: number;
    readonly payoutWeekday: PayoutWeekday;
    readonly version: string;
  };
}

export async function listPayoutBatches(
  db: Database,
  tenant: TenantContext,
  request: PageRequest,
): Promise<PayoutBatchesListResponse> {
  const scope = tenantScope(db, tenant);
  const [business, clock, rows, total, settingRows, settingsVersion, evalRecords] = await Promise.all([
    loadBusinessContext(db, tenant),
    readClockTimestampToken(scope),
    listPayoutBatchRows(scope, request, false),
    countPayoutBatches(scope, false),
    readPayoutSettingRows(scope),
    readPayoutSettingsVersion(scope),
    listPayoutEvaluationAuditRecords(scope, EVALUATION_RUN_STALE_AFTER_MINUTES),
  ]);
  if (!settingsVersion) throw unprocessable('SETTINGS_UNAVAILABLE', 'Payout settings are not available.');
  const parsedSettings = parseSettingsRows(settingRows);
  const today = instantToZonedDate(clock.instant, business.timeZone);

  const items: PayoutBatchListItem[] = rows.map((entry) => {
    const figures = deriveBatchFigures({
      storedStatus: entry.batch.status,
      expectedPayoutDate: entry.batch.expectedPayoutDate,
      expectedTotalRaw: entry.batch.expectedTotalAmount,
      allocatedTotalRaw: entry.allocatedTotal,
      today,
    });
    return {
      id: entry.batch.id,
      expectedPayoutDate: entry.batch.expectedPayoutDate,
      storedStatus: entry.batch.status,
      effectiveStatus: figures.effectiveStatus,
      isMissing: figures.isMissing,
      currency: entry.batch.currency,
      itemCount: entry.itemCount,
      expectedTotalAmount: figures.expectedTotalAmount,
      allocatedTotalAmount: figures.allocatedTotalAmount,
      outstandingAmount: figures.outstandingAmount,
    };
  });

  return {
    batches: toPage(items, request, total),
    evaluationStatus: deriveEvaluationStatusFromRecords(evalRecords, settingsVersion),
    settings: {
      payoutEligibilityDelayDays: parsedSettings.delayDays,
      payoutWeekday: parsedSettings.weekday,
      version: settingsVersion,
    },
  };
}

export async function getPayoutBatchDetail(
  db: Database,
  tenant: TenantContext,
  batchId: string,
): Promise<PayoutBatchDetailView> {
  const scope = tenantScope(db, tenant);
  const [business, clock, batch] = await Promise.all([
    loadBusinessContext(db, tenant),
    readClockTimestampToken(scope),
    findPayoutBatchById(scope, batchId),
  ]);
  if (!batch) throw notFound('Payout batch');
  const today = instantToZonedDate(clock.instant, business.timeZone);
  const detailRows = await listPayoutBatchDetailItems(scope, batch.id);
  const itemRows: PayoutBatchItemRow[] = detailRows.map((row) => row.item);
  const freezeMap = await inspectItemsFreeze(scope, itemRows);

  let allocatedTotalScaled = ZERO;
  for (const row of detailRows) {
    allocatedTotalScaled += parseDbMoney(row.allocatedAmount);
  }
  const batchFigures = deriveBatchFigures({
    storedStatus: batch.status,
    expectedPayoutDate: batch.expectedPayoutDate,
    expectedTotalRaw: batch.expectedTotalAmount,
    allocatedTotalRaw: toDbMoney(allocatedTotalScaled),
    today,
  });

  const items: PayoutBatchItemView[] = detailRows.map((row) => {
    const expected = parseDbMoney(row.item.expectedAmount);
    const allocated = parseDbMoney(row.allocatedAmount);
    const outstanding = expected > allocated ? expected - allocated : ZERO;
    const freeze = freezeMap.get(row.item.id);
    return {
      id: row.item.id,
      orderId: row.item.orderId,
      etsyOrderId: row.etsyOrderId,
      orderDate: instantToZonedDate(row.orderDate, business.timeZone),
      deliveredDate: row.deliveredAt ? instantToZonedDate(row.deliveredAt, business.timeZone) : null,
      eligibilityDate: row.eligibilityDate ? instantToZonedDate(row.eligibilityDate, business.timeZone) : null,
      netPayableAmount: formatDbMoney(row.netPayableAmount),
      expectedAmount: formatMoney(expected),
      allocatedAmount: formatMoney(allocated),
      outstandingAmount: formatMoney(outstanding),
      currency: row.item.currency,
      isFrozen: freeze?.isFrozen ?? false,
      freezeStatus: freeze?.status ?? 'UNFROZEN',
    };
  });

  return {
    batch: {
      id: batch.id,
      expectedPayoutDate: batch.expectedPayoutDate,
      storedStatus: batch.status,
      effectiveStatus: batchFigures.effectiveStatus,
      isMissing: batchFigures.isMissing,
      currency: batch.currency,
      itemCount: items.length,
      expectedTotalAmount: batchFigures.expectedTotalAmount,
      allocatedTotalAmount: batchFigures.allocatedTotalAmount,
      outstandingAmount: batchFigures.outstandingAmount,
    },
    items,
  };
}
