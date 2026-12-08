import { getPayoutSettingsRoute, patchPayoutSettings } from '@/server/api/settings';
import { tenantRoute } from '@/server/http/routes';

export const GET = tenantRoute(getPayoutSettingsRoute);
export const PATCH = tenantRoute(patchPayoutSettings);
