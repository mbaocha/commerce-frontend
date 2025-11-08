import { randomUUID } from 'node:crypto';

import { and, desc, eq, gte, inArray } from 'drizzle-orm';
import { lte, sql } from 'drizzle-orm/sql';

import { db } from '@/libs/DB';
import type { LodgingAvailabilityInput, ServiceAvailabilityInput } from '@/libs/validation/availability';
import type { BookingPayload } from '@/libs/validation/booking';
import type { CancelBookingInput } from '@/libs/validation/cancellation';
import {
  cancellationsSchema,
  catalogItemsSchema,
  customersSchema,
  paymentsSchema,
  roomReservationsSchema,
  serviceBookingsSchema,
  staffLeaveSchema,
  staffSchema,
} from '@/models/Schema';
import { getAvailabilitySettings } from '@/services/availabilitySettings';
import { findAvailableLodging } from '@/services/lodgingAvailability';
import { findAvailableServiceSlots } from '@/services/serviceAvailability';
import type { AvailabilityConfig } from '@/types/AvailabilitySettings';

type BookingOptions = {
  holdMinutes: number;
};

type BookingResult = {
  booking: {
    id: number;
    booking_code: string;
    status: string;
    total_amount: number | null;
    hold_expires_at: string;
    type: 'lodging' | 'service';
  };
};

type BookingPayment = {
  amount: number;
  payment_date: string;
  reference: string;
  payment_method: string | null;
};

type BookingCancellation = {
  cancellation_type: string;
  reason: string | null;
  cancelled_at: string;
  notes?: Record<string, unknown> | null;
};

export type BookingDetails = {
  booking_type: 'room' | 'service';
  booking_code: string;
  status: string;
  customer: {
    name: string;
    email: string | null;
    phone: string | null;
  };
  item: Record<string, unknown>;
  check_in?: string | null;
  check_out?: string | null;
  start_time?: string | null;
  end_time?: string | null;
  staff?: {
    id: number | null;
    name: string | null;
  } | null;
  extras?: unknown[];
  addons?: unknown[];
  payments: BookingPayment[];
  cancellation: BookingCancellation | null;
};

export type CancelBookingResult = {
  booking_type: 'room' | 'service';
  booking_code: string;
  cancelled_at: string;
  cancellation_type: string;
  reason: string | null;
};

export type CancellationQuote =
  | {
    booking_type: 'room' | 'service';
    booking_code: string;
    status: string;
    cancellable: false;
    reason: 'already_cancelled' | 'completed' | 'past_start';
    message: string;
  }
  | {
    booking_type: 'room' | 'service';
    booking_code: string;
    status: string;
    cancellable: true;
    policy: {
      type: 'free' | 'partial' | 'none';
      limit_hours: number;
      refund_percent: number;
    };
    financials: {
      paid_amount: number;
      currency: string;
      refund_amount: number;
      penalty_amount: number;
    };
    explanation: string;
    requires_confirmation: boolean;
  };

type CancellationPolicyInput =
  | {
    refundType?: 'free' | 'partial' | 'none';
    cancelBeforeHours?: number | null;
    refundPercent?: number | null;
  }
  | null
  | undefined;

type NormalizedCancellationPolicy = {
  type: 'free' | 'partial' | 'none';
  limitHours: number;
  refundPercent: number;
};

const DEFAULT_CANCELLATION_POLICY: NormalizedCancellationPolicy = Object.freeze({
  type: 'none' as const,
  limitHours: 0,
  refundPercent: 0,
});

