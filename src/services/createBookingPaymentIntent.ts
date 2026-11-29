/**
 * Idempotent Core-facing payment-intent creation for pending bookings.
 * Service bookings charge the catalogue reservation fee; room semantics unchanged.
 */

import { createHash } from 'node:crypto';

import { eq, sql } from 'drizzle-orm';
import Stripe from 'stripe';

import { db } from '@/libs/DB';
import {
  bookingsSchema,
  catalogItemsSchema,
  organizationsSchema,
} from '@/models/Schema';
import {
  claimIdempotencyKey,
  completeIdempotencyKey,
  failIdempotencyKey,
  lockBookingRowForUpdate,
} from '@/services/idempotency';
import {
  isServicePendingHoldExpired,
  parseServiceHoldExpiresAt,
  resolveServiceConfirmationPaymentAmount,
} from '@/services/serviceBookingLifecycle';

const stripeSecretKey = process.env.STRIPE_SECRET_KEY;

if (!stripeSecretKey) {
  throw new Error('STRIPE_SECRET_KEY is not configured.');
}

const stripe = new Stripe(stripeSecretKey);

export const PAYMENT_INTENT_OPERATION = 'booking.payment_intent';
const HOLD_MINUTES = 15;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type CreateBookingPaymentIntentInput = {
  organizationId: number;
  bookingId: number;
  requestedAmount: number;
  overrideCurrency?: string;
  method: 'stripe';
};

export type CreateBookingPaymentIntentOutcome =
  | { ok: true; status: 200; paymentUrl: string; replayed: boolean }
  | { ok: false; status: number; code: string; message: string };

type BookingRecord = {
  id: number;
  organizationId: number;
  type: 'room' | 'service';
  status: string;
  createdAt?: Date | null;
  holdExpiresAt: Date | null;
  currency?: string | null;
  itemName: string;
  itemConfig: Record<string, unknown> | null;
  meta: Record<string, unknown>;
};

type ChargeContext = {
  amountInMinor: number;
  currency: string;
  chargeAmount: number;
};

type PaymentReference = {
  payment_intent_id?: unknown;
  payment_url?: unknown;
  stored_at?: unknown;
  checkout_session_id?: unknown;
};

export function paymentIntentScopeKey(organizationId: number, bookingId: number): string {
  return `${organizationId}:${bookingId}`;
}

export function stripePaymentIntentIdempotencyKey(
  organizationId: number,
  bookingId: number,
): string {
  return `pi-create-${organizationId}-${bookingId}`;
}

export function stripePaymentLinkIdempotencyKey(
  organizationId: number,
  bookingId: number,
): string {
  return `plink-create-${organizationId}-${bookingId}`;
}

export function fingerprintPaymentIntentRequest(input: {
  organizationId: number;
  bookingId: number;
  amountInMinor: number;
  currency: string;
  bookingType: 'room' | 'service';
}): string {
  const payload = JSON.stringify({
    organization_id: input.organizationId,
    booking_id: input.bookingId,
    amount_minor: input.amountInMinor,
    currency: input.currency,
    booking_type: input.bookingType,
  });
  return createHash('sha256').update(payload).digest('hex');
}

export function isValidStoredPaymentReference(
  reference: unknown,
): reference is { payment_url: string } {
  if (!reference || typeof reference !== 'object' || Array.isArray(reference)) {
    return false;
  }
  const record = reference as PaymentReference;
  const paymentIntentId = record.payment_intent_id;
  const paymentUrl = record.payment_url;
  return (
    ((typeof paymentIntentId === 'string' && paymentIntentId.trim().length > 0)
      || (typeof record.checkout_session_id === 'string' && record.checkout_session_id.startsWith('cs_')))
    && typeof paymentUrl === 'string'
    && paymentUrl.trim().length > 0
    && paymentUrl.startsWith('https://')
  );
}

