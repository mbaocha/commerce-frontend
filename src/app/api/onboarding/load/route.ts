import { auth } from '@clerk/nextjs/server';
import { NextResponse } from 'next/server';

import { getOrganization } from '@/utils/organization';

export async function GET() {
  try {
    const { userId, orgId: activeOrgId } = await auth();
    if (!userId) {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    }

    if (activeOrgId && !await getOrganization()) {
      return NextResponse.json({ success: false, error: 'Unauthorized organization' }, { status: 403 });
    }

    console.log('[batch-load] start userId=', userId);
    // Load from consolidated availability_settings table
    const [
      orgResult,
      availabilityResult,
      holidaysResult,
      staffResult,
      servicesResult,
      paymentsResult,
      faqTemplatesResult,
      faqAnswersResult,
    ] = await Promise.all([
      import('@/app/actions/organization').then(m => m.loadOrganization()),
      import('@/app/actions/availability-settings').then(m => m.loadAvailabilitySettingsAction()),
      import('@/app/actions/holidays').then(m => m.loadHolidays()),
      import('@/app/actions/staff').then(m => m.loadStaff()),
      import('@/app/actions/services').then(m => m.loadServices()),
      import('@/app/actions/payments').then(m => m.loadPayments()),
      import('@/app/actions/faqs').then(m => m.loadFAQTemplates('general')),
      import('@/app/actions/faqs').then(m => m.loadFAQAnswers()),
    ]);
    const orgId = (orgResult?.data as any)?.id;
    const availabilityData = availabilityResult?.success && availabilityResult?.data ? availabilityResult.data : null;
    console.log('[batch-load] orgId=', orgId, 'services.len=', Array.isArray(servicesResult?.data) ? servicesResult?.data.length : 'NA');

    // Provision Stripe Connect account for any completed org that doesn't have one yet
    const orgData = orgResult?.data as any;
    const completedSteps = new Set(['success', 'onboard']);
    if (completedSteps.has(orgData?.currentOnboardingStep) && !orgData?.stripeConnectAccountId) {
      const { ensureStripeConnectAccount } = await import('@/app/actions/organization');
      const result = await ensureStripeConnectAccount();
      if (result.accountId) {
        orgData.stripeConnectAccountId = result.accountId;
      }
    }

    return NextResponse.json({
      success: true,
      data: {
        organization: orgResult?.data ?? null,
        businessHours: availabilityData?.businessHours ?? [],
        bookingRules: availabilityData?.bookingRules ?? null,
        holidays: holidaysResult?.data ?? [],
        staff: staffResult?.data ?? [],
        services: servicesResult?.data ?? [],
        cancellationRules: availabilityData?.cancellationRules ?? null,
        payments: paymentsResult?.data ?? null,
        faqTemplates: faqTemplatesResult?.data ?? [],
        faqAnswers: faqAnswersResult?.data ?? [],
      },
    });
  } catch (error) {
    console.error('batch-load error:', error);
    return NextResponse.json({ success: false, error: 'Failed to load onboarding data' }, { status: 500 });
  }
}