function normalizeCancellationPolicy(input: CancellationPolicyInput): NormalizedCancellationPolicy {
  if (!input || !input.refundType) {
    return DEFAULT_CANCELLATION_POLICY;
  }

  const type = input.refundType;
  const limit = Math.max(0, Math.round(Number(input.cancelBeforeHours ?? 0)));

  if (type === 'free') {
    return {
      type,
      limitHours: limit,
      refundPercent: 100,
    };
  }

  if (type === 'partial') {
    const percent = Math.min(100, Math.max(0, Number(input.refundPercent ?? 0)));
    return {
      type,
      limitHours: limit,
      refundPercent: percent,
    };
  }

  return {
    type: 'none',
    limitHours: limit,
    refundPercent: 0,
  };
}

function generatePolicyExplanation(policy: NormalizedCancellationPolicy, bookingType: 'room' | 'service') {
  const timeframeLabel = bookingType === 'room' ? 'check-in' : 'start time';

  if (policy.type === 'free') {
    if (policy.limitHours > 0) {
      return `Full refund if cancelled at least ${policy.limitHours} hours before ${timeframeLabel}; otherwise no refund.`;
    }
    return 'Full refund available for cancellations before the booking begins.';
  }

  if (policy.type === 'partial') {
    return `Partial refund (${policy.refundPercent}%) if cancelled at least ${policy.limitHours} hours before ${timeframeLabel}; otherwise no refund.`;
  }

  return 'No refund is offered for cancellations.';
}

function determineCurrency(booking: InternalBookingRecord) {
  const config = booking.item.config ?? {};
  const currency = extractCurrency(config) ?? 'GBP';
  return currency.toUpperCase();
}

function computeCancellationQuote(
  booking: InternalBookingRecord,
  payments: BookingPayment[],
  availabilityConfig: AvailabilityConfig | undefined,
  now: Date,
): CancellationQuote {
  const bookingType = booking.type;
  const status = booking.status;
  const normalizedStatus = status.toLowerCase();
  const startTime = booking.type === 'room' ? booking.checkIn : booking.startTime;
  const hasStarted = startTime ? now >= startTime : false;
  const timeLabel = bookingType === 'room' ? 'check-in' : 'start';

  if (normalizedStatus === 'cancelled') {
    return {
      booking_type: bookingType,
      booking_code: booking.bookingCode,
      status,
      cancellable: false,
      reason: 'already_cancelled',
      message: 'This booking has already been cancelled.',
    };
  }

  if (normalizedStatus === 'completed' || normalizedStatus === 'checked_out') {
    return {
      booking_type: bookingType,
      booking_code: booking.bookingCode,
      status,
      cancellable: false,
      reason: 'completed',
      message: 'This booking has already been completed.',
    };
  }

  if (hasStarted) {
    return {
      booking_type: bookingType,
      booking_code: booking.bookingCode,
      status,
      cancellable: false,
      reason: 'past_start',
      message: `This booking can no longer be cancelled because ${timeLabel} time has passed.`,
    };
  }

  const cancellableStatuses = bookingType === 'room' ? ['pending', 'confirmed'] : ['pending', 'confirmed'];
  if (!cancellableStatuses.includes(normalizedStatus)) {
    return {
      booking_type: bookingType,
      booking_code: booking.bookingCode,
      status,
      cancellable: false,
      reason: 'completed',
      message: `Bookings with status '${status}' cannot be cancelled.`,
    };
  }

  const policySource: CancellationPolicyInput
    = bookingType === 'service'
      ? availabilityConfig?.cancellation_rules
      : ((availabilityConfig?.hotel_settings as { cancellationPolicy?: CancellationPolicyInput } | undefined)?.cancellationPolicy
        ?? availabilityConfig?.cancellation_rules);

  const policy = normalizeCancellationPolicy(policySource);

  const paidTotal = payments.reduce((sum, payment) => sum + Number(payment.amount ?? 0), 0);
  const paidAmountMinor = Math.max(0, Math.round(paidTotal * 100));

  const hoursUntilStart = startTime ? (startTime.getTime() - now.getTime()) / (1000 * 60 * 60) : Number.POSITIVE_INFINITY;
  const withinWindow = hoursUntilStart >= policy.limitHours;

  let effectiveRefundPercent = 0;
  if (policy.type === 'free') {
    effectiveRefundPercent = withinWindow ? 100 : 0;
  } else if (policy.type === 'partial') {
    effectiveRefundPercent = withinWindow ? policy.refundPercent : 0;
  }

  const refundAmountMinor = Math.round((paidAmountMinor * effectiveRefundPercent) / 100);
  const penaltyAmountMinor = Math.max(paidAmountMinor - refundAmountMinor, 0);

  const explanation = generatePolicyExplanation(policy, bookingType);
  const refundPercentOutput
    = policy.type === 'free' ? 100 : policy.type === 'partial' ? policy.refundPercent : 0;

  return {
    booking_type: bookingType,
    booking_code: booking.bookingCode,
    status,
    cancellable: true,
    policy: {
      type: policy.type,
      limit_hours: policy.limitHours,
      refund_percent: refundPercentOutput,
    },
    financials: {
      paid_amount: paidAmountMinor,
      currency: determineCurrency(booking),
      refund_amount: refundAmountMinor,
      penalty_amount: penaltyAmountMinor,
    },
    explanation,
    requires_confirmation: refundAmountMinor > 0,
  };
}

