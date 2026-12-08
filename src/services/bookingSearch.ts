import { and, asc, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';

import { db } from '@/libs/DB';
import type { BookingSearchInput } from '@/libs/validation/booking-search';
import {
  bookingsSchema,
  catalogItemsSchema,
  customersSchema,
  paymentsSchema,
  staffSchema,
} from '@/models/Schema';
import { ACTIVE_CANCELLABLE_STATUSES, type CanonicalAppointment } from '@/types/appointment';
import { getOrganizationTimezone } from '@/utils/whatsapp-formatting';
import { projectPublicBookedFor, parseStoredBookedFor } from '@/libs/validation/bookedFor';
import type { PublicBookedForProjection } from '@/types/bookedFor';
import { extractCatalogCurrency, parseServiceHoldExpiresAt } from '@/services/serviceBookingLifecycle';
import { toProviderRevision } from './appointments';
import { getCustomerByContact } from './customers';
import { resolveServiceRecipient } from './serviceRecipient';
import { serviceHoldDeadline } from './serviceCheckoutExpiry';

export type BookingSearchResult = {
  id: number;
  booking_code: string;
  booking_type: 'service' | 'reservation';
  status: string;
  starts_at: Date;
  ends_at: Date;
  /**
   * Backward-compatible fields; derived from the unified item object.
   */
  service_name: string | null;
  room_name: string | null;
  room_type_name: string | null;
  staff_name: string | null;
  total_amount: string;
  paid_amount: string;
  balance_due: string;
  currency: string | null;
  item: {
    id: number;
    name: string;
    canonical_key: string;
    domain: 'service' | 'reservation';
  };
  customer: {
    id: number;
    name: string;
    phone: string | null;
    email: string | null;
  };
  booked_for?: PublicBookedForProjection | null;
  service_recipient_name?: string;
  created_at: Date;
  /** Canonical Core-facing projection (same field names as GET appointment). */
  appointment: CanonicalAppointment;
};

export async function searchBookings(
  input: BookingSearchInput,
): Promise<{ bookings: BookingSearchResult[]; appointments: CanonicalAppointment[]; total: number; has_more: boolean }> {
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
      return { bookings: [], appointments: [], total: 0, has_more: false };
    }
  }

  if (input.appointment_ids) {
    conditions.push(inArray(bookingsSchema.id, input.appointment_ids));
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

  // Status / upcoming filters
  // upcoming_only: temporal future + active cancellable statuses (not status='upcoming' alone)
  if (input.upcoming_only) {
    conditions.push(gte(bookingsSchema.startsAt, new Date()));
    conditions.push(inArray(bookingsSchema.status, [...ACTIVE_CANCELLABLE_STATUSES]));
  } else if (input.status) {
    conditions.push(eq(bookingsSchema.status, input.status));
  } else if (input.status_in) {
    const statuses = input.status_in.split(',').map(s => s.trim()).filter(Boolean);
    if (statuses.length > 0) {
      conditions.push(inArray(bookingsSchema.status, statuses));
    }
  }

  if (input.routine_appointments) {
    const now = new Date().toISOString();
    conditions.push(sql`(
      ${inArray(bookingsSchema.status, ['confirmed', 'upcoming'])}
      or (${bookingsSchema.startsAt} < ${now}::timestamptz
        and ${inArray(bookingsSchema.status, ['completed', 'no-show', 'no_show'])})
      or (${bookingsSchema.startsAt} >= ${now}::timestamptz
        and ${eq(bookingsSchema.status, 'pending')} and ${serviceHoldDeadline} >= ${now}::timestamptz)
    )`);
  }

  // Booking type filter
  if (input.booking_type) {
    conditions.push(eq(bookingsSchema.bookingType, input.booking_type));
  } else {
    // Explicitly constrain to supported domains
    conditions.push(inArray(bookingsSchema.bookingType, ['service', 'reservation']));
  }

  // Balance due filter
  if (input.has_balance_due) {
    conditions.push(sql`(${bookingsSchema.balanceDue})::numeric > 0`);
  }

  // Domain alignment: booking_type + catalog_items.type (not canonical_key subtype)
  const domainConditions = (() => {
    if (input.booking_type === 'service') {
      return [
        eq(bookingsSchema.bookingType, 'service'),
        eq(catalogItemsSchema.type, 'service'),
      ];
    }
    if (input.booking_type === 'reservation') {
      return [
        eq(bookingsSchema.bookingType, 'reservation'),
        eq(catalogItemsSchema.type, 'reservation'),
      ];
    }
    // No booking_type filter: allow service + reservation domains only
    return [
      inArray(bookingsSchema.bookingType, ['service', 'reservation']),
      inArray(catalogItemsSchema.type, ['service', 'reservation']),
    ];
  })();

  const allConditions = and(...conditions, ...domainConditions);

  // Get total count
  const [countResult] = await db
    .select({ count: sql<number>`count(*)` })
    .from(bookingsSchema)
    .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
    .where(allConditions);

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
      updatedAt: bookingsSchema.updatedAt,
      organizationId: bookingsSchema.organizationId,
      meta: bookingsSchema.meta,
      bookedFor: bookingsSchema.bookingSubject,
      customerId: customersSchema.id,
      customerName: customersSchema.name,
      customerPhone: customersSchema.phone,
      customerEmail: customersSchema.email,
      itemId: catalogItemsSchema.id,
      itemName: catalogItemsSchema.name,
      itemType: catalogItemsSchema.type,
      itemCanonicalKey: catalogItemsSchema.canonicalKey,
      itemConfig: catalogItemsSchema.config,
      staffName: staffSchema.name,
    })
    .from(bookingsSchema)
    .innerJoin(customersSchema, eq(bookingsSchema.customerId, customersSchema.id))
    .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
    .leftJoin(staffSchema, eq(bookingsSchema.staffId, staffSchema.id))
    .where(allConditions)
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
        currencyCount: input.include_inquiry_facts
          ? sql<number>`COUNT(DISTINCT UPPER(${paymentsSchema.currency}))`.as('currency_count')
          : sql<number>`0`.as('currency_count'),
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
    paymentTotals.map(p => [p.bookingId, { totalPaid: p.totalPaid, currency: p.currency, currencyCount: Number(p.currencyCount) }]),
  );

  const timezone = await getOrganizationTimezone(input.organization_id);

  // Format results
  const results: BookingSearchResult[] = actualBookings.map(booking => {
    // Guardrails: booking domain must match catalog item type (canonical_key is a subtype)
    if (booking.bookingType === 'service' && booking.itemType !== 'service') {
      throw new Error(
        `Service booking ${booking.bookingCode ?? booking.id} has non-service catalog type: ${booking.itemType ?? 'null'}`,
      );
    }
    if (booking.bookingType === 'reservation' && booking.itemType !== 'reservation') {
      throw new Error(
        `Reservation booking ${booking.bookingCode ?? booking.id} has non-reservation catalog type: ${booking.itemType ?? 'null'}`,
      );
    }

    const payment = paymentsByBookingId.get(booking.id);
    const totalPaid = payment?.totalPaid ?? booking.paidAmount ?? '0';

    // Extract currency from itemConfig or payment
    const config = (booking.itemConfig ?? {}) as Record<string, unknown>;
    const currency = payment?.currency ?? (config.currency as string) ?? null;

    const item = {
      id: booking.itemId,
      name: booking.itemName,
      canonical_key: booking.itemType === 'reservation' ? booking.itemCanonicalKey ?? '' : '',
      domain: booking.bookingType as 'service' | 'reservation',
    };

    const isService = booking.bookingType === 'service';
    const serviceRecipient = isService
      ? resolveServiceRecipient({
          bookingType: booking.bookingType,
          bookedFor: booking.bookedFor,
          meta: (booking.meta ?? {}) as Record<string, unknown>,
          contactName: booking.customerName,
        })
      : null;

    const subject = input.include_inquiry_facts && isService
      ? parseStoredBookedFor(booking.bookedFor)
      : null;

    const appointment: CanonicalAppointment = {
      appointment_id: booking.id,
      booking_code: booking.bookingCode ?? '',
      organization_id: booking.organizationId,
      customer_id: booking.customerId,
      booking_type: booking.bookingType,
      status: booking.status,
      starts_at: booking.startsAt.toISOString(),
      ends_at: booking.endsAt.toISOString(),
      timezone,
      item: {
        id: booking.itemId,
        name: booking.itemName,
        canonical_key: booking.itemType === 'reservation' ? booking.itemCanonicalKey : null,
      },
      provider_revision: toProviderRevision(booking.updatedAt),
      ...(input.include_inquiry_facts
        ? {
            total_amount: booking.totalAmount,
            paid_amount: booking.paidAmount,
            balance_due: booking.balanceDue,
            hold_expires_at: parseServiceHoldExpiresAt(booking.meta ?? {})?.toISOString() ?? null,
            currency: payment?.currencyCount === 1
              ? payment.currency.toUpperCase()
              : payment?.currencyCount ? null : extractCatalogCurrency(config),
            ...(isService && {
              booking_subject: {
                ...(serviceRecipient?.name && { service_recipient: serviceRecipient.name }),
                ...subject,
              },
            }),
          }
        : {}),
    };

    return {
      id: booking.id,
      booking_code: booking.bookingCode ?? '',
      booking_type: booking.bookingType as 'service' | 'reservation',
      status: booking.status,
      starts_at: booking.startsAt,
      ends_at: booking.endsAt,
      service_name: isService ? booking.itemName : null,
      room_name: booking.bookingType === 'reservation' ? booking.itemName : null,
      room_type_name: booking.bookingType === 'reservation' ? booking.itemName : null,
      staff_name: booking.staffName,
      total_amount: booking.totalAmount ?? '0',
      paid_amount: totalPaid,
      balance_due: booking.balanceDue ?? '0',
      currency,
      item,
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
      created_at: booking.createdAt,
      appointment,
    };
  });

  return {
    bookings: results,
    appointments: results.map(r => r.appointment),
    total,
    has_more: hasMore,
  };
}
