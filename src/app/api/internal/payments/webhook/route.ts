import { observe } from '@/libs/operations';
import { and, desc, eq, sql } from 'drizzle-orm';
import Stripe from 'stripe';

import { stripeKey } from '@/libs/stripeMode.mjs';

import { commitServiceRefundEvent } from '@/services/refund/serviceRefundWebhook';

import { stripeEvent } from '@/services/stripeEvent';
import { db } from '@/libs/DB';
import { fail, ok } from '@/libs/http/responses';
import {
  cancellationsSchema,
  paymentsSchema,
  bookingsSchema,
  webhookEventsSchema,
} from '@/models/Schema';
import {
  commitServicePaymentSuccess,
  confirmBooking,
  normalizeMeta,
  serializeStripeObject,
  type WebhookTx,
} from '@/services/bookingPaymentSuccess';

const stripe = new Stripe(stripeKey());

type BookingType = 'room' | 'service';

export async function POST(request: Request) {
  const signature = request.headers.get('stripe-signature');
  if (!signature) {
    return fail('Missing Stripe signature header.', 400);
  }

  const payload = await request.text();

  let event: Stripe.Event;
  try {
    event = stripeEvent(stripe, payload, signature, true);
  } catch {
    return fail('Invalid signature', 400);
  }

  if (event.type === 'payment_intent.succeeded'
    && event.data.object.metadata?.booking_type === 'service') {
    try {
      const { duplicate } = await commitServicePaymentSuccess(stripe, event);
      if (!duplicate) {
        observe('payment', 'committed');
      }
      return ok({ received: true, duplicate });
    } catch {
      observe('payment', 'failed');
      return fail('Service payment processing could not be committed.', 503);
    }
  }

  if (event.type === 'payment_intent.payment_failed'
    && event.data.object.metadata?.booking_type === 'service') {
    try {
      const duplicate = await commitServicePaymentFailure(event);
      if (!duplicate) {
        observe('payment', 'rejected');
      }
      return ok({ received: true, duplicate });
    } catch {
      observe('payment', 'failed');
      return fail('Service payment failure processing could not be committed.', 503);
    }
  }

  const eventType = event.type as string;
  if (['charge.refunded', 'refund.created', 'refund.updated', 'refund.failed', 'refund.succeeded', 'charge.refund.updated'].includes(eventType)) {
    try {
      const result = await commitServiceRefundEvent(stripe, event);
      if (result) return ok({ received: true, duplicate: result.duplicate });
    } catch {
      observe('refund', 'failed');
      return fail('Service refund processing could not be committed.', 503);
    }
  }

  const isDuplicate = await recordEvent(event);
  if (isDuplicate) {
    return ok({ received: true, duplicate: true });
  }

  try {
    if (eventType === 'payment_intent.succeeded') {
      const intent = event.data.object as Stripe.PaymentIntent;
      await handlePaymentIntentSucceeded(intent);
    } else if (eventType === 'payment_intent.payment_failed') {
      const intent = event.data.object as Stripe.PaymentIntent;
      await handlePaymentFailed(intent);
      observe('payment', 'rejected');
    } else if (eventType === 'charge.refunded' || eventType === 'refund.succeeded') {
      await handleRefund(event);
    }
  } catch (err) {
    if (err instanceof Error) {
      console.error('Stripe webhook processing error:', err.message);
    } else {
      console.error('Stripe webhook processing error:', err);
    }
    observe(eventType.includes('refund') ? 'refund' : 'payment', 'failed');
    // Always acknowledge the webhook to avoid retries; rely on logs/alerts for investigation.
  }

  return ok({ received: true, duplicate: false });
}