export async function getCancellationQuote(
  organizationId: number,
  bookingCode: string,
): Promise<CancellationQuote> {
  const booking = await findBookingRecord(organizationId, bookingCode);
  if (!booking) {
    throw new Error('Booking not found.');
  }

  const availability = await getAvailabilitySettings(organizationId);
  const payments = await fetchPayments(organizationId, booking);
  return computeCancellationQuote(booking, payments, availability?.config, new Date());
}

export async function createBooking(payload: BookingPayload, options: BookingOptions): Promise<BookingResult> {
  if (payload.type === 'lodging') {
    return createLodgingBooking(payload, options);
  }

  return createServiceBooking(payload, options);
}

async function createLodgingBooking(
  payload: Extract<BookingPayload, { type: 'lodging' }>,
  options: BookingOptions,
): Promise<BookingResult> {
  const [catalogItem] = await db
    .select()
    .from(catalogItemsSchema)
    .where(
      and(
        eq(catalogItemsSchema.id, payload.itemId),
        eq(catalogItemsSchema.organizationId, payload.organizationId),
        eq(catalogItemsSchema.type, 'room_type'),
        eq(catalogItemsSchema.isActive, true),
      ),
    )
    .limit(1);

  if (!catalogItem) {
    throw new Error('Room type not found or inactive.');
  }

  const availabilityInput: LodgingAvailabilityInput = {
    organizationId: payload.organizationId,
    checkIn: payload.checkIn,
    checkOut: payload.checkOut,
    guests: payload.guests,
  };

  const availability = await findAvailableLodging(availabilityInput);

  if ('violation' in availability) {
    throw new Error(availability.violation);
  }

  const availableRoom = availability.rooms.find(room => room.id === payload.itemId);

  if (!availableRoom) {
    throw new Error('Requested room is not available for the selected dates.');
  }

  await ensureNoRoomConflict(payload);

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

  if (payload.extras.length !== extrasRecords.length) {
    throw new Error('One or more extras are invalid.');
  }

  const extrasMapped = extrasRecords.map((extra) => {
    const match = payload.extras.find(item => item.id === extra.id);
    const quantity = match?.quantity ?? 1;

    const config = (extra.config ?? {}) as Record<string, unknown>;
    return {
      id: extra.id,
      name: extra.name,
      price: extractNumber(config.price),
      quantity,
    };
  });

  const nights = Math.max(1, Math.round((payload.checkOut.getTime() - payload.checkIn.getTime()) / (1000 * 60 * 60 * 24)));
  const pricePerNight = extractNumber((catalogItem.config as Record<string, unknown>)?.pricePerNight);
  const baseTotal = pricePerNight !== null ? pricePerNight * nights : 0;
  const extrasTotal = extrasMapped.reduce((sum, extra) => sum + (extra.price ?? 0) * (extra.quantity ?? 1), 0);
  const totalAmount = Number((baseTotal + extrasTotal).toFixed(2));

  const bookingCode = generateBookingCode('L');
  const holdExpiresAt = computeHoldExpiry(options.holdMinutes);

  const reservationValues: typeof roomReservationsSchema.$inferInsert = {
    organizationId: payload.organizationId,
    catalogItemId: payload.itemId,
    customerId: payload.customerId,
    bookingCode,
    checkIn: payload.checkIn,
    checkOut: payload.checkOut,
    totalPrice: totalAmount.toFixed(2),
    status: 'pending',
    extras: extrasMapped,
    holdExpiresAt,
    updatedAt: new Date(),
  };

  const [reservation] = await db
    .insert(roomReservationsSchema)
    .values(reservationValues)
    .returning();

  if (!reservation) {
    throw new Error('Failed to create booking.');
  }

  return {
    booking: {
      id: reservation.id,
      booking_code: reservation.bookingCode,
      status: reservation.status,
      total_amount: totalAmount,
      hold_expires_at: (reservation.holdExpiresAt ?? holdExpiresAt).toISOString(),
      type: 'lodging',
    },
  };
}

