// Server component: fetch initial step and pass to client component to avoid flicker
import DashboardIndexPage from '@/app/[locale]/(auth)/dashboard/page';
import { auth } from '@clerk/nextjs/server';
import { db } from '@/libs/DB';
import { organizationsSchema } from '@/models/Schema';
import { eq } from 'drizzle-orm';

export default async function OnboardingIndexPage(props: {
  params: { locale: string };
  searchParams: { session_id?: string; step?: string; plan?: string };
}) {
  let initialStep: string | null = null;
  
  // If returning from payment with onboard step, set step immediately from URL
  if (props.searchParams?.session_id && props.searchParams?.step === 'onboard') {
    initialStep = 'onboard';
    return <DashboardIndexPage initialStep={initialStep} />;
  }
  
  // Otherwise, get from database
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


