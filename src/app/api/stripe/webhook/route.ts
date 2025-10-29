import Stripe from 'stripe';
import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/libs/DB';
import { organizationsSchema } from '@/models/Schema';
import { eq } from 'drizzle-orm';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);
const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET!;

export async function POST(req: NextRequest) {
  const body = await req.text();
  const signature = req.headers.get('stripe-signature')!;

  let event: Stripe.Event;

  try {
    event = stripe.webhooks.constructEvent(body, signature, webhookSecret);
  } catch (err) {
    console.error('Webhook signature verification failed:', err);
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session;
        console.log('Checkout session completed:', session.id);

        // Get the subscription from the session
        if (session.subscription) {
          const subscription = await stripe.subscriptions.retrieve(session.subscription as string);
          
          // Update organization with subscription details
          // Note: You'll need to get the user ID from the session metadata or customer
          const customerId = session.customer as string;
          
          // For now, we'll update based on customer ID
          // In a real app, you'd want to store the customer ID when creating the checkout session
          await db
            .update(organizationsSchema)
            .set({
              stripeCustomerId: customerId,
              stripeSubscriptionId: subscription.id,
              stripeSubscriptionPriceId: subscription.items.data[0].price.id,
              stripeSubscriptionStatus: subscription.status,
              stripeSubscriptionCurrentPeriodEnd: subscription.current_period_end,
              updatedAt: new Date(),
            })
            .where(eq(organizationsSchema.stripeCustomerId, customerId));

          console.log('Updated organization with subscription:', subscription.id);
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
