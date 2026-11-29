import { postCreateSupplierRefund } from '@/server/api/supplier-refunds';
import { tenantRoute } from '@/server/http/routes';

export const POST = tenantRoute(postCreateSupplierRefund);
