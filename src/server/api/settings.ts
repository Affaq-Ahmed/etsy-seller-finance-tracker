import 'server-only';
import { getPayoutSettings, updatePayoutSettings, updatePayoutSettingsSchema } from '@/server/settings/service';
import { readJsonBody } from '@/server/http/body';
import { jsonResponse } from '@/server/http/responses';
import type { TenantRouteContext } from '@/server/http/routes';

/** GET /api/v1/settings/payouts */
export async function getPayoutSettingsRoute({ deps, tenant }: TenantRouteContext): Promise<Response> {
  return jsonResponse(await getPayoutSettings(deps.db, tenant), 200);
}

/** PATCH /api/v1/settings/payouts. A stale version answers 409 and writes nothing. */
export async function patchPayoutSettings({ deps, request, tenant }: TenantRouteContext): Promise<Response> {
  const input = await readJsonBody(request, updatePayoutSettingsSchema);
  return jsonResponse(await updatePayoutSettings(deps.db, tenant, input), 200);
}
