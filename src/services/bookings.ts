import { randomUUID } from 'node:crypto';

import { and, desc, eq, inArray, sql } from 'drizzle-orm';

import { db } from '@/libs/DB';
import type { BookingPayload } from '@/libs/validation/booking';
import {
  bookingsSchema,
  cancellationsSchema,
  catalogItemsSchema,
  customersSchema,
  organizationsSchema,
  paymentsSchema,
  staffSchema,
} from '@/models/Schema';
import type { CancelBookingInput } from '@/libs/validation/cancellation';

type DBClient = typeof db;

type BookingType = 'service' | 'room';

type BookingOptions = {
  holdMinutes: number;
};

type OptionMeta = {
  id: number;
  name: string;
  price: number | null;
  quantity: number;
};

type BookingMeta = {
  booking_code: string;
  hold_expires_at: string;
  staff_id?: number | null;
  room_id?: number | null;
  addons?: OptionMeta[];
  extras?: OptionMeta[];
  guests?: number;
  notes?: string | null;
};

type BookingRow = {
  id: number;
  organizationId: number;
  customerId: number;
  catalogItemId: number;
  bookingType: BookingType;
  status: string;
  startsAt: Date;
  endsAt: Date;
  totalAmount: string;
  paidAmount: string;
  balanceDue: string;
  notes: string | null;
  meta: Record<string, unknown>;
  bookingCode: string | null; // Top-level booking_code column
  createdAt: Date;
  updatedAt: Date;
  customerName: string;
  customerEmail: string | null;
  customerPhone: string | null;
  itemName: string;
  itemConfig: Record<string, unknown> | null;
  staffId: number | null;
  staffName: string | null;
};

type PaymentSummary = {
  id: number;
  amount: number;
  currency: string;
  method: string | null;
  paid_at: string;
};

type CancellationSummary = {
  cancellation_type: string;
  reason: string | null;
  cancelled_at: string;
  notes: string | null;
};

export type SerializedBooking = {
  id: number;
  booking_code: string;
  booking_type: BookingType;
  status: string;
  start: string;
  end: string;
  check_in?: string;
  check_out?: string;
  total: number;
  paid: number;
  balance_due: number;
  currency: string;
  customer: string;
  customer_details: {
    id: number;
    email: string | null;
    phone: string | null;
  };
  item_id: number;
  item_name: string;
  staff_name: string | null;
  hold_expires_at: string | null;
  meta: BookingMeta;
  payments: PaymentSummary[];
  cancellation: CancellationSummary | null;
};

export type CreateBookingResult = {
  booking: {
    id: number;
    booking_code: string;
    status: string;
    total_amount: number;
    hold_expires_at: string;
    type: BookingType;
  };
};

export async function createBooking(
  payload: BookingPayload,
  options: BookingOptions,
): Promise<CreateBookingResult> {
  if (payload.type === 'service') {
    return createServiceBooking(payload, options);
  }

  return createRoomBooking(payload, options);
}

