import { and, asc, eq, gt, sql } from 'drizzle-orm';
import Stripe from 'stripe';

import { db } from '@/libs/DB';
import { observe } from '@/libs/operations';
import { stripeKey } from '@/libs/stripeMode.mjs';
import { bookingsSchema, paymentsSchema } from '@/models/Schema';

import { DEFAULT_HOLD_MINUTES, isServicePendingHoldExpired, parseServiceHoldExpiresAt } from './serviceBookingLifecycle';

const storedHoldDeadline = sql`case when jsonb_typeof(${bookingsSchema.meta}->'hold_expires_at') = 'string'
  and pg_input_is_valid(${bookingsSchema.meta}->>'hold_expires_at', 'timestamptz')
  then (${bookingsSchema.meta}->>'hold_expires_at')::timestamptz end`;
const fallbackHoldDeadline = sql`(${bookingsSchema.createdAt} at time zone 'UTC') + ${DEFAULT_HOLD_MINUTES} * interval '1 minute'`;

export const serviceHoldDeadline = sql`coalesce(${storedHoldDeadline}, ${fallbackHoldDeadline})`;

type SkipReason = 'hold_not_eligible' | 'checkout_reference_missing' | 'checkout_reference_invalid'
  | 'stripe_not_configured' | 'checkout_not_unpaid' | 'checkout_not_terminal'
  | 'payment_intent_not_canceled' | 'booking_changed';

type Hold = {
  id: number;
  status: string;
  meta: Record<string, unknown>;
  createdAt: Date | null;
};

async function recoverCheckoutSuccess(
  stripe: Stripe,
  session: Stripe.Checkout.Session,
  account: string | null,
  options: Stripe.RequestOptions,
  requireRecordedForCancelled = false,
) {
  if (session.status !== 'complete' || !session.id.startsWith('cs_')
    || (account !== null && !account.startsWith('acct_'))
    || !Number.isSafeInteger(session.created) || session.created <= 0) {
    return false;
  }

  const { commitServicePaymentSuccess, matchesCheckoutSuccess } = await import('./bookingPaymentSuccess');
  let cursor: string | undefined;
  let success: Stripe.PaymentIntentSucceededEvent | undefined;
  for (let page = 0; page < 3; page++) {
    const query: Stripe.EventListParams = {
      type: 'payment_intent.succeeded',
      created: { gte: session.created },
      limit: 100,
      ...(cursor ? { starting_after: cursor } : {}),
    };
    const events = account ? await stripe.events.list(query, options) : await stripe.events.list(query);
    if (!Array.isArray(events.data) || typeof events.has_more !== 'boolean') {
      return false;
    }
    for (const event of events.data) {
      if (matchesCheckoutSuccess(session, account, event) && event.created >= session.created
        && (!success || event.created < success.created)) {
        success = event;
      }
    }
    if (!events.has_more) {
      if (!success) {
        return false;
      }
      const outcome = await commitServicePaymentSuccess(stripe, success, { session, account });
      if (!requireRecordedForCancelled) {
        return outcome.credited;
      }
      const intent = success.data.object;
      const chargeId = typeof intent.latest_charge === 'string' ? intent.latest_charge : intent.latest_charge?.id;
      if (!chargeId) {
        return false;
      }
      const [recorded] = await db.select({ id: paymentsSchema.id }).from(paymentsSchema).where(and(
        eq(paymentsSchema.bookingId, Number(session.metadata?.booking_id)),
        eq(paymentsSchema.bookingType, 'service'),
        eq(paymentsSchema.status, 'succeeded'),
        eq(paymentsSchema.stripePaymentIntentId, intent.id),
        eq(paymentsSchema.stripeChargeId, chargeId),
        eq(paymentsSchema.amountMinor, intent.amount_received),
        eq(paymentsSchema.currency, intent.currency.toUpperCase()),
        sql`${paymentsSchema.raw}->>'stripe_event_id' = ${success.id}`,
        sql`${paymentsSchema.raw}->'stripe_account' = ${JSON.stringify(account)}::jsonb`,
      )).limit(1);
      return !!recorded;
    }
    const next = events.data.at(-1)?.id;
    if (!next?.startsWith('evt_') || next === cursor) {
      return false;
    }
    cursor = next;
  }
  return false;
}

