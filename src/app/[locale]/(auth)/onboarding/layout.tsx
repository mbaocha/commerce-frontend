// Re-export the dashboard layout and metadata for onboarding.
export { default, generateMetadata } from '@/app/[locale]/(auth)/dashboard/layout';

// Route segment config must be defined directly, not re-exported
export const dynamic = 'force-dynamic';


