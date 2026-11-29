import 'server-only';
import { readJsonBody } from '@/server/http/body';
import { jsonResponse } from '@/server/http/responses';
import type { TenantRouteContext } from '@/server/http/routes';
import { createRefund, createRefundSchema, getRefundDetail, reverseRefund, reverseRefundSchema } from '@/server/refunds/service';
import type { RefundParams } from './params';

/** POST /api/v1/refunds: 201 with the recorded refund; it is posted to the ledger in the same transaction (there is no draft). */
export async function postCreateRefund({ deps, request, tenant }: TenantRouteContext): Promise<Response> {
  const input = await readJsonBody(request, createRefundSchema);
  const result = await createRefund(deps.db, tenant, input);
  return jsonResponse({ ...result.detail, exceedsNetPayable: result.exceedsNetPayable }, 201);
}

/** GET /api/v1/refunds/:refundId */
export async function getRefund({ deps, tenant, params }: TenantRouteContext<RefundParams>): Promise<Response> {
  return jsonResponse(await getRefundDetail(deps.db, tenant, params.refundId), 200);
}

/** POST /api/v1/refunds/:refundId/reverse: exact opposite posting; a reason is required. */
export async function postReverseRefund({ deps, request, tenant, params }: TenantRouteContext<RefundParams>): Promise<Response> {
  const input = await readJsonBody(request, reverseRefundSchema);
  const result = await reverseRefund(deps.db, tenant, params.refundId, input);
  return jsonResponse({ ...result.detail, alreadyReversed: result.alreadyReversed }, 200);
}
