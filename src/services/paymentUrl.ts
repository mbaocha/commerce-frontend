import Stripe from 'stripe';

import { db } from '@/libs/DB';
import { stripeKey } from '@/libs/stripeMode.mjs';

import { fetchBookingWithRelations, getBookingByCode } from './bookings';
import {
  createBookingPaymentIntent,
  fingerprintPaymentIntentRequest,
  PAYMENT_INTENT_OPERATION,
  paymentIntentScopeKey,
  type VerifiedCheckoutTerms,
} from './createBookingPaymentIntent';
import { readIdempotencyReceipt } from './idempotency';
import { parseServiceHoldExpiresAt } from './serviceBookingLifecycle';

export type PaymentUrlResult = {
  booking_code: string;
  payment_url: string | null;
  payment_intent_id: string | null;
  has_payment_intent: boolean;
  checkout?: VerifiedCheckoutTerms;
};

type Booking = NonNullable<Awaited<ReturnType<typeof fetchBookingWithRelations>>>;

function readCheckoutReference(booking: Booking) {
  const raw = booking.meta.payment_reference;
  if (booking.status !== 'pending' || booking.startsAt <= new Date()
    || (parseServiceHoldExpiresAt(booking.meta)?.getTime() ?? 0) <= Date.now()
    || Number(booking.paidAmount) !== 0
    || !raw || typeof raw !== 'object'
    || !('checkout_session_id' in raw) || typeof raw.checkout_session_id !== 'string' || !raw.checkout_session_id.startsWith('cs_')
    || !('stripe_account' in raw) || typeof raw.stripe_account !== 'string' || !raw.stripe_account.startsWith('acct_')) {
    return null;
  }
  return { id: raw.checkout_session_id, account: raw.stripe_account };
}

async function readVerifiedServiceLink(
  booking: Booking,
  organizationId: number,
  bookingCode: string,
  customerId: number,
): Promise<PaymentUrlResult> {
  const result: PaymentUrlResult = {
    booking_code: booking.bookingCode ?? bookingCode,
    payment_url: null,
    payment_intent_id: null,
    has_payment_intent: false,
  };
  const reference = readCheckoutReference(booking);
  const key = stripeKey();
  if (!reference || !key) {
    return result;
  }
  try {
    const receipt = await readIdempotencyReceipt(
      organizationId,
      PAYMENT_INTENT_OPERATION,
      paymentIntentScopeKey(organizationId, booking.id),
    );
    if (receipt?.status !== 'completed') {
      return result;
    }
    const issuance = booking.meta.checkout_issuance;
    if (issuance !== undefined && (!issuance || typeof issuance !== 'object'
      || !('account' in issuance) || issuance.account !== reference.account
      || !('fingerprint' in issuance) || issuance.fingerprint !== receipt.requestFingerprint)) {
      return result;
    }
    const stripe = new Stripe(key, { timeout: 3000, maxNetworkRetries: 0 });
    const session = await stripe.checkout.sessions.retrieve(reference.id, {}, { stripeAccount: reference.account });
    const amount = session.amount_total;
    const currency = session.currency;
    if (session.id !== reference.id || session.mode !== 'payment' || session.status !== 'open'
      || session.payment_status !== 'unpaid' || session.metadata?.booking_id !== String(booking.id)
      || session.metadata?.booking_type !== 'service'
      || session.livemode !== (process.env.STRIPE_MODE === 'live') || !Number.isSafeInteger(session.expires_at)
      || session.expires_at * 1000 <= Date.now()
      || typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0
      || typeof currency !== 'string' || !/^[a-z]{3}$/.test(currency)
      || !session.url) {
      return result;
    }
    if (receipt.requestFingerprint !== fingerprintPaymentIntentRequest({
      organizationId,
      bookingId: booking.id,
      bookingType: 'service',
      amountInMinor: amount,
      currency,
    })) {
      return result;
    }
    const url = new URL(session.url);
    if (url.protocol !== 'https:' || url.username || url.password) {
      return result;
    }

    const currentReceipt = await readIdempotencyReceipt(
      organizationId,
      PAYMENT_INTENT_OPERATION,
      paymentIntentScopeKey(organizationId, booking.id),
    );
    if (currentReceipt?.id !== receipt.id || currentReceipt.status !== 'completed'
      || currentReceipt.requestFingerprint !== receipt.requestFingerprint) {
      return result;
    }
    const current = await fetchBookingWithRelations(organizationId, bookingCode, db);
    if (!current || current.id !== booking.id || current.customerId !== customerId || current.bookingType !== 'service'
      || current.updatedAt.getTime() !== booking.updatedAt.getTime()) {
      return result;
    }
    const currentReference = readCheckoutReference(current);
    if (currentReference?.id !== reference.id || currentReference.account !== reference.account
      || session.expires_at * 1000 <= Date.now()) {
      return result;
    }
    const intent = typeof session.payment_intent === 'string'
      ? session.payment_intent
      : session.payment_intent?.id ?? null;
    return {
      ...result,
      payment_url: session.url,
      payment_intent_id: intent,
      has_payment_intent: intent !== null,
      checkout: {
        amount: amount / 100,
        currency: currency.toUpperCase(),
        expires_at: new Date(Math.min(
          session.expires_at * 1000,
          parseServiceHoldExpiresAt(current.meta)!.getTime(),
        )).toISOString(),
      },
    };
  } catch {
    return result;
  }
}

export async function getPaymentUrl(
  organizationId: number,
  bookingCode: string,
  customerId?: number,
): Promise<PaymentUrlResult | null> {
  const booking = await fetchBookingWithRelations(organizationId, bookingCode, db);
  if (!booking || (customerId !== undefined && booking.customerId !== customerId)) {
    return null;
  }
  if (booking.bookingType === 'service') {
    return customerId === undefined ? null : readVerifiedServiceLink(booking, organizationId, bookingCode, customerId);
  }

  const legacy = await getBookingByCode(organizationId, bookingCode);
  if (!legacy) {
    return null;
  }
  const reference = legacy.meta.payment_reference as { payment_url?: string; payment_intent_id?: string } | undefined;
  const intent = reference?.payment_intent_id ?? null;
  return {
    booking_code: legacy.booking_code,
    payment_url: reference?.payment_url ?? null,
    payment_intent_id: intent,
    has_payment_intent: intent !== null,
  };
}

export async function recoverPaymentUrl(
  organizationId: number,
  bookingCode: string,
  customerId: number,
  // Used only if this recovery is the first issuance.
  chat: { conversationId?: string; actorId?: string } = {},
) {
  const booking = await fetchBookingWithRelations(organizationId, bookingCode, db);
  if (!booking || booking.customerId !== customerId || booking.bookingType !== 'service') {
    return null;
  }
  const outcome = await createBookingPaymentIntent({
    organizationId,
    bookingId: booking.id,
    recoveryCustomerId: customerId,
    requestedAmount: 0,
    method: 'stripe',
    ...chat,
  });
  if (!outcome.ok) {
    return { booking_code: booking.bookingCode ?? bookingCode, payment_url: null, checkout_status: outcome.code === 'checkout_pending' ? 'pending' : 'unavailable' };
  }
  const verified = outcome.replayed
    ? { payment_url: outcome.paymentUrl, checkout: outcome.checkout }
    : await getPaymentUrl(organizationId, bookingCode, customerId);
  return { booking_code: booking.bookingCode ?? bookingCode, payment_url: verified?.payment_url ?? null, ...(verified?.checkout ? { checkout: verified.checkout } : {}), checkout_status: verified?.payment_url ? 'available' : 'unavailable' };
}