async function createServiceBooking(
  payload: Extract<BookingPayload, { type: 'service' }>,
  options: BookingOptions,
): Promise<BookingResult> {
  const [serviceItem] = await db
    .select()
    .from(catalogItemsSchema)
    .where(
      and(
        eq(catalogItemsSchema.id, payload.itemId),
        eq(catalogItemsSchema.organizationId, payload.organizationId),
        eq(catalogItemsSchema.type, 'service'),
        eq(catalogItemsSchema.isActive, true),
      ),
    )
    .limit(1);

  if (!serviceItem) {
    throw new Error('Service not found or inactive.');
  }

  const serviceConfig = (serviceItem.config ?? {}) as Record<string, unknown>;
  const dateString = payload.startTime.toISOString().slice(0, 10);

  const availabilityInput: ServiceAvailabilityInput = {
    organizationId: payload.organizationId,
    serviceId: payload.itemId,
    date: new Date(`${dateString}T00:00:00.000Z`),
    dateString,
  };

  const availability = await findAvailableServiceSlots(availabilityInput);

  if ('violation' in availability) {
    throw new Error(availability.violation);
  }

  const desiredSlot = availability.data.available_slots.find((slot) => {
    const slotStart = new Date(slot.start_time).getTime();
    const slotEnd = new Date(slot.end_time).getTime();
    const requestedStart = payload.startTime.getTime();
    const requestedEnd = payload.endTime.getTime();

    const matchesTime = slotStart === requestedStart && slotEnd === requestedEnd;
    if (!matchesTime) {
      return false;
    }
    if (payload.staffId) {
      return slot.staff.id === payload.staffId;
    }
    return true;
  });

  if (!desiredSlot) {
    throw new Error('Requested time slot is not available.');
  }

  const staffId = payload.staffId ?? desiredSlot.staff.id;

  await ensureStaffAvailable(
    payload.organizationId,
    staffId,
    payload.startTime,
    payload.endTime,
  );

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
          eq(catalogItemsSchema.isActive, true),
        ),
      )
    : [];

  if (payload.addons.length !== addonsRecords.length) {
    throw new Error('One or more addons are invalid.');
  }

  const addonsMapped = addonsRecords.map((addon) => {
    const match = payload.addons.find(item => item.id === addon.id);
    const quantity = match?.quantity ?? 1;
    const config = (addon.config ?? {}) as Record<string, unknown>;
    return {
      id: addon.id,
      name: addon.name,
      price: extractNumber(config.price),
      quantity,
    };
  });

  const servicePrice = extractNumber(serviceConfig.price);
  const addonsTotal = addonsMapped.reduce((sum, addon) => sum + (addon.price ?? 0) * (addon.quantity ?? 1), 0);
  const totalAmount = Number(((servicePrice ?? 0) + addonsTotal).toFixed(2));

  const bookingCode = generateBookingCode('S');
  const holdExpiresAt = computeHoldExpiry(options.holdMinutes);

  const bookingValues: typeof serviceBookingsSchema.$inferInsert = {
    organizationId: payload.organizationId,
    catalogItemId: payload.itemId,
    customerId: payload.customerId,
    staffId,
    bookingCode,
    startTime: payload.startTime,
    endTime: payload.endTime,
    status: 'pending',
    addons: addonsMapped,
    holdExpiresAt,
    updatedAt: new Date(),
  };

  const [booking] = await db
    .insert(serviceBookingsSchema)
    .values(bookingValues)
    .returning();

  if (!booking) {
    throw new Error('Failed to create booking.');
  }

  return {
    booking: {
      id: booking.id,
      booking_code: booking.bookingCode,
      status: booking.status,
      total_amount: totalAmount,
      hold_expires_at: (booking.holdExpiresAt ?? holdExpiresAt).toISOString(),
      type: 'service',
    },
  };
}

