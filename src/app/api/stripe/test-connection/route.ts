import Stripe from 'stripe';
import { NextResponse } from 'next/server';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

export async function GET() {
  try {
    console.log('Testing Stripe connection...');
    
    // Test basic Stripe API connection
    const account = await stripe.accounts.retrieve();
    
    console.log('Stripe connection successful:', {
      accountId: account.id,
      country: account.country,
      type: account.type
    });

    return NextResponse.json({
      success: true,
      message: 'Stripe connection successful',
      account: {
        id: account.id,
        country: account.country,
        type: account.type
      }
    });
  } catch (error) {
    console.error('Stripe connection failed:', error);
    
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    return NextResponse.json(
      { 
        success: false,
        error: 'Stripe connection failed',
        details: errorMessage 
      },
      { status: 500 }
    );
  }
}