async function createServiceBooking(
  payload: Extract<BookingPayload, { type: 'service' }>,
  options: BookingOptions,
): Promise<CreateBookingResult> {
  if (!payload.staffId) {
    throw new Error('staff_id is required for service bookings.');
  }

  const [serviceItem] = await db
    .select()
    .from(catalogItemsSchema)
    .where(
      and(
        eq(catalogItemsSchema.id, payload.itemId),
        eq(catalogItemsSchema.organizationId, payload.organizationId),
        eq(catalogItemsSchema.type, 'service'),
      ),
    )
    .limit(1);

  if (!serviceItem) {
    throw new Error('Service not found or inactive.');
  }

  const addonsRecords = payload.addons.length
    ? await db
      .select()
      .from(catalogItemsSchema)
      .where(
        and(
          eq(catalogItemsSchema.organizationId, payload.organizationId),
          eq(catalogItemsSchema.type, 'extra'),
          inArray(
            catalogItemsSchema.id,
            payload.addons.map(addon => addon.id),
          ),
        ),
      )
    : [];

  if (addonsRecords.length !== payload.addons.length) {
    throw new Error('One or more addons are invalid.');
  }

  const addonsMeta: OptionMeta[] = addonsRecords.map((record) => {
    const payloadAddon = payload.addons.find(addon => addon.id === record.id)!;
    return {
      id: record.id,
      name: record.name,
      price: extractNumber((record.config ?? {})?.price),
      quantity: payloadAddon.quantity ?? 1,
    };
  });

  const basePrice = extractNumber((serviceItem.config ?? {})?.price) ?? 0;
  const addonsTotal = addonsMeta.reduce((sum, addon) => {
    const price = addon.price ?? 0;
    return sum + price * addon.quantity;
  }, 0);
  const totalAmount = roundCurrency(basePrice + addonsTotal);
  const holdExpiresAt = computeHoldExpiry(options.holdMinutes);
  
  // Generate sequential booking code (same as manual booking)
  const bookingCode = await generateSequentialBookingCode(payload.organizationId);

  const meta: BookingMeta = {
    booking_code: bookingCode,
    hold_expires_at: holdExpiresAt.toISOString(),
    staff_id: payload.staffId,
    addons: addonsMeta,
  };

  const insertValues: typeof bookingsSchema.$inferInsert = {
    organizationId: payload.organizationId,
    customerId: payload.customerId,
    catalogItemId: payload.itemId,
    bookingType: 'service',
    status: 'pending',
    startsAt: payload.startTime,
    endsAt: payload.endTime,
    totalAmount: totalAmount.toFixed(2),
    paidAmount: '0.00',
    balanceDue: totalAmount.toFixed(2),
    notes: null,
    meta: meta as Record<string, unknown>,
    staffId: payload.staffId,
    roomId: null,
    bookingCode: bookingCode, // Set top-level booking_code column
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const [booking] = await db
    .insert(bookingsSchema)
    .values(insertValues)
    .returning();

  if (!booking) {
    throw new Error('Failed to create booking.');
  }

  return {
    booking: {
      id: booking.id,
      booking_code: bookingCode,
      status: booking.status,
      total_amount: totalAmount,
      hold_expires_at: holdExpiresAt.toISOString(),
      type: 'service',
    },
  };
}

async function createRoomBooking(
  payload: Extract<BookingPayload, { type: 'room' }>,
  options: BookingOptions,
): Promise<CreateBookingResult> {
  // Validate availability rules before creating booking
  const { findAvailableLodging } = await import('@/services/lodgingAvailability');
  const availability = await findAvailableLodging({
    organizationId: payload.organizationId,
    checkIn: payload.checkIn,
    checkOut: payload.checkOut,
  });

  if (availability.violation) {
    throw new Error(availability.violation);
  }

  const [roomItem] = await db
    .select()
    .from(catalogItemsSchema)
    .where(
      and(
        eq(catalogItemsSchema.id, payload.itemId),
        eq(catalogItemsSchema.organizationId, payload.organizationId),
        eq(catalogItemsSchema.type, 'room_type'),
      ),
    )
    .limit(1);

  if (!roomItem) {
    throw new Error('Room type not found or inactive.');
  }

  const extrasRecords = payload.extras.length
    ? await db
      .select()
      .from(catalogItemsSchema)
      .where(
        and(
          eq(catalogItemsSchema.organizationId, payload.organizationId),
          eq(catalogItemsSchema.type, 'extra'),
          inArray(
            catalogItemsSchema.id,
            payload.extras.map(extra => extra.id),
          ),
        ),
      )
    : [];

  if (extrasRecords.length !== payload.extras.length) {
    throw new Error('One or more extras are invalid.');
  }

  const extrasMeta: OptionMeta[] = extrasRecords.map((record) => {
    const payloadExtra = payload.extras.find(extra => extra.id === record.id)!;
    return {
      id: record.id,
      name: record.name,
      price: extractNumber((record.config ?? {})?.price),
      quantity: payloadExtra.quantity ?? 1,
    };
  });

  const nights = Math.max(1, Math.round((payload.checkOut.getTime() - payload.checkIn.getTime()) / (1000 * 60 * 60 * 24)));
  const basePricePerNight
    = extractNumber((roomItem.config ?? {})?.pricePerNight ?? (roomItem.config ?? {})?.price_per_night) ?? 0;
  const baseTotal = basePricePerNight * nights;
  const extrasTotal = extrasMeta.reduce((sum, extra) => {
    const price = extra.price ?? 0;
    return sum + price * extra.quantity;
  }, 0);
  const totalAmount = roundCurrency(baseTotal + extrasTotal);
  const holdExpiresAt = computeHoldExpiry(options.holdMinutes);
  
  // Generate sequential booking code (same as manual booking)
  const bookingCode = await generateSequentialBookingCode(payload.organizationId);

  const meta: BookingMeta = {
    booking_code: bookingCode,
    hold_expires_at: holdExpiresAt.toISOString(),
    room_id: payload.itemId,
    extras: extrasMeta,
    guests: payload.guests,
  };

  const insertValues: typeof bookingsSchema.$inferInsert = {
    organizationId: payload.organizationId,
    customerId: payload.customerId,
    catalogItemId: payload.itemId,
    bookingType: 'room',
    status: 'pending',
    startsAt: payload.checkIn,
    endsAt: payload.checkOut,
    totalAmount: totalAmount.toFixed(2),
    paidAmount: '0.00',
    balanceDue: totalAmount.toFixed(2),
    notes: null,
    meta: meta as Record<string, unknown>,
    staffId: null,
    roomId: payload.itemId,
    bookingCode: bookingCode, // Set top-level booking_code column
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const [booking] = await db
    .insert(bookingsSchema)
    .values(insertValues)
    .returning();

  if (!booking) {
    throw new Error('Failed to create booking.');
  }

  return {
    booking: {
      id: booking.id,
      booking_code: bookingCode,
      status: booking.status,
      total_amount: totalAmount,
      hold_expires_at: holdExpiresAt.toISOString(),
      type: 'room',
    },
  };
}

export async function getBookingByCode(organizationId: number, bookingCode: string) {
  const row = await fetchBookingWithRelations(organizationId, bookingCode, db);
  if (!row) {
    return null;
  }

  const payments = await fetchPayments(row.id, db);
  const cancellation = await fetchLatestCancellation(row.id, db);

  return serializeBooking(row, payments, cancellation);
}

export async function getCancellationQuote(organizationId: number, bookingCode: string) {
  const row = await fetchBookingWithRelations(organizationId, bookingCode, db);
  if (!row) {
    throw new Error('Booking not found.');
  }

  const payments = await fetchPayments(row.id, db);
  const meta = normalizeMeta(row.meta);
  const now = new Date();

  // Prioritize top-level bookingCode, fallback to meta for legacy data
  const resolvedBookingCode = row.bookingCode || meta.booking_code || '';

  if (row.status === 'cancelled') {
    return {
      booking_type: row.bookingType,
      booking_code: resolvedBookingCode,
      status: row.status,
      cancellable: false,
      reason: 'already_cancelled' as const,
      message: 'This booking has already been cancelled.',
    };
  }

  if (['completed', 'checked_out'].includes(row.status.toLowerCase())) {
    return {
      booking_type: row.bookingType,
      booking_code: resolvedBookingCode,
      status: row.status,
      cancellable: false,
      reason: 'completed' as const,
      message: 'This booking has already been completed.',
    };
  }

  if (now >= row.startsAt) {
    return {
      booking_type: row.bookingType,
      booking_code: resolvedBookingCode,
      status: row.status,
      cancellable: false,
      reason: 'past_start' as const,
      message: `This booking can no longer be cancelled because the ${row.bookingType === 'room' ? 'check-in' : 'start'} time has passed.`,
    };
  }

  const paidAmountMinor = sumPayments(payments);
  const currency = determineCurrency(row.itemConfig, payments) ?? 'GBP';

  return {
    booking_type: row.bookingType,
    booking_code: resolvedBookingCode,
    status: row.status,
    cancellable: true,
    policy: {
      type: 'free' as const,
      limit_hours: 0,
      refund_percent: 100,
    },
    financials: {
      paid_amount: paidAmountMinor,
      currency,
      refund_amount: paidAmountMinor,
      penalty_amount: 0,
    },
    explanation: 'Full refund available for cancellations before the booking begins.',
    requires_confirmation: paidAmountMinor > 0,
  };
}

/**
 * Generate a sequential booking code for an organization.
 * This function is transactional and ensures thread-safe sequential numbering.
 * Format: {ORG_PREFIX}-{SEQUENCE_PADDED} (e.g., ORG1-000050)
 *
 * @param organizationId - The organization ID
 * @returns The generated booking code
 */
export async function generateSequentialBookingCode(organizationId: number): Promise<string> {
  // Use a transaction to ensure atomicity
  return await db.transaction(async (tx) => {
    // Lock the organization row for update to prevent concurrent access
    const orgResult = await tx.execute(
      sql`SELECT booking_code_prefix, next_booking_number 
          FROM organizations 
          WHERE id = ${organizationId} 
          FOR UPDATE`,
    );

    // Drizzle execute returns rows array
    const rows = orgResult.rows || (Array.isArray(orgResult) ? orgResult : []);
    const org = rows[0] as { booking_code_prefix: string | null; next_booking_number: number } | undefined;

    if (!org) {
      throw new Error(`Organization ${organizationId} not found`);
    }

    // Determine prefix: use booking_code_prefix or fallback to ORG{id}
    const prefix = org.booking_code_prefix || `ORG${organizationId}`;

    // Get current sequence number
    const sequence = org.next_booking_number || 1;

    // Generate code: PREFIX-000001 format (6 digits padded)
    const paddedSequence = String(sequence).padStart(6, '0');
    const bookingCode = `${prefix}-${paddedSequence}`;

    // Increment the counter for next booking
    await tx
      .update(organizationsSchema)
      .set({
        nextBookingNumber: sequence + 1,
        updatedAt: new Date(),
      })
      .where(eq(organizationsSchema.id, organizationId));

    return bookingCode;
  });
}

/**
 * Generate a random booking code (fallback for legacy data or when organizationId is not available).
 * Format: {PREFIX}-{RANDOM_UUID} (e.g., R-9C5EE290)
 *
 * @param prefix - The prefix for the booking code (e.g., 'R' for room, 'S' for service)
 * @returns The generated booking code
 */
function generateBookingCode(prefix: string) {
  const uuid = randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase();
  return `${prefix}-${uuid}`;
}

function computeHoldExpiry(holdMinutes: number) {
  const minutes = Number.isFinite(holdMinutes) && holdMinutes > 0 ? holdMinutes : 15;
  return new Date(Date.now() + minutes * 60 * 1000);
}

function extractNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value))) {
    return Number(value);
  }

  return null;
}

