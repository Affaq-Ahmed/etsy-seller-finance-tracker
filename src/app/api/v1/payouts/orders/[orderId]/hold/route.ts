import { orderParamsSchema } from '@/server/api/params';
import { postHoldOrderPayout } from '@/server/api/payouts';
import { tenantRoute } from '@/server/http/routes';

export const POST = tenantRoute(postHoldOrderPayout, { params: orderParamsSchema });