async function ensureNoRoomConflict(
  payload: Extract<BookingPayload, { type: 'lodging' }>,
) {
  const result = await db.execute(sql`
    SELECT 1
    FROM room_reservations
    WHERE organization_id = ${payload.organizationId}
      AND catalog_item_id = ${payload.itemId}
      AND status = ANY(ARRAY['pending','confirmed','checked_in']::reservation_status[])
      AND tstzrange(check_in, check_out, '[)') && tstzrange(${payload.checkIn}, ${payload.checkOut}, '[)')
    LIMIT 1
  `);

  if (result.rowCount && result.rowCount > 0) {
    throw new Error('Room is already booked for the selected period.');
  }
}

async function ensureStaffAvailable(
  organizationId: number,
  staffId: number,
  start: Date,
  end: Date,
) {
  const staff = await db
    .select()
    .from(staffSchema)
    .where(
      and(
        eq(staffSchema.id, staffId),
        eq(staffSchema.organizationId, organizationId),
        eq(staffSchema.isAvailable, true),
      ),
    )
    .limit(1);

  if (staff.length === 0) {
    throw new Error('Staff member not available.');
  }

  const dayStart = startOfDay(start);
  const dayStartDate = dayStart.toISOString().slice(0, 10);

  const leaveRecords = await db
    .select()
    .from(staffLeaveSchema)
    .where(
      and(
        eq(staffLeaveSchema.staffId, staffId),
        lte(staffLeaveSchema.startDate, dayStartDate),
        gte(staffLeaveSchema.endDate, dayStartDate),
      ),
    );

  if (leaveRecords.length > 0) {
    throw new Error('Staff member is on leave.');
  }

  const conflicts = await db.execute(sql`
    SELECT 1
    FROM service_bookings
    WHERE organization_id = ${organizationId}
      AND staff_id = ${staffId}
      AND status = ANY(ARRAY['pending','confirmed']::service_booking_status[])
      AND tstzrange(start_time, end_time, '[)') && tstzrange(${start}, ${end}, '[)')
    LIMIT 1
  `);

  if (conflicts.rowCount && conflicts.rowCount > 0) {
    throw new Error('Staff member already has a booking for that time.');
  }
}

export async function getBookingByCode(
  organizationId: number,
  bookingCode: string,
): Promise<BookingDetails | null> {
  const booking = await findBookingRecord(organizationId, bookingCode);
  if (!booking) {
    return null;
  }

  const payments = await fetchPayments(organizationId, booking);
  const cancellation = await fetchCancellation(organizationId, booking);

  return serializeBooking(booking, payments, cancellation);
}

