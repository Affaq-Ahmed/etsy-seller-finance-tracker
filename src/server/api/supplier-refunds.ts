import 'server-only';
import { readJsonBody } from '@/server/http/body';
import { jsonResponse } from '@/server/http/responses';
import type { TenantRouteContext } from '@/server/http/routes';
import {
  createSupplierRefund, createSupplierRefundSchema, getSupplierRefundDetail, reverseSupplierRefund, reverseSupplierRefundSchema,
} from '@/server/supplier-refunds/service';
import type { SupplierRefundParams } from './params';

/** POST /api/v1/supplier-refunds: 201 with the recorded refund; it is posted to the ledger in the same transaction (there is no draft). */
export async function postCreateSupplierRefund({ deps, request, tenant }: TenantRouteContext): Promise<Response> {
  const input = await readJsonBody(request, createSupplierRefundSchema);
  const result = await createSupplierRefund(deps.db, tenant, input);
  return jsonResponse(result.detail, 201);
}

/** GET /api/v1/supplier-refunds/:supplierRefundId */
export async function getSupplierRefund({ deps, tenant, params }: TenantRouteContext<SupplierRefundParams>): Promise<Response> {
  return jsonResponse(await getSupplierRefundDetail(deps.db, tenant, params.supplierRefundId), 200);
}

/** POST /api/v1/supplier-refunds/:supplierRefundId/reverse: exact opposite posting; a reason is required. */
export async function postReverseSupplierRefund({ deps, request, tenant, params }: TenantRouteContext<SupplierRefundParams>): Promise<Response> {
  const input = await readJsonBody(request, reverseSupplierRefundSchema);
  const result = await reverseSupplierRefund(deps.db, tenant, params.supplierRefundId, input);
  return jsonResponse({ ...result.detail, alreadyReversed: result.alreadyReversed }, 200);
}
