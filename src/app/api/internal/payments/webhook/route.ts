import { and, eq, sql } from 'drizzle-orm';
import Stripe from 'stripe';

import { db } from '@/libs/DB';
import { fail, ok } from '@/libs/http/responses';
import {
  cancellationsSchema,
  paymentsSchema,
  roomReservationsSchema,
  serviceBookingsSchema,
  webhookEventsSchema,
} from '@/models/Schema';

const stripeSecret = process.env.STRIPE_SECRET_KEY;
const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

if (!stripeSecret) {
  throw new Error('STRIPE_SECRET_KEY is not configured.');
}

if (!webhookSecret) {
  throw new Error('STRIPE_WEBHOOK_SECRET is not configured.');
}

const stripe = new Stripe(stripeSecret);

type BookingType = 'lodging' | 'service';

export async function POST(request: Request) {
  const signature = request.headers.get('stripe-signature');
  if (!signature) {
    return fail('Missing Stripe signature header.', 400);
  }

  const payload = await request.text();

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(payload, signature, webhookSecret);
  } catch (err) {
    if (err instanceof Error) {
      return fail(`Invalid signature: ${err.message}`, 400);
    }
    return fail('Invalid signature', 400);
  }

  const isDuplicate = await recordEvent(event);
  if (isDuplicate) {
    return ok({ received: true, duplicate: true });
  }

  try {
    switch (event.type) {
      case 'payment_intent.succeeded': {
        const intent = event.data.object as Stripe.PaymentIntent;
        await handlePaymentIntentSucceeded(intent);
        break;
      }
      case 'payment_intent.payment_failed': {
        const intent = event.data.object as Stripe.PaymentIntent;
        await handlePaymentFailed(intent);
        break;
      }
      case 'charge.refunded':
      case 'refund.succeeded': {
        await handleRefund(event);
        break;
      }
      default:
        break;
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

  if (!Number.isFinite(bookingId) || !['lodging', 'service'].includes(bookingType)) {
    console.warn('payment_intent.succeeded missing metadata; skipping.', metadata);
    return;
  }

  if (await paymentAlreadyRecorded(intent.id)) {
    return;
  }

  if (bookingType === 'lodging') {
    await confirmLodgingBooking(bookingId, intent);
  } else {
    await confirmServiceBooking(bookingId, intent);
  }
}

async function confirmLodgingBooking(bookingId: number, intent: Stripe.PaymentIntent) {
  await db.transaction(async (tx) => {
    const reservationResult = await tx.execute(sql`
      SELECT id, organization_id, status
      FROM room_reservations
      WHERE id = ${bookingId}
      FOR UPDATE
    `);
    const reservation = reservationResult.rows?.[0] as
      | { id: number; organization_id: number; status: string }
      | undefined;

    if (!reservation) {
      console.warn('Lodging booking not found for payment intent', bookingId);
      return;
    }

    if (reservation.status !== 'pending' && reservation.status !== 'confirmed') {
      console.warn('Lodging booking not pending; skipping confirmation', bookingId);
      return;
    }

    const amountMinor = typeof intent.amount_received === 'number'
      ? intent.amount_received
      : typeof intent.amount === 'number'
        ? intent.amount
        : 0;
    const currency = intent.currency ?? 'usd';
    const chargeId = extractChargeId(intent);

    if (reservation.status === 'confirmed') {
      await ensurePaymentRecorded(tx, {
        organizationId: reservation.organization_id,
        bookingType: 'room',
        bookingId,
        intentId: intent.id ?? null,
        chargeId,
        amountMinor,
        currency,
        notes: buildPaymentNotes(intent),
        raw: serializeStripeObject(intent),
      });
      return;
    }

    await tx
      .update(roomReservationsSchema)
      .set({
        status: 'confirmed',
        updatedAt: new Date(),
      })
      .where(eq(roomReservationsSchema.id, bookingId));

    await ensurePaymentRecorded(tx, {
      organizationId: reservation.organization_id,
      bookingType: 'room',
      bookingId,
      intentId: intent.id ?? null,
      chargeId,
      amountMinor,
      currency,
      notes: buildPaymentNotes(intent),
      raw: serializeStripeObject(intent),
    });
  });
}

async function confirmServiceBooking(bookingId: number, intent: Stripe.PaymentIntent) {
  await db.transaction(async (tx) => {
    const bookingResult = await tx.execute(sql`
      SELECT id, organization_id, status
      FROM service_bookings
      WHERE id = ${bookingId}
      FOR UPDATE
    `);
    const booking = bookingResult.rows?.[0] as
      | { id: number; organization_id: number; status: string }
      | undefined;

    if (!booking) {
      console.warn('Service booking not found for payment intent', bookingId);
      return;
    }

    if (booking.status !== 'pending' && booking.status !== 'confirmed') {
      console.warn('Service booking not pending; skipping confirmation', bookingId);
      return;
    }

    const amountMinor = typeof intent.amount_received === 'number'
      ? intent.amount_received
      : typeof intent.amount === 'number'
        ? intent.amount
        : 0;
    const currency = intent.currency ?? 'usd';
    const chargeId = extractChargeId(intent);

    if (booking.status === 'confirmed') {
      await ensurePaymentRecorded(tx, {
        organizationId: booking.organization_id,
        bookingType: 'service',
        bookingId,
        intentId: intent.id ?? null,
        chargeId,
        amountMinor,
        currency,
        notes: buildPaymentNotes(intent),
        raw: serializeStripeObject(intent),
      });
      return;
    }

    await tx
      .update(serviceBookingsSchema)
      .set({
        status: 'confirmed',
        updatedAt: new Date(),
      })
      .where(eq(serviceBookingsSchema.id, bookingId));

    await ensurePaymentRecorded(tx, {
      organizationId: booking.organization_id,
      bookingType: 'service',
      bookingId,
      intentId: intent.id ?? null,
      chargeId,
      amountMinor,
      currency,
      notes: buildPaymentNotes(intent),
      raw: serializeStripeObject(intent),
    });
  });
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
    return;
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
    return;
  }

  const amountMajor = Number((payload.amountMinor / 100).toFixed(2));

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
}

