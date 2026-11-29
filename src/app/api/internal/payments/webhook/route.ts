import { and, desc, eq, sql } from 'drizzle-orm';
import Stripe from 'stripe';

import { db } from '@/libs/DB';
import { fail, ok } from '@/libs/http/responses';
import {
  cancellationsSchema,
  paymentsSchema,
  bookingsSchema,
  idempotencyRecordsSchema,
  webhookEventsSchema,
} from '@/models/Schema';
import { PAYMENT_INTENT_OPERATION, paymentIntentScopeKey } from '@/services/createBookingPaymentIntent';
import { parseServiceHoldExpiresAt } from '@/services/serviceBookingLifecycle';

const stripeSecret = process.env.STRIPE_SECRET_KEY;
const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

if (!stripeSecret) {
  throw new Error('STRIPE_SECRET_KEY is not configured.');
}

if (!webhookSecret) {
  throw new Error('STRIPE_WEBHOOK_SECRET is not configured.');
}

const stripe = new Stripe(stripeSecret);

type BookingType = 'room' | 'service';

export async function POST(request: Request) {
  const signature = request.headers.get('stripe-signature');
  if (!signature) {
    return fail('Missing Stripe signature header.', 400);
  }

  const payload = await request.text();

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(payload, signature as string, webhookSecret as string);
  } catch (err) {
    if (err instanceof Error) {
      return fail(`Invalid signature: ${err.message}`, 400);
    }
    return fail('Invalid signature', 400);
  }

  if (event.type === 'payment_intent.succeeded'
    && event.data.object.metadata?.booking_type === 'service') {
    const intent = event.data.object;
    try {
      const duplicate = await db.transaction(async (tx) => {
        const [receipt] = await tx.insert(webhookEventsSchema).values({
          stripeEventId: event.id, type: event.type, raw: serializeStripeObject(event),
        }).onConflictDoNothing({ target: webhookEventsSchema.stripeEventId })
          .returning({ id: webhookEventsSchema.id });
        if (!receipt) return true;
        const bookingId = Number(intent.metadata.booking_id);
        if (!Number.isSafeInteger(bookingId) || bookingId <= 0) throw new Error('Invalid service booking ID.');
        await applyBookingPayment(tx, bookingId, 'service', intent, event);
        return false;
      });
      return ok({ received: true, duplicate });
    } catch {
      return fail('Service payment processing could not be committed.', 503);
    }
  }

  const isDuplicate = await recordEvent(event);
  if (isDuplicate) {
    return ok({ received: true, duplicate: true });
  }

  try {
    const eventType = event.type as string;
    if (eventType === 'payment_intent.succeeded') {
      const intent = event.data.object as Stripe.PaymentIntent;
      await handlePaymentIntentSucceeded(intent);
    } else if (eventType === 'payment_intent.payment_failed') {
      const intent = event.data.object as Stripe.PaymentIntent;
      await handlePaymentFailed(intent);
    } else if (eventType === 'charge.refunded' || eventType === 'refund.succeeded') {
      await handleRefund(event);
    }
  } catch (err) {
    if (err instanceof Error) {
      console.error('Stripe webhook processing error:', err.message);
    } else {
      console.error('Stripe webhook processing error:', err);
    }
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
      await confirmBooking(bookingId, bookingType, intent);
    }
    return;
  }

  console.log('[Stripe Webhook] Processing payment_intent.succeeded:', {
    intentId: intent.id,
    bookingId,
    bookingType,
    amount: intent.amount_received || intent.amount,
  });

  await confirmBooking(bookingId, bookingType, intent);
}

type WebhookTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function confirmBooking(bookingId: number, bookingType: BookingType, intent: Stripe.PaymentIntent) {
  await db.transaction(tx => applyBookingPayment(tx, bookingId, bookingType, intent));
}

