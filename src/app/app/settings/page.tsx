import { Suspense } from 'react';
import type { Metadata } from 'next';
import { PayoutSettingsForm } from '@/components/settings/payout-settings-form';
import { PageHeader } from '@/components/ui/primitives';
import { requireTenant } from '@/server/auth/page-guards';
import { getContainer } from '@/server/container';
import { getPayoutSettings } from '@/server/settings/service';

export const metadata: Metadata = { title: 'Payout settings' };

export default function PayoutSettingsPage() {
  return (
    <Suspense fallback={<p>Loading…</p>}>
      <SettingsContent />
    </Suspense>
  );
}

async function SettingsContent() {
  const tenant = await requireTenant();
  const settings = await getPayoutSettings(getContainer().db, tenant);
  return (
    <>
      <PageHeader title="Payout settings" description="How long after delivery an order can join an expected payout, and which weekday that batch uses. Saving does not evaluate eligibility." />
      <PayoutSettingsForm delayDays={settings.payoutEligibilityDelayDays} weekday={settings.payoutWeekday} version={settings.version} />
    </>
  );
}
