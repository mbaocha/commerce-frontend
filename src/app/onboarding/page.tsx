// Server page: render onboarding dashboard at bare /onboarding without forcing locale
import { auth } from '@clerk/nextjs/server';
import { eq } from 'drizzle-orm';

import DashboardIndexPage from '@/features/onboarding/DashboardIndexPage';
import { db } from '@/libs/DB';
import { organizationsSchema } from '@/models/Schema';

export default async function OnboardingRootPage() {
  let initialStep: string | null = null;
  try {
    const { userId } = await auth();
    if (userId) {
      const [org] = await db
        .select({
          currentOnboardingStep: organizationsSchema.currentOnboardingStep,
          onboardingCompletedAt: organizationsSchema.onboardingCompletedAt,
        })
        .from(organizationsSchema)
        .where(eq(organizationsSchema.userId, userId))
        .limit(1);

      const step = (org as any)?.currentOnboardingStep;
      initialStep = step ?? null;
    }
  } catch {}
  return <DashboardIndexPage initialStep={initialStep} />;
}