async function applyBookingPayment(
  tx: WebhookTx, bookingId: number, bookingType: BookingType, intent: Stripe.PaymentIntent, event?: Stripe.Event,
) {
  // Set timeouts to prevent hanging
  await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
  await tx.execute(sql`SET LOCAL statement_timeout = '15s'`);

  const bookingRows = await tx
    .select({
      id: bookingsSchema.id,
      organizationId: bookingsSchema.organizationId,
      status: bookingsSchema.status,
      bookingType: bookingsSchema.bookingType,
      totalAmount: bookingsSchema.totalAmount,
      paidAmount: bookingsSchema.paidAmount,
      balanceDue: bookingsSchema.balanceDue,
      startsAt: bookingsSchema.startsAt,
      endsAt: bookingsSchema.endsAt,
      staffId: bookingsSchema.staffId,
      meta: bookingsSchema.meta,
    })
    .from(bookingsSchema)
    .where(eq(bookingsSchema.id, bookingId))
    .for('update')
    .limit(1);

  const booking = bookingRows[0];

  if (!booking) {
    if (event) throw new Error('Service booking not found.');
    console.warn('Booking not found for payment intent', bookingId);
    return;
  }

  if (booking.bookingType !== bookingType) {
    if (event) throw new Error('Service booking type mismatch.');
    console.warn(
      'Booking type mismatch for payment intent',
      bookingId,
      booking.bookingType,
      bookingType,
    );
    return;
  }

  const canConfirm = booking.status === 'pending' || booking.status === 'confirmed';
  if (!event && !canConfirm) {
    console.warn('Booking not pending; skipping confirmation', bookingId);
    return;
  }

  const amountMinor = typeof intent.amount_received === 'number'
    ? intent.amount_received
    : typeof intent.amount === 'number'
      ? intent.amount
      : 0;
  const currency = intent.currency ?? 'usd';
  const chargeId = extractChargeId(intent);
  const amountMajor = Number((amountMinor / 100).toFixed(2));
  const currentPaid = parseNumeric(booking.paidAmount);
  const totalAmount = parseNumeric(booking.totalAmount);
  const newPaid = Number((currentPaid + amountMajor).toFixed(2));
  const meta = normalizeMeta(booking.meta);
  const reference = normalizeMeta(meta.payment_reference);
  // A checkout marker or reference must never fall through to legacy Payment Links.
  const traceableCheckout = bookingType === 'service' && (
    meta.service_checkout === true || meta.checkout_issuance_started === true || 'checkout_session_id' in reference
  );
  let applyToBooking = canConfirm && newPaid <= totalAmount;
  if (traceableCheckout) {
    applyToBooking = false;
    if (canConfirm && event && meta.checkout_issuance_started === true && meta.payment_reference == null) {
      const [issuance] = await tx.select({ status: idempotencyRecordsSchema.status })
        .from(idempotencyRecordsSchema)
        .where(and(
          eq(idempotencyRecordsSchema.organizationId, booking.organizationId),
          eq(idempotencyRecordsSchema.operation, PAYMENT_INTENT_OPERATION),
          eq(idempotencyRecordsSchema.idempotencyKey, paymentIntentScopeKey(booking.organizationId, booking.id)),
        )).limit(1);
      // While issuance may still commit, roll back the event receipt for retry.
      // A failed operation never proves that Stripe did not create a session.
      if (issuance?.status !== 'failed') throw new Error('Checkout reference is not committed.');
    }
    const holdDeadline = parseServiceHoldExpiresAt(meta);
    const sessionId = reference.checkout_session_id;
    const account = reference.stripe_account;
    // A signed success event created before the cutoff proves payment by then.
    // Its second precision cannot establish the order within the cutoff second.
    if (canConfirm && event && intent.status === 'succeeded' && intent.id
      && Number.isSafeInteger(intent.amount_received) && intent.amount_received > 0
      && typeof intent.currency === 'string'
      && holdDeadline && Number.isSafeInteger(event.created) && event.created > 0
      && (event.created + 1) * 1000 <= holdDeadline.getTime()
      && booking.staffId && booking.startsAt > new Date() && booking.endsAt > booking.startsAt
      && newPaid <= totalAmount && typeof sessionId === 'string' && sessionId.startsWith('cs_')
      && (account === null || (typeof account === 'string' && account.startsWith('acct_')))
      && account === (event.account ?? null)) {
      try {
        const session = await stripe.checkout.sessions.retrieve(sessionId, {}, {
          ...(account ? { stripeAccount: account } : {}), timeout: 3000, maxNetworkRetries: 0,
        });
        const paymentIntentId = typeof session.payment_intent === 'string'
          ? session.payment_intent : session.payment_intent?.id;
        const sessionMatches = session.id === sessionId && session.mode === 'payment'
          && session.metadata?.booking_id === String(booking.id) && session.metadata?.booking_type === 'service'
          && session.amount_total === intent.amount_received && session.currency === intent.currency
          && session.livemode === event.livemode;
        if (sessionMatches && (!paymentIntentId || paymentIntentId === intent.id)
          && (session.status === 'open' || (session.status === 'complete' && session.payment_status === 'unpaid'))) {
          throw new Error('Checkout has not reflected the successful payment yet.');
        }
        applyToBooking = sessionMatches && paymentIntentId === intent.id
          && session.status === 'complete' && session.payment_status === 'paid'
          && booking.startsAt > new Date();
      } catch (error) {
        // Missing provider records are unverified; network and other provider failures retry.
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'resource_missing')) throw error;
      }
    }
  }
  const payment = {
    organizationId: booking.organizationId,
    bookingType,
    bookingId,
    intentId: intent.id ?? null,
    chargeId,
    amountMinor,
    currency,
    notes: buildPaymentNotes(intent),
    raw: {
      ...serializeStripeObject(intent),
      source: 'stripe_webhook',
      ...(event ? {
        stripe_event_id: event.id,
        stripe_event_created: event.created,
        stripe_account: event.account ?? null,
        ...(!applyToBooking ? { reconciliation_required: true } : {}),
      } : {}),
    },
  };
  // Service events and payment records commit together. Deduplicate by intent
  // before applying any booking balances, under the existing row lock.
  if (event && (!await ensurePaymentRecorded(tx, payment) || !applyToBooking)) return;

  const newBalance = Math.max(Number((totalAmount - newPaid).toFixed(2)), 0);

  const paymentEntry = {
    recorded_at: new Date().toISOString(),
    amount: amountMajor,
    amount_minor: amountMinor,
    currency: currency?.toUpperCase() ?? 'USD',
    intent_id: intent.id ?? null,
    charge_id: chargeId,
    status: intent.status,
  };

  const existingPayments = Array.isArray(meta.payment_events) ? meta.payment_events as Array<unknown> : [];
  const updatedMeta = {
    ...meta,
    payment_events: [...existingPayments, paymentEntry],
    last_payment_event: paymentEntry,
  };

  await tx
    .update(bookingsSchema)
    .set({
      status: 'confirmed',
      paidAmount: newPaid.toFixed(2),
      balanceDue: newBalance.toFixed(2),
      meta: updatedMeta as Record<string, unknown>,
      updatedAt: new Date(),
    })
    .where(eq(bookingsSchema.id, bookingId));

  if (!event) await ensurePaymentRecorded(tx, payment);
}

