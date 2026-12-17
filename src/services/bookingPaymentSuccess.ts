import { and, eq, sql } from 'drizzle-orm';
import type Stripe from 'stripe';

import { db } from '@/libs/DB';
import {
  bookingsSchema,
  idempotencyRecordsSchema,
  paymentsSchema,
  webhookEventsSchema,
} from '@/models/Schema';

import {
  fingerprintPaymentIntentRequest,
  PAYMENT_INTENT_OPERATION,
  paymentIntentScopeKey,
} from './createBookingPaymentIntent';
import { parseServiceHoldExpiresAt } from './serviceBookingLifecycle';

type BookingType = 'room' | 'service';
type Recovery = { session: Stripe.Checkout.Session; account: string | null };

class UnverifiedCheckout extends Error {}

function checkoutMatchesIntent(
  session: Stripe.Checkout.Session,
  sessionId: string,
  event: Stripe.PaymentIntentSucceededEvent,
) {
  const intent = event.data.object;
  return session.id === sessionId && session.mode === 'payment'
    && session.metadata?.booking_id === intent.metadata.booking_id
    && session.metadata?.booking_type === 'service'
    && session.amount_total === intent.amount_received && session.currency === intent.currency
    && session.livemode === event.livemode;
}

export function matchesCheckoutSuccess(
  session: Stripe.Checkout.Session,
  account: string | null,
  event: Stripe.Event,
): event is Stripe.PaymentIntentSucceededEvent {
  if (event.type !== 'payment_intent.succeeded' || (event.account ?? null) !== account
    || !event.id?.startsWith('evt_') || !Number.isSafeInteger(event.created) || event.created <= 0
    || typeof event.livemode !== 'boolean') {
    return false;
  }
  const intent = event.data?.object;
  const paymentIntentId = typeof session.payment_intent === 'string'
    ? session.payment_intent
    : session.payment_intent?.id;
  return Boolean(intent && intent.object === 'payment_intent' && intent.id?.startsWith('pi_')
    && paymentIntentId === intent.id && intent.metadata?.booking_type === 'service'
    && intent.status === 'succeeded' && intent.livemode === event.livemode
    && Number.isSafeInteger(intent.amount_received) && intent.amount_received > 0
    && intent.amount === intent.amount_received && /^[a-z]{3}$/.test(intent.currency)
    && (typeof intent.latest_charge === 'string' ? intent.latest_charge : intent.latest_charge?.id)?.startsWith('ch_')
    && session.status === 'complete' && session.payment_status === 'paid'
    && checkoutMatchesIntent(session, session.id, event));
}

export async function commitServicePaymentSuccess(
  stripe: Stripe,
  event: Stripe.PaymentIntentSucceededEvent,
  recovery?: Recovery,
) {
  const intent = event.data.object;
  try {
    return await db.transaction(async (tx) => {
      const [receipt] = await tx.insert(webhookEventsSchema).values({
        stripeEventId: event.id,
        type: event.type,
        raw: serializeStripeObject(event),
      }).onConflictDoNothing({ target: webhookEventsSchema.stripeEventId })
        .returning({ id: webhookEventsSchema.id });
      if (!receipt && !recovery) {
        return { duplicate: true, credited: false };
      }
      const bookingId = Number(intent.metadata.booking_id);
      if (!Number.isSafeInteger(bookingId) || bookingId <= 0) {
        throw new Error('Invalid service booking ID.');
      }
      const credited = await applyBookingPayment(tx, stripe, bookingId, 'service', intent, event, recovery);
      return { duplicate: !receipt, credited: credited === true };
    });
  } catch (error) {
    if (error instanceof UnverifiedCheckout) {
      return { duplicate: false, credited: false };
    }
    throw error;
  }
}

export type WebhookTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function confirmBooking(stripe: Stripe, bookingId: number, bookingType: BookingType, intent: Stripe.PaymentIntent) {
  await db.transaction(tx => applyBookingPayment(tx, stripe, bookingId, bookingType, intent));
}

