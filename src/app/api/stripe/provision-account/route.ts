import { NextResponse } from 'next/server';
import Stripe from 'stripe';

import { db } from '@/libs/DB';
import { organizationsSchema } from '@/models/Schema';
import { getOrganization } from '@/utils/organization';
import { eq } from 'drizzle-orm';

const COMPLETED_STEPS = new Set(['success', 'onboard']);

export async function POST() {
  try {
    const org = await getOrganization();
    if (!org) {
      return NextResponse.json({ error: 'Organization not found' }, { status: 404 });
    }

    if (org.stripeConnectAccountId) {
      return NextResponse.json({ skipped: true, accountId: org.stripeConnectAccountId });
    }

    if (!COMPLETED_STEPS.has(org.currentOnboardingStep as string)) {
      return NextResponse.json({ skipped: true, reason: `step is '${org.currentOnboardingStep}'` });
    }

    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);
    const account = await stripe.accounts.create({
      type: 'express',
      country: org.country || 'GB',
      capabilities: {
        card_payments: { requested: true },
        transfers: { requested: true },
      },
    });

    await db
      .update(organizationsSchema)
      .set({ stripeConnectAccountId: account.id, stripeConnectAccountStatus: 'pending', updatedAt: new Date() })
      .where(eq(organizationsSchema.id, org.id));

    console.log(`[provision-account] created ${account.id} for org ${org.id}`);
    return NextResponse.json({ success: true, accountId: account.id });
  } catch (error) {
    console.error('[provision-account] error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Unknown error' },
      { status: 500 },
    );
  }
}
