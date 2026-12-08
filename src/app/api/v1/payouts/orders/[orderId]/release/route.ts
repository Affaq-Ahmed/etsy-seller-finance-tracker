import { orderParamsSchema } from '@/server/api/params';
import { postReleaseOrderPayout } from '@/server/api/payouts';
import { tenantRoute } from '@/server/http/routes';

export const POST = tenantRoute(postReleaseOrderPayout, { params: orderParamsSchema });