async function handlePaymentIntentSucceeded(intent: Stripe.PaymentIntent) {
  const metadata = intent.metadata ?? {};
  const bookingIdRaw = metadata.booking_id;
  const bookingTypeRaw = metadata.booking_type;

  const bookingId = Number(bookingIdRaw);
  const bookingType = bookingTypeRaw as BookingType;

  if (!Number.isFinite(bookingId) || !['room', 'service'].includes(bookingType)) {
    console.warn('[Stripe Webhook] payment_intent.succeeded missing metadata; skipping.', {
      intentId: intent.id,
      metadata,
      bookingIdRaw,
      bookingTypeRaw,
    });
    return;
  }

  // Check if this payment intent was already recorded for ANY booking
  // This prevents duplicate payments if webhook is called multiple times
  const alreadyRecorded = await paymentAlreadyRecorded(intent.id);
  if (alreadyRecorded) {
    console.warn('[Stripe Webhook] Payment intent already recorded, skipping duplicate:', {
      intentId: intent.id,
      bookingId,
    });
    // Even if payment was already recorded, we should still try to confirm the booking
    // in case the booking status wasn't updated in a previous webhook call
    const booking = await db
      .select({ status: bookingsSchema.status })
      .from(bookingsSchema)
      .where(eq(bookingsSchema.id, bookingId))
      .limit(1);
    
    if (booking[0]?.status === 'pending') {
      console.log('[Stripe Webhook] Payment already recorded but booking still pending, confirming booking:', {
        intentId: intent.id,
        bookingId,
      });
      await confirmBooking(stripe, bookingId, bookingType, intent);
    }
    return;
  }

  console.log('[Stripe Webhook] Processing payment_intent.succeeded:', {
    intentId: intent.id,
    bookingId,
    bookingType,
    amount: intent.amount_received || intent.amount,
  });

  await confirmBooking(stripe, bookingId, bookingType, intent);
}

async function commitServicePaymentFailure(event: Stripe.PaymentIntentPaymentFailedEvent) {
  const intent = event.data.object;
  const bookingId = Number(intent.metadata?.booking_id);
  return db.transaction(async (tx) => {
    const [receipt] = await tx.insert(webhookEventsSchema).values({
      stripeEventId: event.id, type: event.type, raw: serializeStripeObject(event),
    }).onConflictDoNothing({ target: webhookEventsSchema.stripeEventId })
      .returning({ id: webhookEventsSchema.id });
    if (!receipt) return true;
    if (!Number.isSafeInteger(bookingId) || bookingId <= 0
      || !Number.isSafeInteger(event.created) || event.created <= 0
      || typeof event.livemode !== 'boolean' || intent.livemode !== event.livemode
      || !intent.id?.startsWith('pi_')) return false;
    await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
    const [booking] = await tx.select({
      notes: bookingsSchema.notes, meta: bookingsSchema.meta, status: bookingsSchema.status,
      paidAmount: bookingsSchema.paidAmount, bookingType: bookingsSchema.bookingType,
    }).from(bookingsSchema).where(eq(bookingsSchema.id, bookingId)).for('update').limit(1);
    if (!booking || booking.bookingType !== 'service' || booking.status !== 'pending'
      || Number(booking.paidAmount) !== 0) return false;
    const meta = normalizeMeta(booking.meta);
    const previous = normalizeMeta(meta.last_payment_failure);
    if (Number(previous.event_created) >= event.created) return false;
    const reference = normalizeMeta(meta.payment_reference);
    if (meta.payment_reference == null && Object.hasOwn(meta, 'checkout_issuance_started')) {
      throw new Error('Checkout reference is not available for failure processing.');
    }
    if (!Object.hasOwn(reference, 'stripe_account') || reference.stripe_account !== (event.account ?? null)) return false;
    if (typeof reference.checkout_session_id === 'string') {
      const id = reference.checkout_session_id;
      const session = await stripe.checkout.sessions.retrieve(id, {}, {
        ...(event.account ? { stripeAccount: event.account } : {}), timeout: 3000, maxNetworkRetries: 0,
      });
      if (session.id !== id || session.mode !== 'payment' || session.livemode !== event.livemode
        || session.metadata?.booking_id !== String(bookingId) || session.metadata?.booking_type !== 'service'
        || session.amount_total !== intent.amount || session.currency !== intent.currency
        || session.payment_status !== 'unpaid') return false;
      const associatedIntent = typeof session.payment_intent === 'string'
        ? session.payment_intent : session.payment_intent?.id;
      if (!associatedIntent && session.status === 'open') throw new Error('Checkout intent is not linked yet.');
      if (associatedIntent !== intent.id) return false;
    } else if (reference.payment_intent_id !== intent.id) {
      return false;
    }
    const failure = {
      ...parseNotes(buildFailureNotes(intent)),
      occurred_at: new Date(event.created * 1000).toISOString(),
      event_created: event.created,
    };
    await tx.update(bookingsSchema).set({
      notes: mergeNotes(booking.notes, JSON.stringify(failure)),
      meta: { ...meta, last_payment_failure: failure },
      updatedAt: sql`greatest(${bookingsSchema.updatedAt} + interval '1 millisecond', now())`,
    }).where(eq(bookingsSchema.id, bookingId));
    return false;
  });
}

