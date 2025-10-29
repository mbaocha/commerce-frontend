import Stripe from 'stripe';
import { NextResponse } from 'next/server';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

export async function POST(req: Request) {
  try {
    const { accountId } = await req.json();
    
    if (!accountId) {
      return NextResponse.json(
        { error: 'Account ID is required' },
        { status: 400 }
      );
    }

    console.log('Checking account status for:', accountId);
    
    // Retrieve the account details
    const account = await stripe.accounts.retrieve(accountId);
    
    console.log('Account details:', {
      id: account.id,
      details_submitted: account.details_submitted,
      charges_enabled: account.charges_enabled,
      payouts_enabled: account.payouts_enabled,
      requirements: account.requirements,
      capabilities: account.capabilities
    });

    // Determine account status
    const isFullySetup = account.details_submitted && account.charges_enabled && account.payouts_enabled;
    const isUnderReview = account.details_submitted && !account.charges_enabled;
    const needsMoreInfo = !account.details_submitted;

    let status = 'unknown';
    let message = '';
    let canReceivePayments = false;

    if (isFullySetup) {
      status = 'fully_setup';
      message = 'Account is fully set up and ready to receive payments!';
      canReceivePayments = true;
    } else if (isUnderReview) {
      status = 'under_review';
      message = 'Account is under review by Stripe. You cannot receive payments yet.';
      canReceivePayments = false;
    } else if (needsMoreInfo) {
      status = 'incomplete';
      message = 'Account setup is incomplete. Please complete the onboarding process.';
      canReceivePayments = false;
    }

    return NextResponse.json({
      accountId: account.id,
      status,
      message,
      canReceivePayments,
      details: {
        details_submitted: account.details_submitted,
        charges_enabled: account.charges_enabled,
        payouts_enabled: account.payouts_enabled,
        requirements: account.requirements,
        capabilities: account.capabilities
      }
    });

  } catch (error) {
    console.error('Error checking account status:', error);
    return NextResponse.json(
      { error: 'Failed to check account status' },
      { status: 500 }
    );
  }
}