export function isMalformedStoredPaymentReference(reference: unknown): boolean {
  if (reference === undefined || reference === null) {
    return false;
  }
  if (typeof reference !== 'object' || Array.isArray(reference)) {
    return true;
  }
  const record = reference as PaymentReference;
  const hasIntent = typeof record.payment_intent_id === 'string'
    && record.payment_intent_id.trim().length > 0;
  const hasUrl = typeof record.payment_url === 'string'
    && record.payment_url.trim().length > 0;
  if (!hasIntent && !hasUrl && record.checkout_session_id === undefined) {
    return false;
  }
  return !isValidStoredPaymentReference(reference);
}

function normalizeMeta(meta: unknown): Record<string, unknown> {
  if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
    return meta as Record<string, unknown>;
  }
  return {};
}

function extractCurrency(config: Record<string, unknown>) {
  const candidateKeys = ['currency', 'currencyCode', 'currency_code', 'priceCurrency'];
  for (const key of candidateKeys) {
    const value = config[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value;
    }
  }
  return null;
}

function toMinorUnits(amount: number) {
  return Math.round(amount * 100);
}

function defaultCurrencyForCountry(country: string) {
  switch (country.toUpperCase()) {
    case 'US':
      return 'usd';
    case 'NG':
      return 'ngn';
    case 'GB':
    case 'UK':
      return 'gbp';
    case 'EU':
      return 'eur';
    default:
      return 'gbp';
  }
}

async function loadOrganization(id: number) {
  const [organization] = await db
    .select({
      id: organizationsSchema.id,
      country: organizationsSchema.country,
      stripeConnectAccountId: organizationsSchema.stripeConnectAccountId,
    })
    .from(organizationsSchema)
    .where(eq(organizationsSchema.id, id))
    .limit(1);

  return organization ?? null;
}

async function loadBookingForUpdate(
  tx: Tx,
  bookingId: number,
): Promise<BookingRecord | null> {
  const [result] = await tx
    .select({
      id: bookingsSchema.id,
      organizationId: bookingsSchema.organizationId,
      bookingType: bookingsSchema.bookingType,
      status: bookingsSchema.status,
      createdAt: bookingsSchema.createdAt,
      meta: bookingsSchema.meta,
      itemName: catalogItemsSchema.name,
      itemConfig: catalogItemsSchema.config,
    })
    .from(bookingsSchema)
    .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
    .where(eq(bookingsSchema.id, bookingId))
    .limit(1);

  if (!result) {
    return null;
  }

  const meta = normalizeMeta(result.meta);
  const config = (result.itemConfig ?? {}) as Record<string, unknown>;

  return {
    id: result.id,
    organizationId: result.organizationId,
    status: result.status,
    createdAt: result.createdAt,
    holdExpiresAt: parseServiceHoldExpiresAt(meta),
    type: result.bookingType === 'room' ? 'room' : 'service',
    currency: extractCurrency(config),
    itemName: result.itemName,
    itemConfig: config,
    meta,
  };
}

function resolveChargeContext(
  booking: BookingRecord,
  input: CreateBookingPaymentIntentInput,
  organizationCountry: string | null,
): ChargeContext | { error: CreateBookingPaymentIntentOutcome } {
  const itemConfig = (booking.itemConfig ?? {}) as Record<string, unknown>;
  let chargeAmount = input.requestedAmount;

  if (booking.type === 'service') {
    const requiredAmount = resolveServiceConfirmationPaymentAmount(
      booking.meta,
      itemConfig,
    );
    if (requiredAmount <= 0) {
      return {
        error: {
          ok: false,
          status: 409,
          code: 'payment_not_required',
          message: 'This service booking does not require a confirmation payment.',
        },
      };
    }
    chargeAmount = requiredAmount;
  }

  const currency = (
    input.overrideCurrency?.toLowerCase()
    ?? booking.currency?.toLowerCase()
    ?? (organizationCountry ? defaultCurrencyForCountry(organizationCountry) : 'gbp')
  );

  const amountInMinor = toMinorUnits(chargeAmount);
  if (amountInMinor <= 0) {
    return {
      error: {
        ok: false,
        status: 422,
        code: 'invalid_amount',
        message: 'amount must convert to a positive integer in minor units.',
      },
    };
  }

  return { amountInMinor, currency, chargeAmount };
}