function roundCurrency(value: number) {
  return Number(value.toFixed(2));
}

function normalizeMeta(raw: Record<string, unknown> | null | undefined): BookingMeta {
  const base = raw && typeof raw === 'object' ? raw : {};
  const bookingCode = typeof base.booking_code === 'string' && base.booking_code.length > 0
    ? base.booking_code
    : generateBookingCode('B');

  return {
    booking_code: bookingCode,
    hold_expires_at: typeof base.hold_expires_at === 'string' ? base.hold_expires_at : new Date().toISOString(),
    staff_id: typeof base.staff_id === 'number' ? base.staff_id : null,
    room_id: typeof base.room_id === 'number' ? base.room_id : null,
    addons: Array.isArray(base.addons) ? (base.addons as OptionMeta[]) : [],
    extras: Array.isArray(base.extras) ? (base.extras as OptionMeta[]) : [],
    guests: typeof base.guests === 'number' ? base.guests : undefined,
    notes: typeof base.notes === 'string' ? base.notes : null,
  };
}

async function fetchBookingWithRelations(
  organizationId: number,
  bookingCode: string,
  client: DBClient,
): Promise<BookingRow | null> {
  const rows = await client
    .select({
      id: bookingsSchema.id,
      organizationId: bookingsSchema.organizationId,
      customerId: bookingsSchema.customerId,
      catalogItemId: bookingsSchema.catalogItemId,
      bookingType: bookingsSchema.bookingType,
      status: bookingsSchema.status,
      startsAt: bookingsSchema.startsAt,
      endsAt: bookingsSchema.endsAt,
      totalAmount: bookingsSchema.totalAmount,
      paidAmount: bookingsSchema.paidAmount,
      balanceDue: bookingsSchema.balanceDue,
      notes: bookingsSchema.notes,
      meta: bookingsSchema.meta,
      bookingCode: bookingsSchema.bookingCode, // Include top-level booking_code column
      createdAt: bookingsSchema.createdAt,
      updatedAt: bookingsSchema.updatedAt,
      customerName: customersSchema.name,
      customerEmail: customersSchema.email,
      customerPhone: customersSchema.phone,
      itemName: catalogItemsSchema.name,
      itemConfig: catalogItemsSchema.config,
      staffId: bookingsSchema.staffId,
      staffName: staffSchema.name,
    })
    .from(bookingsSchema)
    .innerJoin(customersSchema, eq(bookingsSchema.customerId, customersSchema.id))
    .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
    .leftJoin(staffSchema, eq(bookingsSchema.staffId, staffSchema.id))
    .where(
      and(
        eq(bookingsSchema.organizationId, organizationId),
        // Search in both top-level booking_code and meta.booking_code (for legacy data)
        // Use OR condition to support both new and legacy booking codes
        sql`(bookings.booking_code = ${bookingCode} OR bookings.meta ->> 'booking_code' = ${bookingCode})`,
      ),
    )
    .limit(1);

  if (rows.length === 0) {
    return null;
  }

  const [result] = rows;
  if (!result) {
    return null;
  }

  const bookingRow: BookingRow = {
    id: result.id,
    organizationId: result.organizationId,
    customerId: result.customerId,
    catalogItemId: result.catalogItemId,
    bookingType: result.bookingType as BookingType,
    status: result.status,
    startsAt: result.startsAt,
    endsAt: result.endsAt,
    totalAmount: result.totalAmount,
    paidAmount: result.paidAmount,
    balanceDue: result.balanceDue,
    notes: result.notes ?? null,
    meta: (result.meta ?? {}) as Record<string, unknown>,
    bookingCode: result.bookingCode ?? null, // Map top-level booking_code column
    createdAt: result.createdAt,
    updatedAt: result.updatedAt,
    customerName: result.customerName,
    customerEmail: result.customerEmail ?? null,
    customerPhone: result.customerPhone ?? null,
    itemName: result.itemName,
    itemConfig: (result.itemConfig ?? {}) as Record<string, unknown>,
    staffId: result.staffId ?? null,
    staffName: result.staffName ?? null,
  };

  return bookingRow;
}

