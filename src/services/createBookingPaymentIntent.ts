/**
 * Idempotent Core-facing payment-intent creation for pending bookings.
 * Service bookings charge the catalogue reservation fee; room semantics unchanged.
 */

import { createHash, randomUUID } from 'node:crypto';

import { and, eq, sql } from 'drizzle-orm';
import Stripe from 'stripe';

import { db } from '@/libs/DB';
import { stripeKey } from '@/libs/stripeMode.mjs';
import {
  bookingsSchema,
  catalogItemsSchema,
  chatVisitorGrants,
  organizationsSchema,
} from '@/models/Schema';
import {
  claimIdempotencyKey,
  completeIdempotencyKey,
  failIdempotencyKey,
  lockBookingRowForUpdate,
  readIdempotencyReceipt,
} from '@/services/idempotency';
import {
  defaultCurrencyForCountry,
  isServiceCheckoutCurrency,
  isServicePendingHoldExpired,
  parseServiceHoldExpiresAt,
  resolveServiceConfirmationPaymentAmount,
  resolveUnpaidServiceCurrency,
} from '@/services/serviceBookingLifecycle';

const stripeSecretKey = stripeKey();

const stripe = new Stripe(stripeSecretKey);
const stripeLiveMode = process.env.STRIPE_MODE === 'live';

export const PAYMENT_INTENT_OPERATION = 'booking.payment_intent';
const HOLD_MINUTES = 15;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type CreateBookingPaymentIntentInput = {
  organizationId: number;
  bookingId: number;
  requestedAmount: number;
  overrideCurrency?: string;
  method: 'stripe';
  recoveryCustomerId?: number;
  // The server-bound chat turn that asked for checkout; used only to link back to that chat.
  conversationId?: string;
  actorId?: string;
};

export type VerifiedCheckoutTerms = { amount: number; currency: string; expires_at: string };

export type CreateBookingPaymentIntentOutcome =
  | { ok: true; status: 200; paymentUrl: string; replayed: boolean; checkout?: VerifiedCheckoutTerms }
  | { ok: false; status: number; code: string; message: string };

