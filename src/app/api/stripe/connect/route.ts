import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import Stripe from 'stripe';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
  apiVersion: '2024-06-20',
});

export async function POST(request: NextRequest) {
  try {
    console.log('🔹 Stripe Connect API called');
    const body = await request.json().catch(() => ({}));
    const { country = 'US', email = 'user@example.com' } = body;

    // ✅ 1. Create Express account (lightweight onboarding)
    const account = await stripe.accounts.create({
      type: 'express',
      country,
      email,
      capabilities: {
        card_payments: { requested: true },
        transfers: { requested: true },
      },
      business_profile: {
        product_description: 'Payment collection via WhatsApp',
      },
    });

    console.log('✅ Stripe account created:', account.id);

    // ✅ 2. Create embedded onboarding session
    const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://yourapp.com';
    const accountLink = await stripe.accountLinks.create({
      account: account.id,
      refresh_url: `${baseUrl}/dashboard?step=onboard&refresh=true`,
      return_url: `${baseUrl}/onboarding?onboarded=true`,
      type: 'account_onboarding',
    });

    console.log('✅ Account link created:', accountLink.url);

    // ✅ 3. Return onboarding link and account ID for embedded use
    return NextResponse.json({
      accountId: account.id,
      onboardingUrl: accountLink.url,
      embedded: true,
    });
  } catch (error: any) {
    console.error('❌ Stripe Connect error:', error);

    // Detect if Connect is disabled
    if (error.message?.includes('signed up for Connect')) {
      return NextResponse.json(
        {
          error: 'Stripe Connect is not enabled. Please enable it in your Stripe Dashboard.',
          connectNotEnabled: true,
        },
        { status: 400 },
      );
    }

    return NextResponse.json(
      { error: `Failed to create Stripe Connect account: ${error.message}` },
      { status: 500 },
    );
  }
}
