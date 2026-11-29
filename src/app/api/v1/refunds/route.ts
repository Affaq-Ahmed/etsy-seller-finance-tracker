import { postCreateRefund } from '@/server/api/refunds';
import { tenantRoute } from '@/server/http/routes';

export const POST = tenantRoute(postCreateRefund);