async function ensurePaymentRecorded(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  payload: {
    organizationId: number;
    bookingType: 'room' | 'service';
    bookingId: number;
    intentId: string | null;
    chargeId: string | null;
    amountMinor: number;
    currency: string;
    notes: string | null;
    raw: Record<string, unknown>;
  },
) {
  if (!payload.intentId) {
    return false;
  }

  const existing = await tx
    .select({ id: paymentsSchema.id })
    .from(paymentsSchema)
    .where(
      and(
        eq(paymentsSchema.organizationId, payload.organizationId),
        eq(paymentsSchema.bookingType, payload.bookingType === 'room' ? 'room' : 'service'),
        eq(paymentsSchema.bookingId, payload.bookingId),
        eq(paymentsSchema.stripePaymentIntentId, payload.intentId),
      ),
    )
    .limit(1);

  if (existing.length > 0) {
    return false;
  }

  const amountMajor = (payload.amountMinor / 100).toFixed(2);

  await tx.insert(paymentsSchema).values({
    organizationId: payload.organizationId,
    bookingType: payload.bookingType === 'room' ? 'room' : 'service',
    bookingId: payload.bookingId,
    amount: amountMajor,
    amountMinor: payload.amountMinor,
    currency: (payload.currency ?? 'usd').toUpperCase(),
    paymentMethod: 'stripe',
    paymentDate: new Date(),
    reference: payload.intentId,
    stripePaymentIntentId: payload.intentId,
    stripeChargeId: payload.chargeId,
    status: 'succeeded',
    raw: payload.raw,
    notes: payload.notes,
  });
  return true;
}

async function handlePaymentFailed(intent: Stripe.PaymentIntent) {
  const metadata = intent.metadata ?? {};
  const bookingId = Number(metadata.booking_id);
  const bookingType = metadata.booking_type as BookingType;

  if (!Number.isFinite(bookingId) || !['room', 'service'].includes(bookingType)) {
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
    const [booking] = await (bookingType === 'service' ? query.for('update') : query).limit(1);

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

  if (bookingType === 'service') {
    await db.transaction(updateFailure);
  } else {
    await updateFailure(db);
  }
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

function buildPaymentNotes(intent: Stripe.PaymentIntent) {
  try {
    // Store structured data in raw field, but create human-readable notes
    const receiptUrl = (intent as any).charges?.data?.[0]?.receipt_url;
    const parts: string[] = [];
    
    if (intent.status) {
      parts.push(`Status: ${intent.status}`);
    }
    if (receiptUrl) {
      parts.push(`Receipt: ${receiptUrl}`);
    }
    
    return parts.length > 0 ? parts.join(' • ') : 'Stripe payment processed';
  } catch {
    return 'Stripe payment processed';
  }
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

function parseNumeric(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value))) {
    return Number(value);
  }
  return 0;
}

function normalizeMeta(meta: unknown): Record<string, unknown> {
  if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
    return meta as Record<string, unknown>;
  }
  return {};
}

function serializeStripeObject<T>(obj: T): Record<string, unknown> {
  return JSON.parse(JSON.stringify(obj));
}

function extractChargeId(intent: Stripe.PaymentIntent): string | null {
  if (typeof intent.latest_charge === 'string') {
    return intent.latest_charge;
  }
  if (intent.latest_charge && typeof intent.latest_charge === 'object') {
    const chargeObject = intent.latest_charge as Stripe.Charge;
    if (chargeObject.id) {
      return chargeObject.id;
    }
  }
  const charge = (intent as any).charges?.data?.[(intent as any).charges.data.length - 1];
  return charge?.id ?? null;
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
  if (bookingType !== 'room' && bookingType !== 'service') {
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
