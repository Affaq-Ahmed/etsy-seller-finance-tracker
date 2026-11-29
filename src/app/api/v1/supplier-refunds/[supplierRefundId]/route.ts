import { getSupplierRefund } from '@/server/api/supplier-refunds';
import { supplierRefundParamsSchema } from '@/server/api/params';
import { tenantRoute } from '@/server/http/routes';

export const GET = tenantRoute(getSupplierRefund, { params: supplierRefundParamsSchema });