function validateBookingEligibility(
  booking: BookingRecord,
): CreateBookingPaymentIntentOutcome | null {
  if (booking.status !== 'pending') {
    return {
      ok: false,
      status: 409,
      code: 'booking_not_pending',
      message: 'Only pending bookings can create payment intents.',
    };
  }

  const isExpired = isServicePendingHoldExpired(
    booking.status,
    booking.holdExpiresAt ?? null,
    booking.createdAt,
    HOLD_MINUTES,
  );
  if (isExpired) {
    return {
      ok: false,
      status: 409,
      code: 'hold_expired',
      message: 'Booking hold has expired.',
    };
  }

  return null;
}

function readStoredPaymentReference(meta: Record<string, unknown>) {
  return meta.payment_reference;
}

async function persistPaymentReference(
  tx: Tx,
  bookingId: number,
  meta: Record<string, unknown>,
  resource: StripePaymentResource,
) {
  const updatedMeta = {
    ...meta,
    payment_reference: {
      ...('sessionId' in resource
        ? { checkout_session_id: resource.sessionId, stripe_account: resource.account }
        : { payment_intent_id: resource.paymentIntentId }),
      payment_url: resource.paymentUrl,
      stored_at: new Date().toISOString(),
    },
  };

  await tx
    .update(bookingsSchema)
    .set({
      meta: updatedMeta as Record<string, unknown>,
      updatedAt: 'sessionId' in resource
        ? sql`greatest(${bookingsSchema.updatedAt} + interval '1 millisecond', ${new Date().toISOString()}::timestamptz)`
        : new Date(),
    })
    .where(eq(bookingsSchema.id, bookingId));
}

type StripePaymentResource = { paymentUrl: string } & (
  { paymentIntentId: string } | { sessionId: string; account: string | null }
);

async function createStripePaymentResources(params: {
  booking: BookingRecord;
  organizationId: number;
  charge: ChargeContext;
  stripeConnectAccountId: string | null;
}): Promise<StripePaymentResource> {
  const { booking, organizationId, charge, stripeConnectAccountId } = params;
  const metadata = {
    booking_id: String(booking.id),
    booking_type: booking.type,
  };
  if (booking.type === 'service' && booking.meta.service_checkout === true) {
    const appUrl = process.env.NEXT_PUBLIC_APP_URL;
    if (!appUrl) throw new Error('NEXT_PUBLIC_APP_URL is not configured.');
    const expiresAt = Math.floor((booking.holdExpiresAt?.getTime() ?? 0) / 1000);
    const remaining = expiresAt - Math.ceil(Date.now() / 1000);
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      success_url: appUrl,
      ...(remaining >= 30 * 60 && remaining <= 24 * 60 * 60 ? { expires_at: expiresAt } : {}),
      line_items: [{
        price_data: {
          currency: charge.currency,
          product_data: { name: booking.itemName },
          unit_amount: charge.amountInMinor,
        },
        quantity: 1,
      }],
      metadata,
      payment_intent_data: { metadata },
    }, {
      ...(stripeConnectAccountId ? { stripeAccount: stripeConnectAccountId } : {}),
      idempotencyKey: `service-checkout-${organizationId}-${booking.id}`,
    });
    if (!session.id || !session.url) throw new Error('Stripe Checkout returned no hosted URL.');
    return { sessionId: session.id, account: stripeConnectAccountId, paymentUrl: session.url };
  }

  const stripeOptions: Stripe.RequestOptions = {
    ...(stripeConnectAccountId ? { stripeAccount: stripeConnectAccountId } : {}),
    idempotencyKey: stripePaymentIntentIdempotencyKey(organizationId, booking.id),
  };

  const paymentIntent = await stripe.paymentIntents.create(
    {
      amount: charge.amountInMinor,
      currency: charge.currency,
      automatic_payment_methods: { enabled: true },
      metadata,
      description: `${booking.type === 'room' ? 'Room' : 'Service'} booking ${booking.id}`,
    },
    stripeOptions,
  );

  const paymentLink = await stripe.paymentLinks.create(
    {
      line_items: [
        {
          price_data: {
            currency: charge.currency,
            product_data: {
              name: booking.itemName,
            },
            unit_amount: charge.amountInMinor,
          },
          quantity: 1,
        } as any, // Stripe types may be outdated
      ],
      payment_intent_data: {
        metadata,
      },
    },
    {
      ...(stripeConnectAccountId ? { stripeAccount: stripeConnectAccountId } : {}),
      idempotencyKey: stripePaymentLinkIdempotencyKey(organizationId, booking.id),
    },
  );

  return {
    paymentIntentId: paymentIntent.id,
    paymentUrl: paymentLink.url,
  };
}

