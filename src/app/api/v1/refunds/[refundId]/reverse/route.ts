import { postReverseRefund } from '@/server/api/refunds';
import { refundParamsSchema } from '@/server/api/params';
import { tenantRoute } from '@/server/http/routes';

export const POST = tenantRoute(postReverseRefund, { params: refundParamsSchema });