async function fetchPayments(bookingId: number, client: DBClient): Promise<PaymentSummary[]> {
  const rows = await client
    .select({
      id: paymentsSchema.id,
      amount: paymentsSchema.amount,
      currency: paymentsSchema.currency,
      paymentMethod: paymentsSchema.paymentMethod,
      paymentDate: paymentsSchema.paymentDate,
    })
    .from(paymentsSchema)
    .where(eq(paymentsSchema.bookingId, bookingId))
    .orderBy(desc(paymentsSchema.paymentDate));

  return rows.map(row => ({
    id: row.id,
    amount: Number(row.amount ?? '0'),
    currency: row.currency ?? 'GBP',
    method: row.paymentMethod ?? null,
    paid_at: row.paymentDate?.toISOString() ?? new Date().toISOString(),
  }));
}

async function fetchLatestCancellation(bookingId: number, client: DBClient): Promise<CancellationSummary | null> {
  const rows = await client
    .select({
      cancellationType: cancellationsSchema.cancellationType,
      reason: cancellationsSchema.reason,
      cancelledAt: cancellationsSchema.cancelledAt,
      notes: cancellationsSchema.notes,
    })
    .from(cancellationsSchema)
    .where(eq(cancellationsSchema.bookingId, bookingId))
    .orderBy(desc(cancellationsSchema.cancelledAt))
    .limit(1);

  if (rows.length === 0) {
    return null;
  }

  const [row] = rows;
  if (!row) {
    return null;
  }
  return {
    cancellation_type: row.cancellationType,
    reason: row.reason ?? null,
    cancelled_at: row.cancelledAt?.toISOString() ?? new Date().toISOString(),
    notes: row.notes ?? null,
  };
}

