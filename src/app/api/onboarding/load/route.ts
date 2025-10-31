import { NextResponse } from 'next/server';
import { auth } from '@clerk/nextjs/server';

export async function GET() {
  try {
    const { userId } = await auth();
    if (!userId) {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    }

    console.log('[batch-load] start userId=', userId);
    const [
      orgResult,
      businessHoursResult,
      bookingRulesResult,
      holidaysResult,
      staffResult,
      servicesResult,
      cancellationRulesResult,
      paymentsResult,
      faqTemplatesResult,
      faqAnswersResult,
    ] = await Promise.all([
      import('@/app/actions/organization').then((m) => m.loadOrganization()),
      import('@/app/actions/business-hours').then((m) => m.loadBusinessHours()),
      import('@/app/actions/booking-rules').then((m) => m.loadBookingRules()),
      import('@/app/actions/holidays').then((m) => m.loadHolidays()),
      import('@/app/actions/staff').then((m) => m.loadStaff()),
      import('@/app/actions/services').then((m) => m.loadServices()),
      import('@/app/actions/cancellation-rules').then((m) => m.getCancellationRules()),
      import('@/app/actions/payments').then((m) => m.loadPayments()),
      import('@/app/actions/faqs').then((m) => m.loadFAQTemplates('general')),
      import('@/app/actions/faqs').then((m) => m.loadFAQAnswers()),
    ]);
    const orgId = (orgResult?.data as any)?.id;
    console.log('[batch-load] orgId=', orgId, 'services.len=', Array.isArray(servicesResult?.data) ? servicesResult?.data.length : 'NA');
    return NextResponse.json({
      success: true,
      data: {
        organization: orgResult?.data ?? null,
        businessHours: businessHoursResult?.data ?? [],
        bookingRules: bookingRulesResult?.data ?? null,
        holidays: holidaysResult?.data ?? [],
        staff: staffResult?.data ?? [],
        services: servicesResult?.data ?? [],
        cancellationRules: cancellationRulesResult?.data ?? null,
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