async function applyBookingPayment(
  tx: WebhookTx,
  stripe: Stripe,
  bookingId: number,
  bookingType: BookingType,
  intent: Stripe.PaymentIntent,
  event?: Stripe.PaymentIntentSucceededEvent,
  recovery?: Recovery,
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
      updatedAt: bookingsSchema.updatedAt,
      meta: bookingsSchema.meta,
    })
    .from(bookingsSchema)
    .where(eq(bookingsSchema.id, bookingId))
    .for('update')
    .limit(1);

  const booking = bookingRows[0];

  if (!booking) {
    if (event) {
      throw new Error('Service booking not found.');
    }
    console.warn('Booking not found for payment intent', bookingId);
    return;
  }

  if (booking.bookingType !== bookingType) {
    if (event) {
      throw new Error('Service booking type mismatch.');
    }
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
  const existingPayments = Array.isArray(meta.payment_events) ? meta.payment_events as Array<unknown> : [];
  if (recovery) {
    if (!event || meta.service_checkout !== true || reference.checkout_session_id !== recovery.session.id
      || reference.stripe_account !== recovery.account
      || recovery.session.metadata?.booking_id !== String(booking.id)
      || !matchesCheckoutSuccess(recovery.session, recovery.account, event)) {
      throw new UnverifiedCheckout();
    }
    const [issuance] = await tx.select({ fingerprint: idempotencyRecordsSchema.requestFingerprint })
      .from(idempotencyRecordsSchema)
      .where(and(
        eq(idempotencyRecordsSchema.organizationId, booking.organizationId),
        eq(idempotencyRecordsSchema.operation, PAYMENT_INTENT_OPERATION),
        eq(idempotencyRecordsSchema.idempotencyKey, paymentIntentScopeKey(booking.organizationId, booking.id)),
      )).limit(1);
    if (issuance?.fingerprint !== fingerprintPaymentIntentRequest({
      organizationId: booking.organizationId,
      bookingId,
      bookingType,
      amountInMinor: amountMinor,
      currency,
    })) {
      throw new UnverifiedCheckout();
    }
  }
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
      if (issuance?.status !== 'failed') {
        throw new Error('Checkout reference is not committed.');
      }
    }
    const holdDeadline = parseServiceHoldExpiresAt(meta);
    const sessionId = reference.checkout_session_id;
    const account = reference.stripe_account;
    const issuance = normalizeMeta(meta.checkout_issuance);
    const frozenMatches = meta.checkout_issuance === undefined || (
      issuance.version === 1 && issuance.account === account
      && issuance.amount === amountMinor && issuance.currency === currency
      && issuance.fingerprint === fingerprintPaymentIntentRequest({
        organizationId: booking.organizationId,
        bookingId,
        bookingType,
        amountInMinor: amountMinor,
        currency,
      })
    );
    // A signed success event created before the cutoff proves payment by then.
    // Its second precision cannot establish the order within the cutoff second.
    if (booking.status === 'pending' && currentPaid === 0 && frozenMatches && event && intent.status === 'succeeded' && intent.id
      && Number.isSafeInteger(intent.amount_received) && intent.amount_received > 0
      && typeof intent.currency === 'string'
      && holdDeadline && Number.isSafeInteger(event.created) && event.created > 0
      && (event.created + 1) * 1000 <= holdDeadline.getTime()
      && booking.staffId && booking.startsAt > new Date() && booking.endsAt > booking.startsAt
      && newPaid <= totalAmount && typeof sessionId === 'string' && sessionId.startsWith('cs_')
      && (account === null || (typeof account === 'string' && account.startsWith('acct_')))
      && account === (event.account ?? null)) {
      try {
        const session = recovery?.session ?? await stripe.checkout.sessions.retrieve(sessionId, {}, {
          ...(account ? { stripeAccount: account } : {}),
          timeout: 3000,
          maxNetworkRetries: 0,
        });
        const paymentIntentId = typeof session.payment_intent === 'string'
          ? session.payment_intent
          : session.payment_intent?.id;
        const sessionMatches = session.metadata?.booking_id === String(booking.id)
          && checkoutMatchesIntent(session, sessionId, event);
        if (sessionMatches && (!paymentIntentId || paymentIntentId === intent.id)
          && (session.status === 'open' || (session.status === 'complete' && session.payment_status === 'unpaid'))) {
          throw new Error('Checkout has not reflected the successful payment yet.');
        }
        applyToBooking = sessionMatches && paymentIntentId === intent.id
        && session.status === 'complete' && session.payment_status === 'paid'
        && booking.startsAt > new Date();
      } catch (error) {
        // Missing provider records are unverified; network and other provider failures retry.
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'resource_missing')) {
          throw error;
        }
      }
    }
  }
  if (recovery) {
    if (!chargeId || !event) {
      throw new UnverifiedCheckout();
    }
    const charge = recovery.account
      ? await stripe.charges.retrieve(chargeId, {}, { stripeAccount: recovery.account })
      : await stripe.charges.retrieve(chargeId);
    const chargedIntent = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id;
    if (charge.id !== chargeId || chargedIntent !== intent.id || charge.livemode !== event.livemode
      || charge.amount !== amountMinor || charge.currency !== currency || !charge.paid || !charge.captured) {
      throw new UnverifiedCheckout();
    }
    applyToBooking = applyToBooking && charge.refunded === false && charge.amount_refunded === 0
    && booking.startsAt > new Date();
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
      source: recovery ? 'stripe_checkout_recovery' : 'stripe_webhook',
      ...(event
        ? {
            stripe_event_id: event.id,
            stripe_event_created: event.created,
            stripe_account: event.account ?? null,
            ...(!applyToBooking ? { reconciliation_required: true } : {}),
          }
        : {}),
    },
  };
  // Service events and payment records commit together. Deduplicate by intent
  // before applying any booking balances, under the existing row lock.
  // Existing evidence requires operator reconciliation, even after corroboration.
  const recorded = event ? await ensurePaymentRecorded(tx, payment) : true;
  if (!recorded || (event && !applyToBooking)) {
    return;
  }

  const newBalance = Math.max(Number((totalAmount - newPaid).toFixed(2)), 0);

  const paymentEntry = {
    recorded_at: new Date().toISOString(),
    amount: amountMajor,
    amount_minor: amountMinor,
    currency: currency?.toUpperCase() ?? 'USD',
    intent_id: intent.id ?? null,
    charge_id: chargeId,
    status: intent.status,
    ...(traceableCheckout ? { checkout_session_id: reference.checkout_session_id, stripe_account: reference.stripe_account } : {}),
  };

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
      updatedAt: bookingType === 'service' && booking.updatedAt instanceof Date
        ? new Date(Math.max(Date.now(), booking.updatedAt.getTime() + 1))
        : new Date(),
    })
    .where(eq(bookingsSchema.id, bookingId));

  if (!event) {
    await ensurePaymentRecorded(tx, payment);
  }
  return true;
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

  const [existing] = await tx
    .select()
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

  if (existing) {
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

function parseNumeric(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value))) {
    return Number(value);
  }
  return 0;
}

export function normalizeMeta(meta: unknown): Record<string, unknown> {
  if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
    return meta as Record<string, unknown>;
  }
  return {};
}

export function serializeStripeObject<T>(obj: T): Record<string, unknown> {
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