export async function cancelBookingByCode(
  organizationId: number,
  bookingCode: string,
  payload: CancelBookingInput,
): Promise<CancelBookingResult> {
  const availability = await getAvailabilitySettings(organizationId);

  return db.transaction(async (tx) => {
    const booking = await findBookingRecord(organizationId, bookingCode, tx);
    if (!booking) {
      throw new Error('Booking not found.');
    }

    const now = new Date();
    const payments = await fetchPayments(organizationId, booking, tx);
    const quote = computeCancellationQuote(booking, payments, availability?.config, now);

    if (!quote.cancellable) {
      throw new Error(quote.message);
    }

    if (booking.type === 'room') {
      await tx
        .update(roomReservationsSchema)
        .set({
          status: 'cancelled',
          updatedAt: now,
        })
        .where(eq(roomReservationsSchema.id, booking.id));
    } else {
      await tx
        .update(serviceBookingsSchema)
        .set({
          status: 'cancelled',
          updatedAt: now,
        })
        .where(eq(serviceBookingsSchema.id, booking.id));
    }

    const refundMetadata = payments.length
      ? {
          refund_pending: true,
          payment_references: payments.map(payment => payment.reference),
        }
      : { refund_pending: false };

    const cancellationNotes = {
      ...refundMetadata,
      submitted_notes: payload.notes ?? null,
    };

    const [cancellation] = await tx
      .insert(cancellationsSchema)
      .values({
        organizationId,
        bookingType: booking.type === 'room' ? 'room' : 'service',
        bookingId: booking.id,
        cancellationType: payload.cancellationType,
        reason: payload.reason ?? null,
        notes: JSON.stringify(cancellationNotes),
        cancelledAt: now,
      })
      .returning();

    if (!cancellation) {
      throw new Error('Failed to record cancellation.');
    }

    return {
      booking_type: booking.type === 'room' ? 'room' : 'service',
      booking_code: booking.bookingCode,
      cancellation_type: cancellation.cancellationType,
      reason: cancellation.reason ?? null,
      cancelled_at: now.toISOString(),
    };
  });
}

type RoomBookingRecord = {
  type: 'room';
  id: number;
  organizationId: number;
  bookingCode: string;
  status: string;
  checkIn: Date;
  checkOut: Date;
  totalPrice: number | string | null;
  extras: unknown;
  customer: {
    name: string;
    email: string | null;
    phone: string | null;
  };
  item: {
    name: string;
    config: Record<string, unknown>;
  };
};

type ServiceBookingRecord = {
  type: 'service';
  id: number;
  organizationId: number;
  bookingCode: string;
  status: string;
  startTime: Date;
  endTime: Date;
  addons: unknown;
  customer: {
    name: string;
    email: string | null;
    phone: string | null;
  };
  item: {
    name: string;
    config: Record<string, unknown>;
  };
  staff: {
    id: number | null;
    name: string | null;
  };
};

type InternalBookingRecord = RoomBookingRecord | ServiceBookingRecord;

