'use server';

import { and, eq } from 'drizzle-orm';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import Stripe from 'stripe';

import { stripeKey } from '@/libs/stripeMode.mjs';

import { stripeEvent } from '@/services/stripeEvent';
import { db } from '@/libs/DB';
import { billingSubscriptionsSchema, organizationsSchema, subscriptionCancellationsSchema } from '@/models/Schema';
import { hasConflictingStripeCustomerBinding, lockStripeBillingCustomer, stripeSubscriptionTenant, uniqueStripeConnectTenantId } from '@/services/stripeTenantBinding';

const stripe = new Stripe(stripeKey(), { apiVersion: '2024-06-20' });


export async function POST(req: NextRequest) {
  const body = await req.text();
  const signature = req.headers.get('stripe-signature');

  let event: Stripe.Event;

  try {
    if (!signature) {
      throw new Error('Missing stripe-signature header');
    }
    event = stripeEvent(stripe, body, signature, false);
  } catch {
    console.warn('Webhook signature verification failed');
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
          const tenantId = await uniqueStripeConnectTenantId(connectId);
          if (tenantId === null) break;
          await db
            .update(organizationsSchema)
            .set({
              stripeConnectAccountId: connectId,
              stripeConnectAccountStatus: chargesEnabled ? 'active' : 'pending',
              currentOnboardingStep: 'success' as any,
              onboardingCompletedAt: new Date(),
              updatedAt: new Date(),
            } as any)
            .where(and(eq(organizationsSchema.id, tenantId), eq(organizationsSchema.stripeConnectAccountId, connectId)));
        }
        break;
      }
      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session;
        if (session.mode !== 'subscription' || session.status !== 'complete'
          || typeof session.customer !== 'string' || typeof session.subscription !== 'string') break;
        const customerId = session.customer;
        const subscriptionId = session.subscription;
        const metadataOrgId = session.metadata?.organizationId;
        const userId = session.metadata?.userId;
        let scope = eq(organizationsSchema.stripeCustomerId, customerId);
        if (metadataOrgId !== undefined) {
          const organizationId = Number(metadataOrgId);
          if (!userId || !Number.isSafeInteger(organizationId) || organizationId < 1) break;
          scope = and(eq(organizationsSchema.id, organizationId), eq(organizationsSchema.userId, userId))!;
        } else if (userId) {
          scope = eq(organizationsSchema.userId, userId);
        }
        const bound = await db.transaction(async (tx) => {
          await lockStripeBillingCustomer(tx, customerId);
          const matches = await tx.select().from(organizationsSchema).where(scope).limit(2).for('update');
          const organization = matches[0];
          if (matches.length !== 1 || !organization
            || (organization.stripeCustomerId && organization.stripeCustomerId !== customerId)
            || await hasConflictingStripeCustomerBinding(organization.id, customerId, tx)) return null;

          const subscription = await stripe.subscriptions.retrieve(subscriptionId);
          if (subscription.livemode !== event.livemode || subscription.customer !== customerId) return null;
          if (organization.stripeSubscriptionId && organization.stripeSubscriptionId !== subscription.id) {
            const current = await stripe.subscriptions.retrieve(organization.stripeSubscriptionId);
            if (current.livemode !== event.livemode || current.customer !== customerId || current.created >= subscription.created) return null;
          }
          await tx.update(organizationsSchema).set({
            stripeCustomerId: customerId,
            stripeSubscriptionId: subscription.id,
            stripeSubscriptionPriceId: subscription.items.data[0]?.price?.id || '',
            stripeSubscriptionStatus: subscription.status,
            stripeSubscriptionCurrentPeriodEnd: subscription.current_period_end,
            updatedAt: new Date(),
          }).where(eq(organizationsSchema.id, organization.id));

          const plan = session.metadata?.plan;
          if (plan && userId) {
            const [existing] = await tx.select().from(billingSubscriptionsSchema)
              .where(eq(billingSubscriptionsSchema.organizationId, organization.id)).limit(1);
            if (existing) {
              await tx.update(billingSubscriptionsSchema).set({ plan, isActive: true, updatedAt: new Date() })
                .where(eq(billingSubscriptionsSchema.organizationId, organization.id));
            } else {
              await tx.insert(billingSubscriptionsSchema)
                .values({ organizationId: organization.id, plan, provider: 'stripe', isActive: true });
            }
          }

          return subscription;
        });
        if (!bound) break;

        // Only clean up subscriptions older than the committed authority. A
        // later completion can safely become authoritative during this list.
        try {
          const subs = await stripe.subscriptions.list({ customer: customerId, status: 'active', limit: 100 });
          for (const sub of subs.data) {
            if (sub.livemode === event.livemode && sub.id !== bound.id && sub.customer === customerId && sub.created < bound.created) {
              await stripe.subscriptions.cancel(sub.id);
              console.log('Cancelled previous active subscription:', sub.id);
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
        if (typeof subscription.customer !== 'string') break;
        const org = await stripeSubscriptionTenant(subscription.id, subscription.customer, false);
        if (!org) break;
        console.log('Subscription updated:', subscription.id);

        // Update subscription status
        await db
          .update(organizationsSchema)
          .set({
            stripeSubscriptionStatus: subscription.status,
            stripeSubscriptionCurrentPeriodEnd: subscription.current_period_end,
            updatedAt: new Date(),
          })
          .where(and(eq(organizationsSchema.id, org.id), eq(organizationsSchema.stripeSubscriptionId, subscription.id)));
        break;
      }

      case 'customer.subscription.deleted': {
        const subscription = event.data.object as Stripe.Subscription;
        if (typeof subscription.customer !== 'string') break;
        const org = await stripeSubscriptionTenant(subscription.id, subscription.customer, true);
        if (!org) break;
        console.log('Subscription cancelled:', subscription.id);

        // Update subscription status to cancelled
        await db
          .update(organizationsSchema)
          .set({
            stripeSubscriptionStatus: 'cancelled',
            updatedAt: new Date(),
          })
          .where(and(eq(organizationsSchema.id, org.id), eq(organizationsSchema.stripeSubscriptionId, subscription.id)));

        const feedback = subscription.cancellation_details?.feedback ?? null;
        const comment = subscription.cancellation_details?.comment ?? null;
        const historyScope = and(
          eq(subscriptionCancellationsSchema.organizationId, org.id),
          eq(subscriptionCancellationsSchema.stripeSubscriptionId, subscription.id),
        );
        const [existing] = await db.select().from(subscriptionCancellationsSchema).where(historyScope).limit(1);
        if (existing) {
          await db.update(subscriptionCancellationsSchema).set({ reason: feedback, comment }).where(historyScope);
        } else {
          await db.insert(subscriptionCancellationsSchema).values({
            organizationId: org.id, stripeSubscriptionId: subscription.id, reason: feedback, comment,
          });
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
