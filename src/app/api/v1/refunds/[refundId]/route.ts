import { getRefund } from '@/server/api/refunds';
import { refundParamsSchema } from '@/server/api/params';
import { tenantRoute } from '@/server/http/routes';

export const GET = tenantRoute(getRefund, { params: refundParamsSchema });
