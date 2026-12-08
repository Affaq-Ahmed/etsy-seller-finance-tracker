import 'server-only';
import { z } from 'zod';
import { readJsonBody } from '@/server/http/body';
import { parsePageRequest } from '@/server/http/pagination';
import { jsonResponse } from '@/server/http/responses';
import type { TenantRouteContext } from '@/server/http/routes';
import {
  evaluatePayouts,
  EvaluationIncompleteError,
  getPayoutBatchDetail,
  holdOrderPayout,
  listPayoutBatches,
  payoutHoldReleaseSchema,
  releaseOrderPayout,
} from '@/server/payouts/service';
import type { OrderParams, PayoutBatchParams } from './params';

const emptyEvaluateBodySchema = z.strictObject({});

/**
 * POST /api/v1/payouts/evaluate
 * Evaluates payout eligibility and groups eligible orders into expected payout batches on demand.
 * Accepts either no body or `{}`; rejects unknown/forged keys with 400.
 */
export async function postEvaluatePayouts({ deps, request, tenant }: TenantRouteContext): Promise<Response> {
  const hasContentType = (request.headers.get('content-type') ?? '').trim().length > 0;
  const declaredLength = Number(request.headers.get('content-length') ?? '0');
  if (hasContentType || declaredLength > 0) {
    const clone = request.clone();
    const rawText = await clone.text();
    if (rawText.trim().length > 0 || hasContentType) {
      await readJsonBody(request, emptyEvaluateBodySchema);
    }
  }
  try {
    return jsonResponse(await evaluatePayouts(deps.db, tenant), 200);
  } catch (error) {
    if (error instanceof EvaluationIncompleteError) {
      return jsonResponse({
        error: { code: error.code, message: error.message },
        runId: error.runId,
        settingsVersion: error.settingsVersion,
        committedChunks: error.committedChunks,
        completedThroughOrderId: error.completedThroughOrderId,
        restarts: error.restarts,
        incomplete: true,
      }, 409);
    }
    throw error;
  }
}

/** GET /api/v1/payouts/batches */
export async function getPayoutBatches({ deps, request, tenant }: TenantRouteContext): Promise<Response> {
  return jsonResponse(await listPayoutBatches(deps.db, tenant, parsePageRequest(request.url)), 200);
}

/** GET /api/v1/payouts/batches/:batchId */
export async function getPayoutBatch({
  deps,
  tenant,
  params,
}: TenantRouteContext<PayoutBatchParams>): Promise<Response> {
  return jsonResponse(await getPayoutBatchDetail(deps.db, tenant, params.batchId), 200);
}

/** POST /api/v1/payouts/orders/:orderId/hold */
export async function postHoldOrderPayout({
  deps,
  request,
  tenant,
  params,
}: TenantRouteContext<OrderParams>): Promise<Response> {
  const input = await readJsonBody(request, payoutHoldReleaseSchema);
  return jsonResponse(await holdOrderPayout(deps.db, tenant, params.orderId, input), 200);
}

/** POST /api/v1/payouts/orders/:orderId/release */
export async function postReleaseOrderPayout({
  deps,
  request,
  tenant,
  params,
}: TenantRouteContext<OrderParams>): Promise<Response> {
  const input = await readJsonBody(request, payoutHoldReleaseSchema);
  return jsonResponse(await releaseOrderPayout(deps.db, tenant, params.orderId, input), 200);
}
