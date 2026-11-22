import { and, desc, eq, gte, inArray, lte, or, sql } from 'drizzle-orm';

import { db } from '@/libs/DB';
import type { CustomerBookingsQueryInput } from '@/libs/validation/customer-bookings';
import {
  bookingsSchema,
  catalogItemsSchema,
  customersSchema,
  paymentsSchema,
  staffSchema,
} from '@/models/Schema';
import { getCustomerByContact } from './customers';
import { resolveServiceRecipient } from './serviceRecipient';
import type { PublicBookedForProjection } from '@/types/bookedFor';
import { projectPublicBookedFor, parseStoredBookedFor } from '@/libs/validation/bookedFor';

export type CustomerBookingResult = {
  id: number;
  booking_code: string;
  booking_type: 'service' | 'room';
  status: string;
  starts_at: Date;
  ends_at: Date;
  service_name: string | null;
  room_name: string | null;
  room_type_name: string | null;
  staff_name: string | null;
  total_amount: string;
  paid_amount: string;
  balance_due: string;
  currency: string | null;
  customer: {
    id: number;
    name: string;
    phone: string | null;
    email: string | null;
  };
  booked_for?: PublicBookedForProjection | null;
  service_recipient_name?: string;
};

export async function getCustomerBookings(
  input: CustomerBookingsQueryInput,
): Promise<{ bookings: CustomerBookingResult[]; total: number }> {
  // First, find the customer if not provided by ID
  let customerId: number | null = null;

  if (input.customerId) {
    customerId = input.customerId;
  } else if (input.customerPhone || input.customerEmail) {
    const customer = await getCustomerByContact({
      organizationId: input.organizationId,
      phone: input.customerPhone,
      email: input.customerEmail,
    });
    if (!customer) {
      return { bookings: [], total: 0 };
    }
    customerId = customer.id;
  } else {
    return { bookings: [], total: 0 };
  }

  // Build query conditions
  const conditions = [
    eq(bookingsSchema.organizationId, input.organizationId),
    eq(bookingsSchema.customerId, customerId),
  ];

  // Apply upcoming_only filter
  if (input.upcomingOnly) {
    conditions.push(eq(bookingsSchema.status, 'upcoming'));
  } else if (input.status) {
    conditions.push(eq(bookingsSchema.status, input.status));
  }

  if (input.bookingType) {
    conditions.push(eq(bookingsSchema.bookingType, input.bookingType));
  }

  if (input.dateFrom) {
    conditions.push(gte(bookingsSchema.startsAt, input.dateFrom));
  }

  if (input.dateTo) {
    conditions.push(lte(bookingsSchema.startsAt, input.dateTo));
  }

  // Get total count
  const [countResult] = await db
    .select({ count: sql<number>`count(*)` })
    .from(bookingsSchema)
    .where(and(...conditions));

  const total = Number(countResult?.count ?? 0);

  // Get bookings with joins
  const bookings = await db
    .select({
      id: bookingsSchema.id,
      bookingCode: bookingsSchema.bookingCode,
      bookingType: bookingsSchema.bookingType,
      status: bookingsSchema.status,
      startsAt: bookingsSchema.startsAt,
      endsAt: bookingsSchema.endsAt,
      totalAmount: bookingsSchema.totalAmount,
      paidAmount: bookingsSchema.paidAmount,
      balanceDue: bookingsSchema.balanceDue,
      meta: bookingsSchema.meta,
      bookedFor: bookingsSchema.bookingSubject,
      customerId: customersSchema.id,
      customerName: customersSchema.name,
      customerPhone: customersSchema.phone,
      customerEmail: customersSchema.email,
      itemName: catalogItemsSchema.name,
      itemType: catalogItemsSchema.type,
      staffName: staffSchema.name,
    })
    .from(bookingsSchema)
    .innerJoin(customersSchema, eq(bookingsSchema.customerId, customersSchema.id))
    .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
    .leftJoin(staffSchema, eq(bookingsSchema.staffId, staffSchema.id))
    .where(and(...conditions))
    .orderBy(desc(bookingsSchema.startsAt))
    .limit(input.limit)
    .offset(input.offset);

  // Get payment totals for bookings
  const bookingIds = bookings.map(b => b.id);
  const paymentTotals = bookingIds.length > 0
    ? await db
      .select({
        bookingId: paymentsSchema.bookingId,
        totalPaid: sql<string>`COALESCE(SUM(${paymentsSchema.amount}), '0')`.as('total_paid'),
        currency: sql<string>`MAX(${paymentsSchema.currency})`.as('currency'),
      })
      .from(paymentsSchema)
      .where(
        and(
          eq(paymentsSchema.organizationId, input.organizationId),
          inArray(paymentsSchema.bookingId, bookingIds),
        ),
      )
      .groupBy(paymentsSchema.bookingId)
    : [];

  const paymentsByBookingId = new Map(
    paymentTotals.map(p => [p.bookingId, { totalPaid: p.totalPaid, currency: p.currency }]),
  );

  // Format results
  const results: CustomerBookingResult[] = bookings.map(booking => {
    const payment = paymentsByBookingId.get(booking.id);
    const totalPaid = payment?.totalPaid ?? booking.paidAmount ?? '0';
    const currency = payment?.currency ?? null;
    const isService = booking.bookingType === 'service';
    const serviceRecipient = isService
      ? resolveServiceRecipient({
          bookingType: booking.bookingType,
          bookedFor: booking.bookedFor,
          meta: (booking.meta ?? {}) as Record<string, unknown>,
          contactName: booking.customerName,
        })
      : null;

    return {
      id: booking.id,
      booking_code: booking.bookingCode ?? '',
      booking_type: booking.bookingType as 'service' | 'room',
      status: booking.status,
      starts_at: booking.startsAt,
      ends_at: booking.endsAt,
      service_name: isService ? booking.itemName : null,
      room_name: booking.itemType === 'reservation' ? booking.itemName : null,
      room_type_name: booking.itemType === 'reservation' ? booking.itemName : null,
      staff_name: booking.staffName,
      total_amount: booking.totalAmount ?? '0',
      paid_amount: totalPaid,
      balance_due: booking.balanceDue ?? '0',
      currency,
      customer: {
        id: booking.customerId,
        name: booking.customerName,
        phone: booking.customerPhone,
        email: booking.customerEmail,
      },
      ...(isService
        ? {
            booked_for: projectPublicBookedFor(parseStoredBookedFor(booking.bookedFor)),
            service_recipient_name: serviceRecipient?.name ?? booking.customerName,
          }
        : {}),
    };
  });

  return { bookings: results, total };
}

