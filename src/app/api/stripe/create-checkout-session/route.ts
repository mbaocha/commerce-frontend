import { auth } from '@clerk/nextjs/server';
import { eq } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import Stripe from 'stripe';

import { stripeKey, verifyPrice } from '@/libs/stripeMode.mjs';

import { db } from '@/libs/DB';
import { organizationMembersSchema, organizationsSchema } from '@/models/Schema';
import { hasConflictingStripeCustomerBinding } from '@/services/stripeTenantBinding';
import { getCurrencyFromCountry, getPriceId } from '@/utils/currency';
import { getOrganization } from '@/utils/organization';

const stripe = new Stripe(stripeKey());

export async function POST(req: Request) {
  // Declare variables in function scope so they're accessible in catch block
  let stripeCustomerId: string | null = null;
  let userCurrency = 'gbp'; // Default
  let existingSubscriptionCurrency: string | null = null;
  let priceCurrencyFromFrontend: string | null = null; // Track frontend price currency for error messages

  try {
    const { userId, orgId } = await auth();
    if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const org = await getOrganization();
    if ((orgId && !org) || (org && org.userId !== userId)) {
      return NextResponse.json({ error: 'Unauthorized organization' }, { status: 403 });
    }

    if (!org) {
      const [owned] = await db.select({ id: organizationsSchema.id }).from(organizationsSchema)
        .where(eq(organizationsSchema.userId, userId)).limit(1);
      const [membership] = await db.select({ id: organizationMembersSchema.id }).from(organizationMembersSchema)
        .where(eq(organizationMembersSchema.clerkUserId, userId)).limit(1);
      if (owned || membership) {
        return NextResponse.json({ error: 'Unauthorized organization' }, { status: 403 });
      }
    }

    const body = await req.json();

    const { plan, priceId } = body;

    stripeCustomerId = org?.stripeCustomerId || null;
    if (org && stripeCustomerId && await hasConflictingStripeCustomerBinding(org.id, stripeCustomerId)) {
      return NextResponse.json({ error: 'Unauthorized Stripe customer' }, { status: 403 });
    }
    // Get currency from user's country
    if (org?.country) {
      userCurrency = getCurrencyFromCountry(org.country);
    }

    // Check if customer has an existing subscription and get its currency
    if (stripeCustomerId) {
      try {
        const subscriptions = await stripe.subscriptions.list({
          customer: stripeCustomerId,
          status: 'active',
          limit: 1,
        });

        if (subscriptions.data.length > 0) {
          const subscription = subscriptions.data[0];
          if (subscription?.livemode !== (process.env.STRIPE_MODE === 'live')) throw new Error('Invalid subscription');
          // Get currency from the first item's price
          if (subscription?.items?.data && subscription.items.data.length > 0) {
            const priceId = subscription.items.data[0]?.price?.id;
            if (priceId) {
              const price = await stripe.prices.retrieve(priceId);
              if (price.livemode !== subscription.livemode) throw new Error('Invalid subscription price');
              existingSubscriptionCurrency = price.currency.toLowerCase();
              console.log(`Customer has existing subscription in ${existingSubscriptionCurrency.toUpperCase()} currency`);
            }
          }
        }
      } catch {
        return NextResponse.json({ error: 'Cannot verify current subscription' }, { status: 502 });
      }
    }

    if (!plan) {
      console.error('Checkout plan is required');
      return NextResponse.json(
        { error: 'Plan is required' },
        { status: 400 },
      );
    }

    if (existingSubscriptionCurrency && existingSubscriptionCurrency !== userCurrency) {
      console.warn(`Customer has existing subscription in ${existingSubscriptionCurrency.toUpperCase()}, but user's country suggests ${userCurrency.toUpperCase()}.`);
    }

    const currency = existingSubscriptionCurrency || userCurrency;
    const configured = getPriceId(plan, currency);
    const finalPriceId = configured || getPriceId(plan, 'gbp');
    if (!finalPriceId || (priceId && priceId !== finalPriceId)) {
      return NextResponse.json({ error: 'Invalid plan price' }, { status: 400 });
    }
    const price = await stripe.prices.retrieve(finalPriceId);
    verifyPrice(price, finalPriceId, configured ? currency : 'gbp', process.env.STRIPE_MODE === 'live');
    priceCurrencyFromFrontend = price.currency;

    // Create Stripe checkout session
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      line_items: [
        {
          price: finalPriceId,
          quantity: 1,
        },
      ],
      mode: 'subscription',
      ...(stripeCustomerId ? { customer: stripeCustomerId } as any : {}),
      success_url: `${process.env.NEXT_PUBLIC_APP_URL}/onboarding?step=onboard&session_id={CHECKOUT_SESSION_ID}&plan=${encodeURIComponent(plan)}`,
      cancel_url: `${process.env.NEXT_PUBLIC_APP_URL}/onboarding?step=payments`,
      metadata: {
        plan,
        userId,
        ...(org ? { organizationId: String(org.id) } : {}),
      },
    });

    console.log('Checkout session created successfully');

    return NextResponse.json({
      sessionId: session.id,
      url: session.url,
    });
  } catch (error) {
    console.error('Error creating checkout session');

    // Return more specific error information
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';

    // Handle currency mismatch error specifically
    // Note: These variables are declared in the outer scope, so they're accessible here
    if (errorMessage.includes('cannot combine currencies') || errorMessage.toLowerCase().includes('currency')) {
      const existingCurrency = (existingSubscriptionCurrency || 'unknown').toUpperCase();
      const requestedCurrency = (priceCurrencyFromFrontend || userCurrency || 'unknown').toUpperCase();

      return NextResponse.json(
        {
          error: 'Currency mismatch',
          details: `You have an existing subscription in ${existingCurrency}, but you're trying to use ${requestedCurrency}. Stripe doesn't allow mixing currencies on the same customer. Please cancel your current subscription before switching to a different currency.`,
          code: 'CURRENCY_MISMATCH',
          existingCurrency,
          requestedCurrency,
        },
        { status: 400 },
      );
    }

    return NextResponse.json(
      {
        error: 'Failed to create checkout session',
        details: errorMessage,
      },
      { status: 500 },
    );
  }
}
