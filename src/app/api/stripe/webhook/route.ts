'use server';

import { eq } from 'drizzle-orm';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import Stripe from 'stripe';

import { db } from '@/libs/DB';
import { billingSubscriptionsSchema, organizationsSchema, subscriptionCancellationsSchema } from '@/models/Schema';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, { apiVersion: '2024-06-20' });
const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET!;

export async function POST(req: NextRequest) {
  const body = await req.text();
  const signature = req.headers.get('stripe-signature');

  let event: Stripe.Event;

  try {
    if (!signature) {
      throw new Error('Missing stripe-signature header');
    }
    event = stripe.webhooks.constructEvent(body, signature, webhookSecret);
  } catch (err) {
    console.error('Webhook signature verification failed:', err);
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
  }

  try {
    switch (event.type) {
      case 'account.updated': {
        const account = event.data.object as Stripe.Account;
        const connectId = account.id;
        const detailsSubmitted = !!account.details_submitted;
        const chargesEnabled = !!account.charges_enabled;
        if (detailsSubmitted || chargesEnabled) {
          await db
            .update(organizationsSchema)
            .set({
              stripeConnectAccountId: connectId,
              stripeConnectAccountStatus: chargesEnabled ? 'active' : 'pending',
              currentOnboardingStep: 'success' as any,
              onboardingCompletedAt: new Date(),
              updatedAt: new Date(),
            } as any)
            .where(eq(organizationsSchema.stripeConnectAccountId, connectId));
        }
        break;
      }
      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session;
        console.log('Checkout session completed:', session.id);
        console.log('Webhook session metadata:', session.metadata);
        console.log('Webhook session customer:', session.customer);

        // Get the subscription from the session
        if (session.subscription) {
          const subscription = await stripe.subscriptions.retrieve(session.subscription as string);

          // Update organization with subscription details
          const customerId = session.customer as string;
          const metaUserId = (session.metadata as any)?.userId as string | undefined;
          console.log('Webhook derived identifiers:', { customerId, metaUserId });

          // Prefer updating by userId (first-time checkout), fallback to customerId if already stored
          if (metaUserId) {
            await db
              .update(organizationsSchema)
              .set({
                stripeCustomerId: customerId,
                stripeSubscriptionId: subscription.id,
                stripeSubscriptionPriceId: subscription.items.data[0]?.price?.id || '',
                stripeSubscriptionStatus: subscription.status,
                stripeSubscriptionCurrentPeriodEnd: subscription.current_period_end,
                updatedAt: new Date(),
              })
              .where(eq(organizationsSchema.userId, metaUserId));
            const [updated] = await db
              .select()
              .from(organizationsSchema)
              .where(eq(organizationsSchema.userId, metaUserId))
              .limit(1);
            console.log('Post-update org (by userId):', updated);
          } else if (customerId) {
            await db
              .update(organizationsSchema)
              .set({
                stripeCustomerId: customerId,
                stripeSubscriptionId: subscription.id,
                stripeSubscriptionPriceId: subscription.items.data[0]?.price?.id || '',
                stripeSubscriptionStatus: subscription.status,
                stripeSubscriptionCurrentPeriodEnd: subscription.current_period_end,
                updatedAt: new Date(),
              })
              .where(eq(organizationsSchema.stripeCustomerId, customerId));
            const [updated] = await db
              .select()
              .from(organizationsSchema)
              .where(eq(organizationsSchema.stripeCustomerId, customerId))
              .limit(1);
            console.log('Post-update org (by customerId):', updated);
          }

          console.log('Updated organization with subscription:', subscription.id);
        }

        // Persist selected plan from metadata to billing_subscriptions using userId
        try {
          const plan = (session.metadata as any)?.plan as string | undefined;
          const userId = (session.metadata as any)?.userId as string | undefined;
          if (plan && userId) {
            console.log('Persisting plan from webhook metadata:', { plan, userId });
            const [organization] = await db
              .select()
              .from(organizationsSchema)
              .where(eq(organizationsSchema.userId, userId))
              .limit(1);

            if (organization) {
              const [existing] = await db
                .select()
                .from(billingSubscriptionsSchema)
                .where(eq(billingSubscriptionsSchema.organizationId, organization.id))
                .limit(1);

              if (existing) {
                await db
                  .update(billingSubscriptionsSchema)
                  .set({ plan, isActive: true, updatedAt: new Date() })
                  .where(eq(billingSubscriptionsSchema.organizationId, organization.id));
              } else {
                await db
                  .insert(billingSubscriptionsSchema)
                  .values({ organizationId: organization.id, plan, provider: 'stripe', isActive: true });
              }
              console.log('Plan persisted to billing_subscriptions via webhook');
            } else {
              console.warn('No organization found for userId from webhook metadata');
            }
          }
        } catch (err) {
          console.error('Failed to persist plan from webhook:', err);
        }

        // Ensure a single active subscription: cancel older ones for this customer
        try {
          const customerId = session.customer as string | undefined;
          if (customerId && session.subscription) {
            const currentSubId = session.subscription as string;
            const subs = await stripe.subscriptions.list({ customer: customerId, status: 'active', limit: 100 });
            for (const sub of subs.data) {
              if (sub.id !== currentSubId) {
                await stripe.subscriptions.cancel(sub.id);
                console.log('Cancelled previous active subscription:', sub.id);
              }
            }
          }
        } catch (err) {
          console.error('Failed to cleanup old subscriptions:', err);
        }
        break;
      }

      case 'invoice.payment_succeeded': {
        const invoice = event.data.object as Stripe.Invoice;
        console.log('Invoice payment succeeded:', invoice.id);
        // Handle successful recurring payments
        break;
      }

      case 'invoice.payment_failed': {
        const invoice = event.data.object as Stripe.Invoice;
        console.log('Invoice payment failed:', invoice.id);
        // Handle failed payments
        break;
      }

      case 'customer.subscription.updated': {
        const subscription = event.data.object as Stripe.Subscription;
        console.log('Subscription updated:', subscription.id);

        // Update subscription status
        await db
          .update(organizationsSchema)
          .set({
            stripeSubscriptionStatus: subscription.status,
            stripeSubscriptionCurrentPeriodEnd: subscription.current_period_end,
            updatedAt: new Date(),
          })
          .where(eq(organizationsSchema.stripeSubscriptionId, subscription.id));
        break;
      }

      case 'customer.subscription.deleted': {
        const subscription = event.data.object as Stripe.Subscription;
        console.log('Subscription cancelled:', subscription.id);

        // Update subscription status to cancelled
        await db
          .update(organizationsSchema)
          .set({
            stripeSubscriptionStatus: 'cancelled',
            updatedAt: new Date(),
          })
          .where(eq(organizationsSchema.stripeSubscriptionId, subscription.id));

        // Record cancellation reason in our history table (if we can resolve org)
        try {
          const customerId = subscription.customer as string | undefined;
          // Try by subscription id first
          let orgQuery = await db
            .select()
            .from(organizationsSchema)
            .where(eq(organizationsSchema.stripeSubscriptionId, subscription.id))
            .limit(1);

          if (!orgQuery?.[0] && customerId) {
            orgQuery = await db
              .select()
              .from(organizationsSchema)
              .where(eq(organizationsSchema.stripeCustomerId, customerId))
              .limit(1);
          }

          const org = orgQuery?.[0];
          if (org) {
            const feedback = (subscription.cancellation_details as any)?.feedback ?? null;
            const comment = (subscription.cancellation_details as any)?.comment ?? null;
            try {
              // Check if cancellation record already exists
              const existing = await db
                .select()
                .from(subscriptionCancellationsSchema)
                .where(eq(subscriptionCancellationsSchema.stripeSubscriptionId, subscription.id))
                .limit(1);
              
              if (existing.length > 0) {
                // Update existing record
                await db
                  .update(subscriptionCancellationsSchema)
                  .set({ reason: feedback, comment })
                  .where(eq(subscriptionCancellationsSchema.stripeSubscriptionId, subscription.id));
              } else {
                // Insert new record
                await db
                  .insert(subscriptionCancellationsSchema)
                  .values({
                    organizationId: org.id,
                    stripeSubscriptionId: subscription.id,
                    reason: feedback,
                    comment,
                  });
              }
              console.log('Recorded cancellation reason for org:', org.id);
            } catch (e) {
              console.error('Failed to record cancellation reason (webhook):', e);
            }
          } else {
            console.warn('Could not resolve organization to record cancellation reason');
          }
        } catch (e) {
          console.error('Error during webhook cancellation recording:', e);
        }
        break;
      }

      default:
        console.log(`Unhandled event type: ${event.type}`);
    }

    return NextResponse.json({ received: true });
  } catch (error) {
    console.error('Error processing webhook:', error);
    return NextResponse.json({ error: 'Webhook processing failed' }, { status: 500 });
  }
}
