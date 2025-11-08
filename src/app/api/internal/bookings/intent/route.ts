import { eq } from 'drizzle-orm';
import Stripe from 'stripe';
import { z } from 'zod';

import { db } from '@/libs/DB';
import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import {
  catalogItemsSchema,
  organizationsSchema,
  roomReservationsSchema,
  serviceBookingsSchema,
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

  if (bookingExpired(bookingRecord.holdExpiresAt, bookingRecord.createdAt)) {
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
        description: `${bookingRecord.type === 'lodging' ? 'Lodging' : 'Service'} booking ${bookingRecord.id}`,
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
          },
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
  type: 'lodging' | 'service';
  status: string;
  createdAt?: Date | null;
  holdExpiresAt?: Date | null;
  currency?: string | null;
  itemName: string;
  notes?: string | null;
};

async function findBooking(bookingId: number): Promise<BookingRecord | null> {
  const lodgingResult = await db
    .select({
      id: roomReservationsSchema.id,
      organizationId: roomReservationsSchema.organizationId,
      status: roomReservationsSchema.status,
      createdAt: roomReservationsSchema.createdAt,
      holdExpiresAt: roomReservationsSchema.holdExpiresAt,
      itemName: catalogItemsSchema.name,
      itemConfig: catalogItemsSchema.config,
      notes: roomReservationsSchema.notes,
    })
    .from(roomReservationsSchema)
    .innerJoin(catalogItemsSchema, eq(roomReservationsSchema.catalogItemId, catalogItemsSchema.id))
    .where(eq(roomReservationsSchema.id, bookingId))
    .limit(1);

  if (lodgingResult.length > 0) {
    const config = (lodgingResult[0].itemConfig ?? {}) as Record<string, unknown>;
    return {
      id: lodgingResult[0].id,
      organizationId: lodgingResult[0].organizationId,
      status: lodgingResult[0].status,
      createdAt: lodgingResult[0].createdAt,
      holdExpiresAt: lodgingResult[0].holdExpiresAt,
      type: 'lodging',
      currency: extractCurrency(config),
      itemName: lodgingResult[0].itemName,
      notes: lodgingResult[0].notes ?? null,
    };
  }

  const serviceResult = await db
    .select({
      id: serviceBookingsSchema.id,
      organizationId: serviceBookingsSchema.organizationId,
      status: serviceBookingsSchema.status,
      createdAt: serviceBookingsSchema.createdAt,
      holdExpiresAt: serviceBookingsSchema.holdExpiresAt,
      itemName: catalogItemsSchema.name,
      itemConfig: catalogItemsSchema.config,
      notes: serviceBookingsSchema.notes,
    })
    .from(serviceBookingsSchema)
    .innerJoin(catalogItemsSchema, eq(serviceBookingsSchema.catalogItemId, catalogItemsSchema.id))
    .where(eq(serviceBookingsSchema.id, bookingId))
    .limit(1);

  if (serviceResult.length > 0) {
    const config = (serviceResult[0].itemConfig ?? {}) as Record<string, unknown>;
    return {
      id: serviceResult[0].id,
      organizationId: serviceResult[0].organizationId,
      status: serviceResult[0].status,
      createdAt: serviceResult[0].createdAt,
      holdExpiresAt: serviceResult[0].holdExpiresAt,
      type: 'service',
      currency: extractCurrency(config),
      itemName: serviceResult[0].itemName,
      notes: serviceResult[0].notes ?? null,
    };
  }

  return null;
}

async function persistPaymentReference(
  booking: BookingRecord,
  paymentIntentId: string,
  paymentUrl: string,
) {
  const existingNotes = parseNotes(booking.notes);

  const notesPayload = {
    ...existingNotes,
    payment_intent_id: paymentIntentId,
    payment_url: paymentUrl,
    stored_at: new Date().toISOString(),
  };

  if (booking.type === 'lodging') {
    await db
      .update(roomReservationsSchema)
      .set({
        notes: JSON.stringify(notesPayload),
        updatedAt: new Date(),
      })
      .where(eq(roomReservationsSchema.id, booking.id));
  } else {
    await db
      .update(serviceBookingsSchema)
      .set({
        notes: JSON.stringify(notesPayload),
        updatedAt: new Date(),
      })
      .where(eq(serviceBookingsSchema.id, booking.id));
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
  return { previous_notes: notes };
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