/** Revisit a pending hold without releasing unknown or legacy payments. */
export async function expireServiceCheckoutHold(
  hold: Hold,
  onOutcome?: (reason: SkipReason | 'provider_failure') => void,
): Promise<boolean> {
  const outcome = await reconcileHold(hold, false);
  if (outcome === 'expired') {
    return true;
  }
  if (outcome !== 'recovered') {
    onOutcome?.(outcome);
  }
  return false;
}

async function reconcileHold(
  hold: Hold,
  recoverSuccess: boolean,
): Promise<SkipReason | 'provider_failure' | 'expired' | 'recovered'> {
  const { id, status, meta, createdAt } = hold;
  if (meta.service_checkout !== true
    || !isServicePendingHoldExpired(status, parseServiceHoldExpiresAt(meta), createdAt)) {
    return 'hold_not_eligible';
  }

  const reference = meta.payment_reference;
  if (reference != null || Object.hasOwn(meta, 'checkout_issuance_started')) {
    if (!reference || typeof reference !== 'object'
      || !('checkout_session_id' in reference) || typeof reference.checkout_session_id !== 'string'
      || !('stripe_account' in reference)
      || (reference.stripe_account !== null && typeof reference.stripe_account !== 'string')) {
      return reference == null ? 'checkout_reference_missing' : 'checkout_reference_invalid';
    }
    const key = stripeKey();
    if (!key) {
      return 'stripe_not_configured';
    }
    const stripe = new Stripe(key, { timeout: 3000, maxNetworkRetries: 0 });
    const options = reference.stripe_account ? { stripeAccount: reference.stripe_account } : {};
    const sessionId = reference.checkout_session_id;
    const matchesHold = (session: Stripe.Checkout.Session) =>
      session.livemode === (process.env.STRIPE_MODE === 'live') && session.id === sessionId
      && session.metadata?.booking_id === String(id)
      && session.metadata?.booking_type === 'service';
    try {
      let session = reference.stripe_account
        ? await stripe.checkout.sessions.retrieve(sessionId, {}, options)
        : await stripe.checkout.sessions.retrieve(sessionId);
      if (!matchesHold(session)) {
        return 'checkout_reference_invalid';
      }
      if (session.status === 'open') {
        session = reference.stripe_account
          ? await stripe.checkout.sessions.expire(sessionId, {}, options)
          : await stripe.checkout.sessions.expire(sessionId);
        if (!matchesHold(session)) {
          return 'checkout_reference_invalid';
        }
      }
      if (session.payment_status !== 'unpaid') {
        if (recoverSuccess && session.payment_status === 'paid'
          && await recoverCheckoutSuccess(stripe, session, reference.stripe_account, options)) {
          return 'recovered';
        }
        return 'checkout_not_unpaid';
      }
      if (session.status !== 'expired' && session.status !== 'complete') {
        return 'checkout_not_terminal';
      }
      if (session.payment_intent === null) {
        if (session.status !== 'expired') {
          return 'checkout_not_terminal';
        }
      } else {
        const intentId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent.id;
        const intent = reference.stripe_account
          ? await stripe.paymentIntents.retrieve(intentId, {}, options)
          : await stripe.paymentIntents.retrieve(intentId);
        if (intent.livemode !== (process.env.STRIPE_MODE === 'live') || intent.status !== 'canceled') {
          return 'payment_intent_not_canceled';
        }
      }
    } catch {
      // Includes completion winning the race against expiration. A later
      // observation or a success webhook can settle the hold.
      return 'provider_failure';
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
  return expired ? 'expired' : 'booking_changed';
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
    recovered: 0,
    skipped: 0,
    failed: 0,
    skipReasons: {} as Partial<Record<SkipReason, number>>,
    nextAfterId: holds.length > limit ? batch[batch.length - 1]!.id : null,
  };
  for (const hold of batch) {
    try {
      const outcome = await reconcileHold({ ...hold, meta: hold.meta ?? {} }, true);
      if (outcome === 'expired' || outcome === 'recovered') {
        result[outcome] += 1;
      } else if (outcome === 'provider_failure') {
        observe('recovery', 'failed');
        result.failed += 1;
      } else {
        result.skipped += 1;
        result.skipReasons[outcome] = (result.skipReasons[outcome] ?? 0) + 1;
      }
    } catch {
      observe('recovery', 'failed');
      result.failed += 1;
    }
  }
  return result;
}

/** Retry cancellation follow-up without changing booking status or capacity. */
export async function reconcileCancelledCheckoutSessions({ limit = 25, afterId = 0 } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 50
    || !Number.isInteger(afterId) || afterId < 0 || afterId > 2147483647) {
    throw new RangeError('Expected a limit from 1 to 50 and a nonnegative booking cursor.');
  }

  const pending = sql`${bookingsSchema.meta}->'cancellation_checkout_pending' = 'true'::jsonb`;
  const cancelled = and(eq(bookingsSchema.bookingType, 'service'), eq(bookingsSchema.status, 'cancelled'), pending);
  const rows = await db.select({ id: bookingsSchema.id, meta: bookingsSchema.meta })
    .from(bookingsSchema).where(and(cancelled, gt(bookingsSchema.id, afterId)))
    .orderBy(asc(bookingsSchema.id)).limit(limit + 1);
  const batch = rows.slice(0, limit);
  const result = {
    processed: batch.length,
    completed: 0,
    pending: 0,
    nextAfterId: rows.length > limit ? batch[batch.length - 1]!.id : null,
  };
  const key = stripeKey();
  if (!batch.length || !key) {
    return { ...result, pending: batch.length };
  }
  const stripe = new Stripe(key, { timeout: 3000, maxNetworkRetries: 0 });
  for (const row of batch) {
    const ref = row.meta?.payment_reference;
    if (!ref || typeof ref !== 'object' || !('checkout_session_id' in ref)
      || typeof ref.checkout_session_id !== 'string' || !ref.checkout_session_id.startsWith('cs_')
      || !('stripe_account' in ref)
      || (ref.stripe_account !== null && (typeof ref.stripe_account !== 'string' || !ref.stripe_account.startsWith('acct_')))) {
      result.pending++;
      continue;
    }
    const id = ref.checkout_session_id;
    const options = ref.stripe_account ? { stripeAccount: ref.stripe_account } : {};
    const matches = (session: Stripe.Checkout.Session) =>
      session.livemode === (process.env.STRIPE_MODE === 'live') && session.id === id && session.metadata?.booking_id === String(row.id)
      && session.metadata?.booking_type === 'service';
    try {
      let session = ref.stripe_account
        ? await stripe.checkout.sessions.retrieve(id, {}, options)
        : await stripe.checkout.sessions.retrieve(id);
      if (matches(session) && session.status === 'open') {
        session = ref.stripe_account
          ? await stripe.checkout.sessions.expire(id, {}, options)
          : await stripe.checkout.sessions.expire(id);
      }
      if (!matches(session) || (session.status !== 'expired'
        && !(session.status === 'complete' && session.payment_status === 'paid'
          && await recoverCheckoutSuccess(stripe, session, ref.stripe_account, options, true)))) {
        observe('recovery', 'pending');
        result.pending++;
        continue;
      }
      const [cleared] = await db.update(bookingsSchema)
        .set({ meta: sql`${bookingsSchema.meta} - 'cancellation_checkout_pending'` })
        .where(and(eq(bookingsSchema.id, row.id), cancelled, sql`${bookingsSchema.meta}->'payment_reference' = ${JSON.stringify(ref)}::jsonb`))
        .returning({ id: bookingsSchema.id });
      if (cleared) {
        result.completed++;
      } else {
        observe('recovery', 'pending');
        result.pending++;
      }
    } catch {
      observe('recovery', 'failed');
      result.pending++;
    }
  }
  return result;
}