async function findBookingRecord(
  organizationId: number,
  bookingCode: string,
  client: typeof db | any = db,
): Promise<InternalBookingRecord | null> {
  const roomResult = await client
    .select({
      id: roomReservationsSchema.id,
      organizationId: roomReservationsSchema.organizationId,
      bookingCode: roomReservationsSchema.bookingCode,
      status: roomReservationsSchema.status,
      checkIn: roomReservationsSchema.checkIn,
      checkOut: roomReservationsSchema.checkOut,
      totalPrice: roomReservationsSchema.totalPrice,
      extras: roomReservationsSchema.extras,
      customerName: customersSchema.name,
      customerEmail: customersSchema.email,
      customerPhone: customersSchema.phone,
      itemName: catalogItemsSchema.name,
      itemConfig: catalogItemsSchema.config,
    })
    .from(roomReservationsSchema)
    .innerJoin(customersSchema, eq(roomReservationsSchema.customerId, customersSchema.id))
    .innerJoin(catalogItemsSchema, eq(roomReservationsSchema.catalogItemId, catalogItemsSchema.id))
    .where(
      and(
        eq(roomReservationsSchema.organizationId, organizationId),
        eq(roomReservationsSchema.bookingCode, bookingCode),
      ),
    )
    .limit(1);

  if (roomResult.length > 0) {
    const record = roomResult[0];
    return {
      type: 'room',
      id: record.id,
      organizationId: record.organizationId,
      bookingCode: record.bookingCode,
      status: record.status,
      checkIn: record.checkIn,
      checkOut: record.checkOut,
      totalPrice: record.totalPrice,
      extras: record.extras,
      customer: {
        name: record.customerName,
        email: record.customerEmail,
        phone: record.customerPhone,
      },
      item: {
        name: record.itemName,
        config: (record.itemConfig ?? {}) as Record<string, unknown>,
      },
    };
  }

  const serviceResult = await client
    .select({
      id: serviceBookingsSchema.id,
      organizationId: serviceBookingsSchema.organizationId,
      bookingCode: serviceBookingsSchema.bookingCode,
      status: serviceBookingsSchema.status,
      startTime: serviceBookingsSchema.startTime,
      endTime: serviceBookingsSchema.endTime,
      addons: serviceBookingsSchema.addons,
      customerName: customersSchema.name,
      customerEmail: customersSchema.email,
      customerPhone: customersSchema.phone,
      itemName: catalogItemsSchema.name,
      itemConfig: catalogItemsSchema.config,
      staffId: staffSchema.id,
      staffName: staffSchema.name,
    })
    .from(serviceBookingsSchema)
    .innerJoin(customersSchema, eq(serviceBookingsSchema.customerId, customersSchema.id))
    .innerJoin(catalogItemsSchema, eq(serviceBookingsSchema.catalogItemId, catalogItemsSchema.id))
    .leftJoin(staffSchema, eq(serviceBookingsSchema.staffId, staffSchema.id))
    .where(
      and(
        eq(serviceBookingsSchema.organizationId, organizationId),
        eq(serviceBookingsSchema.bookingCode, bookingCode),
      ),
    )
    .limit(1);

  if (serviceResult.length > 0) {
    const record = serviceResult[0];
    return {
      type: 'service',
      id: record.id,
      organizationId: record.organizationId,
      bookingCode: record.bookingCode,
      status: record.status,
      startTime: record.startTime,
      endTime: record.endTime,
      addons: record.addons,
      customer: {
        name: record.customerName,
        email: record.customerEmail,
        phone: record.customerPhone,
      },
      item: {
        name: record.itemName,
        config: (record.itemConfig ?? {}) as Record<string, unknown>,
      },
      staff: {
        id: record.staffId ?? null,
        name: record.staffName ?? null,
      },
    };
  }

  return null;
}

async function fetchPayments(
  organizationId: number,
  booking: InternalBookingRecord,
  client: typeof db | any = db,
): Promise<BookingPayment[]> {
  const rows = await client
    .select({
      amount: paymentsSchema.amount,
      paymentDate: paymentsSchema.paymentDate,
      reference: paymentsSchema.reference,
      paymentMethod: paymentsSchema.paymentMethod,
    })
    .from(paymentsSchema)
    .where(
      and(
        eq(paymentsSchema.organizationId, organizationId),
        eq(paymentsSchema.bookingType, booking.type === 'room' ? 'room' : 'service'),
        eq(paymentsSchema.bookingId, booking.id),
      ),
    )
    .orderBy(desc(paymentsSchema.paymentDate));

  return rows.map((row: {
    amount: string | number | null;
    paymentDate: Date | null;
    reference: string | null;
    paymentMethod: string | null;
  }) => ({
    amount: Number(row.amount),
    payment_date: row.paymentDate?.toISOString() ?? new Date().toISOString(),
    reference: row.reference,
    payment_method: row.paymentMethod ?? null,
  }));
}