function serializeBooking(
  row: BookingRow,
  payments: PaymentSummary[],
  cancellation: CancellationSummary | null,
): SerializedBooking {
  const meta = normalizeMeta(row.meta);
  const total = Number(row.totalAmount ?? '0');
  const paid = Number(row.paidAmount ?? '0');
  const balance = Number(row.balanceDue ?? '0');
  const currency = determineCurrency(row.itemConfig, payments) ?? 'GBP';

  return {
    id: row.id,
    booking_code: row.bookingCode || meta.booking_code || generateBookingCode('B'), // Prioritize top-level column, fallback to meta, then generate
    booking_type: row.bookingType,
    status: row.status,
    start: row.startsAt.toISOString(),
    end: row.endsAt.toISOString(),
    check_in: row.bookingType === 'room' ? row.startsAt.toISOString() : undefined,
    check_out: row.bookingType === 'room' ? row.endsAt.toISOString() : undefined,
    total,
    paid,
    balance_due: balance,
    currency,
    customer: row.customerName,
    customer_details: {
      id: row.customerId,
      email: row.customerEmail,
      phone: row.customerPhone,
    },
    item_id: row.catalogItemId,
    item_name: row.itemName,
    staff_name: row.staffName,
    hold_expires_at: meta.hold_expires_at ?? null,
    meta,
    payments,
    cancellation,
  };
}