type BookingRecord = {
  id: number;
  organizationId: number;
  customerId: number;
  bookingCode: string | null;
  startsAt: Date;
  paidAmount: string;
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

type CheckoutIssuance = {
  version: 1;
  id: string;
  account: string;
  key: string;
  startedAt: string;
  fingerprint: string;
  currency: string;
  amount: number;
  itemName: string;
  returnUrl: string;
  expiresAt: number | null;
  origin?: CheckoutOrigin;
};

type CheckoutOrigin = { reference: string; installationId: string; conversationId: string };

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

async function loadOrganization(id: number, executor: Pick<Tx, 'select'> = db) {
  const [organization] = await executor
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
  tx: Pick<Tx, 'select'>,
  bookingId: number,
): Promise<BookingRecord | null> {
  const [result] = await tx
    .select({
      id: bookingsSchema.id,
      organizationId: bookingsSchema.organizationId,
      bookingType: bookingsSchema.bookingType,
      customerId: bookingsSchema.customerId,
      bookingCode: bookingsSchema.bookingCode,
      startsAt: bookingsSchema.startsAt,
      paidAmount: bookingsSchema.paidAmount,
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
    customerId: result.customerId,
    bookingCode: result.bookingCode,
    startsAt: result.startsAt,
    paidAmount: result.paidAmount,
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
  freshServiceCheckout: boolean,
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

  const countryCurrency = defaultCurrencyForCountry(organizationCountry).toLowerCase();
  const currency = freshServiceCheckout
    ? resolveUnpaidServiceCurrency(booking.meta, itemConfig, organizationCountry).toLowerCase()
    : input.overrideCurrency?.toLowerCase() ?? booking.currency?.toLowerCase() ?? countryCurrency;
  if (freshServiceCheckout) {
    if (input.overrideCurrency && input.overrideCurrency.trim().toLowerCase() !== currency) {
      return { error: { ok: false, status: 422, code: 'currency_mismatch', message: 'The requested currency does not match this appointment.' } };
    }
    if (!isServiceCheckoutCurrency(currency)) {
      return { error: { ok: false, status: 422, code: 'unsupported_currency_precision', message: 'This appointment currency is not supported for online checkout.' } };
    }
  }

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

type StripePaymentResource =
  { paymentUrl: string; paymentIntentId: string }
  | { paymentUrl: string | null; sessionId: string; account: string | null; expiresAt: number };

async function createStripePaymentResources(params: {
  booking: BookingRecord;
  organizationId: number;
  charge: ChargeContext;
  stripeConnectAccountId: string | null;
  checkoutIssuance?: CheckoutIssuance;
  recovering?: boolean;
}): Promise<StripePaymentResource> {
  const { booking, organizationId, charge, stripeConnectAccountId } = params;
  const metadata = {
    booking_id: String(booking.id),
    booking_type: booking.type,
  };
  if (booking.type === 'service' && booking.meta.service_checkout === true) {
    const issuance = params.checkoutIssuance;
    if (!issuance) {
      throw new Error('Checkout issuance is unavailable.');
    }
    // A transport error after dispatch is uncertain. Prevent the SDK's
    // forced ECONNRESET/EPIPE resend from hiding the first dispatch.
    const issuer = new Stripe(stripeSecretKey!, {
      maxNetworkRetries: 0,
      timeout: 10000,
      httpClient: Stripe.createFetchHttpClient(async (input: RequestInfo | URL, init?: RequestInit) => {
        try {
          return await fetch(input, init);
        } catch (error) {
          throw new Error('Checkout transport failed.', { cause: error });
        }
      }),
    });
    const session = await issuer.checkout.sessions.create({
      mode: 'payment',
      success_url: issuance.returnUrl,
      ...(issuance.expiresAt !== null ? { expires_at: issuance.expiresAt } : {}),
      line_items: [{
        price_data: {
          currency: issuance.currency,
          product_data: { name: issuance.itemName },
          unit_amount: issuance.amount,
        },
        quantity: 1,
      }],
      metadata,
      payment_intent_data: { metadata },
    }, { stripeAccount: issuance.account, idempotencyKey: issuance.key });
    if (!session.id?.startsWith('cs_')) {
      throw new Error('Stripe Checkout returned no session.');
    }
    const current = params.recovering
      ? await stripe.checkout.sessions.retrieve(
        session.id,
        {},
        { stripeAccount: issuance.account, timeout: 3000, maxNetworkRetries: 0 },
      )
      : session;
    if (current.id !== session.id || current.mode !== 'payment'
      || current.metadata?.booking_id !== metadata.booking_id || current.metadata?.booking_type !== 'service'
      || current.amount_total !== issuance.amount || current.currency !== issuance.currency
      || current.livemode !== stripeLiveMode
      || !current.status || !['open', 'complete', 'expired'].includes(current.status)) {
      throw new Error('Stripe Checkout association could not be verified.');
    }
    let paymentUrl: string | null = null;
    if (current.status === 'open' && current.payment_status === 'unpaid'
      && Number.isSafeInteger(current.expires_at) && current.expires_at * 1000 > Date.now() && current.url) {
      const url = new URL(current.url);
      if (url.protocol === 'https:' && !url.username && !url.password) {
        paymentUrl = current.url;
      }
    }
    return { sessionId: current.id, account: issuance.account, paymentUrl, expiresAt: current.expires_at };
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

const unavailableCheckout = {
  ok: false as const,
  status: 422,
  code: 'checkout_unavailable',
  message: 'Online checkout is unavailable for this appointment.',
};

const pendingCheckout = {
  ok: false as const,
  status: 409,
  code: 'checkout_pending',
  message: 'The existing checkout outcome is still pending.',
};

function checkoutReturnUrl(): string | null {
  try {
    const url = new URL(process.env.NEXT_PUBLIC_APP_URL ?? '');
    if (url.protocol !== 'https:' && !(url.protocol === 'http:'
      && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
      return null;
    }
    if (url.username || url.password) {
      return null;
    }
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/checkout-return.html`;
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

// The actor's own grant names the channel; the caller never supplies an installation.
async function checkoutOrigin(
  tx: Tx,
  { organizationId, bookingId, conversationId, actorId }: CreateBookingPaymentIntentInput,
): Promise<CheckoutOrigin | null> {
  if (process.env.CHECKOUT_RETURN_LINK !== '1' || !conversationId || !actorId) {
    return null;
  }
  const [grant] = await tx.select({ installationId: chatVisitorGrants.installationId })
    .from(chatVisitorGrants)
    .where(and(
      eq(chatVisitorGrants.organizationId, organizationId),
      eq(chatVisitorGrants.conversationId, conversationId),
      eq(chatVisitorGrants.actorId, actorId),
    ))
    .limit(1);
  return grant
    ? { reference: `${bookingId}.${randomUUID()}`, installationId: grant.installationId, conversationId }
    : null;
}

function readCheckoutIssuance(value: unknown): CheckoutIssuance | null {
  const candidate = normalizeMeta(value);
  if (candidate.version !== 1 || typeof candidate.id !== 'string'
    || typeof candidate.account !== 'string' || !candidate.account.startsWith('acct_')
    || typeof candidate.key !== 'string' || typeof candidate.startedAt !== 'string'
    || typeof candidate.fingerprint !== 'string' || typeof candidate.currency !== 'string'
    || typeof candidate.amount !== 'number' || !Number.isSafeInteger(candidate.amount) || candidate.amount <= 0
    || typeof candidate.itemName !== 'string' || typeof candidate.returnUrl !== 'string'
    || (candidate.expiresAt !== null && !Number.isSafeInteger(candidate.expiresAt))) {
    return null;
  }
  return candidate as CheckoutIssuance;
}

function isDefinitiveCheckoutRejection(error: unknown) {
  if (!(error instanceof Stripe.errors.StripeInvalidRequestError)
    || error.statusCode !== 400 || error.headers?.['idempotent-replayed'] === 'true') {
    return false;
  }
  return ['parameter_missing', 'parameter_unknown', 'parameter_invalid_integer'].includes(error.code ?? '')
    && ['line_items[0][price_data][unit_amount]', 'line_items[0][quantity]']
      .includes(error.param ?? '');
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

  const returnUrl = checkoutReturnUrl();
  let verifiedAccount: string | null = null;
  if (organization.stripeConnectAccountId && (stripeLiveMode || returnUrl)) {
    const booking = await loadBookingForUpdate(db, input.bookingId);
    if (booking?.organizationId === input.organizationId
      && (input.recoveryCustomerId === undefined || booking.customerId === input.recoveryCustomerId)
      && ((stripeLiveMode && (booking.type !== 'service' || booking.meta.service_checkout !== true))
        || (booking.type === 'service' && booking.meta.service_checkout === true && !validateBookingEligibility(booking)
          && !Object.hasOwn(booking.meta, 'checkout_issuance_started') && booking.meta.payment_reference == null))) {
      try {
        const id = organization.stripeConnectAccountId;
        const account = await stripe.accounts.retrieve(id, {}, { timeout: 3000, maxNetworkRetries: 0 });
        if (account.id === id && account.charges_enabled && account.capabilities?.card_payments === 'active'
          && (account.business_profile?.name?.trim() || account.settings?.dashboard?.display_name?.trim())) {
          verifiedAccount = id;
        }
      } catch {
        // Account readiness cannot be established. The claim path will not issue.
      }
    }
  }

  let prepared:
    | {
      recordId: number;
      booking: BookingRecord;
      charge: ChargeContext;
      fingerprint: string;
      checkoutIssuance?: CheckoutIssuance;
      recovering?: boolean;
    }
    | { verifiedReplay: BookingRecord }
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

      if (provisionalBooking.organizationId !== input.organizationId
        || (input.recoveryCustomerId !== undefined && (provisionalBooking.customerId !== input.recoveryCustomerId
          || provisionalBooking.type !== 'service' || provisionalBooking.meta.service_checkout !== true))) {
        return {
          ok: false as const,
          status: 404,
          code: 'not_found',
          message: 'Booking not found.',
        };
      }

      if (provisionalBooking.type === 'service') {
        const eligibility = validateBookingEligibility(provisionalBooking);
        if (eligibility) {
          return eligibility;
        }
      }

      const serviceCheckout = provisionalBooking.type === 'service' && provisionalBooking.meta.service_checkout === true;
      if (!serviceCheckout && stripeLiveMode && (!verifiedAccount
        || (await loadOrganization(input.organizationId, tx))?.stripeConnectAccountId !== verifiedAccount)) {
        return unavailableCheckout;
      }
      if (serviceCheckout
        && (!provisionalBooking.startsAt || provisionalBooking.startsAt.getTime() <= Date.now()
          || !provisionalBooking.holdExpiresAt || provisionalBooking.holdExpiresAt.getTime() <= Date.now()
          || Number(provisionalBooking.paidAmount) !== 0)) {
        return unavailableCheckout;
      }
      const reference = provisionalBooking.meta.payment_reference;
      if (serviceCheckout && reference != null) {
        const stored = normalizeMeta(reference);
        if (typeof stored.checkout_session_id !== 'string' || !stored.checkout_session_id.startsWith('cs_')) {
          return { ...unavailableCheckout, code: 'invalid_payment_reference', status: 409 };
        }
        return { verifiedReplay: provisionalBooking };
      }
      if (provisionalBooking.type === 'service' && Object.hasOwn(provisionalBooking.meta, 'checkout_issuance_started')) {
        if (!serviceCheckout || input.recoveryCustomerId === undefined
          || provisionalBooking.meta.checkout_issuance_started !== true) {
          return pendingCheckout;
        }
        const original = readCheckoutIssuance(provisionalBooking.meta.checkout_issuance);
        const receipt = await readIdempotencyReceipt(
          input.organizationId,
          PAYMENT_INTENT_OPERATION,
          paymentIntentScopeKey(input.organizationId, input.bookingId),
          tx,
        );
        if (!original || receipt?.status !== 'processing' || receipt.requestFingerprint !== original.fingerprint
          || original.account !== organization.stripeConnectAccountId
          || original.key !== `service-checkout-${input.organizationId}-${input.bookingId}`
          || original.fingerprint !== fingerprintPaymentIntentRequest({
            organizationId: input.organizationId,
            bookingId: input.bookingId,
            bookingType: 'service',
            amountInMinor: original.amount,
            currency: original.currency,
          })) {
          return pendingCheckout;
        }
        const age = Date.now() - Date.parse(original.startedAt);
        if (!Number.isFinite(age) || age < 0 || age >= 23 * 60 * 60 * 1000
          || (original.expiresAt !== null && original.expiresAt < Math.ceil(Date.now() / 1000) + 30 * 60)) {
          return pendingCheckout;
        }
        return { recordId: receipt.id, booking: provisionalBooking, fingerprint: original.fingerprint, charge: { currency: original.currency, amountInMinor: original.amount, chargeAmount: original.amount / 100 }, checkoutIssuance: original, recovering: true };
      }
      const freshCheckout = serviceCheckout && reference == null;
      const original = freshCheckout ? readCheckoutIssuance(provisionalBooking.meta.checkout_issuance) : null;
      if (freshCheckout) {
        if (!verifiedAccount || !returnUrl) {
          return unavailableCheckout;
        }
        const currentOrganization = await loadOrganization(input.organizationId, tx);
        if (currentOrganization?.stripeConnectAccountId !== verifiedAccount) {
          return unavailableCheckout;
        }
        const receipt = await readIdempotencyReceipt(
          input.organizationId,
          PAYMENT_INTENT_OPERATION,
          paymentIntentScopeKey(input.organizationId, input.bookingId),
          tx,
        );
        if (receipt && (!original || receipt.status !== 'failed'
          || receipt.response?.no_session_created !== true
          || receipt.response?.checkout_issuance_id !== original.id
          || receipt.requestFingerprint !== original.fingerprint)) {
          return pendingCheckout;
        }
        if (!receipt && provisionalBooking.meta.checkout_issuance != null) {
          return pendingCheckout;
        }
        if (original && (original.account !== verifiedAccount
          || (original.expiresAt !== null && original.expiresAt < Math.ceil(Date.now() / 1000) + 30 * 60))) {
          return unavailableCheckout;
        }
      }

      const chargeResult = resolveChargeContext(
        provisionalBooking,
        input,
        organization.country,
        freshCheckout,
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

      if (original && original.fingerprint !== fingerprint) {
        return pendingCheckout;
      }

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

      if (provisionalBooking.type === 'service' && provisionalBooking.meta.service_checkout === true
        && (claim.kind === 'in_progress' || claim.kind === 'terminal_failure')) {
        return pendingCheckout;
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

      let checkoutIssuance: CheckoutIssuance | undefined;
      if (serviceCheckout) {
        if (!freshCheckout || !verifiedAccount || !returnUrl || claim.kind !== 'claimed') {
          return pendingCheckout;
        }
        const started = new Date();
        const nativeExpiry = Math.floor((booking.holdExpiresAt?.getTime() ?? 0) / 1000);
        const remaining = nativeExpiry - Math.ceil(started.getTime() / 1000);
        const origin = original ? null : await checkoutOrigin(tx, input);
        checkoutIssuance = original ?? {
          version: 1,
          id: randomUUID(),
          account: verifiedAccount,
          key: `service-checkout-${input.organizationId}-${booking.id}`,
          startedAt: started.toISOString(),
          fingerprint,
          currency: chargeResult.currency,
          amount: chargeResult.amountInMinor,
          itemName: booking.itemName,
          returnUrl: origin ? `${returnUrl}?r=${origin.reference}` : returnUrl,
          expiresAt: remaining >= 30 * 60 && remaining <= 24 * 60 * 60 ? nativeExpiry : null,
          ...(origin ? { origin } : {}),
        };
        await tx.update(bookingsSchema).set({
          meta: { ...booking.meta, checkout_issuance_started: true, checkout_issuance: checkoutIssuance },
        }).where(eq(bookingsSchema.id, booking.id));
      }

      return {
        recordId: claim.record.id,
        booking,
        charge: chargeResult,
        fingerprint,
        checkoutIssuance,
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

  if ('verifiedReplay' in prepared) {
    const { bookingCode, customerId } = prepared.verifiedReplay;
    if (!bookingCode || !customerId) {
      return unavailableCheckout;
    }
    const { getPaymentUrl } = await import('./paymentUrl');
    const verified = await getPaymentUrl(input.organizationId, bookingCode, customerId);
    return verified?.payment_url
      ? { ok: true, status: 200, paymentUrl: verified.payment_url, replayed: true, checkout: verified.checkout }
      : unavailableCheckout;
  }
  if (!('recordId' in prepared)) {
    return prepared;
  }

  const { recordId, booking, charge, fingerprint, checkoutIssuance, recovering } = prepared;
  const serviceCheckout = booking.type === 'service' && booking.meta.service_checkout === true;

  let stripeResult: StripePaymentResource;
  try {
    stripeResult = await createStripePaymentResources({
      booking,
      organizationId: input.organizationId,
      charge,
      stripeConnectAccountId: organization.stripeConnectAccountId,
      checkoutIssuance,
      recovering,
    });
  } catch (error) {
    if (serviceCheckout) {
      if (recovering || !isDefinitiveCheckoutRejection(error)) {
        return pendingCheckout;
      }
      try {
        return await db.transaction(async (tx) => {
          await lockBookingRowForUpdate(tx, booking.id, booking.organizationId);
          const current = await loadBookingForUpdate(tx, booking.id);
          const receipt = await readIdempotencyReceipt(
            booking.organizationId,
            PAYMENT_INTENT_OPERATION,
            paymentIntentScopeKey(booking.organizationId, booking.id),
            tx,
          );
          if (current?.organizationId !== booking.organizationId
            || current.meta.checkout_issuance_started !== true || current.meta.payment_reference != null
            || readCheckoutIssuance(current.meta.checkout_issuance)?.id !== checkoutIssuance?.id
            || !checkoutIssuance || receipt?.id !== recordId || receipt.status !== 'processing'
            || receipt.requestFingerprint !== fingerprint) {
            return pendingCheckout;
          }

          const meta = { ...current.meta };
          delete meta.checkout_issuance_started;
          await tx.update(bookingsSchema).set({ meta }).where(eq(bookingsSchema.id, booking.id));
          await failIdempotencyKey(tx, recordId, {
            ...unavailableCheckout,
            no_session_created: true,
            checkout_issuance_id: checkoutIssuance.id,
          });
          return unavailableCheckout;
        });
      } catch {
        return pendingCheckout;
      }
    }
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
      if (!lockedBooking || lockedBooking.organizationId !== input.organizationId
        || (input.recoveryCustomerId !== undefined && lockedBooking.customerId !== input.recoveryCustomerId)) {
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
        const receipt = await readIdempotencyReceipt(
          booking.organizationId,
          PAYMENT_INTENT_OPERATION,
          paymentIntentScopeKey(booking.organizationId, booking.id),
          tx,
        );
        if (!checkoutIssuance || lockedBooking.meta.checkout_issuance_started !== true
          || lockedBooking.meta.payment_reference != null
          || readCheckoutIssuance(lockedBooking.meta.checkout_issuance)?.id !== checkoutIssuance.id
          || receipt?.id !== recordId || receipt.status !== 'processing'
          || receipt.requestFingerprint !== fingerprint) {
          return pendingCheckout;
        }
        await persistPaymentReference(tx, lockedBooking.id, lockedBooking.meta, stripeResult);
      }
      const closedServiceCheckout = serviceCheckout
        && (!lockedBooking.holdExpiresAt || lockedBooking.holdExpiresAt.getTime() <= Date.now()
          || !lockedBooking.startsAt || lockedBooking.startsAt.getTime() <= Date.now()
          || Number(lockedBooking.paidAmount) !== 0);
      const eligibility = validateBookingEligibility(lockedBooking) ?? (closedServiceCheckout ? unavailableCheckout : null);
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

      if (stripeResult.paymentUrl === null
        || ('sessionId' in stripeResult && stripeResult.expiresAt * 1000 <= Date.now())) {
        await completeIdempotencyKey(tx, recordId, { payment_url: null });
        return unavailableCheckout;
      }
      const result = await completeSuccess(tx, recordId, stripeResult.paymentUrl);
      if (result.ok && 'sessionId' in stripeResult && lockedBooking.holdExpiresAt) {
        return { ...result, checkout: {
          amount: charge.chargeAmount,
          currency: charge.currency.toUpperCase(),
          expires_at: new Date(Math.min(
            stripeResult.expiresAt * 1000,
            lockedBooking.holdExpiresAt.getTime(),
          )).toISOString(),
        } };
      }
      return result;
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
