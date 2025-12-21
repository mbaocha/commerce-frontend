import { eq } from 'drizzle-orm';
import Stripe from 'stripe';
import { z } from 'zod';

import { db } from '@/libs/DB';
import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import {
  catalogItemsSchema,
  organizationsSchema,
  bookingsSchema,
} from '@/models/Schema';

const stripeSecretKey = process.env.STRIPE_SECRET_KEY;

if (!stripeSecretKey) {
  throw new Error('STRIPE_SECRET_KEY is not configured.');
}

const stripe = new Stripe(stripeSecretKey);
const HOLD_MINUTES = 15;

const requestSchema = z.object({
  booking_id: z.coerce.number().int().positive(),
  payment: z.object({
    amount: z.coerce.number().positive('amount must be greater than zero'),
    currency: z.string().optional(),
    method: z.literal('stripe'),
  }),
});

export async function POST(request: Request) {
  try {
    const payload = await request.json();
    const parsed = requestSchema.safeParse(payload);

    if (!parsed.success) {
      const message = formatValidationMessage(parsed.error);
      return fail(message, 422, parsed.error.flatten());
    }

    const {
      booking_id: bookingId,
      payment: { amount, currency: overrideCurrency },
    } = parsed.data;

    const bookingRecord = await findBooking(bookingId);
    if (!bookingRecord) {
      return fail('Booking not found.', 404);
    }

    if (bookingRecord.status !== 'pending') {
      return fail('Only pending bookings can create payment intents.', 409);
    }

    const isExpired = bookingExpired(bookingRecord.holdExpiresAt, bookingRecord.createdAt);
    if (isExpired) {
      console.log('[Payment Intent] Booking hold expired:', {
        bookingId,
        holdExpiresAt: bookingRecord.holdExpiresAt?.toISOString(),
        createdAt: bookingRecord.createdAt?.toISOString(),
        now: new Date().toISOString(),
      });
      return fail('Booking hold has expired.', 409);
    }

    const organization = await loadOrganization(bookingRecord.organizationId);
    if (!organization) {
      return fail('Organization not found.', 404);
    }

    const currency
      = overrideCurrency?.toLowerCase()
      ?? bookingRecord.currency?.toLowerCase()
      ?? (organization.country ? defaultCurrencyForCountry(organization.country) : 'gbp');

    const amountInMinor = toMinorUnits(amount);
    if (amountInMinor <= 0) {
      return fail('amount must convert to a positive integer in minor units.', 422);
    }

    const metadata = {
      booking_id: String(bookingRecord.id),
      booking_type: bookingRecord.type,
    };

    const stripeOptions = organization.stripeConnectAccountId
      ? { stripeAccount: organization.stripeConnectAccountId }
      : undefined;

    const paymentIntent = await stripe.paymentIntents.create(
      {
        amount: amountInMinor,
        currency,
        automatic_payment_methods: { enabled: true },
        metadata,
        description: `${bookingRecord.type === 'room' ? 'Room' : 'Service'} booking ${bookingRecord.id}`,
      },
      stripeOptions,
    );

    const paymentLink = await stripe.paymentLinks.create(
      {
        line_items: [
          {
            price_data: {
              currency,
              product_data: {
                name: bookingRecord.itemName,
              },
              unit_amount: amountInMinor,
            },
            quantity: 1,
          } as any, // Stripe types may be outdated
        ],
        payment_intent_data: {
          metadata,
        },
      },
      stripeOptions,
    );

    await persistPaymentReference(bookingRecord, paymentIntent.id, paymentLink.url);

    return ok({ payment_url: paymentLink.url });
  } catch (err) {
    if (err instanceof SyntaxError) {
      return fail('Invalid JSON payload', 400);
    }

    if (err instanceof Error) {
      return fail(err.message, 422);
    }

    return errorResponse(err);
  }
}

function formatValidationMessage(error: z.ZodError) {
  return error.issues.map(issue => issue.message).join('; ') || 'Validation error';
}

function bookingExpired(holdExpiresAt?: Date | null, createdAt?: Date | null) {
  if (holdExpiresAt) {
    return Date.now() > holdExpiresAt.getTime();
  }

  if (!createdAt) {
    return false;
  }
  const expiry = new Date(createdAt.getTime() + HOLD_MINUTES * 60 * 1000);
  return Date.now() > expiry.getTime();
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

type BookingRecord = {
  id: number;
  organizationId: number;
  type: 'room' | 'service';
  status: string;
  createdAt?: Date | null;
  holdExpiresAt?: Date | null;
  currency?: string | null;
  itemName: string;
  meta: Record<string, unknown>;
};

async function findBooking(bookingId: number): Promise<BookingRecord | null> {
  const [result] = await db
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
    holdExpiresAt: parseHoldExpiry(meta),
    type: result.bookingType === 'room' ? 'room' : 'service',
    currency: extractCurrency(config),
    itemName: result.itemName,
    meta,
  };
}

async function persistPaymentReference(
  booking: BookingRecord,
  paymentIntentId: string,
  paymentUrl: string,
) {
  const updatedMeta = {
    ...booking.meta,
    payment_reference: {
      payment_intent_id: paymentIntentId,
      payment_url: paymentUrl,
      stored_at: new Date().toISOString(),
    },
  };

  await db
    .update(bookingsSchema)
    .set({
      meta: updatedMeta as Record<string, unknown>,
      updatedAt: new Date(),
    })
    .where(eq(bookingsSchema.id, booking.id));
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

function normalizeMeta(meta: unknown): Record<string, unknown> {
  if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
    return meta as Record<string, unknown>;
  }
  return {};
}

function parseHoldExpiry(meta: Record<string, unknown>) {
  const raw = meta?.hold_expires_at;
  if (typeof raw === 'string') {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  // Log if we can't parse it for debugging
  if (raw !== undefined && raw !== null) {
    console.log('[parseHoldExpiry] Could not parse hold_expires_at:', {
      raw,
      type: typeof raw,
      metaKeys: Object.keys(meta),
    });
  }
  return null;
}