async function handlePaymentFailed(intent: Stripe.PaymentIntent) {
  const metadata = intent.metadata ?? {};
  const bookingId = Number(metadata.booking_id);
  const bookingType = metadata.booking_type as BookingType;

  if (!Number.isFinite(bookingId) || bookingType !== 'room') {
    return;
  }

  const failureNote = buildFailureNotes(intent);

  const updateFailure = async (database: Pick<WebhookTx, 'select' | 'update'>) => {
    const query = database
      .select({
        notes: bookingsSchema.notes,
        meta: bookingsSchema.meta,
        bookingType: bookingsSchema.bookingType,
      })
      .from(bookingsSchema)
      .where(eq(bookingsSchema.id, bookingId));
    const [booking] = await query.limit(1);

    if (!booking || booking.bookingType !== bookingType) {
      return;
    }

    const merged = mergeNotes(booking.notes, failureNote);
    const meta = normalizeMeta(booking.meta);
    const failureEntry = parseNotes(failureNote);

    await database
      .update(bookingsSchema)
      .set({
        notes: merged,
        meta: {
          ...meta,
          last_payment_failure: failureEntry,
        } as Record<string, unknown>,
        updatedAt: new Date(),
      })
      .where(eq(bookingsSchema.id, bookingId));
  };

  await updateFailure(db);
}

async function paymentAlreadyRecorded(intentId: string | null | undefined) {
  if (!intentId) {
    return false;
  }

  // Check if this payment intent was already recorded for ANY booking
  // This is important because the same payment intent should only create ONE payment record
  const existing = await db
    .select({ 
      id: paymentsSchema.id,
      bookingId: paymentsSchema.bookingId,
      amount: paymentsSchema.amount,
    })
    .from(paymentsSchema)
    .where(eq(paymentsSchema.stripePaymentIntentId, intentId))
    .limit(1);

  if (existing.length > 0) {
    console.log('[Stripe Webhook] Payment intent already exists:', {
      intentId,
      existingPayment: existing[0],
    });
  }

  return existing.length > 0;
}

function buildFailureNotes(intent: Stripe.PaymentIntent) {
  const error = intent.last_payment_error;
  const failure = {
    failure_message: error?.message ?? 'Payment failed',
    failure_code: error?.code ?? null,
    occurred_at: new Date().toISOString(),
  };

  try {
    return JSON.stringify(failure);
  } catch {
    return JSON.stringify({ failure_message: 'Payment failed' });
  }
}

function mergeNotes(existing: string | null | undefined, addition: string) {
  const existingParsed = parseNotes(existing);
  const additionParsed = parseNotes(addition);

  const merged = {
    ...existingParsed,
    last_failure: additionParsed,
  };

  try {
    return JSON.stringify(merged);
  } catch {
    return addition;
  }
}

function parseNotes(notes?: string | null) {
  if (!notes) {
    return {};
  }
  try {
    const parsed = JSON.parse(notes);
    if (typeof parsed === 'object' && parsed !== null) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore
  }
  return { raw: notes };
}

async function recordEvent(event: Stripe.Event): Promise<boolean> {
  try {
    await db.insert(webhookEventsSchema).values({
      stripeEventId: event.id,
      type: event.type ?? null,
      raw: serializeStripeObject(event),
    });
    return false;
  } catch (err: any) {
    if (err && typeof err === 'object' && 'code' in err && err.code === '23505') {
      return true;
    }
    console.error('Failed to record webhook event:', err);
    throw err;
  }
}

type RefundContext = {
  paymentIntentId: string | null;
  chargeId: string | null;
  refundId: string | null;
  amountMinor: number;
  currency: string;
};

