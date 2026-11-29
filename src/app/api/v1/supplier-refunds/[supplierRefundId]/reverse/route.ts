import { postReverseSupplierRefund } from '@/server/api/supplier-refunds';
import { supplierRefundParamsSchema } from '@/server/api/params';
import { tenantRoute } from '@/server/http/routes';

export const POST = tenantRoute(postReverseSupplierRefund, { params: supplierRefundParamsSchema });
