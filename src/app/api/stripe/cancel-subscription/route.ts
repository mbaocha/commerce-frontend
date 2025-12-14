import { auth } from '@clerk/nextjs/server';
import { eq } from 'drizzle-orm';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import Stripe from 'stripe';

import { db } from '@/libs/DB';
import { billingSubscriptionsSchema, organizationsSchema, subscriptionCancellationsSchema } from '@/models/Schema';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
  apiVersion: '2024-06-20',
});

export async function POST(request: NextRequest) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 },
      );
    }

    const body = await request.json().catch(() => ({}));
    const reason = body?.reason as string | undefined;
    const comment = body?.comment as string | undefined;

    // Look up organization and customer
    const [org] = await db
      .select()
      .from(organizationsSchema)
      .where(eq(organizationsSchema.userId, userId))
      .limit(1);

    if (!org) {
      return NextResponse.json({ error: 'Organization not found' }, { status: 404 });
    }

    // Attempt cancel of all active subscriptions for the customer (if stored)
    const cancelledIds: string[] = [];
    try {
      // @ts-ignore optional dynamic column
      const customerId = (org as any).stripeCustomerId as string | undefined;
      if (customerId) {
        const subs = await stripe.subscriptions.list({ customer: customerId, status: 'active', limit: 20 });
        for (const sub of subs.data) {
          const cancelled = await stripe.subscriptions.cancel(sub.id, {
            cancellation_details: {
              feedback: (reason as any) ?? undefined,
              comment: comment ?? undefined,
            },
          });
          cancelledIds.push(cancelled.id);
          // Record cancellation reason
          try {
            // Check if cancellation record already exists
            const existing = await db
              .select()
              .from(subscriptionCancellationsSchema)
              .where(eq(subscriptionCancellationsSchema.stripeSubscriptionId, cancelled.id))
              .limit(1);
            
            if (existing.length > 0) {
              // Update existing record
              await db
                .update(subscriptionCancellationsSchema)
                .set({ reason: (reason as any) ?? null, comment: comment ?? null })
                .where(eq(subscriptionCancellationsSchema.stripeSubscriptionId, cancelled.id));
            } else {
              // Insert new record
              await db
                .insert(subscriptionCancellationsSchema)
                .values({
                  organizationId: org.id,
                  stripeSubscriptionId: cancelled.id,
                  reason: (reason as any) ?? null,
                  comment: comment ?? null,
                });
            }
          } catch (e) {
            console.error('Failed to record cancellation reason:', e);
          }
        }
      }
    } catch (err) {
      console.error('Stripe cancel error:', err);
    }

    // Mark plan inactive
    await db
      .update(billingSubscriptionsSchema)
      .set({ isActive: false, updatedAt: new Date() })
      .where(eq(billingSubscriptionsSchema.organizationId, org.id));

    return NextResponse.json({ success: true, cancelledSubscriptions: cancelledIds });
  } catch (error: any) {
    console.error('Error canceling subscription:', error);
    return NextResponse.json(
      { error: error.message || 'Failed to cancel subscription' },
      { status: 500 },
    );
  }
}
