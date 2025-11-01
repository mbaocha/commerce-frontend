// Server component: fetch initial step and pass to client component to avoid flicker
import DashboardIndexPage from '@/app/[locale]/(auth)/dashboard/page';
import { auth } from '@clerk/nextjs/server';
import { db } from '@/libs/DB';
import { organizationsSchema } from '@/models/Schema';
import { eq } from 'drizzle-orm';

export default async function OnboardingIndexPage() {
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