async function handlePaymentFailed(intent: Stripe.PaymentIntent) {
  const metadata = intent.metadata ?? {};
  const bookingId = Number(metadata.booking_id);
  const bookingType = metadata.booking_type as BookingType;

  if (!Number.isFinite(bookingId) || !['lodging', 'service'].includes(bookingType)) {
    return;
  }

  const failureNote = buildFailureNotes(intent);

  if (bookingType === 'lodging') {
    const [reservation] = await db
      .select({ notes: roomReservationsSchema.notes })
      .from(roomReservationsSchema)
      .where(eq(roomReservationsSchema.id, bookingId))
      .limit(1);

    if (!reservation) {
      return;
    }

    const merged = mergeNotes(reservation.notes, failureNote);

    await db
      .update(roomReservationsSchema)
      .set({
        notes: merged,
        updatedAt: new Date(),
      })
      .where(eq(roomReservationsSchema.id, bookingId));
  } else {
    const [booking] = await db
      .select({ notes: serviceBookingsSchema.notes })
      .from(serviceBookingsSchema)
      .where(eq(serviceBookingsSchema.id, bookingId))
      .limit(1);

    if (!booking) {
      return;
    }

    const merged = mergeNotes(booking.notes, failureNote);

    await db
      .update(serviceBookingsSchema)
      .set({
        notes: merged,
        updatedAt: new Date(),
      })
      .where(eq(serviceBookingsSchema.id, bookingId));
  }
}

async function paymentAlreadyRecorded(intentId: string | null | undefined) {
  if (!intentId) {
    return false;
  }

  const existing = await db
    .select({ id: paymentsSchema.id })
    .from(paymentsSchema)
    .where(eq(paymentsSchema.stripePaymentIntentId, intentId))
    .limit(1);

  return existing.length > 0;
}

function buildPaymentNotes(intent: Stripe.PaymentIntent) {
  try {
    return JSON.stringify({
      currency: intent.currency,
      amount_received: intent.amount_received,
      status: intent.status,
      receipt_url: intent.charges?.data?.[0]?.receipt_url ?? null,
      created: intent.created,
    });
  } catch {
    return null;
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
  const charge = intent.charges?.data?.[intent.charges.data.length - 1];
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
  if (event.type === 'refund.succeeded') {
    const refund = event.data.object as Stripe.Refund;
    const paymentIntentId = typeof refund.payment_intent === 'string' ? refund.payment_intent : refund.payment_intent ?? null;
    const chargeId = typeof refund.charge === 'string' ? refund.charge : refund.charge ?? null;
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
      : charge.payment_intent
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

  const payment = paymentRows[0];
  const bookingType = payment.bookingType;
  if (bookingType !== 'room' && bookingType !== 'service') {
    return;
  }

  if (context.amountMinor <= 0) {
    return;
  }

  await db.transaction(async (tx) => {
    const cancellationResult = await tx.execute(sql`
      SELECT id, refund_status
      FROM cancellations
      WHERE organization_id = ${payment.organizationId}
        AND booking_type = ${bookingType}
        AND booking_id = ${payment.bookingId}
      ORDER BY cancelled_at DESC
      LIMIT 1
      FOR UPDATE
    `);

    const cancellation = cancellationResult.rows?.[0] as { id: number; refund_status: string } | undefined;
    if (!cancellation) {
      console.warn('Refund received but no cancellation found', context);
      return;
    }

    if (cancellation.refund_status === 'processed') {
      return;
    }

    const amountMajor = Number((context.amountMinor / 100).toFixed(2));

    await tx
      .update(cancellationsSchema)
      .set({
        refundStatus: 'processed',
        processedAt: new Date(),
        refundAmount: amountMajor,
        refundAmountMinor: context.amountMinor,
        refundCurrency: context.currency.toUpperCase(),
        processorRef: context.refundId ?? context.chargeId ?? null,
        updatedAt: new Date(),
      })
      .where(eq(cancellationsSchema.id, cancellation.id));
  });
}
