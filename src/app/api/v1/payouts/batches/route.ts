import { getPayoutBatches } from '@/server/api/payouts';
import { tenantRoute } from '@/server/http/routes';

export const GET = tenantRoute(getPayoutBatches);
