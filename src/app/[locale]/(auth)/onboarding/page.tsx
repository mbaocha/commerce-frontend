// Server component: fetch initial step and pass to client component to avoid flicker
import { auth } from '@clerk/nextjs/server';
import { redirect } from 'next/navigation';

import DashboardIndexPage from '@/features/onboarding/DashboardIndexPage';
import { getI18nPath } from '@/utils/Helpers';
import { getOrganization } from '@/utils/organization';

export default async function OnboardingIndexPage(props: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<{ session_id?: string; step?: string; plan?: string }>;
}) {
  const searchParams = await props.searchParams;
  let initialStep: string | null = null;

  // If returning from payment with onboard step, set step immediately from URL
  if (searchParams?.session_id && searchParams?.step === 'onboard') {
    initialStep = 'onboard';
    return <DashboardIndexPage initialStep={initialStep} />;
  }

  const { userId, orgId } = await auth();
  const organization = userId ? await getOrganization() : null;
  // Keep the existing appointment flow for an already-unlinked legacy profile.
  if (userId && !orgId && (!organization || organization.clerkOrgId)) {
    redirect(getI18nPath('/onboarding/organization-selection', (await props.params).locale));
  }
  return <DashboardIndexPage key={orgId ?? organization?.id} initialStep={organization?.currentOnboardingStep ?? null} />;
}
