import { and, asc, desc, eq, gte, inArray, lte, or, sql } from 'drizzle-orm';

import { db } from '@/libs/DB';
import type { BookingSearchInput } from '@/libs/validation/booking-search';
import {
  bookingsSchema,
  catalogItemsSchema,
  customersSchema,
  paymentsSchema,
  staffSchema,
} from '@/models/Schema';
import { getCustomerByContact } from './customers';

export type BookingSearchResult = {
  id: number;
  booking_code: string;
  booking_type: 'service' | 'room';
  status: string;
  starts_at: Date;
  ends_at: Date;
  service_name: string | null;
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
  created_at: Date;
};

export async function searchBookings(
  input: BookingSearchInput,
): Promise<{ bookings: BookingSearchResult[]; total: number; has_more: boolean }> {
  // Build base conditions
  const conditions = [eq(bookingsSchema.organizationId, input.organization_id)];

  // Customer search
  let customerId: number | null = null;
  if (input.customer_id) {
    customerId = input.customer_id;
    conditions.push(eq(bookingsSchema.customerId, customerId));
  } else if (input.customer_phone || input.customer_email) {
    const customer = await getCustomerByContact({
      organizationId: input.organization_id,
      phone: input.customer_phone,
      email: input.customer_email,
    });
    if (customer) {
      customerId = customer.id;
      conditions.push(eq(bookingsSchema.customerId, customerId));
    } else {
      // Customer not found - return empty results
      return { bookings: [], total: 0, has_more: false };
    }
  }

  // Date filters
  if (input.date) {
    // Single date search - find bookings that overlap with this date
    const dateStart = new Date(input.date);
    dateStart.setHours(0, 0, 0, 0);
    const dateEnd = new Date(input.date);
    dateEnd.setHours(23, 59, 59, 999);
    
    conditions.push(
      and(
        lte(bookingsSchema.startsAt, dateEnd),
        gte(bookingsSchema.endsAt, dateStart),
      )!,
    );
  } else {
    if (input.date_from) {
      const dateFrom = new Date(input.date_from);
      // If it's just a date (YYYY-MM-DD), set to start of day
      if (input.date_from.match(/^\d{4}-\d{2}-\d{2}$/)) {
        dateFrom.setHours(0, 0, 0, 0);
      }
      conditions.push(gte(bookingsSchema.startsAt, dateFrom));
    }
    if (input.date_to) {
      const dateTo = new Date(input.date_to);
      // If it's just a date (YYYY-MM-DD), set to end of day
      if (input.date_to.match(/^\d{4}-\d{2}-\d{2}$/)) {
        dateTo.setHours(23, 59, 59, 999);
      }
      conditions.push(lte(bookingsSchema.startsAt, dateTo));
    }
  }

  // Status filters
  if (input.upcoming_only) {
    conditions.push(eq(bookingsSchema.status, 'upcoming'));
  } else if (input.status) {
    conditions.push(eq(bookingsSchema.status, input.status));
  } else if (input.status_in) {
    const statuses = input.status_in.split(',').map(s => s.trim()).filter(Boolean);
    if (statuses.length > 0) {
      conditions.push(inArray(bookingsSchema.status, statuses));
    }
  }

  // Booking type filter
  if (input.booking_type) {
    conditions.push(eq(bookingsSchema.bookingType, input.booking_type));
  }

  // Balance due filter
  if (input.has_balance_due) {
    conditions.push(sql`(${bookingsSchema.balanceDue})::numeric > 0`);
  }

  // Get total count
  const [countResult] = await db
    .select({ count: sql<number>`count(*)` })
    .from(bookingsSchema)
    .where(and(...conditions));

  const total = Number(countResult?.count ?? 0);

  // Determine sort order
  const sortOrder = input.sort_order === 'asc' ? asc : desc;
  let orderBy;
  switch (input.sort_by) {
    case 'created_at':
      orderBy = sortOrder(bookingsSchema.createdAt);
      break;
    case 'booking_code':
      orderBy = sortOrder(bookingsSchema.bookingCode);
      break;
    case 'starts_at':
    default:
      orderBy = sortOrder(bookingsSchema.startsAt);
      break;
  }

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
      createdAt: bookingsSchema.createdAt,
      customerId: customersSchema.id,
      customerName: customersSchema.name,
      customerPhone: customersSchema.phone,
      customerEmail: customersSchema.email,
      itemName: catalogItemsSchema.name,
      itemType: catalogItemsSchema.type,
      itemConfig: catalogItemsSchema.config,
      staffName: staffSchema.name,
    })
    .from(bookingsSchema)
    .innerJoin(customersSchema, eq(bookingsSchema.customerId, customersSchema.id))
    .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
    .leftJoin(staffSchema, eq(bookingsSchema.staffId, staffSchema.id))
    .where(and(...conditions))
    .orderBy(orderBy)
    .limit(input.limit + 1) // Fetch one extra to determine has_more
    .offset(input.offset);

  // Check if there are more results
  const hasMore = bookings.length > input.limit;
  const actualBookings = hasMore ? bookings.slice(0, input.limit) : bookings;

  // Get payment totals for bookings
  const bookingIds = actualBookings.map(b => b.id);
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
          eq(paymentsSchema.organizationId, input.organization_id),
          inArray(paymentsSchema.bookingId, bookingIds),
        ),
      )
      .groupBy(paymentsSchema.bookingId)
    : [];

  const paymentsByBookingId = new Map(
    paymentTotals.map(p => [p.bookingId, { totalPaid: p.totalPaid, currency: p.currency }]),
  );

  // Format results
  const results: BookingSearchResult[] = actualBookings.map(booking => {
    const payment = paymentsByBookingId.get(booking.id);
    const totalPaid = payment?.totalPaid ?? booking.paidAmount ?? '0';
    
    // Extract currency from itemConfig or payment
    const config = (booking.itemConfig ?? {}) as Record<string, unknown>;
    const currency = payment?.currency ?? (config.currency as string) ?? null;

    return {
      id: booking.id,
      booking_code: booking.bookingCode ?? '',
      booking_type: booking.bookingType as 'service' | 'room',
      status: booking.status,
      starts_at: booking.startsAt,
      ends_at: booking.endsAt,
      service_name: booking.itemType === 'service' ? booking.itemName : null,
      room_type_name: booking.itemType === 'room_type' ? booking.itemName : null,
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
      created_at: booking.createdAt,
    };
  });

  return { bookings: results, total, has_more: hasMore };
}

