import { postEvaluatePayouts } from '@/server/api/payouts';
import { tenantRoute } from '@/server/http/routes';

export const POST = tenantRoute(postEvaluatePayouts);