function extractRefundContext(event: Stripe.Event): RefundContext | null {
  const eventType = event.type as string;
  if (eventType === 'refund.succeeded') {
    const refund = event.data.object as Stripe.Refund;
    const paymentIntentId = typeof refund.payment_intent === 'string' 
      ? refund.payment_intent 
      : refund.payment_intent && typeof refund.payment_intent === 'object'
        ? (refund.payment_intent as Stripe.PaymentIntent).id
        : null;
    const chargeId = typeof refund.charge === 'string' 
      ? refund.charge 
      : refund.charge && typeof refund.charge === 'object'
        ? (refund.charge as Stripe.Charge).id
        : null;
    const amountMinor = typeof refund.amount === 'number' ? refund.amount : 0;
    const currency = refund.currency ?? 'usd';
    return {
      paymentIntentId,
      chargeId,
      refundId: refund.id ?? null,
      amountMinor,
      currency,
    };
  }

  if (event.type === 'charge.refunded') {
    const charge = event.data.object as Stripe.Charge;
    const paymentIntentId = typeof charge.payment_intent === 'string'
      ? charge.payment_intent
      : charge.payment_intent && typeof charge.payment_intent === 'object'
        ? (charge.payment_intent as Stripe.PaymentIntent).id
        : null;
    const refunds = charge.refunds?.data ?? [];
    const latestRefund = refunds[refunds.length - 1];
    const amountMinor = typeof latestRefund?.amount === 'number'
      ? latestRefund.amount
      : typeof charge.amount_refunded === 'number'
        ? charge.amount_refunded
        : 0;
    const currency = charge.currency ?? 'usd';
    return {
      paymentIntentId,
      chargeId: charge.id ?? null,
      refundId: latestRefund?.id ?? null,
      amountMinor,
      currency,
    };
  }

  return null;
}

async function handleRefund(event: Stripe.Event) {
  const context = extractRefundContext(event);
  if (!context || !context.paymentIntentId) {
    return;
  }

  const paymentRows = await db
    .select({
      id: paymentsSchema.id,
      organizationId: paymentsSchema.organizationId,
      bookingType: paymentsSchema.bookingType,
      bookingId: paymentsSchema.bookingId,
    })
    .from(paymentsSchema)
    .where(eq(paymentsSchema.stripePaymentIntentId, context.paymentIntentId))
    .limit(1);

  if (paymentRows.length === 0) {
    console.warn('Refund received without matching payment record', context);
    return;
  }

  const payment = paymentRows[0]!;
  const bookingType = payment.bookingType;
  if (bookingType !== 'room') {
    return;
  }

  if (context.amountMinor <= 0) {
    return;
  }

  await db.transaction(async (tx) => {
    // Set timeouts to prevent hanging
    await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
    await tx.execute(sql`SET LOCAL statement_timeout = '15s'`);
    
    const cancellationRows = await tx
      .select({
        id: cancellationsSchema.id,
        refundStatus: cancellationsSchema.refundStatus,
      })
      .from(cancellationsSchema)
      .where(
        and(
          eq(cancellationsSchema.organizationId, payment.organizationId),
          eq(cancellationsSchema.bookingType, bookingType),
          eq(cancellationsSchema.bookingId, payment.bookingId),
        ),
      )
      .orderBy(desc(cancellationsSchema.cancelledAt))
      .limit(1)
      .for('update');

    const cancellation = cancellationRows[0];
    if (!cancellation) {
      console.warn('Refund received but no cancellation found', context);
      return;
    }

    if (cancellation.refundStatus === 'processed') {
      return;
    }

    const amountMajor = Number((context.amountMinor / 100).toFixed(2));

    await tx
      .update(cancellationsSchema)
      .set({
        refundStatus: 'processed',
        processedAt: new Date(),
        refundAmount: amountMajor.toFixed(2),
        refundAmountMinor: context.amountMinor,
        refundCurrency: context.currency.toUpperCase(),
        processorRef: context.refundId ?? context.chargeId ?? null,
        updatedAt: new Date(),
      })
      .where(eq(cancellationsSchema.id, cancellation.id));
  });
}
