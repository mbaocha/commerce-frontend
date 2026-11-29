import { and, asc, eq, gt, sql } from 'drizzle-orm';
import Stripe from 'stripe';

import { db } from '@/libs/DB';
import { bookingsSchema } from '@/models/Schema';

import { DEFAULT_HOLD_MINUTES, isServicePendingHoldExpired, parseServiceHoldExpiresAt } from './serviceBookingLifecycle';

const storedHoldDeadline = sql`case when jsonb_typeof(${bookingsSchema.meta}->'hold_expires_at') = 'string'
  and pg_input_is_valid(${bookingsSchema.meta}->>'hold_expires_at', 'timestamptz')
  then (${bookingsSchema.meta}->>'hold_expires_at')::timestamptz end`;
const fallbackHoldDeadline = sql`(${bookingsSchema.createdAt} at time zone 'UTC') + ${DEFAULT_HOLD_MINUTES} * interval '1 minute'`;

export const serviceHoldDeadline = sql`coalesce(${storedHoldDeadline}, ${fallbackHoldDeadline})`;

type SkipReason = 'hold_not_eligible' | 'checkout_reference_missing' | 'checkout_reference_invalid'
  | 'stripe_not_configured' | 'checkout_not_unpaid' | 'checkout_not_terminal'
  | 'payment_intent_not_canceled' | 'booking_changed';

/** Revisit a pending hold without releasing unknown or legacy payments. */
export async function expireServiceCheckoutHold(hold: {
  id: number;
  status: string;
  meta: Record<string, unknown>;
  createdAt: Date | null;
}, onOutcome?: (reason: SkipReason | 'provider_failure') => void): Promise<boolean> {
  const skip = (reason: SkipReason | 'provider_failure') => {
    onOutcome?.(reason);
    return false;
  };
  const { id, status, meta, createdAt } = hold;
  if (meta.service_checkout !== true
    || !isServicePendingHoldExpired(status, parseServiceHoldExpiresAt(meta), createdAt)) return skip('hold_not_eligible');

  const reference = meta.payment_reference;
  if (reference != null || Object.hasOwn(meta, 'checkout_issuance_started')) {
    if (!reference || typeof reference !== 'object'
      || !('checkout_session_id' in reference) || typeof reference.checkout_session_id !== 'string'
      || !('stripe_account' in reference)
      || (reference.stripe_account !== null && typeof reference.stripe_account !== 'string')) {
      return skip(reference == null ? 'checkout_reference_missing' : 'checkout_reference_invalid');
    }
    const key = process.env.STRIPE_SECRET_KEY;
    if (!key) return skip('stripe_not_configured');
    const stripe = new Stripe(key, { timeout: 3000, maxNetworkRetries: 0 });
    const options = reference.stripe_account ? { stripeAccount: reference.stripe_account } : {};
    const sessionId = reference.checkout_session_id;
    const matchesHold = (session: Stripe.Checkout.Session) =>
      session.id === sessionId
      && session.metadata?.booking_id === String(id)
      && session.metadata?.booking_type === 'service';
    try {
      let session = await stripe.checkout.sessions.retrieve(sessionId, {}, options);
      if (!matchesHold(session)) return skip('checkout_reference_invalid');
      if (session.status === 'open') {
        session = await stripe.checkout.sessions.expire(sessionId, {}, options);
        if (!matchesHold(session)) return skip('checkout_reference_invalid');
      }
      if (session.payment_status !== 'unpaid') return skip('checkout_not_unpaid');
      if (session.status !== 'expired' && session.status !== 'complete') return skip('checkout_not_terminal');
      if (session.payment_intent === null) {
        if (session.status !== 'expired') return skip('checkout_not_terminal');
      } else {
        const intentId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent.id;
        const intent = await stripe.paymentIntents.retrieve(intentId, {}, options);
        if (intent.status !== 'canceled') return skip('payment_intent_not_canceled');
      }
    } catch {
      // Includes completion winning the race against expiration. A later
      // observation or a success webhook can settle the hold.
      return skip('provider_failure');
    }
  }

  // PostgreSQL rechecks these predicates after a concurrent row writer commits.
  // A payment confirmation or concurrent checkout issuance invalidates this observation.
  const [expired] = await db.update(bookingsSchema)
    .set({ status: 'expired', updatedAt: new Date() })
    .where(and(
      eq(bookingsSchema.id, id),
      eq(bookingsSchema.bookingType, 'service'),
      eq(bookingsSchema.status, 'pending'),
      sql`${bookingsSchema.meta} = ${JSON.stringify(meta)}::jsonb`,
    ))
    .returning({ id: bookingsSchema.id });
  return expired !== undefined || skip('booking_changed');
}

/** Process a keyset page. The caller can continue without retaining state in Commerce. */
export async function reconcileServiceCheckoutHolds({ limit = 25, afterId = 0 } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 50
    || !Number.isInteger(afterId) || afterId < 0 || afterId > 2147483647) {
    throw new RangeError('Expected a limit from 1 to 50 and a nonnegative booking cursor.');
  }

  const holds = await db.select({
    id: bookingsSchema.id,
    status: bookingsSchema.status,
    meta: bookingsSchema.meta,
    createdAt: bookingsSchema.createdAt,
  }).from(bookingsSchema).where(and(
    eq(bookingsSchema.bookingType, 'service'),
    eq(bookingsSchema.status, 'pending'),
    gt(bookingsSchema.id, afterId),
    sql`${bookingsSchema.meta}->'service_checkout' = 'true'::jsonb`,
    sql`coalesce(
      nullif(nullif(${storedHoldDeadline}, 'infinity'::timestamptz), '-infinity'::timestamptz),
      ${fallbackHoldDeadline}
    ) < ${new Date().toISOString()}::timestamptz`,
  )).orderBy(asc(bookingsSchema.id)).limit(limit + 1);

  const batch = holds.slice(0, limit);
  const result = {
    processed: batch.length,
    expired: 0,
    skipped: 0,
    failed: 0,
    skipReasons: {} as Partial<Record<SkipReason, number>>,
    nextAfterId: holds.length > limit ? batch[batch.length - 1]!.id : null,
  };
  for (const hold of batch) {
    let providerFailed = false;
    try {
      if (await expireServiceCheckoutHold({ ...hold, meta: hold.meta ?? {} }, (reason) => {
        if (reason === 'provider_failure') {
          providerFailed = true;
        } else {
          result.skipReasons[reason] = (result.skipReasons[reason] ?? 0) + 1;
        }
      })) {
        result.expired += 1;
      } else if (providerFailed) {
        result.failed += 1;
      } else {
        result.skipped += 1;
      }
    } catch {
      result.failed += 1;
    }
  }
  return result;
}