async function fetchCancellation(
  organizationId: number,
  booking: InternalBookingRecord,
  client: typeof db | any = db,
): Promise<BookingCancellation | null> {
  const rows = await client
    .select({
      cancellationType: cancellationsSchema.cancellationType,
      reason: cancellationsSchema.reason,
      notes: cancellationsSchema.notes,
      cancelledAt: cancellationsSchema.cancelledAt,
    })
    .from(cancellationsSchema)
    .where(
      and(
        eq(cancellationsSchema.organizationId, organizationId),
        eq(cancellationsSchema.bookingType, booking.type === 'room' ? 'room' : 'service'),
        eq(cancellationsSchema.bookingId, booking.id),
      ),
    )
    .orderBy(desc(cancellationsSchema.cancelledAt))
    .limit(1);

  if (rows.length === 0) {
    return null;
  }

  const row = rows[0];
  return {
    cancellation_type: row.cancellationType,
    reason: row.reason ?? null,
    cancelled_at: row.cancelledAt.toISOString(),
    notes: parseNotes(row.notes),
  };
}

function serializeBooking(
  booking: InternalBookingRecord,
  payments: BookingPayment[],
  cancellation: BookingCancellation | null,
): BookingDetails {
  if (booking.type === 'room') {
    const config = booking.item.config;
    const pricePerNight = extractNumber(config.pricePerNight ?? config.price_per_night);
    const extras = Array.isArray(booking.extras) ? (booking.extras as unknown[]) : [];

    return {
      booking_type: 'room',
      booking_code: booking.bookingCode,
      status: booking.status,
      customer: booking.customer,
      item: {
        name: booking.item.name,
        price_per_night: pricePerNight,
        currency: typeof config.currency === 'string' ? config.currency : null,
        config,
      },
      check_in: booking.checkIn?.toISOString() ?? null,
      check_out: booking.checkOut?.toISOString() ?? null,
      extras,
      payments,
      cancellation,
    };
  }

  const config = booking.item.config;
  const price = extractNumber(config.price);
  const duration
    = extractNumber(config.durationMinutes ?? config.duration_minutes ?? config.duration) ?? null;
  const addons = Array.isArray(booking.addons) ? (booking.addons as unknown[]) : [];

  return {
    booking_type: 'service',
    booking_code: booking.bookingCode,
    status: booking.status,
    customer: booking.customer,
    item: {
      name: booking.item.name,
      price,
      currency: typeof config.currency === 'string' ? config.currency : null,
      duration_minutes: duration,
      config,
    },
    start_time: booking.startTime?.toISOString() ?? null,
    end_time: booking.endTime?.toISOString() ?? null,
    staff: booking.staff ?? null,
    addons,
    payments,
    cancellation,
  };
}

function parseNotes(notes: unknown): Record<string, unknown> | null {
  if (typeof notes !== 'string' || notes.trim().length === 0) {
    return null;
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

function extractNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value))) {
    return Number(value);
  }

  return null;
}

function extractCurrency(config: Record<string, unknown>): string | null {
  if (!config || typeof config !== 'object') {
    return null;
  }

  const candidateKeys = ['currency', 'currencyCode', 'currency_code', 'priceCurrency'];
  for (const key of candidateKeys) {
    const value = (config as Record<string, unknown>)[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }

  return null;
}

function generateBookingCode(prefix: string) {
  const uuid = randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase();
  return `${prefix}-${uuid}`;
}

function computeHoldExpiry(holdMinutes: number) {
  const minutes = Number.isFinite(holdMinutes) && holdMinutes > 0 ? holdMinutes : 15;
  return new Date(Date.now() + minutes * 60 * 1000);
}

function startOfDay(date: Date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