async function completeSuccess(
  tx: Tx,
  recordId: number,
  paymentUrl: string,
): Promise<CreateBookingPaymentIntentOutcome> {
  const response = { payment_url: paymentUrl };
  await completeIdempotencyKey(tx, recordId, response);
  return {
    ok: true,
    status: 200,
    paymentUrl,
    replayed: false,
  };
}

export async function createBookingPaymentIntent(
  input: CreateBookingPaymentIntentInput,
): Promise<CreateBookingPaymentIntentOutcome> {
  const organization = await loadOrganization(input.organizationId);
  if (!organization) {
    return {
      ok: false,
      status: 404,
      code: 'organization_not_found',
      message: 'Organization not found.',
    };
  }

  let prepared:
    | {
      recordId: number;
      booking: BookingRecord;
      charge: ChargeContext;
    }
    | CreateBookingPaymentIntentOutcome;

  try {
    prepared = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '15s'`);

      await lockBookingRowForUpdate(tx, input.bookingId);
      const provisionalBooking = await loadBookingForUpdate(tx, input.bookingId);
      if (!provisionalBooking) {
        return {
          ok: false as const,
          status: 404,
          code: 'not_found',
          message: 'Booking not found.',
        };
      }

      if (provisionalBooking.organizationId !== input.organizationId) {
        return {
          ok: false as const,
          status: 404,
          code: 'not_found',
          message: 'Booking not found.',
        };
      }

      if (provisionalBooking.type === 'service') {
        const eligibility = validateBookingEligibility(provisionalBooking);
        if (eligibility) return eligibility;
        if (provisionalBooking.meta.checkout_issuance_started === true
          && !isValidStoredPaymentReference(readStoredPaymentReference(provisionalBooking.meta))) {
          return { ok: false as const, status: 409, code: 'checkout_pending',
            message: 'The existing checkout outcome is still pending.' };
        }
      }

      const chargeResult = resolveChargeContext(
        provisionalBooking,
        input,
        organization.country,
      );
      if ('error' in chargeResult) {
        return chargeResult.error;
      }

      const fingerprint = fingerprintPaymentIntentRequest({
        organizationId: input.organizationId,
        bookingId: input.bookingId,
        amountInMinor: chargeResult.amountInMinor,
        currency: chargeResult.currency,
        bookingType: provisionalBooking.type,
      });

      const claim = await claimIdempotencyKey(tx, {
        organizationId: input.organizationId,
        operation: PAYMENT_INTENT_OPERATION,
        idempotencyKey: paymentIntentScopeKey(input.organizationId, input.bookingId),
        requestFingerprint: fingerprint,
      });

      if (claim.kind === 'conflict') {
        return {
          ok: false as const,
          status: 409,
          code: 'idempotency_conflict',
          message: 'Payment-intent scope was reused with a different request payload.',
        };
      }

      if (claim.kind === 'replay' && claim.record.response) {
        const stored = claim.record.response.payment_url;
        if (typeof stored === 'string' && stored.trim().length > 0) {
          return {
            ok: true as const,
            status: 200,
            paymentUrl: stored,
            replayed: true,
          };
        }
      }

      const booking = provisionalBooking;
      const eligibility = validateBookingEligibility(booking);
      if (eligibility) {
        await failIdempotencyKey(tx, claim.record.id, eligibility);
        return eligibility;
      }

      const storedReference = readStoredPaymentReference(booking.meta);
      if (isMalformedStoredPaymentReference(storedReference)) {
        const failure = {
          ok: false as const,
          status: 409,
          code: 'invalid_payment_reference',
          message: 'Stored payment reference is invalid.',
        };
        await failIdempotencyKey(tx, claim.record.id, failure);
        return failure;
      }

      if (isValidStoredPaymentReference(storedReference)) {
        const success = await completeSuccess(tx, claim.record.id, storedReference.payment_url);
        return { ...success, replayed: true };
      }

      if (booking.type === 'service' && booking.meta.service_checkout === true) {
        await tx.update(bookingsSchema).set({
          meta: { ...booking.meta, checkout_issuance_started: true },
        }).where(eq(bookingsSchema.id, booking.id));
      }

      return {
        recordId: claim.record.id,
        booking,
        charge: chargeResult,
      };
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Payment intent creation failed.';
    return {
      ok: false,
      status: 422,
      code: 'transaction_failed',
      message,
    };
  }

  if (!('recordId' in prepared)) {
    return prepared;
  }

  const { recordId, booking, charge } = prepared;

  let stripeResult: StripePaymentResource;
  try {
    stripeResult = await createStripePaymentResources({
      booking,
      organizationId: input.organizationId,
      charge,
      stripeConnectAccountId: organization.stripeConnectAccountId,
    });
  } catch (error) {
    const failure = {
      ok: false as const,
      status: 422,
      code: 'provider_failed',
      message: error instanceof Error ? error.message : 'Stripe payment intent creation failed.',
    };
    try {
      await db.transaction(async (tx) => {
        await failIdempotencyKey(tx, recordId, failure);
      });
    } catch {
      // Best-effort failure marking only.
    }
    return failure;
  }

  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
      await lockBookingRowForUpdate(tx, input.bookingId);
      const lockedBooking = await loadBookingForUpdate(tx, input.bookingId);
      if (!lockedBooking || lockedBooking.organizationId !== input.organizationId) {
        const failure = {
          ok: false as const,
          status: 404,
          code: 'not_found',
          message: 'Booking not found.',
        };
        await failIdempotencyKey(tx, recordId, failure);
        return failure;
      }

      // Save the session identity even if issuance crossed the deadline. It is
      // needed to close the provider session safely, but must not be returned.
      if ('sessionId' in stripeResult) {
        await persistPaymentReference(tx, lockedBooking.id, lockedBooking.meta, stripeResult);
      }
      const eligibility = validateBookingEligibility(lockedBooking);
      if (eligibility) {
        await failIdempotencyKey(tx, recordId, eligibility);
        return eligibility;
      }

      const storedReference = readStoredPaymentReference(lockedBooking.meta);
      if (isValidStoredPaymentReference(storedReference)) {
        return { ...await completeSuccess(tx, recordId, storedReference.payment_url), replayed: true };
      }

      if (!('sessionId' in stripeResult)) {
        await persistPaymentReference(tx, lockedBooking.id, lockedBooking.meta, stripeResult);
      }

      return completeSuccess(tx, recordId, stripeResult.paymentUrl);
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Payment reference persistence failed.';
    return {
      ok: false,
      status: 422,
      code: 'persistence_failed',
      message,
    };
  }
}
