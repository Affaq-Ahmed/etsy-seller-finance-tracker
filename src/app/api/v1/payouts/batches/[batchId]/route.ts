import { payoutBatchParamsSchema } from '@/server/api/params';
import { getPayoutBatch } from '@/server/api/payouts';
import { tenantRoute } from '@/server/http/routes';

export const GET = tenantRoute(getPayoutBatch, { params: payoutBatchParamsSchema });