function sumPayments(payments: PaymentSummary[]): number {
  return payments.reduce((sum, payment) => sum + Math.round(payment.amount * 100), 0);
}

function determineCurrency(
  config: Record<string, unknown> | null,
  payments: PaymentSummary[],
): string | null {
  const firstPayment = payments[0];
  if (firstPayment && firstPayment.currency) {
    return firstPayment.currency;
  }

  if (config && typeof config === 'object') {
    const candidateKeys = ['currency', 'currencyCode', 'currency_code', 'priceCurrency'];
    for (const key of candidateKeys) {
      const value = (config as Record<string, unknown>)[key];
      if (typeof value === 'string' && value.trim().length > 0) {
        return value.trim().toUpperCase();
      }
    }
  }

  return null;
}

export async function cancelBookingByCode(
  organizationId: number,
  bookingCode: string,
  payload: CancelBookingInput,
) {
  return db.transaction(async (tx) => {
    const row = await fetchBookingWithRelations(
      organizationId,
      bookingCode,
      tx as unknown as DBClient,
    );
    if (!row) {
      throw new Error('Booking not found.');
    }

    if (row.status === 'cancelled') {
      throw new Error('Booking is already cancelled.');
    }

    const meta = normalizeMeta(row.meta);
    const now = new Date();

    await tx
      .update(bookingsSchema)
      .set({
        status: 'cancelled',
        updatedAt: now,
      })
      .where(eq(bookingsSchema.id, row.id));

    // Check if cancellation record already exists (prevent duplicates)
    const existingCancellations = await tx
      .select({ id: cancellationsSchema.id })
      .from(cancellationsSchema)
      .where(
        and(
          eq(cancellationsSchema.organizationId, organizationId),
          eq(cancellationsSchema.bookingType, row.bookingType),
          eq(cancellationsSchema.bookingId, row.id),
        )
      )
      .limit(1);

    let cancellationRecord: typeof cancellationsSchema.$inferSelect;

    if (existingCancellations.length > 0 && existingCancellations[0]) {
      // Update existing cancellation record instead of creating duplicate
      const [updatedCancellation] = await tx
        .update(cancellationsSchema)
        .set({
          cancellationType: payload.cancellationType,
          reason: payload.reason ?? null,
          notes: payload.notes ?? null,
          cancelledAt: now,
          updatedAt: now,
        })
        .where(eq(cancellationsSchema.id, existingCancellations[0].id))
        .returning();

      if (!updatedCancellation) {
        throw new Error('Failed to update existing cancellation record.');
      }
      
      cancellationRecord = updatedCancellation;
    } else {
      // Create new cancellation record
      const cancellations = await tx
        .insert(cancellationsSchema)
        .values({
          organizationId,
          bookingType: row.bookingType,
          bookingId: row.id,
          cancellationType: payload.cancellationType,
          reason: payload.reason ?? null,
          notes: payload.notes ?? null,
          cancelledAt: now,
        })
        .returning();

      cancellationRecord = cancellations[0];
      if (!cancellationRecord) {
        throw new Error('Failed to record cancellation.');
      }
    }

    // Prioritize top-level bookingCode, fallback to meta for legacy data
    const resolvedBookingCode = row.bookingCode || meta.booking_code || '';

    return {
      booking_type: row.bookingType,
      booking_code: resolvedBookingCode,
      cancellation_type: cancellationRecord.cancellationType,
      reason: cancellationRecord.reason ?? null,
      cancelled_at: cancellationRecord.cancelledAt?.toISOString() ?? now.toISOString(),
    };
  });
}
