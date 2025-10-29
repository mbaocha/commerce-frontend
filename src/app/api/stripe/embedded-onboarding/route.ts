import Stripe from 'stripe';
import { NextResponse } from 'next/server';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

export async function POST(req: Request) {
  try {
    console.log('Stripe embedded onboarding API called');
    
    const { accountId, country } = await req.json();
    console.log('Request data:', { accountId, country });

    let finalAccountId = accountId;

    // If no accountId provided, create a new account
    if (!finalAccountId) {
      if (!country) {
        console.log('No country provided');
        return NextResponse.json(
          { error: 'Country is required when creating a new account' },
          { status: 400 }
        );
      }

      console.log('Creating new Stripe account for country:', country);
      const account = await stripe.accounts.create({
        type: 'express',
        country: country,
        capabilities: {
          card_payments: { requested: true },
          transfers: { requested: true },
        },
      });

      finalAccountId = account.id;
      console.log('Created account:', finalAccountId);
    }

    console.log('Creating fresh account session for account:', finalAccountId);
    
    // First, let's check the account status
    const account = await stripe.accounts.retrieve(finalAccountId);
    console.log('Account status:', account.details_submitted, account.charges_enabled, account.payouts_enabled);
    
    const accountSession = await stripe.accountSessions.create({
      account: finalAccountId,
      components: { account_onboarding: { enabled: true } }
    });

    console.log('Fresh account session created successfully');
    console.log('Session client secret:', accountSession.client_secret.substring(0, 20) + '...');
    
    return NextResponse.json({ 
      accountId: finalAccountId,
      clientSecret: accountSession.client_secret,
      accountStatus: {
        details_submitted: account.details_submitted,
        charges_enabled: account.charges_enabled,
        payouts_enabled: account.payouts_enabled
      }
    });
  } catch (error) {
    console.error('Stripe embedded onboarding error:', error);
    
    // Provide more specific error information
    let errorMessage = 'Failed to create embedded onboarding session';
    if (error instanceof Error) {
      if (error.message.includes('Invalid API Key')) {
        errorMessage = 'Invalid Stripe API key. Please check your environment variables.';
      } else if (error.message.includes('connect_not_enabled')) {
        errorMessage = 'Stripe Connect is not enabled on your account.';
      } else {
        errorMessage = error.message;
      }
    }
    
    return NextResponse.json(
      { error: errorMessage },
      { status: 500 }
    );
  }
}
