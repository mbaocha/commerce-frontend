import { auth } from '@clerk/nextjs/server';
import { eq } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import Stripe from 'stripe';

import { db } from '@/libs/DB';
import { organizationMembersSchema, organizationsSchema } from '@/models/Schema';
import { hasConflictingStripeCustomerBinding } from '@/services/stripeTenantBinding';
import { getCurrencyFromCountry, getPriceId } from '@/utils/currency';
import { getOrganization } from '@/utils/organization';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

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
    console.log('Received request body:', body);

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
          // Get currency from the first item's price
          if (subscription?.items?.data && subscription.items.data.length > 0) {
            const priceId = subscription.items.data[0]?.price?.id;
            if (priceId) {
              const price = await stripe.prices.retrieve(priceId);
              existingSubscriptionCurrency = price.currency.toLowerCase();
              console.log(`Customer has existing subscription in ${existingSubscriptionCurrency.toUpperCase()} currency`);
            }
          }
        }
      } catch (err) {
        console.error('Error checking existing subscription:', err);
      }
    }

    console.log('Extracted plan:', plan, 'priceId:', priceId, 'userCurrency:', userCurrency, 'existingSubscriptionCurrency:', existingSubscriptionCurrency);

    if (!plan) {
      console.error('Missing required field:', { plan });
      return NextResponse.json(
        { error: 'Plan is required' },
        { status: 400 },
      );
    }

    if (existingSubscriptionCurrency && existingSubscriptionCurrency !== userCurrency) {
      console.warn(`Customer has existing subscription in ${existingSubscriptionCurrency.toUpperCase()}, but user's country suggests ${userCurrency.toUpperCase()}.`);
    }

    console.log('Creating checkout session for plan:', plan, 'priceId:', priceId, 'userCurrency:', userCurrency, 'existingSubscriptionCurrency:', existingSubscriptionCurrency);

    // Use the price ID provided by frontend, or fallback to currency-specific price
    let finalPriceId = priceId;

    // If frontend provided a priceId, validate it and get its currency
    if (finalPriceId) {
      try {
        const price = await stripe.prices.retrieve(finalPriceId);
        priceCurrencyFromFrontend = price.currency.toLowerCase();
        console.log(`Frontend provided priceId ${finalPriceId} has currency ${priceCurrencyFromFrontend.toUpperCase()}`);

        // Check for currency mismatch with existing subscription
        if (existingSubscriptionCurrency && priceCurrencyFromFrontend !== existingSubscriptionCurrency) {
          console.warn(`Currency mismatch detected: Frontend wants ${priceCurrencyFromFrontend.toUpperCase()}, but customer has existing subscription in ${existingSubscriptionCurrency.toUpperCase()}. Will attempt to use frontend priceId and let Stripe handle the error.`);
          // Don't override - let Stripe handle the error so we can return a clear message
        }
      } catch (err) {
        console.error('Error validating priceId currency:', err);
        // If we can't validate, proceed anyway (might be a test mode issue)
      }
    }

    if (!finalPriceId) {
      // No priceId from frontend - determine currency to use
      // If there's an existing subscription, we MUST use its currency (Stripe requirement)
      // Otherwise, use the user's country currency
      const currencyToUse = existingSubscriptionCurrency || userCurrency;

      console.log(`No priceId provided, using currency: ${currencyToUse.toUpperCase()} (existing subscription: ${existingSubscriptionCurrency || 'none'}, user country: ${userCurrency})`);

      // Get price ID based on the determined currency
      finalPriceId = getPriceId(plan, currencyToUse);

      if (!finalPriceId) {
        // Last resort: use GBP
        finalPriceId = getPriceId(plan, 'gbp');
      }

      if (!finalPriceId) {
        throw new Error(`Price ID is required for ${plan} plan. Please ensure NEXT_PUBLIC_STRIPE_${plan.toUpperCase()}_MONTHLY_PRICE_ID_${currencyToUse.toUpperCase()} is set in your environment variables.`);
      }

      console.log(`Using ${currencyToUse.toUpperCase()} price ID: ${finalPriceId}`);
    }

    // Create Stripe checkout session
    console.log('Creating Stripe session with:', {
      priceId: finalPriceId,
      mode: 'subscription',
      success_url: `${process.env.NEXT_PUBLIC_APP_URL}/onboarding?step=onboard&session_id={CHECKOUT_SESSION_ID}&plan=${encodeURIComponent(plan)}`,
      cancel_url: `${process.env.NEXT_PUBLIC_APP_URL}/onboarding?step=payments`,
    });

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

    console.log('Checkout session created successfully:', session.id);
    console.log('Session URL:', session.url);

    return NextResponse.json({
      sessionId: session.id,
      url: session.url,
    });
  } catch (error) {
    console.error('Error creating checkout session:', error);

    // Log more details about the error
    if (error instanceof Error) {
      console.error('Error message:', error.message);
      console.error('Error stack:', error.stack);
    }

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
