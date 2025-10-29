import Stripe from 'stripe';
import { NextResponse } from 'next/server';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

export async function POST(req: Request) {
  try {
    // Check environment variables
    console.log('Environment check:', {
      STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY ? 'Set' : 'Missing',
      NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL || 'Missing'
    });

    const body = await req.json();
    console.log('Received request body:', body);
    
    const { plan, priceId } = body;

    console.log('Extracted plan:', plan, 'priceId:', priceId);

    if (!plan) {
      console.error('Missing required field:', { plan });
      return NextResponse.json(
        { error: 'Plan is required' },
        { status: 400 }
      );
    }

    console.log('Creating checkout session for plan:', plan, 'priceId:', priceId);

    // Use the price ID provided by frontend (from environment variables)
    if (!priceId) {
      throw new Error(`Price ID is required for ${plan} plan. Please ensure NEXT_PUBLIC_STRIPE_${plan.toUpperCase()}_MONTHLY_PRICE_ID is set in your environment variables.`);
    }

    const finalPriceId = priceId;

    // Create Stripe checkout session
    console.log('Creating Stripe session with:', {
      priceId: finalPriceId,
      mode: 'subscription',
      success_url: `${process.env.NEXT_PUBLIC_APP_URL}/onboarding?step=onboard&session_id={CHECKOUT_SESSION_ID}`,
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
      success_url: `${process.env.NEXT_PUBLIC_APP_URL}/onboarding?step=onboard&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${process.env.NEXT_PUBLIC_APP_URL}/onboarding?step=payments`,
      metadata: {
        plan: plan,
      },
    });

    console.log('Checkout session created successfully:', session.id);
    console.log('Session URL:', session.url);

    return NextResponse.json({ 
      sessionId: session.id,
      url: session.url 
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
    return NextResponse.json(
      { 
        error: 'Failed to create checkout session',
        details: errorMessage 
      },
      { status: 500 }
    );
  }
}
