'use server';

/* eslint-disable no-console */

import { auth } from '@clerk/nextjs/server';
import { addDays, format, startOfDay, subDays } from 'date-fns';
import { formatInTimeZone } from 'date-fns-tz';
import { type SQLWrapper, and, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, ne, notInArray, or, sql } from 'drizzle-orm';
import { alias, unionAll } from 'drizzle-orm/pg-core';

import type { ReportsFilter } from '@/features/business-dashboard/business-dashboard.types';
import { db } from '@/libs/DB';
import {
  auditLogsSchema,
  bookingsSchema,
  cancellationsSchema,
  catalogItemsSchema,
  customersSchema,
  dashboardRefundRecords,
  organizationMembersSchema,
  paymentsSchema,
  serviceRefundOperationsSchema,
  staffSchema,
} from '@/models/Schema';
import { toProviderRevision } from '@/services/appointments';
import { lockBookingRowForUpdate } from '@/services/idempotency';
import { generateSequentialBookingCode, generateSequentialBookingCodeInTx } from '@/services/bookings';
import { bindReservationDates } from '@/services/reservationAvailability';
import { nextScheduleDate, scheduleDate, scheduleDayStart, scheduleInstants } from '@/services/scheduleTime';
import { acquireServiceStaffSchedulingLocks, type SchedulingTx } from '@/services/schedulingLock';
import { type CustomerRecord, searchCustomers, type SearchCustomersResult, upsertCustomer } from '@/services/customers';
import {
  buildBookedForFromRecipientName,
  parseStoredBookedFor,
  resolveBookedForColumnUpdate,
  resolveBookedForCreate,
} from '@/services/serviceRecipient';
import { lockServiceCatalogue, lockServiceCatalogueTable, organizationServiceScope, qualifyServiceName, serviceLabelConflict } from '@/services/serviceCategories';
import { servicePhraseKey } from '@/utils/serviceCategory';
import { type ReportPeriod, reportDateRange } from '@/services/reportDateRange';
import { isServiceCheckoutCurrency, readApprovedServiceCurrency, readServiceDuration, resolveServicePaymentCurrency } from '@/services/serviceBookingLifecycle';
import { validateServiceStaffInterval } from '@/services/serviceIntervalValidation';
import { RESCHEDULABLE_STATUSES } from '@/types/appointment';
import type { BookingSubjectSnapshot } from '@/types/bookedFor';
import { toNamecase } from '@/utils/namecase';
import { getOrganization } from '@/utils/organization';
import { resolveOrganizationTimezone } from '@/utils/whatsapp-formatting';

// Re-export for use in components
export type { SearchCustomersResult } from '@/services/customers';

const COMPLETED_STATUS = 'completed';
const UPCOMING_STATUSES = ['pending', 'confirmed', 'checked_in'];
const DASHBOARD_BOOKING_TYPES: ('service' | 'room')[] = ['service', 'room'];

type DashboardBooking = {
  id: number;
  bookingType: 'service' | 'room';
  appointmentDate: Date;
  appointmentTime: string;
  appointmentDatetime: Date;
  checkInDate?: Date | null;
  checkOutDate?: Date | null;
  totalAmount: string;
  paidAmount: string;
  balanceDue: string;
  status: string;
  notes: string | null;
  bookingCode: string | null; // Per-organization sequential booking code
  checkInAt: Date | null;
  checkOutAt: Date | null;
  adults: number | null;
  children: number | null;
  guestNotes: string | null;
  idVerified: boolean | null;
  damageFees: string | null;
  damageDescription: string | null;
  finalNotes: string | null;
  meta: Record<string, unknown> | null;
  bookedFor: BookingSubjectSnapshot | null;
  createdBy: string | null;
  updatedBy: string | null;
  createdAt: Date | null;
  updatedAt: Date | null;
  customer: {
    id: number;
    name: string;
    email: string | null;
    phone: string | null;
  };
  service: {
    id: number;
    name: string;
  };
  staff: {
    id: number | null;
    name: string | null;
  };
};

type DashboardStats = {
  todayRevenue: number;
  revenueChange: number;
  activeStaffCount: number;
  todayAppointmentsCount: number;
  completedCount: number;
  upcomingCount: number;
  outstandingBalancesAmount: number;
  outstandingBalancesCount: number;
  storedBalancesByCurrency: Array<{ currency: string; amountMinor: string }>;
  storedBalancesUnknownCount: number;
  cancellationsCount: number;
  noShowCount: number;
  cancelledCount: number;
};

type DashboardCancellation = {
  id: number;
  bookingType: string;
  cancellationType: string;
  reason: string | null;
  cancelledAt: Date;
  notes: string | null;
  appointment: DashboardBooking;
};

type DashboardOrganizationSummary = {
  id: number;
  name: string | null;
  businessCategoryId: string | null;
  businessType: string | null;
  country: string | null;
  timezone: string;
};

type DashboardData = {
  stats: DashboardStats;
  completedAppointments: DashboardBooking[];
  upcomingAppointments: DashboardBooking[];
  outstandingBalances: DashboardBooking[];
  cancellations: DashboardCancellation[];
  organization: DashboardOrganizationSummary | null;
};

export type CollectionSummary = {
  currencies: Array<{ currency: string; amountMinor: string; previousMinor: string; count: number }>;
  unresolvedCount: number;
};

export type CollectionMethods = Array<{
  currency: string;
  methods: Array<{ method: string; amountMinor: string }>;
}>;

export type CollectionServices = Array<{
  currency: string;
  services: Array<{ id: number; name: string; amountMinor: string }>;
}>;

type ServiceRefundAmounts = {
  count: number;
  unresolvedCount: number;
  currencies: Array<{ currency: string; amountMinor: string }>;
};

export type ServiceRefundSummary = {
  processedToday: ServiceRefundAmounts;
  pending: ServiceRefundAmounts;
  processedDateUnavailableCount: number;
  failedRecordedTodayCount: number;
};

function emptyServiceRefundSummary(): ServiceRefundSummary {
  return {
    processedToday: { count: 0, unresolvedCount: 0, currencies: [] },
    pending: { count: 0, unresolvedCount: 0, currencies: [] },
    processedDateUnavailableCount: 0,
    failedRecordedTodayCount: 0,
  };
}

type CollectionPeriod = 'today' | 'last7days' | 'last30days';

type PaymentStats = {
  collections: Record<CollectionPeriod, CollectionSummary>;
  collectionMethodsToday: CollectionMethods;
  collectionServicesToday: CollectionServices;
  serviceRefundSummary: ServiceRefundSummary;
  todayRevenue: number;
  todayChange: number;
  last7DaysRevenue: number;
  last7DaysChange: number;
  thisMonthRevenue: number;
  thisMonthChange: number;
  pendingPayments: number;
  pendingPaymentsCount: number;
  todayRefunds: number;
  todayRefundsCount: number;
  pendingRefunds: number;
  pendingRefundsCount: number;
  historicalRoomRefunds: { processedToday: number; pending: number };
  revenueByService: Array<{ service: string; amount: number; percentage: number }>;
  revenueByMethod: Array<{ method: string; amount: number; percentage: number }>;
  revenueTrends: {
    daily: number[];
    weekly: number[];
    monthly: number[];
  };
};

export type ReportTransaction = {
  id: number;
  date: string;
  service: string;
  method: string;
  amount: number;
  type: 'Payment' | 'Refund';
  currency: string | null;
  status: string | null;
  category?: ReportsFilter;
  customer?: string;
  customerEmail?: string | null;
  customerPhone?: string | null;
  bookingReference?: string | null;
};

type ReportsData = {
  transactions: ReportTransaction[];
  pagination: {
    page: number;
    pageSize: number;
    totalCount: number;
    totalPages: number;
  };
  summary: {
    totalRevenue: number;
    appointments: number;
    refunds: number;
  };
  analytics: ReportAnalytics;
};

export type ReportAnalytics = {
  totalCount: number;
  unresolvedCount: number;
  netReceipts: {
    currencies: Array<{ currency: string; amountMinor: string }>;
    unresolvedCount: number;
  } | null;
  collections: Array<{
    currency: string;
    amountMinor: string;
    count: number;
    methods: Array<{ method: string; amountMinor: string }>;
  }>;
};

export async function getDashboardData() {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: true, data: defaultDashboardData() };
    }

    const timezone = resolveOrganizationTimezone(organization);
    const localDate = scheduleDate(new Date(), timezone);
    const bookingDayStart = scheduleDayStart(localDate, timezone);
    const nextBookingDayStart = scheduleDayStart(nextScheduleDate(localDate), timezone);
    const today = startOfDay(new Date());
    const tomorrow = addDays(today, 1);
    const yesterday = addDays(today, -1);

    const [
      todayBookingRows,
      futureBookingRows,
      activeStaffCount,
      revenueAmount,
      yesterdayRevenueAmount,
      cancellationsRows,
    ] = await Promise.all([
      // Bookings that START today OR CHECK OUT today (for departures)
      db.select(bookingSelection())
        .from(bookingsSchema)
        .innerJoin(customersSchema, eq(bookingsSchema.customerId, customersSchema.id))
        .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
        .leftJoin(staffSchema, eq(bookingsSchema.staffId, staffSchema.id))
        .where(
          and(
            eq(bookingsSchema.organizationId, organization.id),
            inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
            or(
              and(gte(bookingsSchema.startsAt, bookingDayStart), lt(bookingsSchema.startsAt, nextBookingDayStart)),
              and(gte(bookingsSchema.endsAt, bookingDayStart), lt(bookingsSchema.endsAt, nextBookingDayStart)),
            )!,
          ),
        )
        .orderBy(bookingsSchema.startsAt),

      // Future upcoming bookings beyond today
      db.select(bookingSelection())
        .from(bookingsSchema)
        .innerJoin(customersSchema, eq(bookingsSchema.customerId, customersSchema.id))
        .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
        .leftJoin(staffSchema, eq(bookingsSchema.staffId, staffSchema.id))
        .where(
          and(
            eq(bookingsSchema.organizationId, organization.id),
            inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
            gte(bookingsSchema.startsAt, nextBookingDayStart),
            inArray(bookingsSchema.status, UPCOMING_STATUSES),
          ),
        )
        .orderBy(bookingsSchema.startsAt),

      getActiveStaffCount(organization.id),

      sumPaidAmount(
        and(
          eq(bookingsSchema.organizationId, organization.id),
          inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
          eq(bookingsSchema.status, COMPLETED_STATUS),
          gte(bookingsSchema.startsAt, today),
          lt(bookingsSchema.startsAt, tomorrow),
        ),
      ),

      sumPaidAmount(
        and(
          eq(bookingsSchema.organizationId, organization.id),
          inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
          eq(bookingsSchema.status, COMPLETED_STATUS),
          gte(bookingsSchema.startsAt, yesterday),
          lt(bookingsSchema.startsAt, today),
        ),
      ),

      db.select({
        id: cancellationsSchema.id,
        bookingType: cancellationsSchema.bookingType,
        cancellationType: cancellationsSchema.cancellationType,
        reason: cancellationsSchema.reason,
        cancelledAt: cancellationsSchema.cancelledAt,
        notes: cancellationsSchema.notes,
        booking: bookingSelection(),
      })
        .from(cancellationsSchema)
        .innerJoin(bookingsSchema, eq(cancellationsSchema.bookingId, bookingsSchema.id))
        .innerJoin(customersSchema, eq(bookingsSchema.customerId, customersSchema.id))
        .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
        .leftJoin(staffSchema, eq(bookingsSchema.staffId, staffSchema.id))
        .where(
          and(
            eq(cancellationsSchema.organizationId, organization.id),
            inArray(cancellationsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
            gte(cancellationsSchema.cancelledAt, bookingDayStart),
            lt(cancellationsSchema.cancelledAt, nextBookingDayStart),
          ),
        )
        .orderBy(desc(cancellationsSchema.cancelledAt)),
    ]);

    const todayAppointments = todayBookingRows.map(row => toDashboardBooking(row, timezone));
    const futureAppointments = futureBookingRows.map(row => toDashboardBooking(row, timezone));

    // Combine today's and future appointments, removing duplicates by booking ID
    const allAppointmentsMap = new Map<number, DashboardBooking>();
    [...todayAppointments, ...futureAppointments].forEach((booking) => {
      allAppointmentsMap.set(booking.id, booking);
    });
    const allAppointments = Array.from(allAppointmentsMap.values());

    const revenueChange = yesterdayRevenueAmount > 0
      ? ((revenueAmount - yesterdayRevenueAmount) / yesterdayRevenueAmount) * 100
      : revenueAmount > 0 ? 100 : 0;

    const outstandingBalances = todayAppointments.filter(booking => parseNumeric(booking.balanceDue) > 0);
    const storedBalanceTotals = new Map<string, bigint>();
    let storedBalancesUnknownCount = 0;
    for (const booking of outstandingBalances) {
      const currency = booking.bookingType === 'service' ? readApprovedServiceCurrency(booking.meta ?? {}) : null;
      const contradictsCurrency = [booking.meta?.checkout_issuance, booking.meta?.last_payment_event].some(
        evidence => evidence && typeof evidence === 'object' && 'currency' in evidence
          && evidence.currency != null
          && (typeof evidence.currency !== 'string' || evidence.currency.toUpperCase() !== currency),
      );
      if (!currency || !isServiceCheckoutCurrency(currency) || contradictsCurrency) {
        storedBalancesUnknownCount++;
        continue;
      }
      const balanceMinor = BigInt(Math.round(parseNumeric(booking.balanceDue) * 100));
      storedBalanceTotals.set(currency, (storedBalanceTotals.get(currency) ?? 0n) + balanceMinor);
    }
    const storedBalancesByCurrency = Array.from(storedBalanceTotals.keys()).sort().map(currency => ({
      currency,
      amountMinor: String(storedBalanceTotals.get(currency)),
    }));


    // Deduplicate cancellations - keep only the most recent cancellation per booking
    // This prevents duplicate entries when multiple cancellation attempts occurred
    const cancellationsMap = new Map<number, typeof cancellationsRows[0]>();
    cancellationsRows.forEach((row) => {
      const bookingId = row.booking?.id;
      if (bookingId) {
        // If we already have a cancellation for this booking, keep the one with the latest cancelledAt
        const existing = cancellationsMap.get(bookingId);
        if (!existing || (row.cancelledAt && existing.cancelledAt && row.cancelledAt > existing.cancelledAt)) {
          cancellationsMap.set(bookingId, row);
        }
      }
    });
    const uniqueCancellationsRows = Array.from(cancellationsMap.values());

    const cancellations: DashboardCancellation[] = uniqueCancellationsRows.map((row) => {
      const booking = row.booking ? toDashboardBooking(row.booking, timezone) : fallbackDashboardBooking();
      return {
        id: row.id,
        bookingType: row.bookingType,
        cancellationType: row.cancellationType,
        reason: row.reason,
        cancelledAt: row.cancelledAt,
        notes: row.notes,
        appointment: booking,
      };
    });

    const completed = todayAppointments.filter(booking => normalizeStatus(booking.status) === COMPLETED_STATUS);
    // Include both today's and future upcoming bookings
    const upcoming = allAppointments.filter(booking => UPCOMING_STATUSES.includes(normalizeStatus(booking.status)));

    return {
      success: true,
      data: {
        stats: {
          todayRevenue: revenueAmount,
          revenueChange,
          activeStaffCount,
          todayAppointmentsCount: todayAppointments.length,
          completedCount: completed.length,
          upcomingCount: upcoming.length,
          outstandingBalancesAmount: outstandingBalances.reduce((sum, booking) => sum + parseNumeric(booking.balanceDue), 0),
          outstandingBalancesCount: outstandingBalances.length,
          storedBalancesByCurrency,
          storedBalancesUnknownCount,
          cancellationsCount: cancellations.length,
          noShowCount: cancellations.filter(c => c.cancellationType === 'no_show').length,
          cancelledCount: cancellations.filter(c => c.cancellationType === 'cancelled').length,
        },
        completedAppointments: completed,
        upcomingAppointments: upcoming,
        outstandingBalances,
        cancellations,
        organization: {
          id: organization.id,
          name: organization.businessName ?? null,
          businessCategoryId: organization.businessCategoryId ?? null,
          businessType: organization.businessType ?? null,
          country: organization.country ?? null,
          timezone,
        },
      },
    };
  } catch (error) {
    console.error('Error fetching dashboard data:', error);
    return {
      success: false,
      error: 'Failed to fetch dashboard data',
    };
  }
}

export async function markAppointmentNoShow(bookingId: number) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return { success: false, error: 'Unauthorized' };
    }

    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    const [booking] = await db
      .select({
        id: bookingsSchema.id,
        bookingType: bookingsSchema.bookingType,
      })
      .from(bookingsSchema)
      .where(
        and(
          eq(bookingsSchema.id, bookingId),
          eq(bookingsSchema.organizationId, organization.id),
        ),
      )
      .limit(1);

    if (!booking) {
      throw new Error('Booking not found');
    }

    const now = new Date();

    await db
      .update(bookingsSchema)
      .set({
        status: 'no_show',
        updatedBy: userId,
        updatedAt: now,
      })
      .where(eq(bookingsSchema.id, bookingId));

    await db.insert(cancellationsSchema).values({
      organizationId: organization.id,
      bookingType: booking.bookingType,
      bookingId,
      cancellationType: 'no_show',
      reason: 'Customer didn\'t arrive',
      cancelledAt: now,
      createdBy: userId,
      updatedBy: userId,
      createdAt: now,
      updatedAt: now,
    });

    return { success: true };
  } catch (error) {
    console.error('Error marking booking as no-show:', error);
    return { success: false, error: 'Failed to mark as no-show' };
  }
}

export async function collectBalance(bookingId: number, amount: number, paymentMethod: string) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return { success: false, error: 'Unauthorized' };
    }

    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    const [booking] = await db
      .select({
        id: bookingsSchema.id,
        bookingType: bookingsSchema.bookingType,
        totalAmount: bookingsSchema.totalAmount,
        paidAmount: bookingsSchema.paidAmount,
      })
      .from(bookingsSchema)
      .where(
        and(
          eq(bookingsSchema.id, bookingId),
          eq(bookingsSchema.organizationId, organization.id),
        ),
      )
      .limit(1);

    if (!booking) {
      throw new Error('Booking not found');
    }

    if (booking.bookingType === 'service') {
      return recordDashboardPayment('check-in', bookingId, amount, paymentMethod, null, 'collect_balance');
    }

    const currentPaid = parseNumeric(booking.paidAmount);
    const newPaidAmount = currentPaid + amount;
    const totalAmount = parseNumeric(booking.totalAmount);
    const newBalance = Math.max(0, totalAmount - newPaidAmount);
    const now = new Date();

    await db
      .update(bookingsSchema)
      .set({
        paidAmount: newPaidAmount.toFixed(2),
        balanceDue: newBalance.toFixed(2),
        updatedBy: userId,
        updatedAt: now,
      })
      .where(eq(bookingsSchema.id, bookingId));

    await db.insert(paymentsSchema).values({
      organizationId: organization.id,
      bookingType: booking.bookingType,
      bookingId,
      amount: amount.toFixed(2),
      paymentMethod,
      paymentDate: now,
      createdBy: userId,
      updatedBy: userId,
      createdAt: now,
      updatedAt: now,
    });

    return { success: true };
  } catch (error) {
    console.error('Error collecting balance:', error);
    return { success: false, error: 'Failed to collect balance' };
  }
}

type CheckInPayload = {
  adults: number;
  children: number;
  guestNotes?: string;
  idVerified?: boolean;
  // Primary guest customer data
  primaryGuestName?: string; // Updated name if edited during check-in
  primaryGuestDob?: string; // YYYY-MM-DD format
  primaryGuestAddress?: string;
  primaryGuestIdType?: string;
  primaryGuestIdNumber?: string;
  primaryGuestIdNotes?: string;
  // Additional guests (booking-specific)
  additionalGuests?: Array<{
    name: string;
    isAdult: boolean;
    dateOfBirth?: string; // YYYY-MM-DD format
    idType?: string;
    idNumber?: string;
  }>;
};

export async function checkInBooking(bookingId: number, payload: CheckInPayload) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return { success: false, error: 'Unauthorized' };
    }

    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    const [booking] = await db
      .select({
        id: bookingsSchema.id,
        customerId: bookingsSchema.customerId,
        meta: bookingsSchema.meta,
      })
      .from(bookingsSchema)
      .where(
        and(
          eq(bookingsSchema.id, bookingId),
          eq(bookingsSchema.organizationId, organization.id),
          inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
        ),
      )
      .limit(1);

    if (!booking) {
      throw new Error('Booking not found');
    }

    const now = new Date();
    const safeAdults = Number.isFinite(payload.adults) ? Math.max(0, Math.trunc(payload.adults)) : 0;
    const safeChildren = Number.isFinite(payload.children) ? Math.max(0, Math.trunc(payload.children)) : 0;
    const cleanedNotes = payload.guestNotes?.trim() || null;
    const meta = (booking.meta ?? {}) as Record<string, unknown>;

    // Build checkIn meta with additional guests
    const checkInData: Record<string, unknown> = {
      adults: safeAdults,
      children: safeChildren,
      guestNotes: cleanedNotes,
      idVerified: payload.idVerified ?? null,
      timestamp: now.toISOString(),
      // Store primary guest name in booking meta to preserve per-booking name
      // This prevents name overwrites when the same customer has multiple bookings
      ...(payload.primaryGuestName?.trim() && { primaryGuestName: payload.primaryGuestName.trim() }),
    };

    // Add additional guests if provided
    if (payload.additionalGuests && payload.additionalGuests.length > 0) {
      checkInData.additionalGuests = payload.additionalGuests.map(guest => ({
        name: guest.name.trim(),
        isAdult: guest.isAdult,
        ...(guest.dateOfBirth && { dateOfBirth: guest.dateOfBirth }),
        ...(guest.idType && { idType: guest.idType }),
        ...(guest.idNumber && { idNumber: guest.idNumber }),
      }));
    }

    const nextMeta = {
      ...meta,
      checkIn: checkInData,
    };

    // Update customer record with name, DOB, and meta if provided
    if (payload.primaryGuestName || payload.primaryGuestDob || payload.primaryGuestAddress || payload.primaryGuestIdType || payload.primaryGuestIdNumber || payload.primaryGuestIdNotes) {
      const [customer] = await db
        .select({
          id: customersSchema.id,
          name: customersSchema.name,
          meta: customersSchema.meta,
          dob: customersSchema.dob,
        })
        .from(customersSchema)
        .where(
          and(
            eq(customersSchema.id, booking.customerId),
            eq(customersSchema.organizationId, organization.id),
          ),
        )
        .limit(1);

      if (customer) {
        const existingMeta = (customer.meta ?? {}) as {
          address?: string;
          idType?: 'passport' | 'national_id' | 'driver_license' | 'voter_id' | 'other';
          idNumber?: string;
          idNotes?: string;
        };

        const updatedMeta: typeof existingMeta = {
          ...existingMeta,
          ...(payload.primaryGuestAddress && { address: payload.primaryGuestAddress.trim() }),
          ...(payload.primaryGuestIdType && {
            idType: payload.primaryGuestIdType as 'passport' | 'national_id' | 'driver_license' | 'voter_id' | 'other',
          }),
          ...(payload.primaryGuestIdNumber && { idNumber: payload.primaryGuestIdNumber.trim() }),
          ...(payload.primaryGuestIdNotes && { idNotes: payload.primaryGuestIdNotes.trim() }),
        };

        // Use string date (YYYY-MM-DD) format for PostgreSQL DATE column
        let dobValue: string | null = null;
        if (payload.primaryGuestDob) {
          // Validate date format (YYYY-MM-DD)
          const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
          if (dateRegex.test(payload.primaryGuestDob)) {
            dobValue = payload.primaryGuestDob;
          }
        } else if (customer.dob) {
          // Keep existing dob if no new value provided
          // customer.dob can be string or Date depending on Drizzle's mode
          const existingDob = customer.dob as string | Date | null;
          if (existingDob) {
            const converted = typeof existingDob === 'string' ? existingDob : existingDob.toISOString().split('T')[0];
            dobValue = converted || null;
          }
        }

        // Only update customer name if:
        // 1. A new name is provided AND
        // 2. The current customer name is empty/null/whitespace OR
        // 3. The current customer name is a placeholder like "Unknown" or "Guest"
        // This prevents overwriting existing customer names when checking in multiple bookings
        const updatedName = payload.primaryGuestName?.trim();
        const currentName = customer.name?.trim() || '';
        const isPlaceholderName = currentName.length === 0
          || currentName.toLowerCase() === 'unknown'
          || currentName.toLowerCase() === 'guest';
        const shouldUpdateName = updatedName && isPlaceholderName;

        await db
          .update(customersSchema)
          .set({
            ...(shouldUpdateName && { name: updatedName }),
            ...(dobValue !== null && { dob: dobValue }),
            meta: updatedMeta,
            updatedAt: now,
          })
          .where(eq(customersSchema.id, booking.customerId));
      }
    }

    // Update booking
    await db
      .update(bookingsSchema)
      .set({
        status: 'checked_in',
        meta: nextMeta,
        updatedBy: userId,
        updatedAt: now,
      })
      .where(
        and(
          eq(bookingsSchema.id, bookingId),
          eq(bookingsSchema.organizationId, organization.id),
        ),
      );

    return { success: true, data: { checkInAt: now } };
  } catch (error) {
    console.error('Error checking in booking:', error);
    return { success: false, error: 'Failed to check in booking' };
  }
}

export async function undoCheckInBooking(bookingId: number) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return { success: false, error: 'Unauthorized' };
    }

    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    const [booking] = await db
      .select({
        id: bookingsSchema.id,
        status: bookingsSchema.status,
        meta: bookingsSchema.meta,
      })
      .from(bookingsSchema)
      .where(
        and(
          eq(bookingsSchema.id, bookingId),
          eq(bookingsSchema.organizationId, organization.id),
          inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
        ),
      )
      .limit(1);

    if (!booking) {
      return { success: false, error: 'Booking not found' };
    }

    // Only allow undo if booking is currently checked in
    if (booking.status !== 'checked_in') {
      return { success: false, error: 'Booking is not checked in' };
    }

    const now = new Date();
    const meta = (booking.meta ?? {}) as Record<string, unknown>;

    // Build check_in_log entry
    const checkInLog = (meta.check_in_log as Array<Record<string, unknown>>) || [];
    const undoEntry: Record<string, unknown> = {
      action: 'undo_check_in',
      reversed_at: now.toISOString(),
      clerk_user_id: userId,
    };

    // Mark check_in as reversed (preserve original data for audit)
    const checkInData = meta.checkIn as Record<string, unknown> | undefined;
    const updatedCheckIn = checkInData
      ? {
          ...checkInData,
          reversed: true,
          reversed_at: now.toISOString(),
        }
      : undefined;

    const nextMeta = {
      ...meta,
      ...(updatedCheckIn && { checkIn: updatedCheckIn }),
      check_in_log: [...checkInLog, undoEntry],
    };

    // Update booking status back to upcoming
    await db
      .update(bookingsSchema)
      .set({
        status: 'upcoming',
        meta: nextMeta,
        updatedBy: userId,
        updatedAt: now,
      })
      .where(
        and(
          eq(bookingsSchema.id, bookingId),
          eq(bookingsSchema.organizationId, organization.id),
        ),
      );

    return { success: true, data: { reversedAt: now } };
  } catch (error) {
    console.error('Error undoing check-in:', error);
    return { success: false, error: 'Failed to undo check-in' };
  }
}

export async function recordCheckInPayment(bookingId: number, amount: number, paymentMethod?: string, notes?: string | null, source: string = 'check_in_payment', expectedRevision?: string) {
  return recordDashboardPayment('check-in', bookingId, amount, paymentMethod, notes, source, expectedRevision);
}

function checkoutBlocksManualPayment(meta: Record<string, unknown> | null, paidAmount: string) {
  if (!meta || (!Object.hasOwn(meta, 'checkout_issuance_started') && meta.payment_reference == null)) return false;
  const last = meta.last_payment_event;
  const reference = meta.payment_reference;
  return !(Number(paidAmount) > 0 && last && typeof last === 'object' && reference && typeof reference === 'object'
    && 'status' in last && last.status === 'succeeded' && 'intent_id' in last && typeof last.intent_id === 'string'
    && 'checkout_session_id' in last && 'checkout_session_id' in reference
    && typeof reference.checkout_session_id === 'string' && last.checkout_session_id === reference.checkout_session_id
    && 'stripe_account' in last && 'stripe_account' in reference && last.stripe_account === reference.stripe_account);
}

function linkedServiceSettlementCurrency(meta: Record<string, unknown>, paidAmount: string) {
  const settled = meta.last_payment_event;
  const reference = meta.payment_reference;
  if (settled && typeof settled === 'object' && reference && typeof reference === 'object'
    && 'intent_id' in settled && typeof settled.intent_id === 'string' && settled.intent_id.trim()
    && 'checkout_session_id' in reference && typeof reference.checkout_session_id === 'string' && reference.checkout_session_id.trim()
    && 'stripe_account' in reference && typeof reference.stripe_account === 'string' && reference.stripe_account.trim()
    && !checkoutBlocksManualPayment(meta, paidAmount)) {
    return 'currency' in settled && typeof settled.currency === 'string' ? settled.currency : null;
  }
  return undefined;
}

async function serviceManualPaymentCurrency(
  executor: Pick<SchedulingTx, 'selectDistinct'>,
  booking: { id: number; paidAmount: string; meta: Record<string, unknown> | null; itemConfig: Record<string, unknown> | null },
  organization: { id: number; country: string | null },
) {
  const meta = booking.meta ?? {};
  const credited = await executor.selectDistinct({ currency: sql<string | null>`upper(${paymentsSchema.currency})` })
    .from(paymentsSchema)
    .where(and(
      eq(paymentsSchema.organizationId, organization.id),
      eq(paymentsSchema.bookingId, booking.id),
      eq(paymentsSchema.bookingType, 'service'),
      grossCollectionCandidate(),
    ))
    .limit(2);

  const currencies = credited.map(row => row.currency);
  const settlementCurrency = linkedServiceSettlementCurrency(meta, booking.paidAmount);
  if (settlementCurrency !== undefined) currencies.push(settlementCurrency);
  const currency = resolveServicePaymentCurrency(meta, currencies, booking.paidAmount, booking.itemConfig, organization.country);
  return currency && isServiceCheckoutCurrency(currency) ? currency : null;
}

async function recordDashboardPayment(
  kind: 'check-in' | 'checkout',
  bookingId: number,
  amount: number,
  paymentMethod: string | undefined,
  notes: string | null | undefined,
  source: string,
  expectedRevision?: string,
) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return { success: false, error: 'Unauthorized' };
    }

    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    const readBooking = (executor: Pick<SchedulingTx, 'select'>) => executor
      .select({
        id: bookingsSchema.id,
        bookingType: bookingsSchema.bookingType,
        totalAmount: bookingsSchema.totalAmount,
        paidAmount: bookingsSchema.paidAmount,
        balanceDue: bookingsSchema.balanceDue,
        status: bookingsSchema.status,
        updatedAt: bookingsSchema.updatedAt,
        meta: bookingsSchema.meta,
        itemConfig: catalogItemsSchema.config,
      })
      .from(bookingsSchema)
      .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
      .where(
        and(
          eq(bookingsSchema.id, bookingId),
          eq(bookingsSchema.organizationId, organization.id),
          inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
        ),
      )
      .limit(1);

    const applyPayment = async (
      executor: Pick<SchedulingTx, 'select' | 'selectDistinct' | 'update' | 'insert'>,
      booking: Awaited<ReturnType<typeof readBooking>>[number] | undefined,
    ) => {
      if (!booking) {
        return { success: false, error: 'Booking not found' };
      }

      if (booking.bookingType === 'service'
        && (source === 'booking_edit_payment' || expectedRevision !== undefined)
        && expectedRevision !== toProviderRevision(booking.updatedAt)) {
        return { success: false, stale: true, error: 'Booking has changed. Reload and review it before recording payment.' };
      }

      const normalizedStatus = booking.status.toLowerCase();
      const canRecord = normalizedStatus === 'checked_in'
        || (kind === 'check-in' && (normalizedStatus === 'upcoming' || normalizedStatus === 'pending'));
      if (!canRecord) {
        return { success: false, error: kind === 'check-in'
          ? 'Payment can only be recorded for upcoming or checked-in bookings'
          : 'Payment can only be recorded for checked-in bookings' };
      }

      if (booking.bookingType === 'service' && checkoutBlocksManualPayment(booking.meta, booking.paidAmount)) {
        return { success: false, error: 'Resolve the online checkout before recording a manual payment.' };
      }

      // Validate amount
      const paymentAmount = Number.isFinite(amount) ? Math.max(0, Number(amount)) : 0;
      if (paymentAmount <= 0) {
        return { success: false, error: 'Payment amount must be greater than zero' };
      }

      const now = new Date();
      const currentPaid = parseNumeric(booking.paidAmount);
      const totalAmount = parseNumeric(booking.totalAmount);
      const currentBalance = parseNumeric(booking.balanceDue);

      // Validate payment doesn't exceed balance
      if (paymentAmount > currentBalance) {
        return { success: false, error: `Payment amount cannot exceed balance due of ${currentBalance.toFixed(2)}` };
      }

      const currency = booking.bookingType === 'service' ? await serviceManualPaymentCurrency(executor, booking, organization) : 'USD';
      if (!currency) {
        return { success: false, error: 'Payment currency could not be verified. Review the booking payment history before recording a payment.' };
      }

      const newPaidAmount = currentPaid + paymentAmount;
      const newBalanceDue = Math.max(0, totalAmount - newPaidAmount);

      // Update booking
      await executor
        .update(bookingsSchema)
        .set({
          paidAmount: newPaidAmount.toFixed(2),
          balanceDue: newBalanceDue.toFixed(2),
          updatedBy: userId,
          updatedAt: booking.bookingType === 'service' && booking.updatedAt
            ? new Date(Math.max(now.getTime(), booking.updatedAt.getTime() + 1))
            : now,
        })
        .where(
          and(
            eq(bookingsSchema.id, bookingId),
            eq(bookingsSchema.organizationId, organization.id),
          ),
        );

      // Create payment record
      await executor.insert(paymentsSchema).values({
        organizationId: organization.id,
        bookingType: booking.bookingType,
        bookingId,
        amount: paymentAmount.toFixed(2),
        amountMinor: Math.round(paymentAmount * 100),
        currency,
        paymentMethod: paymentMethod || 'offline',
        paymentDate: now,
        reference: `${kind === 'check-in' ? 'CHECKIN' : 'CHECKOUT'}-${bookingId}-${Date.now()}`,
        status: 'succeeded',
        raw: { source },
        notes: notes?.trim() || (source === 'booking_edit_payment' ? 'Payment recorded from Edit Booking' : `Payment collected during ${kind}`),
        createdBy: userId,
        updatedBy: userId,
        createdAt: now,
        updatedAt: now,
      });

      return {
        success: true,
        data: {
          paidAmount: newPaidAmount,
          balanceDue: newBalanceDue,
        },
      };
    };

    const [booking] = await readBooking(db);
    if (booking?.bookingType !== 'service') {
      return await applyPayment(db, booking);
    }

    return await db.transaction(async (tx) => {
      await lockBookingRowForUpdate(tx, bookingId, organization.id);
      const [locked] = await readBooking(tx);
      return applyPayment(tx, locked?.bookingType === 'service' ? locked : undefined);
    });
  } catch (error) {
    console.error(`Error recording ${kind} payment:`, error);
    return { success: false, error: 'Failed to record payment' };
  }
}

type CheckOutPayload = {
  balanceCollected?: number;
  damageFees?: number;
  damageDescription?: string;
  finalNotes?: string;
  paymentMethod?: string;
  charges?: Array<{
    type: 'charge' | 'discount';
    description: string;
    amount: number;
    reason?: string;
  }>;
};

export async function addCheckOutCharge(bookingId: number, charge: {
  type: 'charge' | 'discount';
  description: string;
  amount: number;
  reason?: string;
}) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return { success: false, error: 'Unauthorized' };
    }

    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    const [booking] = await db
      .select({
        id: bookingsSchema.id,
        totalAmount: bookingsSchema.totalAmount,
        paidAmount: bookingsSchema.paidAmount,
        balanceDue: bookingsSchema.balanceDue,
        meta: bookingsSchema.meta,
        status: bookingsSchema.status,
      })
      .from(bookingsSchema)
      .where(
        and(
          eq(bookingsSchema.id, bookingId),
          eq(bookingsSchema.organizationId, organization.id),
          inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
        ),
      )
      .limit(1);

    if (!booking) {
      return { success: false, error: 'Booking not found' };
    }

    // Only allow charges for checked_in bookings
    const normalizedStatus = booking.status.toLowerCase();
    if (normalizedStatus !== 'checked_in') {
      return { success: false, error: 'Charges can only be added to checked-in bookings' };
    }

    const chargeAmount = Number.isFinite(charge.amount) ? Math.max(0, Number(charge.amount)) : 0;
    if (chargeAmount <= 0) {
      return { success: false, error: 'Charge amount must be greater than zero' };
    }

    const now = new Date();
    const currentTotal = parseNumeric(booking.totalAmount);
    const currentPaid = parseNumeric(booking.paidAmount);

    // Calculate new total (add charge, subtract discount)
    const adjustment = charge.type === 'charge' ? chargeAmount : -chargeAmount;
    const newTotal = Math.max(0, currentTotal + adjustment);
    const newBalance = Math.max(0, newTotal - currentPaid);

    // Store charge in meta.checkout_adjustments
    const meta = (booking.meta ?? {}) as Record<string, unknown>;
    const adjustments = Array.isArray(meta.checkout_adjustments) ? meta.checkout_adjustments as Array<Record<string, unknown>> : [];

    const newAdjustment = {
      id: Date.now().toString(),
      type: charge.type,
      description: charge.description.trim(),
      amount: chargeAmount,
      ...(charge.reason && { reason: charge.reason.trim() }),
      addedAt: now.toISOString(),
    };

    const nextMeta = {
      ...meta,
      checkout_adjustments: [...adjustments, newAdjustment],
    };

    await db
      .update(bookingsSchema)
      .set({
        totalAmount: newTotal.toFixed(2),
        balanceDue: newBalance.toFixed(2),
        meta: nextMeta,
        updatedBy: userId,
        updatedAt: now,
      })
      .where(
        and(
          eq(bookingsSchema.id, bookingId),
          eq(bookingsSchema.organizationId, organization.id),
        ),
      );

    return {
      success: true,
      data: {
        totalAmount: newTotal,
        balanceDue: newBalance,
        adjustment: newAdjustment,
      },
    };
  } catch (error) {
    console.error('Error adding checkout charge:', error);
    return { success: false, error: 'Failed to add charge' };
  }
}

export async function removeCheckOutCharge(bookingId: number, adjustmentId: string) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return { success: false, error: 'Unauthorized' };
    }

    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    const [booking] = await db
      .select({
        id: bookingsSchema.id,
        totalAmount: bookingsSchema.totalAmount,
        paidAmount: bookingsSchema.paidAmount,
        balanceDue: bookingsSchema.balanceDue,
        meta: bookingsSchema.meta,
        status: bookingsSchema.status,
      })
      .from(bookingsSchema)
      .where(
        and(
          eq(bookingsSchema.id, bookingId),
          eq(bookingsSchema.organizationId, organization.id),
          inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
        ),
      )
      .limit(1);

    if (!booking) {
      return { success: false, error: 'Booking not found' };
    }

    const normalizedStatus = booking.status.toLowerCase();
    if (normalizedStatus !== 'checked_in') {
      return { success: false, error: 'Charges can only be removed from checked-in bookings' };
    }

    const meta = (booking.meta ?? {}) as Record<string, unknown>;
    const adjustments = Array.isArray(meta.checkout_adjustments) ? meta.checkout_adjustments as Array<Record<string, unknown>> : [];

    const adjustmentToRemove = adjustments.find((adj: any) => adj.id === adjustmentId);
    if (!adjustmentToRemove) {
      return { success: false, error: 'Adjustment not found' };
    }

    // Remove the adjustment and recalculate totals
    const filteredAdjustments = adjustments.filter((adj: any) => adj.id !== adjustmentId);

    // Recalculate total from base amount + remaining adjustments
    const currentPaid = parseNumeric(booking.paidAmount);

    // Get base total (original total before any adjustments)
    const baseTotal = parseNumeric(booking.totalAmount);
    const adjustmentAmount = Number.isFinite(adjustmentToRemove.amount) ? Number(adjustmentToRemove.amount) : 0;
    const adjustmentValue = adjustmentToRemove.type === 'charge' ? -adjustmentAmount : adjustmentAmount;
    const newBaseTotal = baseTotal - adjustmentValue;

    // Recalculate with remaining adjustments
    let newTotal = newBaseTotal;
    for (const adj of filteredAdjustments) {
      const adjAmount = Number.isFinite(adj.amount) ? Number(adj.amount) : 0;
      if (adj.type === 'charge') {
        newTotal += adjAmount;
      } else {
        newTotal -= adjAmount;
      }
    }
    newTotal = Math.max(0, newTotal);
    const newBalance = Math.max(0, newTotal - currentPaid);

    const now = new Date();
    const nextMeta = {
      ...meta,
      checkout_adjustments: filteredAdjustments,
    };

    await db
      .update(bookingsSchema)
      .set({
        totalAmount: newTotal.toFixed(2),
        balanceDue: newBalance.toFixed(2),
        meta: nextMeta,
        updatedBy: userId,
        updatedAt: now,
      })
      .where(
        and(
          eq(bookingsSchema.id, bookingId),
          eq(bookingsSchema.organizationId, organization.id),
        ),
      );

    return {
      success: true,
      data: {
        totalAmount: newTotal,
        balanceDue: newBalance,
      },
    };
  } catch (error) {
    console.error('Error removing checkout charge:', error);
    return { success: false, error: 'Failed to remove charge' };
  }
}

export async function recordCheckOutPayment(bookingId: number, amount: number, paymentMethod: string, notes?: string | null, source: string = 'checkout_payment', expectedRevision?: string) {
  return recordDashboardPayment('checkout', bookingId, amount, paymentMethod, notes, source, expectedRevision);
}

export async function checkOutBooking(bookingId: number, payload: CheckOutPayload) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return { success: false, error: 'Unauthorized' };
    }

    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    return await db.transaction(async (tx) => {
      await lockBookingRowForUpdate(tx, bookingId, organization.id);
      const [booking] = await tx
        .select({
          id: bookingsSchema.id,
          bookingType: bookingsSchema.bookingType,
          totalAmount: bookingsSchema.totalAmount,
          paidAmount: bookingsSchema.paidAmount,
          balanceDue: bookingsSchema.balanceDue,
          meta: bookingsSchema.meta,
          endsAt: bookingsSchema.endsAt,
          status: bookingsSchema.status,
          updatedAt: bookingsSchema.updatedAt,
          itemConfig: catalogItemsSchema.config,
        })
        .from(bookingsSchema)
        .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
        .where(
          and(
            eq(bookingsSchema.id, bookingId),
            eq(bookingsSchema.organizationId, organization.id),
            inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
          ),
        )
        .limit(1);

      if (!booking) {
        throw new Error('Booking not found');
      }

      if (booking.bookingType === 'service' && (booking.status !== 'checked_in'
        || checkoutBlocksManualPayment(booking.meta, booking.paidAmount))) {
        return { success: false, error: 'This appointment is not ready for manual checkout.' };
      }
      const now = new Date();
      const originalTotal = parseNumeric(booking.totalAmount);
      const originalPaid = parseNumeric(booking.paidAmount);
      const originalBalance = parseNumeric(booking.balanceDue);

      const damageFees = Number.isFinite(payload.damageFees) ? Math.max(0, Number(payload.damageFees)) : 0;
      const balanceCollected = Number.isFinite(payload.balanceCollected)
        ? Math.max(0, Number(payload.balanceCollected))
        : 0;

      const damageDescription = payload.damageDescription?.trim() || null;
      const finalNotes = payload.finalNotes?.trim() || null;

      const adjustedTotal = originalTotal + damageFees;
      if (booking.bookingType === 'service' && balanceCollected > originalBalance + damageFees) {
        return { success: false, error: 'Payment amount exceeds the service balance.' };
      }
      let adjustedPaid = originalPaid;
      let adjustedBalance = Math.max(0, originalBalance + damageFees);

      if (balanceCollected > 0) {
        adjustedPaid += balanceCollected;
        adjustedBalance = Math.max(0, adjustedTotal - adjustedPaid);
      } else {
        adjustedBalance = Math.max(0, adjustedBalance);
      }

      let currency: string | undefined;
      if (booking.bookingType === 'service' && balanceCollected > 0) {
        const resolved = await serviceManualPaymentCurrency(tx, booking, organization);
        if (!resolved) {
          return { success: false, error: 'Payment currency could not be verified. Review the booking payment history before recording a payment.' };
        }
        currency = resolved;
      }
      const meta = (booking.meta ?? {}) as Record<string, unknown>;
      // Preserve checkout_adjustments if they exist (charges/discounts added during checkout)
      const checkoutAdjustments = Array.isArray(meta.checkout_adjustments) ? meta.checkout_adjustments : [];
      const nextMeta = {
        ...meta,
        checkout_adjustments: checkoutAdjustments, // Preserve adjustments
        checkOut: {
          balanceCollected,
          damageFees,
          damageDescription,
          finalNotes,
          timestamp: now.toISOString(),
          // Include summary of adjustments for audit
          adjustmentsCount: checkoutAdjustments.length,
          adjustmentsTotal: checkoutAdjustments.reduce((sum: number, adj: any) => {
            const adjAmount = Number.isFinite(adj.amount) ? Number(adj.amount) : 0;
            return sum + (adj.type === 'charge' ? adjAmount : -adjAmount);
          }, 0),
        },
      };

      // Derive a concrete checkout date so dashboards can reliably show when the guest departed.
      // For room bookings, we treat the checkout date as "now" by default, even if the original
      // reservation had a different planned end date or none at all.
      const checkoutEndsAt
        = booking.bookingType === 'room'
          ? now
          : (booking.endsAt as Date | null | undefined) ?? now;

      await tx
        .update(bookingsSchema)
        .set({
          status: 'completed',
          totalAmount: adjustedTotal.toFixed(2),
          paidAmount: adjustedPaid.toFixed(2),
          balanceDue: adjustedBalance.toFixed(2),
          meta: nextMeta,
          updatedBy: userId,
          updatedAt: booking.bookingType === 'service' ? new Date(Math.max(now.getTime(), booking.updatedAt.getTime() + 1)) : now,
          endsAt: checkoutEndsAt,
        })
        .where(
          and(
            eq(bookingsSchema.id, bookingId),
            eq(bookingsSchema.organizationId, organization.id),
          ),
        );

      if (balanceCollected > 0) {
        await tx.insert(paymentsSchema).values({
          organizationId: organization.id,
          bookingType: booking.bookingType,
          bookingId,
          amount: balanceCollected.toFixed(2),
          amountMinor: Math.round(balanceCollected * 100),
          ...(currency ? { currency } : {}),
          paymentMethod: payload.paymentMethod ?? 'cash',
          paymentDate: now,
          notes: 'Balance collected at checkout',
          createdBy: userId,
          updatedBy: userId,
          createdAt: now,
          updatedAt: now,
        });
      }

      return {
        success: true,
        data: {
          checkOutAt: now,
          paidAmount: adjustedPaid,
          balanceDue: adjustedBalance,
        },
      };
    });
  } catch (error) {
    console.error('Error checking out booking:', error);
    return { success: false, error: 'Failed to check out booking' };
  }
}

type RevertNoShowResult =
  | { success: true }
  | { success: false; error: string; stale?: true };

export async function revertNoShow(bookingId: number, expectedRevision?: string): Promise<RevertNoShowResult> {
  try {
    const { userId } = await auth();
    if (!userId) {
      return { success: false, error: 'Unauthorized' };
    }

    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    const bookingScope = and(
      eq(bookingsSchema.id, bookingId),
      eq(bookingsSchema.organizationId, organization.id),
    );
    const historyScope = and(
      eq(cancellationsSchema.bookingId, bookingId),
      eq(cancellationsSchema.organizationId, organization.id),
      eq(cancellationsSchema.cancellationType, 'no_show'),
    );

    return await db.transaction<RevertNoShowResult>(async (tx) => {
      await lockBookingRowForUpdate(tx, bookingId, organization.id);
      const [booking] = await tx.select({
        bookingType: bookingsSchema.bookingType,
        status: bookingsSchema.status,
        updatedAt: bookingsSchema.updatedAt,
      }).from(bookingsSchema).where(bookingScope);
      if (!booking) {
        return { success: false, error: 'Booking not found' };
      }

      const isService = booking.bookingType === 'service';
      const serviceHistoryScope = and(historyScope, eq(cancellationsSchema.bookingType, 'service'));
      if (isService) {
        if (expectedRevision !== toProviderRevision(booking.updatedAt) || booking.status !== 'no_show') {
          return { success: false, stale: true, error: 'Booking has changed. Review the latest entry before reverting.' };
        }

        const [history] = await tx.select({ id: cancellationsSchema.id })
          .from(cancellationsSchema).where(serviceHistoryScope).for('update');
        if (!history) {
          return { success: false, error: 'No-show history not found' };
        }
      }

      await tx.update(bookingsSchema).set({
        status: 'pending',
        updatedBy: userId,
        updatedAt: isService ? new Date(Math.max(Date.now(), booking.updatedAt.getTime() + 1)) : new Date(),
      }).where(bookingScope);

      const deleted = await tx.delete(cancellationsSchema)
        .where(isService ? serviceHistoryScope : historyScope)
        .returning({ id: cancellationsSchema.id });
      if (isService && deleted.length === 0) {
        throw new Error('No-show history was not removed');
      }

      return { success: true };
    });
  } catch (error) {
    console.error('Error reverting no-show:', error);
    return { success: false, error: 'Failed to revert no-show' };
  }
}

const collectionPeriods = { today: 1, last7days: 7, last30days: 30 } as const;

function grossCollectionCandidate(
  payment: Record<'status' | 'amount' | 'raw' | 'paymentMethod', SQLWrapper> = paymentsSchema,
) {
  return and(
    eq(payment.status, 'succeeded'),
    gt(payment.amount, '0'),
    sql`coalesce(${payment.raw}->>'reconciliation_required', 'false') <> 'true'`,
    sql`coalesce(${payment.raw}->>'service_refund_unattributed', 'false') <> 'true'`,
    sql`coalesce(${payment.raw}->>'source', '') <> 'payment_reversal'`,
    sql`coalesce(${payment.paymentMethod}, '') <> 'reversal'`,
  );
}

function settledCollectionAmountMinor(
  payment: Record<'amount' | 'amountMinor' | 'paymentMethod' | 'stripePaymentIntentId' | 'stripeChargeId', SQLWrapper> = paymentsSchema,
) {
  const decimalMinor = sql`(${payment.amount} * 100)`;
  return sql`case when
    ${decimalMinor} = trunc(${decimalMinor})
    and (coalesce(${payment.amountMinor}, 0) = 0 or ${payment.amountMinor} = ${decimalMinor})
    and (
      lower(coalesce(${payment.paymentMethod}, '')) not in ('stripe', 'dialogcart', 'dialog', 'online')
      or nullif(${payment.stripePaymentIntentId}, '') is not null
      or nullif(${payment.stripeChargeId}, '') is not null
    )
    then trunc(${decimalMinor}) end`;
}

async function getCollectionSummary(
  organizationId: number, timezone: string, now: Date, period: CollectionPeriod,
): Promise<{ summary: CollectionSummary; byMethod: CollectionMethods; byService: CollectionServices }> {
  const today = scheduleDate(now, timezone);
  const days = collectionPeriods[period];
  const start = scheduleDayStart(nextScheduleDate(today, 1 - days), timezone);
  const end = scheduleDayStart(nextScheduleDate(today), timezone);
  const previousStart = scheduleDayStart(nextScheduleDate(today, 1 - 2 * days), timezone);
  const settledMinor = settledCollectionAmountMinor();
  const current = gte(paymentsSchema.paymentDate, start);
  const prior = lt(paymentsSchema.paymentDate, start);
  const currency = sql<string | null>`upper(${paymentsSchema.currency})`;
  const storedMethod = sql`lower(trim(coalesce(${paymentsSchema.paymentMethod}, '')))`;
  const method = period === 'today' ? sql<string | null>`case
    when ${storedMethod} = 'cash' then 'Cash'
    when ${storedMethod} in ('stripe', 'dialogcart', 'dialog', 'online') then 'Online'
    when ${storedMethod} in ('transfer', 'bank_transfer', 'pos', 'card', 'transfer/pos') then 'Transfer / POS'
    else 'Unknown method' end` : sql<string | null>`null::text`;
  const serviceId = period === 'today' ? sql<number>`coalesce(${catalogItemsSchema.id}, 0)` : sql<number>`0::integer`;
  const serviceName = period === 'today'
    ? sql<string>`coalesce(${catalogItemsSchema.name}, 'Unknown service')`
    : sql<string>`null::text`;
  const rows = await db.select({
    currency,
    method,
    serviceId,
    serviceName,
    currentCount: sql<string>`count(*) filter (where ${current})`,
    knownCount: sql<string>`count(${settledMinor}) filter (where ${current})`,
    currentMinor: sql<string>`coalesce(sum(${settledMinor}) filter (where ${current}), 0)`,
    priorMinor: sql<string>`coalesce(sum(${settledMinor}) filter (where ${prior}), 0)`,
  })
    .from(paymentsSchema)
    .innerJoin(bookingsSchema, reportPaymentBookingScope)
    .leftJoin(catalogItemsSchema, and(
      eq(catalogItemsSchema.id, bookingsSchema.catalogItemId),
      eq(catalogItemsSchema.organizationId, bookingsSchema.organizationId),
    ))
    .where(and(
      recentPaymentScope(organizationId),
      grossCollectionCandidate(),
      gte(paymentsSchema.paymentDate, previousStart),
      lt(paymentsSchema.paymentDate, end),
    ))
    .groupBy(currency, method, serviceId, serviceName)
    .orderBy(currency, method, serviceId);

  const summary: CollectionSummary = { currencies: [], unresolvedCount: 0 };
  const currencies = new Map<string, CollectionSummary['currencies'][number]>();
  const methods = new Map<string, Map<string, bigint>>();
  const services = new Map<string, Map<number, { name: string; amount: bigint }>>();
  for (const row of rows) {
    const currentCount = Number(row.currentCount);
    if (!row.currency || !isServiceCheckoutCurrency(row.currency)) {
      summary.unresolvedCount += currentCount;
      continue;
    }
    const knownCount = Number(row.knownCount);
    summary.unresolvedCount += currentCount - knownCount;
    if (knownCount > 0 || BigInt(row.priorMinor) > 0n) {
      const bucket = currencies.get(row.currency) ?? { currency: row.currency, amountMinor: '0', previousMinor: '0', count: 0 };
      bucket.amountMinor = String(BigInt(bucket.amountMinor) + BigInt(row.currentMinor));
      bucket.previousMinor = String(BigInt(bucket.previousMinor) + BigInt(row.priorMinor));
      bucket.count += knownCount;
      currencies.set(row.currency, bucket);
    }
    if (period === 'today' && row.method && knownCount > 0) {
      const amountMinor = BigInt(row.currentMinor);
      const currencyMethods = methods.get(row.currency) ?? new Map<string, bigint>();
      currencyMethods.set(row.method, (currencyMethods.get(row.method) ?? 0n) + amountMinor);
      methods.set(row.currency, currencyMethods);

      const currencyServices = services.get(row.currency) ?? new Map<number, { name: string; amount: bigint }>();
      const service = currencyServices.get(row.serviceId) ?? { name: row.serviceName, amount: 0n };
      service.amount += amountMinor;
      currencyServices.set(row.serviceId, service);
      services.set(row.currency, currencyServices);
    }
  }
  summary.currencies = Array.from(currencies.values());
  return {
    summary,
    byMethod: Array.from(methods, ([currency, amounts]) => ({
      currency,
      methods: Array.from(amounts, ([method, amount]) => ({ method, amountMinor: String(amount) })),
    })),
    byService: Array.from(services, ([currency, amounts]) => ({
      currency,
      services: Array.from(amounts, ([id, service]) => ({ id, name: service.name, amountMinor: String(service.amount) })),
    })),
  };
}

function evidencedRefundAmountMinor() {
  const decimalMinor = sql`(${dashboardRefundRecords.refundAmount} * 100)`;
  return sql`case when ${decimalMinor} > 0 and ${decimalMinor} = trunc(${decimalMinor})
    and (coalesce(${dashboardRefundRecords.refundAmountMinor}, 0) = 0
      or ${dashboardRefundRecords.refundAmountMinor} = ${decimalMinor})
    then trunc(${decimalMinor}) end`;
}

async function getServiceRefundSummary(organizationId: number, start: Date, end: Date) {
  const refund = dashboardRefundRecords;
  const status = sql<string>`case
    when ${refund.refundStatus} = 'processed' and ${refund.processedAt} is null then 'undated'
    else ${refund.refundStatus} end`;
  const currency = sql<string | null>`upper(${refund.refundCurrency})`;
  const amountMinor = evidencedRefundAmountMinor();
  const rows = await db.select({
    status,
    currency,
    count: sql<string>`count(*)`,
    resolvedCount: sql<string>`count(${amountMinor})`,
    amountMinor: sql<string>`coalesce(sum(${amountMinor}), 0)`,
  }).from(refund)
    .innerJoin(bookingsSchema, and(
      eq(refund.bookingId, bookingsSchema.id),
      eq(refund.organizationId, bookingsSchema.organizationId),
      eq(refund.bookingType, bookingsSchema.bookingType),
    ))
    .where(and(eq(refund.organizationId, organizationId), eq(refund.bookingType, 'service'), or(
      eq(refund.refundStatus, 'pending'),
      and(eq(refund.refundStatus, 'processed'), or(
        isNull(refund.processedAt),
        and(gte(refund.processedAt, start), lt(refund.processedAt, end)),
      )),
      and(eq(refund.refundStatus, 'failed'), gte(refund.transactionAt, start), lt(refund.transactionAt, end)),
    )))
    .groupBy(status, currency)
    .orderBy(currency);
  const summary = emptyServiceRefundSummary();
  for (const row of rows) {
    const count = Number(row.count);
    switch (row.status) {
      case 'undated':
        summary.processedDateUnavailableCount += count;
        break;
      case 'failed':
        summary.failedRecordedTodayCount += count;
        break;
      case 'processed':
      case 'pending': {
        const bucket = row.status === 'processed' ? summary.processedToday : summary.pending;
        bucket.count += count;
        if (row.currency && isServiceCheckoutCurrency(row.currency) && Number(row.resolvedCount) > 0) {
          bucket.currencies.push({ currency: row.currency, amountMinor: row.amountMinor });
          bucket.unresolvedCount += count - Number(row.resolvedCount);
        } else {
          bucket.unresolvedCount += count;
        }
        break;
      }
    }
  }
  return summary;
}

export async function getPaymentStatistics() {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: true, data: defaultPaymentStats() };
    }

    const now = new Date();
    const timezone = resolveOrganizationTimezone(organization);
    const today = startOfDay(now);
    const tomorrow = addDays(today, 1);
    const last7DaysStart = addDays(today, -7);
    const previous7DaysStart = addDays(today, -14);
    const thisMonthStart = new Date(today.getFullYear(), today.getMonth(), 1);
    const nextMonthStart = new Date(today.getFullYear(), today.getMonth() + 1, 1);
    const lastMonthStart = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    const thisMonthStartCopy = new Date(thisMonthStart);

    // Calculate today's revenue based on payments made today (not bookings that start today)
    // This matches the logic used in Recent Payments and Payment Methods sections
    const todayRevenueRows = await db
      .select({
        total: sql<number>`COALESCE(SUM(${paymentsSchema.amount}), 0)`,
      })
      .from(paymentsSchema)
      .innerJoin(bookingsSchema, eq(paymentsSchema.bookingId, bookingsSchema.id))
      .where(
        and(
          eq(paymentsSchema.organizationId, organization.id),
          eq(bookingsSchema.organizationId, organization.id),
          inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
          eq(paymentsSchema.status, 'succeeded'),
          gte(paymentsSchema.paymentDate, today),
          lt(paymentsSchema.paymentDate, tomorrow),
        ),
      );
    const todayRevenueAmount = parseNumeric(todayRevenueRows[0]?.total ?? 0);

    // Calculate yesterday's revenue based on payments made yesterday (consistent with today's calculation)
    const yesterday = addDays(today, -1);
    const yesterdayRevenueRows = await db
      .select({
        total: sql<number>`COALESCE(SUM(${paymentsSchema.amount}), 0)`,
      })
      .from(paymentsSchema)
      .innerJoin(bookingsSchema, eq(paymentsSchema.bookingId, bookingsSchema.id))
      .where(
        and(
          eq(paymentsSchema.organizationId, organization.id),
          eq(bookingsSchema.organizationId, organization.id),
          inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
          eq(paymentsSchema.status, 'succeeded'),
          gte(paymentsSchema.paymentDate, yesterday),
          lt(paymentsSchema.paymentDate, today),
        ),
      );
    const yesterdayRevenueAmount = parseNumeric(yesterdayRevenueRows[0]?.total ?? 0);

    const todayChange = yesterdayRevenueAmount > 0
      ? ((todayRevenueAmount - yesterdayRevenueAmount) / yesterdayRevenueAmount) * 100
      : todayRevenueAmount > 0 ? 100 : 0;

    const last7DaysRevenue = await sumPaidAmount(
      and(
        eq(bookingsSchema.organizationId, organization.id),
        inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
        eq(bookingsSchema.status, COMPLETED_STATUS),
        gte(bookingsSchema.startsAt, last7DaysStart),
        lt(bookingsSchema.startsAt, tomorrow),
      ),
    );

    const previous7DaysRevenue = await sumPaidAmount(
      and(
        eq(bookingsSchema.organizationId, organization.id),
        inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
        eq(bookingsSchema.status, COMPLETED_STATUS),
        gte(bookingsSchema.startsAt, previous7DaysStart),
        lt(bookingsSchema.startsAt, last7DaysStart),
      ),
    );

    const last7DaysChange = previous7DaysRevenue > 0
      ? ((last7DaysRevenue - previous7DaysRevenue) / previous7DaysRevenue) * 100
      : last7DaysRevenue > 0 ? 100 : 0;

    const thisMonthRevenue = await sumPaidAmount(
      and(
        eq(bookingsSchema.organizationId, organization.id),
        inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
        eq(bookingsSchema.status, COMPLETED_STATUS),
        gte(bookingsSchema.startsAt, thisMonthStartCopy),
        lt(bookingsSchema.startsAt, nextMonthStart),
      ),
    );

    const lastMonthRevenue = await sumPaidAmount(
      and(
        eq(bookingsSchema.organizationId, organization.id),
        inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
        eq(bookingsSchema.status, COMPLETED_STATUS),
        gte(bookingsSchema.startsAt, lastMonthStart),
        lt(bookingsSchema.startsAt, thisMonthStartCopy),
      ),
    );

    const thisMonthChange = lastMonthRevenue > 0
      ? ((thisMonthRevenue - lastMonthRevenue) / lastMonthRevenue) * 100
      : thisMonthRevenue > 0 ? 100 : 0;

    const pendingPaymentsData = await db
      .select({
        total: sql<number>`COALESCE(SUM((${bookingsSchema.balanceDue})::numeric), 0)`,
        count: sql<number>`COUNT(*)`,
      })
      .from(bookingsSchema)
      .where(
        and(
          eq(bookingsSchema.organizationId, organization.id),
          inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
          inArray(bookingsSchema.status, UPCOMING_STATUSES),
          sql`(${bookingsSchema.balanceDue})::numeric > 0`,
        ),
      );

    const pendingPaymentsRow = pendingPaymentsData[0];
    const pendingPayments = parseNumeric(pendingPaymentsRow?.total ?? 0);
    const pendingPaymentsCount = Number(pendingPaymentsRow?.count ?? 0);

    const refundBookingScope = and(
      eq(dashboardRefundRecords.bookingId, bookingsSchema.id),
      eq(dashboardRefundRecords.organizationId, bookingsSchema.organizationId),
      eq(dashboardRefundRecords.bookingType, bookingsSchema.bookingType),
    );
    const [todayRefundsRow] = await db.select({
      total: sql<number>`COALESCE(SUM(${dashboardRefundRecords.refundAmount}), 0)`,
      count: sql<number>`COUNT(*)`,
    }).from(dashboardRefundRecords).innerJoin(bookingsSchema, refundBookingScope).where(and(
      eq(dashboardRefundRecords.organizationId, organization.id),
      eq(dashboardRefundRecords.bookingType, 'service'),
      eq(dashboardRefundRecords.refundStatus, 'processed'),
      gte(dashboardRefundRecords.transactionAt, today),
      lt(dashboardRefundRecords.transactionAt, tomorrow),
    ));
    const todayRefunds = parseNumeric(todayRefundsRow?.total ?? 0);
    const todayRefundsCount = Number(todayRefundsRow?.count ?? 0);

    const [pendingRefundsRow] = await db.select({
      total: sql<number>`COALESCE(SUM(${dashboardRefundRecords.refundAmount}), 0)`,
      count: sql<number>`COUNT(*)`,
    }).from(dashboardRefundRecords).innerJoin(bookingsSchema, refundBookingScope).where(and(
      eq(dashboardRefundRecords.organizationId, organization.id),
      eq(dashboardRefundRecords.bookingType, 'service'),
      eq(dashboardRefundRecords.refundStatus, 'pending'),
    ));
    const pendingRefunds = parseNumeric(pendingRefundsRow?.total ?? 0);
    const pendingRefundsCount = Number(pendingRefundsRow?.count ?? 0);

    const localDay = scheduleDate(now, timezone);
    const localDayStart = scheduleDayStart(localDay, timezone);
    const localDayEnd = scheduleDayStart(nextScheduleDate(localDay), timezone);
    const [roomRefunds] = await db.select({
      processedToday: sql<string>`count(*) filter (where ${processedHistoricalRoomRefund()}
        and ${gte(dashboardRefundRecords.processedAt, localDayStart)}
        and ${lt(dashboardRefundRecords.processedAt, localDayEnd)})`,
      pending: sql<string>`count(*) filter (where ${dashboardRefundRecords.refundStatus} = 'pending')`,
    }).from(dashboardRefundRecords).innerJoin(bookingsSchema, refundBookingScope).where(and(
      eq(dashboardRefundRecords.organizationId, organization.id),
      eq(dashboardRefundRecords.bookingType, 'room'),
      gt(dashboardRefundRecords.refundAmount, '0'),
    ));
    const historicalRoomRefunds = {
      processedToday: Number(roomRefunds?.processedToday ?? 0),
      pending: Number(roomRefunds?.pending ?? 0),
    };

    const revenueByServiceRows = await db
      .select({
        serviceName: catalogItemsSchema.name,
        total: sql<number>`COALESCE(SUM((${bookingsSchema.paidAmount})::numeric), 0)`,
      })
      .from(bookingsSchema)
      .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
      .where(
        and(
          eq(bookingsSchema.organizationId, organization.id),
          inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
          // Include payments from completed, checked_in, and upcoming bookings
          inArray(bookingsSchema.status, ['completed', 'checked_in', 'pending', 'confirmed']),
          // Only count bookings that have received at least one payment
          sql`(${bookingsSchema.paidAmount})::numeric > 0`,
          // Filter by today's date based on booking start date
          gte(bookingsSchema.startsAt, today),
          lt(bookingsSchema.startsAt, tomorrow),
        ),
      )
      .groupBy(catalogItemsSchema.id, catalogItemsSchema.name)
      .orderBy(desc(sql`SUM((${bookingsSchema.paidAmount})::numeric)`));

    const totalRevenueByService = revenueByServiceRows.reduce((sum, row) => sum + parseNumeric(row.total), 0);
    const revenueByService = revenueByServiceRows.map(row => ({
      service: row.serviceName,
      amount: parseNumeric(row.total),
      percentage: totalRevenueByService > 0 ? Math.round((parseNumeric(row.total) / totalRevenueByService) * 100) : 0,
    }));

    const revenueByMethodRows = await db
      .select({
        paymentMethod: paymentsSchema.paymentMethod,
        total: sql<number>`COALESCE(SUM(${paymentsSchema.amount}), 0)`,
      })
      .from(paymentsSchema)
      .innerJoin(bookingsSchema, eq(paymentsSchema.bookingId, bookingsSchema.id))
      .where(
        and(
          eq(paymentsSchema.organizationId, organization.id),
          eq(bookingsSchema.organizationId, organization.id),
          inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
          // Include payments from completed, checked_in, and upcoming bookings
          inArray(bookingsSchema.status, ['completed', 'checked_in', 'pending', 'confirmed']),
          inArray(paymentsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
          // Only count successful payments
          eq(paymentsSchema.status, 'succeeded'),
          // Filter by today's date based on payment date
          gte(paymentsSchema.paymentDate, today),
          lt(paymentsSchema.paymentDate, tomorrow),
        ),
      )
      .groupBy(paymentsSchema.paymentMethod);

    // Map and group by normalized payment method to avoid duplicates
    const methodMap = new Map<string, number>();
    revenueByMethodRows.forEach((row) => {
      const normalizedMethod = mapPaymentMethod(row.paymentMethod);
      const amount = parseNumeric(row.total ?? 0);
      const existingAmount = methodMap.get(normalizedMethod) ?? 0;
      methodMap.set(normalizedMethod, existingAmount + amount);
    });

    const totalRevenueByMethod = Array.from(methodMap.values()).reduce((sum, amount) => sum + amount, 0);
    const revenueByMethod = Array.from(methodMap.entries()).map(([method, amount]) => ({
      method,
      amount,
      percentage: totalRevenueByMethod > 0 ? Math.round((amount / totalRevenueByMethod) * 100) : 0,
    }));

    const dailyRevenueData: number[] = [];
    for (let i = 13; i >= 0; i--) {
      const dayStart = startOfDay(addDays(today, -i));
      const dayEnd = addDays(dayStart, 1);
      const total = await sumPaidAmount(
        and(
          eq(bookingsSchema.organizationId, organization.id),
          inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
          eq(bookingsSchema.status, COMPLETED_STATUS),
          gte(bookingsSchema.startsAt, dayStart),
          lt(bookingsSchema.startsAt, dayEnd),
        ),
      );
      dailyRevenueData.push(total);
    }

    const weeklyRevenueData: number[] = [];
    for (let i = 11; i >= 0; i--) {
      const weekEnd = startOfDay(addDays(today, -(i * 7)));
      const weekStart = addDays(weekEnd, -7);
      const total = await sumPaidAmount(
        and(
          eq(bookingsSchema.organizationId, organization.id),
          inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
          eq(bookingsSchema.status, COMPLETED_STATUS),
          gte(bookingsSchema.startsAt, weekStart),
          lt(bookingsSchema.startsAt, weekEnd),
        ),
      );
      weeklyRevenueData.push(total);
    }

    const monthlyRevenueData: number[] = [];
    for (let i = 11; i >= 0; i--) {
      const monthStart = new Date(today.getFullYear(), today.getMonth() - i, 1);
      const nextMonth = new Date(today.getFullYear(), today.getMonth() - i + 1, 1);
      const total = await sumPaidAmount(
        and(
          eq(bookingsSchema.organizationId, organization.id),
          inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
          eq(bookingsSchema.status, COMPLETED_STATUS),
          gte(bookingsSchema.startsAt, monthStart),
          lt(bookingsSchema.startsAt, nextMonth),
        ),
      );
      monthlyRevenueData.push(total);
    }

    const [todayCollections, weekCollections, monthCollections, serviceRefundSummary] = await Promise.all([
      getCollectionSummary(organization.id, timezone, now, 'today'),
      getCollectionSummary(organization.id, timezone, now, 'last7days'),
      getCollectionSummary(organization.id, timezone, now, 'last30days'),
      getServiceRefundSummary(organization.id, localDayStart, localDayEnd),
    ]);
    return {
      success: true,
      data: {
        collections: { today: todayCollections.summary, last7days: weekCollections.summary, last30days: monthCollections.summary },
        collectionMethodsToday: todayCollections.byMethod,
        collectionServicesToday: todayCollections.byService,
        serviceRefundSummary,
        todayRevenue: todayRevenueAmount,
        todayChange,
        last7DaysRevenue,
        last7DaysChange,
        thisMonthRevenue,
        thisMonthChange,
        pendingPayments,
        pendingPaymentsCount,
        todayRefunds,
        todayRefundsCount,
        pendingRefunds,
        pendingRefundsCount,
        historicalRoomRefunds,
        revenueByService,
        revenueByMethod,
        revenueTrends: {
          daily: dailyRevenueData,
          weekly: weeklyRevenueData,
          monthly: monthlyRevenueData,
        },
      },
    };
  } catch (error) {
    console.error('Error fetching payment statistics:', error);
    return {
      success: false,
      error: 'Failed to fetch payment statistics',
    };
  }
}

const reportPaymentBookingScope = and(
  eq(paymentsSchema.bookingId, bookingsSchema.id),
  eq(paymentsSchema.organizationId, bookingsSchema.organizationId),
  eq(paymentsSchema.bookingType, bookingsSchema.bookingType),
);

type ReportFilters = {
  paymentMethod?: string | null;
  serviceType?: string | null;
  status?: 'completed' | 'refunded' | 'payments' | null;
};

const onlinePaymentMethod = /stripe|dialog|online/;
const transferPaymentMethod = /transfer|pos|card/;

function processedHistoricalRoomRefund() {
  return and(
    eq(dashboardRefundRecords.bookingType, 'room'),
    eq(dashboardRefundRecords.refundStatus, 'processed'),
    gt(dashboardRefundRecords.refundAmount, '0'),
    isNotNull(dashboardRefundRecords.processedAt),
  );
}

function reportReversalAmountMinor() {
  const original = alias(paymentsSchema, 'report_reversal_original');
  const duplicate = alias(paymentsSchema, 'report_reversal_duplicate');
  const sourceId = sql`${paymentsSchema.raw}->>'reversed_payment_id'`;
  const signedMinor = settledCollectionAmountMinor();
  const originalEvidence = db.select({ id: original.id }).from(original).where(and(
    sql`${original.id}::text = ${sourceId}`,
    eq(original.organizationId, paymentsSchema.organizationId),
    eq(original.bookingType, paymentsSchema.bookingType),
    eq(original.bookingId, paymentsSchema.bookingId),
    sql`upper(${original.currency}) = upper(${paymentsSchema.currency})`,
    grossCollectionCandidate(original),
    sql`${settledCollectionAmountMinor(original)} = -(${signedMinor})`,
  ));
  const duplicateEvidence = db.select({ id: duplicate.id }).from(duplicate).where(and(
    ne(duplicate.id, paymentsSchema.id),
    eq(duplicate.organizationId, paymentsSchema.organizationId),
    eq(duplicate.bookingType, paymentsSchema.bookingType),
    eq(duplicate.bookingId, paymentsSchema.bookingId),
    eq(duplicate.status, 'succeeded'),
    sql`${duplicate.raw}->>'reversed_payment_id' = ${sourceId}`,
  ));
  return sql`case when ${paymentsSchema.amount} < 0
    and (${paymentsSchema.paymentMethod} = 'reversal' or ${paymentsSchema.raw}->>'source' = 'payment_reversal')
    and exists (${originalEvidence}) and not exists (${duplicateEvidence})
    then ${signedMinor} end`;
}

function reportLedgerSelection(
  organizationId: number, startDate: Date, endDate: Date, filters?: ReportFilters, includeNet = false,
) {
  const paymentMethod = reportLedgerMethod(paymentsSchema.paymentMethod);
  const refundMethod = sql<string>`case when ${dashboardRefundRecords.bookingType} = 'service'
    then ${reportLedgerMethod(dashboardRefundRecords.refundMethod)} else 'Unknown' end`;
  const refundEventAt = sql`case when ${dashboardRefundRecords.bookingType} = 'room'
    then ${dashboardRefundRecords.processedAt} else ${dashboardRefundRecords.transactionAt} end`
    .mapWith(paymentsSchema.paymentDate);
  const selectedMethod = filters?.paymentMethod ? mapPaymentMethod(filters.paymentMethod) : undefined;
  const scopedBooking = and(
    eq(bookingsSchema.organizationId, organizationId),
    inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
    filters?.serviceType ? eq(catalogItemsSchema.name, filters.serviceType) : undefined,
  );
  const customer = {
    service: sql<string>`${catalogItemsSchema.name}`.as('service_name'),
    customer: sql<string>`${customersSchema.name}`.as('customer_name'),
    customerEmail: customersSchema.email,
    customerPhone: customersSchema.phone,
    bookingReference: bookingsSchema.bookingCode,
  };

  const payments = db.select({
    id: paymentsSchema.id,
    eventAt: sql`${paymentsSchema.paymentDate}`.mapWith(paymentsSchema.paymentDate).as('event_at'),
    type: sql<ReportTransaction['type']>`'Payment'::text`.as('entry_type'),
    method: paymentMethod.as('method'),
    amount: paymentsSchema.amount,
    currency: paymentsSchema.currency,
    status: paymentsSchema.status,
    collectionCandidate: sql<boolean>`coalesce(${grossCollectionCandidate()}, false)`.as('collection_candidate'),
    collectionMinor: settledCollectionAmountMinor().as('collection_minor'),
    adjustmentCandidate: (includeNet ? sql<boolean>`coalesce(${paymentsSchema.status} = 'succeeded' and (
      ${paymentsSchema.amount} < 0 or ${paymentsSchema.paymentMethod} = 'reversal'
      or ${paymentsSchema.raw}->>'source' = 'payment_reversal'
    ), false)` : sql<boolean>`false`).as('adjustment_candidate'),
    adjustmentMinor: (includeNet ? reportReversalAmountMinor() : sql`null::numeric`).as('adjustment_minor'),
    ...customer,
  })
    .from(paymentsSchema)
    .innerJoin(bookingsSchema, reportPaymentBookingScope)
    .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
    .innerJoin(customersSchema, eq(bookingsSchema.customerId, customersSchema.id))
    .where(and(
      scopedBooking,
      gte(paymentsSchema.paymentDate, startDate),
      lt(paymentsSchema.paymentDate, endDate),
      selectedMethod ? eq(paymentMethod, selectedMethod) : undefined,
      filters?.status === 'completed' ? eq(paymentsSchema.status, 'succeeded') : undefined,
      filters?.status === 'refunded' ? sql`false` : undefined,
    ));

  const refunds = db.select({
    id: dashboardRefundRecords.id,
    eventAt: refundEventAt.as('event_at'),
    type: sql<ReportTransaction['type']>`'Refund'::text`.as('entry_type'),
    method: refundMethod.as('method'),
    amount: dashboardRefundRecords.refundAmount,
    currency: dashboardRefundRecords.refundCurrency,
    status: dashboardRefundRecords.refundStatus,
    collectionCandidate: sql<boolean>`false`.as('collection_candidate'),
    collectionMinor: sql`null::numeric`.as('collection_minor'),
    adjustmentCandidate: sql<boolean>`coalesce(${dashboardRefundRecords.refundAmount} <> 0, true)`.as('adjustment_candidate'),
    adjustmentMinor: sql`case when ${dashboardRefundRecords.processedAt} is not null
      then -(${evidencedRefundAmountMinor()}) end`.as('adjustment_minor'),
    ...customer,
  })
    .from(dashboardRefundRecords)
    .innerJoin(bookingsSchema, and(
      eq(dashboardRefundRecords.bookingId, bookingsSchema.id),
      eq(dashboardRefundRecords.organizationId, bookingsSchema.organizationId),
      eq(dashboardRefundRecords.bookingType, bookingsSchema.bookingType),
    ))
    .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
    .innerJoin(customersSchema, eq(bookingsSchema.customerId, customersSchema.id))
    .where(and(
      scopedBooking,
      or(
        and(
          eq(dashboardRefundRecords.bookingType, 'service'),
          eq(dashboardRefundRecords.refundStatus, 'processed'),
          gte(dashboardRefundRecords.transactionAt, startDate),
          lt(dashboardRefundRecords.transactionAt, endDate),
        ),
        and(
          processedHistoricalRoomRefund(),
          gte(dashboardRefundRecords.processedAt, startDate),
          lt(dashboardRefundRecords.processedAt, endDate),
        ),
      ),
      selectedMethod ? eq(refundMethod, selectedMethod) : undefined,
      filters?.status === 'completed' || filters?.status === 'payments' ? sql`false` : undefined,
    ));

  return unionAll(payments, refunds).as('report_ledger');
}

function reportLedgerMethod(raw: SQLWrapper) {
  const method = sql`lower(coalesce(${raw}, ''))`;
  return sql<string>`case
    when ${method} ~ ${onlinePaymentMethod.source} then 'online'
    when ${method} ~ ${transferPaymentMethod.source} then 'transfer/pos'
    else 'cash' end`;
}

function orderedReportLedger(ledger: ReturnType<typeof reportLedgerSelection>, executor: Pick<SchedulingTx, 'select'> = db) {
  return executor.select().from(ledger).orderBy(desc(ledger.eventAt), ledger.type, desc(ledger.id));
}

type ReportLedgerRow = Awaited<ReturnType<typeof orderedReportLedger>>[number];

function reportTransaction(row: ReportLedgerRow, timezone: string): ReportTransaction {
  return {
    id: row.id,
    date: scheduleDate(row.eventAt ?? new Date(), timezone),
    service: row.service ?? 'Unknown',
    method: row.method,
    amount: parseNumeric(row.amount),
    type: row.type,
    currency: row.currency,
    status: row.status,
    customer: row.customer ?? 'Unknown',
    customerEmail: row.customerEmail,
    customerPhone: row.customerPhone,
    bookingReference: row.bookingReference ?? String(row.id),
    category: row.type === 'Payment' ? 'payments' : 'cancellations',
  };
}

export async function getReportsData(
  period: ReportPeriod,
  customStartDate?: string,
  customEndDate?: string,
  page: number = 1,
  pageSize: number = 25,
  filters?: ReportFilters,
) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return {
        success: true,
        data: {
          ...defaultReportsData(),
          pagination: { page: 1, pageSize, totalCount: 0, totalPages: 0 },
        },
      };
    }

    const timezone = resolveOrganizationTimezone(organization);
    const range = reportDateRange(period, timezone, new Date(), customStartDate, customEndDate);
    if (!range) return { success: false, error: 'Choose a valid report date range.' };
    const includeNet = !filters?.paymentMethod && !filters?.status;
    const ledger = reportLedgerSelection(organization.id, range.startDate, range.endDate, filters, includeNet);
    const [[count], rows, analyticsRows] = await db.transaction(tx => Promise.all([
      tx.select({ count: sql<string>`count(*)` }).from(ledger),
      orderedReportLedger(ledger, tx).limit(pageSize).offset((page - 1) * pageSize),
      tx.select({
        currency: sql<string | null>`upper(${ledger.currency})`,
        method: ledger.method,
        count: sql<string>`count(*) filter (where ${ledger.type} = 'Payment')`,
        candidates: sql<string>`count(*) filter (where ${ledger.collectionCandidate})`,
        resolved: sql<string>`count(${ledger.collectionMinor}) filter (where ${ledger.collectionCandidate})`,
        amountMinor: sql<string>`coalesce(sum(${ledger.collectionMinor}) filter (where ${ledger.collectionCandidate}), 0)`,
        adjustments: sql<string>`count(*) filter (where ${ledger.adjustmentCandidate})`,
        resolvedAdjustments: sql<string>`count(${ledger.adjustmentMinor}) filter (where ${ledger.adjustmentCandidate})`,
        adjustmentMinor: sql<string>`coalesce(sum(${ledger.adjustmentMinor}) filter (where ${ledger.adjustmentCandidate}), 0)`,
      }).from(ledger)
        .groupBy(sql`upper(${ledger.currency})`, ledger.method)
        .orderBy(sql`upper(${ledger.currency})`, ledger.method),
    ]), { isolationLevel: 'repeatable read', accessMode: 'read only' });
    const totalCount = Number(count?.count ?? 0);
    const transactions = rows.map(row => reportTransaction(row, timezone));

    const netReceipts = includeNet ? { currencies: [], unresolvedCount: 0 } as NonNullable<ReportAnalytics['netReceipts']> : null;
    const analytics: ReportAnalytics = { totalCount: 0, unresolvedCount: 0, netReceipts, collections: [] };
    const netByCurrency = new Map<string, bigint>();
    const collections = new Map<string, ReportAnalytics['collections'][number]>();
    for (const row of analyticsRows) {
      analytics.totalCount += Number(row.count);
      const currency = row.currency && isServiceCheckoutCurrency(row.currency) ? row.currency : null;
      const resolved = currency ? Number(row.resolved) : 0;
      const unresolved = Number(row.candidates) - resolved;
      analytics.unresolvedCount += unresolved;
      if (netReceipts) {
        const resolvedAdjustments = currency ? Number(row.resolvedAdjustments) : 0;
        netReceipts.unresolvedCount += unresolved + Number(row.adjustments) - resolvedAdjustments;
        if (currency && (resolved > 0 || resolvedAdjustments > 0)) {
          const amount = BigInt(row.amountMinor) + BigInt(row.adjustmentMinor);
          netByCurrency.set(currency, (netByCurrency.get(currency) ?? 0n) + amount);
        }
      }
      if (!currency || resolved === 0) continue;

      const collection: ReportAnalytics['collections'][number] = collections.get(currency) ?? {
        currency, amountMinor: '0', count: 0, methods: [],
      };
      collection.amountMinor = String(BigInt(collection.amountMinor) + BigInt(row.amountMinor));
      collection.count += resolved;
      collection.methods.push({ method: row.method, amountMinor: row.amountMinor });
      collections.set(currency, collection);
    }
    analytics.collections = Array.from(collections.values());
    if (netReceipts) {
      netReceipts.currencies = Array.from(netByCurrency, ([currency, amount]) => ({ currency, amountMinor: String(amount) }));
    }
    const pagePayments = transactions.filter(row => row.type === 'Payment');

    return {
      success: true,
      data: {
        transactions,
        pagination: { page, pageSize, totalCount, totalPages: Math.ceil(totalCount / pageSize) },
        summary: {
          totalRevenue: pagePayments.reduce((sum, row) => sum + row.amount, 0),
          appointments: pagePayments.length,
          refunds: transactions.length - pagePayments.length,
        },
        analytics,
      },
    };
  } catch (error) {
    console.error('Error fetching reports data:', error);
    return {
      success: false,
      error: 'Failed to fetch reports data',
      data: defaultReportsData(),
    };
  }
}

export async function exportReportsData(
  period: ReportPeriod,
  customStartDate?: string,
  customEndDate?: string,
  filters?: ReportFilters,
) {
  try {
    const organization = await getOrganization();
    if (!organization) return { success: true, data: [] };

    const timezone = resolveOrganizationTimezone(organization);
    const range = reportDateRange(period, timezone, new Date(), customStartDate, customEndDate);
    if (!range) return { success: false, error: 'Choose a valid report date range.' };
    const ledger = reportLedgerSelection(organization.id, range.startDate, range.endDate, filters);
    const rows = await orderedReportLedger(ledger);

    return { success: true, data: rows.map(row => reportTransaction(row, timezone)) };
  } catch (error) {
    console.error('Error exporting reports data:', error);
    return {
      success: false,
      error: 'Failed to export reports data',
      data: [],
    };
  }
}

// Get available payment methods and services for filter dropdowns
export async function getReportsFilterOptions() {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return {
        success: true,
        data: {
          paymentMethods: [],
          services: [],
        },
      };
    }

    // Get distinct payment methods
    const paymentMethodRows = await db
      .selectDistinct({
        paymentMethod: paymentsSchema.paymentMethod,
      })
      .from(paymentsSchema)
      .innerJoin(bookingsSchema, eq(paymentsSchema.bookingId, bookingsSchema.id))
      .where(
        and(
          eq(bookingsSchema.organizationId, organization.id),
          inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
          inArray(paymentsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
        ),
      );

    const paymentMethods = Array.from(
      new Set(paymentMethodRows.map(row => mapPaymentMethod(row.paymentMethod)).filter(Boolean)),
    ).sort();

    // Get distinct service names
    const serviceRows = await db
      .selectDistinct({
        serviceName: catalogItemsSchema.name,
      })
      .from(catalogItemsSchema)
      .where(
        and(
          eq(catalogItemsSchema.organizationId, organization.id),
          inArray(catalogItemsSchema.type, ['service', 'reservation']),
        ),
      )
      .orderBy(catalogItemsSchema.name);

    const services = serviceRows.map(row => row.serviceName).filter(Boolean);

    return {
      success: true,
      data: {
        paymentMethods,
        services,
      },
    };
  } catch (error) {
    console.error('Error fetching filter options:', error);
    return {
      success: false,
      error: 'Failed to fetch filter options',
      data: {
        paymentMethods: [],
        services: [],
      },
    };
  }
}

export type UtilizationPoint = {
  date: string; // ISO date, e.g. "2025-11-17"
  label: string; // Short label for X-axis, e.g. "Nov 17"
  occupied: number; // Number of occupied rooms on that day
  total: number; // Total rooms in the property
  utilization: number; // Occupancy rate (0.0–1.0)
};

export type ForecastDay = {
  date: string; // ISO date, e.g. "2025-12-14"
  label: string; // Display label, e.g. "Today", "Tomorrow", "Wed · Dec 14"
  occupancyPercent: number; // Occupancy percentage (0-100)
  arrivals: number; // Number of guests arriving
  departures: number; // Number of guests departing
  inHouse: number; // Number of guests staying over
  pendingPayments: number; // Optional: count of pending payments
};

export async function get7DayUtilization() {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    // Get all room types for this organization to calculate total rooms
    const roomTypes = await db
      .select({
        id: catalogItemsSchema.id,
        config: catalogItemsSchema.config,
      })
      .from(catalogItemsSchema)
      .where(
        and(
          eq(catalogItemsSchema.organizationId, organization.id),
          eq(catalogItemsSchema.type, 'reservation'),
          eq(catalogItemsSchema.canonicalKey, 'room'),
          eq(catalogItemsSchema.isActive, true),
        ),
      );

    // Calculate total rooms (sum of inventoryCount from all room types)
    const totalRooms = roomTypes.reduce((sum, room) => {
      const config = (room.config ?? {}) as Record<string, unknown>;
      const inventoryCount = Number(config.inventoryCount ?? 1);
      return sum + inventoryCount;
    }, 0);

    if (totalRooms === 0) {
      // No rooms configured, return empty data
      const today = startOfDay(new Date());
      const points: UtilizationPoint[] = [];
      for (let i = 6; i >= 0; i--) {
        const date = addDays(today, -i);
        points.push({
          date: format(date, 'yyyy-MM-dd'),
          label: format(date, 'MMM d'),
          occupied: 0,
          total: 0,
          utilization: 0,
        });
      }
      return { success: true, data: points };
    }

    // Get the last 7 days
    const today = startOfDay(new Date());
    const sevenDaysAgo = addDays(today, -6);

    // Fetch all room bookings that overlap with the last 7 days
    const roomBookings = await db
      .select({
        id: bookingsSchema.id,
        startsAt: bookingsSchema.startsAt,
        endsAt: bookingsSchema.endsAt,
        status: bookingsSchema.status,
      })
      .from(bookingsSchema)
      .where(
        and(
          eq(bookingsSchema.organizationId, organization.id),
          eq(bookingsSchema.bookingType, 'room'),
          // Bookings that start before the end of the 7-day period and end after the start
          sql`${bookingsSchema.startsAt} < ${addDays(today, 1)}`,
          sql`(${bookingsSchema.endsAt} IS NULL OR ${bookingsSchema.endsAt} >= ${sevenDaysAgo})`,
          // Only count active bookings (not cancelled)
          sql`${bookingsSchema.status} != 'cancelled'`,
        ),
      );

    // Calculate occupancy for each day
    const points: UtilizationPoint[] = [];
    for (let i = 6; i >= 0; i--) {
      const date = addDays(today, -i);
      const dateStart = startOfDay(date);
      const dateEnd = addDays(dateStart, 1);

      // Count rooms occupied on this day
      const occupied = roomBookings.filter((booking) => {
        const bookingStart = booking.startsAt;
        const bookingEnd = booking.endsAt || booking.startsAt; // If no end date, assume same day

        // Booking overlaps with this day if:
        // - Booking starts before this day ends AND
        // - Booking ends (or is ongoing) after this day starts
        return bookingStart < dateEnd && bookingEnd >= dateStart;
      }).length;

      const utilization = totalRooms > 0 ? occupied / totalRooms : 0;

      points.push({
        date: format(date, 'yyyy-MM-dd'),
        label: format(date, 'MMM d'),
        occupied,
        total: totalRooms,
        utilization,
      });
    }

    return { success: true, data: points };
  } catch (error) {
    console.error('Error fetching 7-day utilization:', error);
    return { success: false, error: 'Failed to fetch utilization data' };
  }
}

export async function getCustomerInsights() {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: true, data: { newCustomersToday: 0, returningCustomersToday: 0 } };
    }

    const today = startOfDay(new Date());
    const tomorrow = addDays(today, 1);

    // Get all bookings that start today
    const todayBookingRows = await db
      .select({
        customerId: bookingsSchema.customerId,
      })
      .from(bookingsSchema)
      .where(
        and(
          eq(bookingsSchema.organizationId, organization.id),
          inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
          gte(bookingsSchema.startsAt, today),
          lt(bookingsSchema.startsAt, tomorrow),
        ),
      );

    const todayCustomerIds = new Set(todayBookingRows.map(b => b.customerId).filter(Boolean));
    const totalCustomersToday = todayCustomerIds.size;

    if (totalCustomersToday === 0) {
      return { success: true, data: { newCustomersToday: 0, returningCustomersToday: 0 } };
    }

    // Check which customers had bookings before today
    const customerIdsArray = Array.from(todayCustomerIds);
    const returningCustomersRows = await db
      .select({
        customerId: bookingsSchema.customerId,
      })
      .from(bookingsSchema)
      .where(
        and(
          eq(bookingsSchema.organizationId, organization.id),
          inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
          inArray(bookingsSchema.customerId, customerIdsArray),
          lt(bookingsSchema.startsAt, today),
        ),
      )
      .groupBy(bookingsSchema.customerId);

    const returningCustomerIds = new Set(returningCustomersRows.map(r => r.customerId));
    const returningCustomersToday = returningCustomerIds.size;
    const newCustomersToday = totalCustomersToday - returningCustomersToday;

    return {
      success: true,
      data: {
        newCustomersToday,
        returningCustomersToday,
      },
    };
  } catch (error) {
    console.error('Error fetching customer insights:', error);
    return { success: false, error: 'Failed to fetch customer insights' };
  }
}

export async function get7DayForecast() {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    // Get all room types to calculate total rooms
    const roomTypes = await db
      .select({
        id: catalogItemsSchema.id,
        config: catalogItemsSchema.config,
      })
      .from(catalogItemsSchema)
      .where(
        and(
          eq(catalogItemsSchema.organizationId, organization.id),
          eq(catalogItemsSchema.type, 'reservation'),
          eq(catalogItemsSchema.canonicalKey, 'room'),
          eq(catalogItemsSchema.isActive, true),
        ),
      );

    // Calculate total rooms
    const totalRooms = roomTypes.reduce((sum, room) => {
      const config = (room.config ?? {}) as Record<string, unknown>;
      const inventoryCount = Number(config.inventoryCount ?? 1);
      return sum + inventoryCount;
    }, 0);

    if (totalRooms === 0) {
      // No rooms configured, return empty forecast
      const today = startOfDay(new Date());
      const forecast: ForecastDay[] = [];
      for (let i = 0; i < 7; i++) {
        const date = addDays(today, i);
        const label = i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : format(date, 'EEE · MMM d');
        forecast.push({
          date: format(date, 'yyyy-MM-dd'),
          label,
          occupancyPercent: 0,
          arrivals: 0,
          departures: 0,
          inHouse: 0,
          pendingPayments: 0,
        });
      }
      return { success: true, data: forecast };
    }

    // Get today and next 6 days
    const today = startOfDay(new Date());
    const endDate = addDays(today, 7);

    // Fetch all room bookings that overlap with the next 7 days
    const roomBookings = await db
      .select({
        id: bookingsSchema.id,
        startsAt: bookingsSchema.startsAt,
        endsAt: bookingsSchema.endsAt,
        status: bookingsSchema.status,
        totalAmount: bookingsSchema.totalAmount,
        paidAmount: bookingsSchema.paidAmount,
      })
      .from(bookingsSchema)
      .where(
        and(
          eq(bookingsSchema.organizationId, organization.id),
          eq(bookingsSchema.bookingType, 'room'),
          // Bookings that start before the end of the forecast period and end after today
          sql`${bookingsSchema.startsAt} < ${endDate}`,
          sql`(${bookingsSchema.endsAt} IS NULL OR ${bookingsSchema.endsAt} >= ${today})`,
          // Only count active bookings (not cancelled)
          sql`${bookingsSchema.status} != 'cancelled'`,
        ),
      );

    // Calculate forecast for each day
    const forecast: ForecastDay[] = [];
    for (let i = 0; i < 7; i++) {
      const date = addDays(today, i);
      const dateStart = startOfDay(date);
      const dateEnd = addDays(dateStart, 1);

      // Generate label
      let label: string;
      if (i === 0) {
        label = 'Today';
      } else if (i === 1) {
        label = 'Tomorrow';
      } else {
        label = format(date, 'EEE · MMM d');
      }

      // Count arrivals (check-in on this day)
      const arrivals = roomBookings.filter((booking) => {
        const checkIn = startOfDay(booking.startsAt);
        return checkIn.getTime() === dateStart.getTime();
      }).length;

      // Count departures (check-out on this day)
      const departures = roomBookings.filter((booking) => {
        if (!booking.endsAt) {
          return false;
        }
        const checkOut = startOfDay(booking.endsAt);
        return checkOut.getTime() === dateStart.getTime();
      }).length;

      // Count in-house (guests staying over - bookings that span this day)
      const inHouse = roomBookings.filter((booking) => {
        const bookingStart = booking.startsAt;
        const bookingEnd = booking.endsAt || booking.startsAt;
        // Guest is in-house if they checked in before this day and check out after this day starts
        return bookingStart < dateStart && bookingEnd > dateStart;
      }).length;

      // Count occupied rooms (bookings that overlap with this day)
      const occupied = roomBookings.filter((booking) => {
        const bookingStart = booking.startsAt;
        const bookingEnd = booking.endsAt || booking.startsAt;
        // Booking overlaps with this day if it starts before this day ends and ends after this day starts
        return bookingStart < dateEnd && bookingEnd >= dateStart;
      }).length;

      // Calculate occupancy percentage
      const occupancyPercent = totalRooms > 0 ? Math.round((occupied / totalRooms) * 100) : 0;

      // Count pending payments (bookings with balance due that overlap this day)
      const pendingPayments = roomBookings.filter((booking) => {
        const bookingStart = booking.startsAt;
        const bookingEnd = booking.endsAt || booking.startsAt;
        const overlaps = bookingStart < dateEnd && bookingEnd >= dateStart;
        const hasBalance = Number(booking.totalAmount) > Number(booking.paidAmount);
        return overlaps && hasBalance;
      }).length;

      forecast.push({
        date: format(date, 'yyyy-MM-dd'),
        label,
        occupancyPercent,
        arrivals,
        departures,
        inHouse,
        pendingPayments,
      });
    }

    return { success: true, data: forecast };
  } catch (error) {
    console.error('Error fetching 7-day forecast:', error);
    return { success: false, error: 'Failed to fetch forecast data' };
  }
}

export async function getLatestPayments(limit = 3) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: true, data: [] };
    }

    const rows = await db
      .select({
        bookingId: bookingsSchema.id,
        paymentDate: paymentsSchema.paymentDate,
        amount: paymentsSchema.amount,
        currency: paymentsSchema.currency,
        paymentMethod: paymentsSchema.paymentMethod,
        serviceName: catalogItemsSchema.name,
        customerName: customersSchema.name,
      })
      .from(paymentsSchema)
      .innerJoin(bookingsSchema, reportPaymentBookingScope)
      .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
      .innerJoin(customersSchema, eq(bookingsSchema.customerId, customersSchema.id))
      .where(
        and(
          eq(bookingsSchema.organizationId, organization.id),
          inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
        ),
      )
      .orderBy(desc(paymentsSchema.paymentDate))
      .limit(limit);

    const payments = rows.map(row => ({
      id: row.bookingId,
      customer: row.customerName ?? 'Unknown',
      method: mapPaymentMethod(row.paymentMethod),
      amount: parseNumeric(row.amount),
      currency: row.currency,
      paymentDate: row.paymentDate instanceof Date ? row.paymentDate : new Date(row.paymentDate ?? Date.now()),
    }));

    return { success: true, data: payments };
  } catch (error) {
    console.error('Error fetching latest payments:', error);
    return { success: false, error: 'Failed to fetch latest payments' };
  }
}

function recentPaymentScope(organizationId: number) {
  return and(
    eq(bookingsSchema.organizationId, organizationId),
    inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
    eq(paymentsSchema.status, 'succeeded'),
  );
}

function recentPaymentDateCondition(
  period: 'today' | 'last7days' | 'last30days', timezone: string, now: Date,
) {
  const range = reportDateRange(period, timezone, now);
  return range && and(gte(paymentsSchema.paymentDate, range.startDate), lt(paymentsSchema.paymentDate, range.endDate));
}

export async function getPaymentsWithFilters(
  limit = 20,
  offset = 0,
  period?: 'today' | 'last7days' | 'last30days' | 'all',
) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: true, data: [], total: 0 };
    }

    const dateFilter = period && period !== 'all'
      ? recentPaymentDateCondition(period, resolveOrganizationTimezone(organization), new Date())
      : undefined;
    const whereConditions = and(recentPaymentScope(organization.id), dateFilter ?? undefined);

    // Get total count
    const [countResult] = await db
      .select({ count: sql<number>`count(*)` })
      .from(paymentsSchema)
      .innerJoin(bookingsSchema, reportPaymentBookingScope)
      .where(whereConditions);

    const total = Number(countResult?.count ?? 0);

    // Get paginated payments
    const rows = await db
      .select({
        paymentId: paymentsSchema.id,
        bookingId: bookingsSchema.id,
        paymentDate: paymentsSchema.paymentDate,
        amount: paymentsSchema.amount,
        currency: paymentsSchema.currency,
        paymentMethod: paymentsSchema.paymentMethod,
        serviceName: catalogItemsSchema.name,
        customerName: customersSchema.name,
        bookingCode: bookingsSchema.bookingCode,
        // Add raw customer ID for debugging
        customerId: customersSchema.id,
      })
      .from(paymentsSchema)
      .innerJoin(bookingsSchema, reportPaymentBookingScope)
      .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
      .innerJoin(customersSchema, eq(bookingsSchema.customerId, customersSchema.id))
      .where(whereConditions)
      .orderBy(desc(paymentsSchema.paymentDate))
      .limit(limit)
      .offset(offset);

    // Debug logging
    console.log('[getPaymentsWithFilters] Query executed:', {
      period,
      limit,
      offset,
      rowCount: rows.length,
    });

    const payments = rows.map(row => ({
      id: row.paymentId,
      bookingId: row.bookingId,
      customer: row.customerName ?? 'Unknown',
      method: mapPaymentMethod(row.paymentMethod),
      amount: parseNumeric(row.amount),
      currency: row.currency,
      paymentDate: row.paymentDate instanceof Date ? row.paymentDate : new Date(row.paymentDate ?? Date.now()),
      serviceName: row.serviceName,
      bookingCode: row.bookingCode,
    }));

    return {
      success: true,
      data: payments,
      total,
    };
  } catch (error) {
    console.error('Error fetching payments with filters:', error);
    return { success: false, error: 'Failed to fetch payments', data: [], total: 0 };
  }
}

export async function getPaymentCounts() {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return {
        success: true,
        data: {
          today: 0,
          last7days: 0,
          last30days: 0,
          all: 0,
        },
      };
    }

    const now = new Date();
    const timezone = resolveOrganizationTimezone(organization);
    const [counts] = await db
      .select({
        all: sql<number>`count(*)`,
        today: sql<number>`count(*) filter (where ${recentPaymentDateCondition('today', timezone, now)})`,
        last7days: sql<number>`count(*) filter (where ${recentPaymentDateCondition('last7days', timezone, now)})`,
        last30days: sql<number>`count(*) filter (where ${recentPaymentDateCondition('last30days', timezone, now)})`,
      })
      .from(paymentsSchema)
      .innerJoin(bookingsSchema, reportPaymentBookingScope)
      .where(recentPaymentScope(organization.id));

    return {
      success: true,
      data: {
        today: Number(counts?.today ?? 0),
        last7days: Number(counts?.last7days ?? 0),
        last30days: Number(counts?.last30days ?? 0),
        all: Number(counts?.all ?? 0),
      },
    };
  } catch (error) {
    console.error('Error fetching payment counts:', error);
    return {
      success: false,
      error: 'Failed to fetch payment counts',
      data: {
        today: 0,
        last7days: 0,
        last30days: 0,
        all: 0,
      },
    };
  }
}

function bookingSelection() {
  return {
    id: bookingsSchema.id,
    bookingType: bookingsSchema.bookingType,
    startsAt: bookingsSchema.startsAt,
    endsAt: bookingsSchema.endsAt,
    totalAmount: bookingsSchema.totalAmount,
    paidAmount: bookingsSchema.paidAmount,
    balanceDue: bookingsSchema.balanceDue,
    status: bookingsSchema.status,
    notes: bookingsSchema.notes,
    meta: bookingsSchema.meta,
    bookedFor: bookingsSchema.bookingSubject,
    bookingCode: bookingsSchema.bookingCode, // Include booking code in selection
    createdBy: bookingsSchema.createdBy,
    updatedBy: bookingsSchema.updatedBy,
    createdAt: bookingsSchema.createdAt,
    updatedAt: bookingsSchema.updatedAt,
    customerId: customersSchema.id,
    customerName: customersSchema.name,
    customerEmail: customersSchema.email,
    customerPhone: customersSchema.phone,
    serviceId: catalogItemsSchema.id,
    serviceName: catalogItemsSchema.name,
    staffId: staffSchema.id,
    staffName: staffSchema.name,
  };
}

function toDashboardBooking(row: any, timezone: string): DashboardBooking {
  const startsAt: Date = row.startsAt instanceof Date ? row.startsAt : new Date(row.startsAt ?? Date.now());
  const toDateOrNull = (value: unknown): Date | null => {
    if (!value) {
      return null;
    }
    const date = value instanceof Date ? value : new Date(value as string | number);
    return Number.isNaN(date.getTime()) ? null : date;
  };

  const metaRecord = (row.meta && typeof row.meta === 'object' && !Array.isArray(row.meta))
    ? row.meta as Record<string, unknown>
    : {};

  const asRecord = (value: unknown): Record<string, unknown> | null => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
    return null;
  };

  const checkInMeta = asRecord(metaRecord.checkIn);
  const checkOutMeta = asRecord(metaRecord.checkOut);

  const parseNumericLike = (value: unknown): string | null => {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value.toFixed(2);
    }
    if (typeof value === 'string' && value.trim() !== '') {
      return value;
    }
    return null;
  };

  const resolveString = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '')
    ? value
    : null;

  return {
    id: row.id,
    bookingType: row.bookingType ?? 'service',
    appointmentDate: new Date(startsAt),
    appointmentTime: formatInTimeZone(startsAt, timezone, 'h:mm a'),
    appointmentDatetime: new Date(startsAt),
    // Explicit check-in/check-out dates for dashboard/editor UIs
    checkInDate: startsAt,
    checkOutDate: toDateOrNull(row.endsAt),
    totalAmount: row.totalAmount ?? '0',
    paidAmount: row.paidAmount ?? '0',
    balanceDue: row.balanceDue ?? '0',
    status: row.status ?? '',
    notes: row.notes ?? null,
    bookingCode: resolveString(row.bookingCode) ?? null, // Map booking code from database
    checkInAt: toDateOrNull(checkInMeta?.timestamp),
    checkOutAt: toDateOrNull(checkOutMeta?.timestamp),
    adults: typeof checkInMeta?.adults === 'number' ? checkInMeta.adults : null,
    children: typeof checkInMeta?.children === 'number' ? checkInMeta.children : null,
    guestNotes: resolveString(checkInMeta?.guestNotes) ?? null,
    idVerified: typeof checkInMeta?.idVerified === 'boolean' ? checkInMeta.idVerified : null,
    damageFees: parseNumericLike(checkOutMeta?.damageFees),
    damageDescription: resolveString(checkOutMeta?.damageDescription),
    finalNotes: resolveString(checkOutMeta?.finalNotes),
    meta: row.meta ?? null,
    bookedFor: parseStoredBookedFor(row.bookedFor),
    createdBy: resolveString(row.createdBy) ?? null,
    updatedBy: resolveString(row.updatedBy) ?? null,
    createdAt: row.createdAt instanceof Date ? row.createdAt : (row.createdAt ? new Date(row.createdAt) : null),
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt : (row.updatedAt ? new Date(row.updatedAt) : null),
    customer: {
      id: row.customerId,
      name: row.customerName ?? 'Unknown',
      email: row.customerEmail ?? null,
      phone: row.customerPhone ?? null,
    },
    service: {
      id: row.serviceId,
      name: row.serviceName ?? 'Unknown',
    },
    staff: {
      id: row.staffId ?? null,
      name: row.staffName ?? null,
    },
  };
}

function normalizeStatus(status: string | null | undefined): string {
  return (status ?? '')
    .toLowerCase()
    .replace(/\s+/g, '_')
    .replace(/-+/g, '_');
}

function parseNumeric(value: string | number | null | undefined): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0;
  }

  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  return 0;
}

function formatTimeFromDate(date: Date): string {
  return date.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
}

async function sumPaidAmount(whereClause: any): Promise<number> {
  const [row] = await db
    .select({ total: sql<number>`COALESCE(SUM((${bookingsSchema.paidAmount})::numeric), 0)` })
    .from(bookingsSchema)
    .where(whereClause);
  return parseNumeric(row?.total ?? 0);
}

async function getActiveStaffCount(organizationId: number): Promise<number> {
  const rows = await db
    .select({ isAvailable: staffSchema.isAvailable })
    .from(staffSchema)
    .where(eq(staffSchema.organizationId, organizationId));

  return rows.filter(staff => Boolean(staff.isAvailable)).length;
}

function mapPaymentMethod(method: string | null | undefined): string {
  const value = (method ?? '').toLowerCase();
  if (onlinePaymentMethod.test(value)) {
    return 'online';
  }
  if (transferPaymentMethod.test(value)) {
    return 'transfer/pos';
  }
  return 'cash';
}

function defaultDashboardData(): DashboardData {
  return {
    stats: {
      todayRevenue: 0,
      revenueChange: 0,
      activeStaffCount: 0,
      todayAppointmentsCount: 0,
      completedCount: 0,
      upcomingCount: 0,
      outstandingBalancesAmount: 0,
      outstandingBalancesCount: 0,
      storedBalancesByCurrency: [],
      storedBalancesUnknownCount: 0,
      cancellationsCount: 0,
      noShowCount: 0,
      cancelledCount: 0,
    },
    completedAppointments: [],
    upcomingAppointments: [],
    outstandingBalances: [],
    cancellations: [],
    organization: null,
  };
}

function defaultPaymentStats(): PaymentStats {
  return {
    collections: {
      today: { currencies: [], unresolvedCount: 0 },
      last7days: { currencies: [], unresolvedCount: 0 },
      last30days: { currencies: [], unresolvedCount: 0 },
    },
    collectionMethodsToday: [],
    collectionServicesToday: [],
    serviceRefundSummary: emptyServiceRefundSummary(),
    todayRevenue: 0,
    todayChange: 0,
    last7DaysRevenue: 0,
    last7DaysChange: 0,
    thisMonthRevenue: 0,
    thisMonthChange: 0,
    pendingPayments: 0,
    pendingPaymentsCount: 0,
    todayRefunds: 0,
    todayRefundsCount: 0,
    pendingRefunds: 0,
    pendingRefundsCount: 0,
    historicalRoomRefunds: { processedToday: 0, pending: 0 },
    revenueByService: [],
    revenueByMethod: [],
    revenueTrends: {
      daily: [],
      weekly: [],
      monthly: [],
    },
  };
}

function defaultReportsData(): ReportsData {
  return {
    transactions: [],
    pagination: { page: 1, pageSize: 25, totalCount: 0, totalPages: 0 },
    summary: {
      totalRevenue: 0,
      appointments: 0,
      refunds: 0,
    },
    analytics: {
      totalCount: 0,
      unresolvedCount: 0,
      netReceipts: null,
      collections: [],
    },
  };
}

function fallbackDashboardBooking(): DashboardBooking {
  const now = new Date();
  return {
    id: 0,
    bookingType: 'service',
    appointmentDate: now,
    appointmentTime: formatTimeFromDate(now),
    appointmentDatetime: now,
    totalAmount: '0',
    paidAmount: '0',
    balanceDue: '0',
    status: 'unknown',
    notes: null,
    bookingCode: null,
    checkInAt: null,
    checkOutAt: null,
    adults: null,
    children: null,
    guestNotes: null,
    idVerified: null,
    damageFees: null,
    damageDescription: null,
    finalNotes: null,
    meta: null,
    bookedFor: null,
    createdBy: null,
    updatedBy: null,
    createdAt: null,
    updatedAt: null,
    customer: {
      id: 0,
      name: 'Unknown',
      email: null,
      phone: null,
    },
    service: {
      id: 0,
      name: 'Unknown',
    },
    staff: {
      id: null,
      name: null,
    },
  };
}

type ManualBookingPayload = {
  bookingType: 'service' | 'room';
  customerName: string;
  customerEmail?: string | null;
  customerPhone?: string | null;
  customerId?: number; // If provided, use this customer directly instead of lookup
  /**
   * Service bookings only. Create-time subject (flat snapshot).
   * Prefer `bookedFor: { name, ... }`. `bookedForName` is a UI convenience
   * mapped to `{ name }` then validated when `bookedFor` is omitted.
   */
  bookedFor?: BookingSubjectSnapshot | null;
  bookedForName?: string | null;
  // Service booking fields
  serviceName?: string;
  staffName?: string;
  time?: string;
  appointmentDate?: string;
  // Room booking fields
  roomType?: string;
  checkIn?: string;
  checkOut?: string;
  adults?: number;
  children?: number;
  guestIdNumber?: string;
  // Common fields
  totalPrice: number;
  amountPaid: number;
  status: 'pending' | 'completed' | 'upcoming' | 'checked_in';
  adminNotes?: string | null;
  extras?: Array<{
    extraId: number | string;
    name: string;
    price: number;
    chargeType: 'per_night' | 'per_person' | 'one_time';
    quantity: number;
  }>;
};

/**
 * Update booking payload.
 *
 * Service subject (`bookedFor`) — full snapshot replacement when supplied:
 * - omitted (`undefined`) — preserve complete stored snapshot
 * - `null` — clear (no explicit subject)
 * - object — replace completely (dashboard name edits re-submit full flat subject)
 *
 * Do not send `bookedFor` on ordinary edits (time/staff/price/notes).
 */
export type UpdateBookingPayload = {
  rescheduleOverrideReason?: string;
  expectedRevision?: string;
  customerName?: string;
  customerEmail?: string | null;
  customerPhone?: string | null;
  bookedFor?: BookingSubjectSnapshot | null;
  // Service booking fields
  serviceName?: string;
  staffName?: string;
  time?: string;
  // Room booking fields
  roomType?: string;
  checkIn?: string;
  checkOut?: string;
  adults?: number;
  children?: number;
  // Common fields
  totalPrice?: number;
  amountPaid?: number;
  adminNotes?: string | null;
  extras?: Array<{
    extraId: number | string;
    name: string;
    price: number;
    chargeType: 'per_night' | 'per_person' | 'one_time';
    quantity: number;
  }>;
};

export async function updateBooking(bookingId: number, payload: UpdateBookingPayload) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return { success: false, error: 'Unauthorized' };
    }

    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    const predicate = and(
      eq(bookingsSchema.id, bookingId),
      eq(bookingsSchema.organizationId, organization.id),
      inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
    );
    const [booking] = await db.select().from(bookingsSchema).where(predicate).limit(1);
    if (!booking) {
      return { success: false, error: 'Booking not found' };
    }

    if (booking.bookingType !== 'service') {
      return await applyBookingEdit(booking, organization, userId, payload);
    }

    return await db.transaction(async (tx) => {
      await lockBookingRowForUpdate(tx, bookingId, organization.id);
      const [locked] = await tx.select().from(bookingsSchema).where(and(
        predicate,
        eq(bookingsSchema.bookingType, 'service'),
      )).limit(1);
      if (!locked) {
        return { success: false, error: 'Booking not found' };
      }
      if (payload.expectedRevision !== toProviderRevision(locked.updatedAt)) {
        return { success: false, stale: true, error: 'Booking has changed. Reload and review it before saving.' };
      }
      return applyBookingEdit(locked, organization, userId, payload, tx);
    });
  } catch (error) {
    console.error('Error updating booking:', error);
    return { success: false, error: 'Failed to update booking' };
  }
}

async function findOrCreateManualService(
  tx: SchedulingTx, organizationId: number, name: string, price: number,
  orgLock?: 'no key update',
) {
  await lockServiceCatalogue(tx, organizationId, orgLock);
  const services = await tx.select().from(catalogItemsSchema).where(and(
    organizationServiceScope(organizationId), eq(catalogItemsSchema.isActive, true),
  ));
  const key = servicePhraseKey(name);
  const matches = services.filter(service => servicePhraseKey(service.name) === key);
  if (matches.length === 1) return { id: matches[0]!.id };
  const nameCounts = new Map<string, number>();
  for (const service of services) {
    const phrase = servicePhraseKey(service.name);
    nameCounts.set(phrase, (nameCounts.get(phrase) ?? 0) + 1);
  }
  const qualified = services.filter(service => (
    (nameCounts.get(servicePhraseKey(service.name)) ?? 0) > 1
      && servicePhraseKey(qualifyServiceName(service.name, service.config.category)) === key
  ));
  if (matches.length > 1 || qualified.length > 1) {
    return { error: 'Multiple active services have that name. Enter the service name with its category in parentheses.' };
  }
  if (qualified.length === 1) return { id: qualified[0]!.id };
  const conflict = serviceLabelConflict([
    ...services.map(service => ({ name: service.name, category: service.config.category })),
    { name, category: null },
  ]);
  if (conflict) return { error: conflict };

  const [created] = await tx.insert(catalogItemsSchema).values({
    organizationId, type: 'service', name, config: { price }, isActive: true,
  }).returning({ id: catalogItemsSchema.id });
  return created ?? { error: 'Failed to create catalog item' };
}

async function applyBookingEdit(
  booking: typeof bookingsSchema.$inferSelect,
  organization: NonNullable<Awaited<ReturnType<typeof getOrganization>>>,
  userId: string,
  payload: UpdateBookingPayload,
  tx?: SchedulingTx,
) {
  const executor = tx ?? db;
  const bookingId = booking.id;
  // Only allow editing upcoming bookings (status = 'pending' or 'upcoming')
  const normalizedStatus = booking.status.toLowerCase();
  if (normalizedStatus !== 'pending' && normalizedStatus !== 'upcoming'
    && !(booking.bookingType === 'service' && normalizedStatus === 'confirmed')) {
    return { success: false, error: 'Only upcoming bookings can be edited' };
  }

  const now = booking.bookingType === 'service'
    ? new Date(Math.max(Date.now(), booking.updatedAt.getTime() + 1))
    : new Date();
  const updates: Record<string, unknown> = {
    updatedBy: userId,
    updatedAt: now,
  };

  if (booking.bookingType === 'service' && payload.time) {
    const originalStart = new Date(booking.startsAt);
    const originalEnd = new Date(booking.endsAt);
    const timezone = resolveOrganizationTimezone(organization);
    if (payload.time !== formatInTimeZone(originalStart, timezone, 'HH:mm')) {
      const options = scheduleInstants(scheduleDate(originalStart, timezone), payload.time, timezone);
      const start = options.length === 1 ? options[0] : undefined;
      if (!start) return { success: false, error: 'Choose an unambiguous local booking time.' };
      updates.startsAt = start;
      updates.endsAt = new Date(start.getTime() + originalEnd.getTime() - originalStart.getTime());
    }
  }

  if (booking.bookingType === 'room' && (payload.checkIn || payload.checkOut)) {
    const timezone = resolveOrganizationTimezone(organization);
    const originalStart = new Date(booking.startsAt);
    const originalEnd = new Date(booking.endsAt);
    const checkIn = payload.checkIn === scheduleDate(originalStart, timezone) ? undefined : payload.checkIn;
    const checkOut = payload.checkOut === scheduleDate(originalEnd, timezone) ? undefined : payload.checkOut;
    const dates = await bindReservationDates({
      organization_id: organization.id, check_in: checkIn, check_out: checkOut,
    });
    const startsAt = checkIn ? new Date(dates.check_in!) : originalStart;
    const endsAt = checkOut ? new Date(dates.check_out!) : originalEnd;
    if ((checkIn && dates.check_in?.length === 10)
      || (checkOut && dates.check_out?.length === 10)
      || !(startsAt < endsAt)) {
      return { success: false, error: 'Choose valid local check-in and check-out times.' };
    }
    if (startsAt.getTime() !== originalStart.getTime()) updates.startsAt = startsAt;
    if (endsAt.getTime() !== originalEnd.getTime()) updates.endsAt = endsAt;
  }

  const bookedFor = booking.bookingType === 'service' && payload.bookedFor !== undefined
    ? resolveBookedForColumnUpdate(payload.bookedFor)
    : undefined;
  if (bookedFor && !bookedFor.ok) {
    return { success: false, error: bookedFor.error };
  }

  // Update staff if service booking
  if (booking.bookingType === 'service' && payload.staffName) {
    const [staff] = await executor
      .select()
      .from(staffSchema)
      .where(
        and(
          eq(staffSchema.organizationId, organization.id),
          eq(staffSchema.name, payload.staffName.trim()),
        ),
      )
      .limit(1);
    if (!staff) return { success: false, error: 'Staff member was not found.' };
    updates.staffId = staff.id;
  }

  const serviceIntervalChanged = booking.bookingType === 'service'
    && (updates.startsAt !== undefined || (updates.staffId !== undefined && updates.staffId !== booking.staffId));
  const overrideReason = payload.rescheduleOverrideReason?.trim();
  if (payload.rescheduleOverrideReason !== undefined && (!overrideReason || !serviceIntervalChanged)) {
    return { success: false, error: 'An override requires a reason and a changed service schedule.' };
  }

  if (serviceIntervalChanged) {
    if (!RESCHEDULABLE_STATUSES.some(status => status === normalizedStatus) || booking.startsAt <= new Date()) {
      return { success: false, error: 'Only future confirmed or upcoming appointments can be moved.' };
    }
    if (payload.serviceName || payload.roomType || payload.extras !== undefined
      || payload.totalPrice !== undefined || payload.amountPaid !== undefined) {
      return { success: false, error: 'Save service or price edits separately from a schedule change.' };
    }
    const finalStaffId = typeof updates.staffId === 'number' ? updates.staffId : booking.staffId;
    if (!tx || !finalStaffId) return { success: false, error: 'Assigned staff is required.' };
    if (overrideReason && organization.userId !== userId) {
      const [operator] = await tx.select({ role: organizationMembersSchema.role })
        .from(organizationMembersSchema)
        .where(and(
          eq(organizationMembersSchema.organizationId, organization.id),
          eq(organizationMembersSchema.clerkUserId, userId),
          inArray(organizationMembersSchema.role, ['owner', 'admin']),
        ))
        .limit(1);
      if (!operator) return { success: false, error: 'You cannot override rescheduling policy.' };
    }

    const staffIds = booking.staffId ? [booking.staffId, finalStaffId] : [finalStaffId];
    await acquireServiceStaffSchedulingLocks(tx, organization.id, staffIds);
    const validation = await validateServiceStaffInterval(tx, {
      organizationId: organization.id,
      staffId: finalStaffId,
      startsAt: updates.startsAt instanceof Date ? updates.startsAt : booking.startsAt,
      endsAt: updates.endsAt instanceof Date ? updates.endsAt : booking.endsAt,
      timezone: resolveOrganizationTimezone(organization),
      excludeBookingId: booking.id,
      reschedule: {
        serviceId: booking.catalogItemId,
        originalStartsAt: booking.startsAt,
        overridePolicy: Boolean(overrideReason),
      },
    });
    if (!validation.ok) return { success: false, error: validation.error.message };
    if (overrideReason) {
      await tx.insert(auditLogsSchema).values({
        organizationId: organization.id,
        action: 'reschedule_policy_override',
        entityType: 'booking',
        entityId: booking.id,
        userId,
        metadata: { reason: overrideReason, decision: 'override' },
      });
    }
  } else if (normalizedStatus === 'confirmed') {
    return { success: false, error: 'Only upcoming bookings can be edited' };
  }

  // Update existing customer record if provided (do not create new customer or change customer_id)
  if (payload.customerName || payload.customerEmail !== undefined || payload.customerPhone !== undefined) {
    // Get the existing customer to preserve values not being updated
    const [existingCustomer] = await executor
      .select()
      .from(customersSchema)
      .where(
        and(
          eq(customersSchema.id, booking.customerId),
          eq(customersSchema.organizationId, organization.id),
        ),
      )
      .limit(1);

    if (existingCustomer) {
      // Normalize phone to E.164 if provided
      let normalizedPhone = existingCustomer.phone;
      if (payload.customerPhone !== undefined) {
        const trimmed = payload.customerPhone?.trim() || null;
        // If already in E.164 format, use as-is; otherwise keep existing
        if (trimmed && trimmed.startsWith('+')) {
          normalizedPhone = trimmed;
        } else if (trimmed === null || trimmed === '') {
          normalizedPhone = null;
        }
        // If trimmed but not E.164, keep existing phone (frontend should send E.164)
      }

      // Update the existing customer record linked to this booking
      await executor
        .update(customersSchema)
        .set({
          name: payload.customerName ? toNamecase(payload.customerName) : existingCustomer.name,
          email: payload.customerEmail !== undefined ? (payload.customerEmail?.trim() || null) : existingCustomer.email,
          phone: normalizedPhone,
          updatedAt: now,
        })
        .where(
          and(
            eq(customersSchema.id, booking.customerId),
            eq(customersSchema.organizationId, organization.id),
          ),
        );
    }
    // Note: We do NOT update booking.customerId - it remains fixed
  }

  // Service bookings: update booked_for only when explicitly supplied.
  // omitted → preserve; null → clear; object → full replace (flat subject).
  if (bookedFor) {
    if (bookedFor.value) {
      const { name, ...subject } = bookedFor.value;
      if (typeof name === 'string') {
        const [contactRow] = await executor
          .select({ name: customersSchema.name })
          .from(customersSchema)
          .where(
            and(
              eq(customersSchema.id, booking.customerId),
              eq(customersSchema.organizationId, organization.id),
            ),
          )
          .limit(1);

        const normalized = buildBookedForFromRecipientName(name, contactRow?.name ?? '');
        if (typeof normalized?.name === 'string') {
          subject.name = normalized.name;
        }
      }
      updates.bookingSubject = Object.keys(subject).length > 0 ? subject : null;
    } else {
      updates.bookingSubject = null;
    }
  }

  if (tx && booking.bookingType === 'service' && payload.serviceName) {
    const result = await findOrCreateManualService(
      tx, organization.id, payload.serviceName.trim() || 'Manual service',
      payload.totalPrice || parseNumeric(booking.totalAmount),
    );
    if ('error' in result) return { success: false, error: result.error };
    updates.catalogItemId = result.id;
  } else if (booking.bookingType === 'room' && (payload.serviceName || payload.roomType)) {
    const itemName = payload.roomType?.trim() || 'Manual room';
    const itemType = 'reservation';
    const itemCanonical = 'room';

    const [existingItem] = await executor
      .select()
      .from(catalogItemsSchema)
      .where(
        and(
          eq(catalogItemsSchema.organizationId, organization.id),
          eq(catalogItemsSchema.type, itemType),
          eq(catalogItemsSchema.name, itemName),
          eq(catalogItemsSchema.canonicalKey, itemCanonical),
        ),
      )
      .limit(1);

    if (existingItem) {
      updates.catalogItemId = existingItem.id;
      if (booking.bookingType === 'room') {
        updates.roomId = existingItem.id;
      }
    } else {
      // Create new catalog item if needed
      const [newItem] = await executor
        .insert(catalogItemsSchema)
        .values({
          organizationId: organization.id,
          type: itemType,
          canonicalKey: itemCanonical,
          name: itemName,
          config: { pricePerNight: payload.totalPrice || parseNumeric(booking.totalAmount) },
          isActive: true,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (newItem) {
        updates.catalogItemId = newItem.id;
        if (booking.bookingType === 'room') {
          updates.roomId = newItem.id;
        }
      }
    }
  }

  // Update totals
  let totalAmount = parseNumeric(booking.totalAmount);
  let paidAmount = parseNumeric(booking.paidAmount);

  if (payload.totalPrice !== undefined) {
    totalAmount = Number(payload.totalPrice.toFixed(2));
  }
  if (payload.amountPaid !== undefined) {
    paidAmount = Number(payload.amountPaid.toFixed(2));
  }

  const amountsEdited = payload.totalPrice !== undefined || payload.amountPaid !== undefined;
  const balanceDue = booking.bookingType === 'service' && !amountsEdited
    ? parseNumeric(booking.balanceDue)
    : Math.max(0, totalAmount - paidAmount);
  if (booking.bookingType === 'room' || payload.totalPrice !== undefined) {
    updates.totalAmount = totalAmount.toFixed(2);
  }
  if (booking.bookingType === 'room' || payload.amountPaid !== undefined) {
    updates.paidAmount = paidAmount.toFixed(2);
  }
  if (booking.bookingType === 'room' || amountsEdited) {
    updates.balanceDue = balanceDue.toFixed(2);
  }

  // Update meta
  const meta = (booking.meta ?? {}) as Record<string, unknown>;
  const nextMeta = { ...meta };

  if (payload.extras && payload.extras.length > 0) {
    if (booking.bookingType === 'service') {
      nextMeta.addons = payload.extras.map(extra => ({
        id: typeof extra.extraId === 'number' ? extra.extraId : null,
        name: extra.name,
        price: extra.price,
        quantity: extra.quantity,
      }));
    } else {
      nextMeta.extras = payload.extras.map(extra => ({
        id: typeof extra.extraId === 'number' ? extra.extraId : null,
        name: extra.name,
        price: extra.price,
        quantity: extra.quantity,
      }));
    }
  }

  if (payload.adults !== undefined || payload.children !== undefined) {
    const adults = payload.adults ?? 0;
    const children = payload.children ?? 0;
    nextMeta.guests = adults + children;
  }

  if (booking.bookingType === 'room' || payload.extras?.length
    || payload.adults !== undefined || payload.children !== undefined) {
    updates.meta = nextMeta;
  }

  // Update notes
  if (payload.adminNotes !== undefined) {
    updates.notes = payload.adminNotes?.trim() || 'Manual booking updated from dashboard.';
  }

  // Check for room booking conflicts before updating (exclude current booking)
  if (booking.bookingType === 'room' && (updates.roomId !== undefined || updates.startsAt !== undefined || updates.endsAt !== undefined)) {
    const currentRoomId = typeof booking.catalogItemId === 'number' ? booking.catalogItemId : null;
    const finalRoomId = updates.roomId !== undefined ? (typeof updates.roomId === 'number' ? updates.roomId : currentRoomId) : currentRoomId;

    const currentStartsAt = booking.startsAt instanceof Date ? booking.startsAt : new Date(booking.startsAt);
    const currentEndsAt = booking.endsAt instanceof Date ? booking.endsAt : new Date(booking.endsAt);
    const finalStartsAt = updates.startsAt !== undefined
      ? (updates.startsAt instanceof Date ? updates.startsAt : (typeof updates.startsAt === 'string' || typeof updates.startsAt === 'number' ? new Date(updates.startsAt) : currentStartsAt))
      : currentStartsAt;
    const finalEndsAt = updates.endsAt !== undefined
      ? (updates.endsAt instanceof Date ? updates.endsAt : (typeof updates.endsAt === 'string' || typeof updates.endsAt === 'number' ? new Date(updates.endsAt) : currentEndsAt))
      : currentEndsAt;

    // Only check for conflicts if values are actually changing
    const roomChanged = updates.roomId !== undefined && updates.roomId !== currentRoomId;
    const datesChanged = (updates.startsAt !== undefined && finalStartsAt.getTime() !== currentStartsAt.getTime())
      || (updates.endsAt !== undefined && finalEndsAt.getTime() !== currentEndsAt.getTime());

    if (finalRoomId && Number.isFinite(finalRoomId) && (roomChanged || datesChanged)) {
      // Check for overlapping bookings with the same room, excluding the current booking
      const conflictingBookings = await executor
        .select({ id: bookingsSchema.id })
        .from(bookingsSchema)
        .where(
          and(
            eq(bookingsSchema.organizationId, organization.id),
            eq(bookingsSchema.bookingType, 'room'),
            eq(bookingsSchema.roomId, finalRoomId),
            ne(bookingsSchema.id, bookingId), // Exclude current booking
            sql`tstzrange(${bookingsSchema.startsAt}, ${bookingsSchema.endsAt}, '[)') && tstzrange(${sql.raw(`'${finalStartsAt.toISOString()}'::timestamptz`)}, ${sql.raw(`'${finalEndsAt.toISOString()}'::timestamptz`)}, '[)')`, // Overlapping time ranges
          ),
        )
        .limit(1);

      if (conflictingBookings.length > 0) {
        return { success: false, error: 'This room is already booked for the selected dates. Please choose different dates or a different room.' };
      }
    }
  }

  await executor.update(bookingsSchema).set(updates).where(
    and(eq(bookingsSchema.id, bookingId), eq(bookingsSchema.organizationId, organization.id)),
  );

  // Update payment record if amount paid changed
  if (payload.amountPaid !== undefined && paidAmount !== parseNumeric(booking.paidAmount)) {
    const paymentDiff = paidAmount - parseNumeric(booking.paidAmount);
    if (paymentDiff > 0) {
      // Add new payment record for the difference
      await executor.insert(paymentsSchema).values({
        organizationId: organization.id,
        bookingType: booking.bookingType,
        bookingId,
        amount: paymentDiff.toFixed(2),
        amountMinor: Math.round(paymentDiff * 100),
        currency: 'USD',
        paymentMethod: 'cash',
        paymentDate: now,
        reference: `EDIT-${bookingId}-${Date.now()}`,
        status: 'succeeded',
        raw: { source: 'booking_edit' },
        notes: 'Payment updated during booking edit',
        createdBy: userId,
        updatedBy: userId,
        createdAt: now,
        updatedAt: now,
      });
    }
  }

  return {
    success: true,
    data: {
      bookingId,
      totalAmount,
      paidAmount,
      balanceDue,
    },
  };
}

export async function createManualBooking(payload: ManualBookingPayload) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return { success: false, error: 'Unauthorized' };
    }

    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    // Validate the intended interval before mutating related records.
    const now = new Date();
    let startsAt: Date;
    let endsAt: Date;

    if (payload.bookingType === 'service') {
      const timezone = resolveOrganizationTimezone(organization);
      const today = scheduleDate(now, timezone);
      const date = payload.appointmentDate === undefined ? today : payload.appointmentDate;
      if (payload.appointmentDate !== undefined && (typeof date !== 'string'
        || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date < today || !payload.time)) {
        return { success: false, error: 'Choose an appointment date and time today or later.' };
      }
      const options = payload.time ? scheduleInstants(date, payload.time, timezone) : [now];
      if (options.length !== 1) return { success: false, error: 'Choose an unambiguous local booking date and time.' };
      startsAt = options[0]!;
      endsAt = startsAt;
    } else if (payload.bookingType === 'room' && payload.checkIn && payload.checkOut) {
      const dates = await bindReservationDates({
        organization_id: organization.id, check_in: payload.checkIn, check_out: payload.checkOut,
      });
      startsAt = new Date(dates.check_in);
      endsAt = new Date(dates.check_out);
      if (dates.check_in.length === 10 || dates.check_out.length === 10 || !(startsAt < endsAt)) {
        return { success: false, error: 'Choose valid local check-in and check-out times.' };
      }
    } else {
      startsAt = new Date();
      endsAt = new Date(startsAt.getTime() + 60 * 60 * 1000);
    }

    if (payload.bookingType !== 'service') {
      return await persistManualBooking(payload, organization, userId, now, startsAt, endsAt);
    }
    return await db.transaction(async (tx) => {
      const result = await persistManualBooking(payload, organization, userId, now, startsAt, endsAt, tx);
      if (!result.success) throw new ManualBookingRejected(result.error);
      return result;
    });
  } catch (error) {
    if (error instanceof ManualBookingRejected) return { success: false, error: error.message };
    console.error('Error creating manual booking:', error);
    return { success: false, error: 'Failed to create manual booking' };
  }
}

class ManualBookingRejected extends Error {}

async function persistManualBooking(
  payload: ManualBookingPayload,
  organization: NonNullable<Awaited<ReturnType<typeof getOrganization>>>,
  userId: string,
  now: Date,
  startsAt: Date,
  endsAt: Date,
  tx?: SchedulingTx,
) {
  const executor = tx ?? db;
  // Acquire the staff fence before customer, catalogue and booking-code writes.
  let staffId: number | null = null;
  if (payload.bookingType === 'service' && payload.staffName) {
    const [staff] = await executor
      .select()
      .from(staffSchema)
      .where(
        and(
          eq(staffSchema.organizationId, organization.id),
          eq(staffSchema.name, payload.staffName.trim()),
        ),
      )
      .limit(1);
    if (staff) {
      staffId = staff.id;
    } else {
      if (tx) await lockServiceCatalogueTable(tx);
      // Create staff if not found
      const [newStaff] = await executor
        .insert(staffSchema)
        .values({
          organizationId: organization.id,
          name: payload.staffName.trim(),
          role: 'Staff',
          isAvailable: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .returning();
      if (newStaff) {
        staffId = newStaff.id;
      }
    }
  }
  if (tx && staffId) {
    await acquireServiceStaffSchedulingLocks(tx, organization.id, [staffId]);
  }

  // 1. Find or create customer
  let customer: CustomerRecord;
  if (payload.customerId) {
    // If customerId is provided, use it directly (customer was selected from search)
    const [foundCustomer] = await executor
      .select()
      .from(customersSchema)
      .where(
        and(
          eq(customersSchema.id, payload.customerId),
          eq(customersSchema.organizationId, organization.id),
        ),
      )
      .limit(1);

    if (!foundCustomer) {
      return { success: false as const, error: 'Customer not found' };
    }

    customer = foundCustomer;
  } else {
    // No customerId provided, find or create by email/phone
    const result = await upsertCustomer({
      organizationId: organization.id,
      name: toNamecase(payload.customerName),
      email: payload.customerEmail?.trim() || undefined,
      phone: payload.customerPhone?.trim() || undefined,
    }, executor);
    customer = result.customer;
  }

  // 2. Find or create catalog item (service or room)
  let catalogItemId: number;
  if (tx) {
    const result = await findOrCreateManualService(
      tx, organization.id, payload.serviceName?.trim() || 'Manual service', payload.totalPrice, 'no key update',
    );
    if ('error' in result) return { success: false as const, error: result.error };
    catalogItemId = result.id;
  } else {
    const itemName = payload.roomType?.trim() || 'Manual room';
    const itemType = 'reservation';
    const itemCanonical = 'room';
    const [existingItem] = await db
      .select()
      .from(catalogItemsSchema)
      .where(
        and(
          eq(catalogItemsSchema.organizationId, organization.id),
          eq(catalogItemsSchema.type, itemType),
          eq(catalogItemsSchema.name, itemName),
          eq(catalogItemsSchema.canonicalKey, itemCanonical),
        ),
      )
      .limit(1);

    if (existingItem) {
      catalogItemId = existingItem.id;
    } else {
      const [newItem] = await db
        .insert(catalogItemsSchema)
        .values({
          organizationId: organization.id,
          type: itemType,
          canonicalKey: itemCanonical,
          name: itemName,
          config: { pricePerNight: payload.totalPrice },
          isActive: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .returning();
      if (!newItem) {
        return { success: false as const, error: 'Failed to create catalog item' };
      }
      catalogItemId = newItem.id;
    }
  }

  // 5. Generate booking code (transactional, sequential per organization)
  const bookingCode = tx
    ? await generateSequentialBookingCodeInTx(tx, organization.id)
    : await generateSequentialBookingCode(organization.id);

  // 6. Build meta object
  const meta: Record<string, unknown> = {
    createdFrom: 'dashboard_manual',
    hold_expires_at: now.toISOString(),
    // Store booker/contact information (person managing the booking)
    booked_by: {
      name: payload.customerName.trim(),
      ...(payload.customerEmail?.trim() && { email: payload.customerEmail.trim() }),
      ...(payload.customerPhone?.trim() && { phone: payload.customerPhone.trim() }),
    },
  };

  if (payload.bookingType === 'service') {
    if (staffId) {
      meta.staff_id = staffId;
    }
    if (payload.extras && payload.extras.length > 0) {
      meta.addons = payload.extras.map(extra => ({
        id: typeof extra.extraId === 'number' ? extra.extraId : null,
        name: extra.name,
        price: extra.price,
        quantity: extra.quantity,
      }));
    }
  } else {
    meta.room_id = catalogItemId;
    if (payload.extras && payload.extras.length > 0) {
      meta.extras = payload.extras.map(extra => ({
        id: typeof extra.extraId === 'number' ? extra.extraId : null,
        name: extra.name,
        price: extra.price,
        quantity: extra.quantity,
      }));
    }
    if (payload.adults !== undefined) {
      meta.guests = payload.adults + (payload.children || 0);
    }
    if (payload.guestIdNumber) {
      meta.guestIdNumber = payload.guestIdNumber;
    }
  }

  // 6. Determine status
  // Map UI status to database status: 'upcoming' -> 'pending', 'checked_in' -> 'checked_in', 'completed' -> 'completed'
  const status = payload.status === 'checked_in' ? 'checked_in' : payload.status === 'completed' ? 'completed' : 'pending';

  // Initialize room_id for room bookings
  let selectedRoomId: number | null = null;

  // 6.5. Check for room conflicts and select available room_id (for room bookings only)
  if (payload.bookingType === 'room' && catalogItemId) {
    // Fetch the catalog item to get inventory count
    const [roomType] = await db
      .select({
        id: catalogItemsSchema.id,
        name: catalogItemsSchema.name,
        config: catalogItemsSchema.config,
      })
      .from(catalogItemsSchema)
      .where(
        and(
          eq(catalogItemsSchema.id, catalogItemId),
          eq(catalogItemsSchema.organizationId, organization.id),
          eq(catalogItemsSchema.type, 'reservation'),
          eq(catalogItemsSchema.canonicalKey, 'room'),
        ),
      )
      .limit(1);

    if (!roomType) {
      return { success: false as const, error: 'Room type not found' };
    }

    // Get inventory count from config (default to 1 if not set)
    const config = (roomType.config ?? {}) as Record<string, unknown>;
    const inventoryCount = typeof config.inventoryCount === 'number'
      ? Math.max(1, config.inventoryCount)
      : 1;

    // Count all active bookings for this room type with overlapping dates
    // We need to check:
    // 1. For inventory = 1: room_id = catalogItemId
    // 2. For inventory > 1: room_id in range [catalogItemId * 1000, catalogItemId * 1000 + inventoryCount)
    //    OR room_id = catalogItemId (for backwards compatibility with old bookings)
    const roomIdBase = catalogItemId * 1000;
    const roomIdConditions = inventoryCount === 1
      ? eq(bookingsSchema.roomId, catalogItemId)
      : sql`(${bookingsSchema.roomId} = ${catalogItemId} OR (${bookingsSchema.roomId} >= ${roomIdBase} AND ${bookingsSchema.roomId} < ${roomIdBase + inventoryCount}))`;

    const conflictingBookings = await db
      .select({
        id: bookingsSchema.id,
        customerName: customersSchema.name,
        startsAt: bookingsSchema.startsAt,
        endsAt: bookingsSchema.endsAt,
        status: bookingsSchema.status,
        roomId: bookingsSchema.roomId,
      })
      .from(bookingsSchema)
      .innerJoin(customersSchema, eq(bookingsSchema.customerId, customersSchema.id))
      .where(
        and(
          eq(bookingsSchema.organizationId, organization.id),
          eq(bookingsSchema.bookingType, 'room'),
          roomIdConditions,
          // Check for overlapping time ranges
          // A booking overlaps if: existing.startsAt < new.endsAt AND existing.endsAt > new.startsAt
          and(
            lt(bookingsSchema.startsAt, endsAt),
            gt(bookingsSchema.endsAt, startsAt),
          ),
          // Only check active bookings (not cancelled or completed)
          notInArray(bookingsSchema.status, ['cancelled', 'completed', 'no-show']),
        ),
      );

    const bookingsCount = conflictingBookings.length;

    // Debug logging
    if (process.env.NODE_ENV === 'development') {
      console.log('[Room Conflict Check]', {
        roomTypeName: roomType.name,
        inventoryCount,
        bookingsCount,
        newBookingDates: {
          startsAt: startsAt.toISOString(),
          endsAt: endsAt.toISOString(),
        },
        conflictingBookings: conflictingBookings.map(b => ({
          id: b.id,
          customerName: b.customerName,
          startsAt: b.startsAt instanceof Date ? b.startsAt.toISOString() : new Date(b.startsAt).toISOString(),
          endsAt: b.endsAt instanceof Date ? b.endsAt.toISOString() : new Date(b.endsAt).toISOString(),
          status: b.status,
        })),
      });
    }

    // Check if room type is fully booked (bookings count >= inventory)
    if (bookingsCount >= inventoryCount && conflictingBookings.length > 0) {
      // If fully booked, show a helpful error message
      const conflict = conflictingBookings[0];
      if (!conflict) {
        return { success: false as const, error: 'Room type is fully booked for these dates. Please choose different dates.' };
      }

      const conflictStart = conflict.startsAt instanceof Date
        ? conflict.startsAt.toLocaleDateString()
        : new Date(conflict.startsAt).toLocaleDateString();
      const conflictEnd = conflict.endsAt instanceof Date
        ? conflict.endsAt.toLocaleDateString()
        : new Date(conflict.endsAt).toLocaleDateString();

      if (inventoryCount === 1) {
        // Single room - show conflict without referencing specific guest
        return {
          success: false as const,
          error: `This room type is already booked from ${conflictStart} to ${conflictEnd}. Please choose different dates.`,
        };
      } else {
        // Multiple rooms - show inventory exhaustion message
        return {
          success: false as const,
          error: `All ${inventoryCount} rooms of this type are booked from ${conflictStart} to ${conflictEnd}. Please choose different dates.`,
        };
      }
    }
    // If bookingsCount < inventoryCount, there's availability - allow the booking

    // For room bookings with inventory > 1, we need to find an available room_id
    // Since the system tracks inventory by room type, we'll use a strategy where:
    // - If inventory = 1: use catalogItemId as room_id
    // - If inventory > 1: find a room_id that's not already booked for these dates
    // We'll use catalogItemId * 1000 + sequence number to create unique room_ids per room type
    if (inventoryCount === 1) {
      // Single room: use catalogItemId as room_id
      selectedRoomId = catalogItemId;
    } else {
      // Multiple rooms: find an available room_id
      // Check which room_ids (from 0 to inventoryCount-1) are available
      const roomIdBase = catalogItemId * 1000; // Base for this room type

      // Get all booked room_ids for this room type and date range
      const bookedRoomIds = await db
        .select({ roomId: bookingsSchema.roomId })
        .from(bookingsSchema)
        .where(
          and(
            eq(bookingsSchema.organizationId, organization.id),
            eq(bookingsSchema.bookingType, 'room'),
            // Check for overlapping time ranges
            and(
              lt(bookingsSchema.startsAt, endsAt),
              gt(bookingsSchema.endsAt, startsAt),
            ),
            // Only check active bookings
            notInArray(bookingsSchema.status, ['cancelled', 'completed', 'no-show']),
            // Room IDs for this room type are in the range [roomIdBase, roomIdBase + inventoryCount)
            and(
              gte(bookingsSchema.roomId, roomIdBase),
              lt(bookingsSchema.roomId, roomIdBase + inventoryCount),
            ),
          ),
        )
        .then(results => new Set(results.map(r => r.roomId).filter((id): id is number => id !== null)));

      // Find the first available room_id
      for (let i = 0; i < inventoryCount; i++) {
        const candidateRoomId = roomIdBase + i;
        if (!bookedRoomIds.has(candidateRoomId)) {
          selectedRoomId = candidateRoomId;
          break;
        }
      }

      // If all rooms are booked (shouldn't happen due to earlier check, but safety)
      if (selectedRoomId === null) {
        return {
          success: false as const,
          error: 'All rooms of this type are booked for these dates. Please choose different dates.',
        };
      }
    }
  }

  // 7. Create booking
  const totalAmount = Number(payload.totalPrice.toFixed(2));
  const paidAmount = Number(payload.amountPaid.toFixed(2));
  const balanceDue = Math.max(0, totalAmount - paidAmount);

  const serviceBookedForResult = (() => {
    if (payload.bookingType !== 'service') {
      return { ok: true as const, value: null as BookingSubjectSnapshot | null };
    }

    if (payload.bookedFor !== undefined) {
      return resolveBookedForCreate(payload.bookedFor);
    }

    const fromName = buildBookedForFromRecipientName(
      payload.bookedForName,
      customer.name,
    );
    return { ok: true as const, value: fromName };
  })();

  if (!serviceBookedForResult.ok) {
    return { success: false as const, error: serviceBookedForResult.error };
  }

  // Collapse self-booking (person name equals contact) to null; otherwise keep flat snapshot.
  const serviceBookedFor: BookingSubjectSnapshot | null = (() => {
    if (!serviceBookedForResult.value) {
      return null;
    }
    const subjectName = typeof serviceBookedForResult.value.name === 'string'
      ? serviceBookedForResult.value.name
      : '';
    const nameOnly = buildBookedForFromRecipientName(subjectName, customer.name);
    if (!nameOnly || typeof nameOnly.name !== 'string') {
      return null;
    }
    return {
      ...serviceBookedForResult.value,
      name: nameOnly.name,
    };
  })();

  const bookingMeta: Record<string, unknown> = {
    ...meta,
    // Room bookings retain legacy per-booking display name in meta
    ...(payload.bookingType === 'room'
      ? { customerName: payload.customerName.trim() }
      : {}),
  };

  const insert = (client: Pick<typeof db, 'insert'>, intervalEnd: Date) => client
    .insert(bookingsSchema)
    .values({
      organizationId: organization.id,
      customerId: customer.id,
      catalogItemId,
      bookingType: payload.bookingType,
      refundBalanceVerified: payload.bookingType === 'service',
      status,
      startsAt,
      endsAt: intervalEnd,
      totalAmount: totalAmount.toFixed(2),
      paidAmount: paidAmount.toFixed(2),
      balanceDue: balanceDue.toFixed(2),
      notes: payload.adminNotes?.trim() || 'Manual booking created from dashboard.',
      meta: bookingMeta,
      bookingSubject: serviceBookedFor,
      staffId,
      roomId: payload.bookingType === 'room' ? selectedRoomId : null,
      bookingCode, // Store the generated booking code in the top-level column
      createdBy: userId,
      updatedBy: userId,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  if (tx) {
    const [service] = await tx.select({ config: catalogItemsSchema.config })
      .from(catalogItemsSchema)
      .where(and(organizationServiceScope(organization.id), eq(catalogItemsSchema.id, catalogItemId)))
      .for('share');
    if (!service) return { success: false as const, error: 'Selected service no longer exists.' };
    const duration = readServiceDuration(service.config, 60);
    endsAt = duration === null ? startsAt : new Date(startsAt.getTime() + duration * 60_000);
    if (!(endsAt > startsAt)) return { success: false as const, error: 'Selected service has an invalid configured duration.' };
    if (staffId) {
      const interval = await validateServiceStaffInterval(tx, {
        organizationId: organization.id,
        staffId,
        startsAt,
        endsAt,
        timezone: resolveOrganizationTimezone(organization),
        forManualCreate: true,
      });
      if (!interval.ok) return { success: false as const, error: interval.error.message };
    }
  }
  const [booking] = await insert(executor, endsAt);

  if (!booking) {
    return { success: false as const, error: 'Failed to create booking' };
  }

  // 8. Create payment record if payment was collected
  if (paidAmount > 0) {
    await executor.insert(paymentsSchema).values({
      organizationId: organization.id,
      bookingType: payload.bookingType,
      bookingId: booking.id,
      amount: paidAmount.toFixed(2),
      amountMinor: Math.round(paidAmount * 100),
      currency: 'USD',
      paymentMethod: 'cash',
      paymentDate: now,
      reference: `MANUAL-${booking.id}`,
      status: 'succeeded',
      raw: { source: 'manual_booking' },
      notes: 'Payment collected during manual booking creation',
      createdBy: userId,
      updatedBy: userId,
      createdAt: now,
      updatedAt: now,
    });
  }

  return {
    success: true as const,
    data: {
      bookingId: booking.id,
      bookingCode: booking.bookingCode || bookingCode, // Return the booking code from the database
    },
  };
}
// Fetch payments for a booking
export async function getBookingPayments(bookingId: number) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    const snapshot = await db.transaction(async (tx) => {
      // Verify booking belongs to organization
      const [booking] = await tx
        .select({
          id: bookingsSchema.id, bookingType: bookingsSchema.bookingType, paidAmount: bookingsSchema.paidAmount,
          meta: bookingsSchema.meta, updatedAt: bookingsSchema.updatedAt,
        })
        .from(bookingsSchema)
        .where(
          and(
            eq(bookingsSchema.id, bookingId),
            eq(bookingsSchema.organizationId, organization.id),
          ),
        )
        .limit(1);

      if (!booking) return null;

      // Fetch all payments for this booking, ordered by date (oldest first, chronological)
      const payments = await tx
        .select({
          id: paymentsSchema.id,
          amount: paymentsSchema.amount,
          amountMinor: paymentsSchema.amountMinor,
          currency: paymentsSchema.currency,
          credited: sql<boolean>`coalesce(${grossCollectionCandidate()}, false)`,
          paymentMethod: paymentsSchema.paymentMethod,
          paymentDate: paymentsSchema.paymentDate,
          reference: paymentsSchema.reference,
          status: paymentsSchema.status,
          raw: paymentsSchema.raw,
          notes: paymentsSchema.notes,
          createdAt: paymentsSchema.createdAt,
          createdBy: paymentsSchema.createdBy,
          updatedBy: paymentsSchema.updatedBy,
          bookingId: paymentsSchema.bookingId, // Include bookingId for debugging
          stripePaymentIntentId: paymentsSchema.stripePaymentIntentId, // Include to check for duplicates
        })
        .from(paymentsSchema)
        .where(
          and(
            eq(paymentsSchema.organizationId, organization.id),
            eq(paymentsSchema.bookingId, bookingId),
            eq(paymentsSchema.bookingType, booking.bookingType),
          ),
        )
        .orderBy(paymentsSchema.paymentDate);

      return { booking, payments };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });

    if (!snapshot) return { success: false, error: 'Booking not found' };
    const { booking, payments } = snapshot;
    let serviceMoney: { revision: string; currency: string | null } | undefined;
    if (booking.bookingType === 'service') {
      const meta = booking.meta ?? {};
      const credits = payments.filter(payment => payment.credited).map(payment => payment.currency);
      const settlement = linkedServiceSettlementCurrency(meta, booking.paidAmount);
      if (settlement !== undefined) credits.push(settlement);
      const currency = resolveServicePaymentCurrency(meta, credits, booking.paidAmount, null, null, false);
      serviceMoney = {
        revision: toProviderRevision(booking.updatedAt),
        currency: currency && isServiceCheckoutCurrency(currency) ? currency : null,
      };
    }

    // Debug: Log payment details to diagnose why payments appear for wrong bookings
    if (payments.length > 0) {
      console.log('[getBookingPayments] Payment count:', payments.length);

      // Check if any of these payments have the same Stripe payment intent but different bookingIds
      for (const payment of payments) {
        const stripeIntentId = payment.stripePaymentIntentId || (payment.raw as any)?.id;
        if (stripeIntentId) {
          const duplicatePayments = await db
            .select({
              id: paymentsSchema.id,
              bookingId: paymentsSchema.bookingId,
              amount: paymentsSchema.amount,
              paymentMethod: paymentsSchema.paymentMethod,
            })
            .from(paymentsSchema)
            .where(
              and(
                eq(paymentsSchema.organizationId, organization.id),
                eq(paymentsSchema.stripePaymentIntentId, stripeIntentId),
              ),
            );


          // Also check for multiple payments with same amount and method (could be duplicates without same intent ID)
          if (duplicatePayments.length === 1) {
            const similarPayments = await db
              .select({
                id: paymentsSchema.id,
                bookingId: paymentsSchema.bookingId,
                amount: paymentsSchema.amount,
                paymentMethod: paymentsSchema.paymentMethod,
                stripePaymentIntentId: paymentsSchema.stripePaymentIntentId,
              })
              .from(paymentsSchema)
              .where(
                and(
                  eq(paymentsSchema.organizationId, organization.id),
                  eq(paymentsSchema.amount, payment.amount),
                  eq(paymentsSchema.paymentMethod, 'stripe'),
                ),
              );

            if (similarPayments.length > 1) {
              console.warn('[getBookingPayments] Multiple Stripe payments match the amount:', similarPayments.length);
            }
          }

          if (duplicatePayments.length > 1) {
            console.error('[getBookingPayments] Duplicate Stripe payment intent records:', duplicatePayments.length);
          }
        }
      }

      // Check for payments with wrong bookingId (should never happen with correct query)
      const wrongBookings = payments.filter(p => p.bookingId !== bookingId);
      if (wrongBookings.length > 0) {
        console.error('[getBookingPayments] Payments outside the requested booking:', wrongBookings.length);
      }
    }

    // Parse amounts and format for frontend
    const formattedPayments = payments.map(payment => ({
      id: payment.id,
      amount: parseNumeric(payment.amount),
      amountMinor: payment.amountMinor,
      currency: payment.currency || 'USD',
      persistedCurrency: payment.currency,
      paymentMethod: payment.paymentMethod || 'offline',
      paymentDate: payment.paymentDate,
      stripePaymentIntentId: payment.stripePaymentIntentId,
      reference: payment.reference || null,
      status: payment.status || 'succeeded',
      source: (payment.raw as any)?.source || null,
      reversedPaymentId: (payment.raw as any)?.reversed_payment_id || null,
      reconciliationRequired: payment.raw?.reconciliation_required === true,
      notes: payment.notes || null,
      createdAt: payment.createdAt,
      createdBy: payment.createdBy || null,
      updatedBy: payment.updatedBy || null,
    }));

    return {
      success: true,
      data: formattedPayments,
      serviceMoney,
    };
  } catch (error) {
    console.error('Error fetching booking payments:', error);
    return { success: false, error: 'Failed to fetch payments' };
  }
}

// Reverse a payment
export async function reversePayment(bookingId: number, paymentId: number, expectedRevision?: string) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return { success: false, error: 'Unauthorized' };
    }

    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    const readBooking = (executor: Pick<SchedulingTx, 'select'>) => executor
      .select({
        id: bookingsSchema.id,
        status: bookingsSchema.status,
        bookingType: bookingsSchema.bookingType,
        totalAmount: bookingsSchema.totalAmount,
        paidAmount: bookingsSchema.paidAmount,
        updatedAt: bookingsSchema.updatedAt,
      })
      .from(bookingsSchema)
      .where(
        and(
          eq(bookingsSchema.id, bookingId),
          eq(bookingsSchema.organizationId, organization.id),
        ),
      )
      .limit(1);

    const applyReversal = async (
      executor: Pick<SchedulingTx, 'select' | 'insert' | 'update'>,
      booking: Awaited<ReturnType<typeof readBooking>>[number] | undefined,
    ) => {
      if (!booking) {
        return { success: false, error: 'Booking not found' };
      }

      const isService = booking.bookingType === 'service';
      if (isService && expectedRevision !== toProviderRevision(booking.updatedAt)) {
        return { success: false, stale: true, error: 'Booking has changed. Reload and review it before reversing payment.' };
      }

      // Check if booking is cancelled
      const normalizedStatus = booking.status.toLowerCase();
      if (normalizedStatus === 'cancelled') {
        return { success: false, error: 'Cannot reverse payments for cancelled bookings' };
      }

      if (isService && (normalizedStatus === 'no_show' || normalizedStatus === 'no-show')) {
        return { success: false, error: 'Cannot reverse payments for no-show bookings' };
      }

      // Fetch the original payment
      const [originalPayment] = await executor
        .select({
          id: paymentsSchema.id,
          amount: paymentsSchema.amount,
          currency: paymentsSchema.currency,
          paymentMethod: paymentsSchema.paymentMethod,
          raw: paymentsSchema.raw,
        })
        .from(paymentsSchema)
        .where(
          and(
            eq(paymentsSchema.id, paymentId),
            eq(paymentsSchema.organizationId, organization.id),
            eq(paymentsSchema.bookingId, bookingId),
            isService ? eq(paymentsSchema.bookingType, booking.bookingType) : undefined,
          ),
        )
        .limit(1);

      if (!originalPayment) {
        return { success: false, error: 'Payment not found' };
      }

      const originalAmount = parseNumeric(originalPayment.amount);

      // Validate: don't allow reversing a reversal or negative payment
      if (originalAmount <= 0) {
        return { success: false, error: 'Cannot reverse a reversal or negative payment' };
      }

      // Check if this is already a reversal
      const paymentRaw = (originalPayment.raw ?? {}) as Record<string, unknown>;
      if (paymentRaw.source === 'payment_reversal'
        || (isService && (originalPayment.paymentMethod === 'reversal' || paymentRaw.reversed_payment_id != null))) {
        return { success: false, error: 'Cannot reverse a reversal payment' };
      }

      if (isService) {
        if (paymentRaw.reconciliation_required === true) {
          return { success: false, error: 'Cannot reverse a payment that requires reconciliation' };
        }

        const [existingReversal] = await executor.select({ id: paymentsSchema.id })
          .from(paymentsSchema)
          .where(and(
            eq(paymentsSchema.organizationId, organization.id),
            eq(paymentsSchema.bookingId, bookingId),
            sql`${paymentsSchema.raw}->>'reversed_payment_id' = ${String(paymentId)}`,
          ))
          .limit(1);
        if (existingReversal) {
          return { success: false, error: 'Payment has already been reversed' };
        }
      }

      // Calculate new totals
      const totalAmount = parseNumeric(booking.totalAmount);
      const currentPaid = parseNumeric(booking.paidAmount);
      const newPaidAmount = currentPaid - originalAmount;
      const newBalanceDue = totalAmount - newPaidAmount;

      // Validate: don't allow reversal if it would create invalid balance
      if (newBalanceDue < 0 || (isService && newPaidAmount < 0)) {
        return {
          success: false,
          error: 'Cannot reverse this payment because it would produce an invalid balance.',
        };
      }

      if (isService) {
        const operations = await executor.select({
          amountMinor: serviceRefundOperationsSchema.amountMinor,
          paymentId: serviceRefundOperationsSchema.paymentId,
        }).from(serviceRefundOperationsSchema).where(and(
          eq(serviceRefundOperationsSchema.organizationId, organization.id),
          eq(serviceRefundOperationsSchema.bookingId, bookingId),
          ne(serviceRefundOperationsSchema.status, 'failed'),
        ));
        const reservedMinor = operations.reduce((sum, operation) => sum + operation.amountMinor, 0);
        if (Math.round(newPaidAmount * 100) < reservedMinor
          || operations.some(operation => operation.paymentId === paymentId)) {
          return { success: false, error: 'Cannot reverse this payment because it would invalidate an existing refund.' };
        }
      }

      const now = new Date();
      const reversalAmount = -originalAmount;
      const reversalAmountMinor = Math.round(reversalAmount * 100);

      // Create reversal payment record
      await executor.insert(paymentsSchema).values({
        organizationId: organization.id,
        bookingType: booking.bookingType || 'service',
        bookingId,
        amount: reversalAmount.toFixed(2),
        amountMinor: reversalAmountMinor,
        currency: originalPayment.currency,
        paymentMethod: 'reversal',
        paymentDate: now,
        reference: `REVERSAL-${paymentId}-${Date.now()}`,
        status: 'succeeded',
        raw: {
          source: 'payment_reversal',
          reversed_payment_id: paymentId,
        },
        notes: `Reversal of payment ID ${paymentId}`,
        createdBy: userId,
        updatedBy: userId,
        createdAt: now,
        updatedAt: now,
      });

      // Update booking totals
      await executor
        .update(bookingsSchema)
        .set({
          paidAmount: newPaidAmount.toFixed(2),
          balanceDue: newBalanceDue.toFixed(2),
          updatedBy: userId,
          updatedAt: isService
            ? new Date(Math.max(now.getTime(), booking.updatedAt.getTime() + 1))
            : now,
        })
        .where(
          and(
            eq(bookingsSchema.id, bookingId),
            eq(bookingsSchema.organizationId, organization.id),
          ),
        );

      return { success: true, data: { paidAmount: newPaidAmount, balanceDue: newBalanceDue } };
    };

    const [booking] = await readBooking(db);
    const result = booking?.bookingType === 'service'
      ? await db.transaction(async (tx) => {
          await lockBookingRowForUpdate(tx, bookingId, organization.id);
          const [locked] = await readBooking(tx);
          return applyReversal(tx, locked?.bookingType === 'service' ? locked : undefined);
        })
      : await applyReversal(db, booking);

    if (!result.data) {
      return result;
    }

    // Fetch updated payments list
    const paymentsResult = await getBookingPayments(bookingId);
    if (!paymentsResult.success) {
      return { success: false, error: paymentsResult.error };
    }

    return {
      success: true,
      data: {
        ...result.data,
        payments: paymentsResult.data || [],
      },
    };
  } catch (error) {
    console.error('Error reversing payment:', error);
    return { success: false, error: 'Failed to reverse payment' };
  }
}

export type SearchCustomersActionInput = {
  query: string;
  limit?: number;
};

export async function searchCustomersAction(
  input: SearchCustomersActionInput,
): Promise<{ success: true; data: SearchCustomersResult[] } | { success: false; error: string }> {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    const query = input.query?.trim();
    if (!query) {
      return { success: true, data: [] };
    }

    const results = await searchCustomers({
      organizationId: organization.id,
      query,
      limit: input.limit ?? 20,
    });

    return { success: true, data: results };
  } catch (error) {
    console.error('Error searching customers:', error);
    return { success: false, error: 'Failed to search customers' };
  }
}

export type ActivityFeedEvent = {
  id: string;
  type: 'booking_created' | 'booking_updated' | 'payment_recorded' | 'refund_processed' | 'check_in' | 'check_out' | 'cancellation';
  timestamp: Date;
  customerName: string;
  description: string;
  metadata?: {
    bookingId?: number;
    bookingCode?: string | null;
    amount?: number;
    paymentMethod?: string;
  };
};

export async function getActivityFeed(limit = 25) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: true, data: [] };
    }

    const twentyFiveDaysAgo = subDays(new Date(), 25);
    const events: ActivityFeedEvent[] = [];

    // Fetch recent bookings (created/updated)
    const recentBookings = await db
      .select({
        id: bookingsSchema.id,
        bookingCode: bookingsSchema.bookingCode,
        bookingType: bookingsSchema.bookingType,
        status: bookingsSchema.status,
        createdAt: bookingsSchema.createdAt,
        updatedAt: bookingsSchema.updatedAt,
        customerName: customersSchema.name,
        serviceName: catalogItemsSchema.name,
      })
      .from(bookingsSchema)
      .innerJoin(customersSchema, eq(bookingsSchema.customerId, customersSchema.id))
      .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
      .where(
        and(
          eq(bookingsSchema.organizationId, organization.id),
          inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
          gte(bookingsSchema.createdAt, twentyFiveDaysAgo),
        ),
      )
      .orderBy(desc(bookingsSchema.createdAt))
      .limit(limit);

    // Add booking created events
    recentBookings.forEach((booking) => {
      events.push({
        id: `booking-created-${booking.id}`,
        type: 'booking_created',
        timestamp: booking.createdAt,
        customerName: booking.customerName,
        description: `Booking created for ${booking.serviceName}`,
        metadata: {
          bookingId: booking.id,
          bookingCode: booking.bookingCode,
        },
      });
    });

    // Fetch recent payments
    const recentPayments = await db
      .select({
        id: paymentsSchema.id,
        bookingId: paymentsSchema.bookingId,
        amount: paymentsSchema.amount,
        paymentMethod: paymentsSchema.paymentMethod,
        paymentDate: paymentsSchema.paymentDate,
        customerName: customersSchema.name,
        serviceName: catalogItemsSchema.name,
        bookingCode: bookingsSchema.bookingCode,
      })
      .from(paymentsSchema)
      .innerJoin(bookingsSchema, eq(paymentsSchema.bookingId, bookingsSchema.id))
      .innerJoin(customersSchema, eq(bookingsSchema.customerId, customersSchema.id))
      .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
      .where(
        and(
          eq(bookingsSchema.organizationId, organization.id),
          inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
          gte(paymentsSchema.paymentDate, twentyFiveDaysAgo),
          eq(paymentsSchema.status, 'succeeded'),
        ),
      )
      .orderBy(desc(paymentsSchema.paymentDate))
      .limit(limit);

    // Add payment recorded events
    recentPayments.forEach((payment) => {
      events.push({
        id: `payment-${payment.id}`,
        type: 'payment_recorded',
        timestamp: payment.paymentDate,
        customerName: payment.customerName,
        description: `Payment recorded for ${payment.serviceName}`,
        metadata: {
          bookingId: payment.bookingId,
          bookingCode: payment.bookingCode,
          amount: Number(payment.amount),
          paymentMethod: payment.paymentMethod || undefined,
        },
      });
    });

    // Fetch recent cancellations
    const recentCancellations = await db
      .select({
        id: cancellationsSchema.id,
        bookingId: cancellationsSchema.bookingId,
        cancellationType: cancellationsSchema.cancellationType,
        cancelledAt: cancellationsSchema.cancelledAt,
        customerName: customersSchema.name,
        serviceName: catalogItemsSchema.name,
        bookingCode: bookingsSchema.bookingCode,
      })
      .from(cancellationsSchema)
      .innerJoin(bookingsSchema, eq(cancellationsSchema.bookingId, bookingsSchema.id))
      .innerJoin(customersSchema, eq(bookingsSchema.customerId, customersSchema.id))
      .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
      .where(
        and(
          eq(bookingsSchema.organizationId, organization.id),
          inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
          gte(cancellationsSchema.cancelledAt, twentyFiveDaysAgo),
        ),
      )
      .orderBy(desc(cancellationsSchema.cancelledAt))
      .limit(limit);

    // Add cancellation events
    recentCancellations.forEach((cancellation) => {
      events.push({
        id: `cancellation-${cancellation.id}`,
        type: 'cancellation',
        timestamp: cancellation.cancelledAt,
        customerName: cancellation.customerName,
        description: `Booking cancelled for ${cancellation.serviceName}`,
        metadata: {
          bookingId: cancellation.bookingId,
          bookingCode: cancellation.bookingCode,
        },
      });
    });

    // Fetch bookings with check-in/check-out status changes
    // Check-in/check-out timestamps are stored in meta JSONB
    const checkedInBookings = await db
      .select({
        id: bookingsSchema.id,
        bookingCode: bookingsSchema.bookingCode,
        status: bookingsSchema.status,
        meta: bookingsSchema.meta,
        updatedAt: bookingsSchema.updatedAt,
        customerName: customersSchema.name,
        serviceName: catalogItemsSchema.name,
      })
      .from(bookingsSchema)
      .innerJoin(customersSchema, eq(bookingsSchema.customerId, customersSchema.id))
      .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
      .where(
        and(
          eq(bookingsSchema.organizationId, organization.id),
          inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
          or(
            eq(bookingsSchema.status, 'checked_in'),
            eq(bookingsSchema.status, 'completed'),
          ),
          gte(bookingsSchema.updatedAt, twentyFiveDaysAgo),
        ),
      )
      .orderBy(desc(bookingsSchema.updatedAt))
      .limit(limit);

    // Add check-in/check-out events
    checkedInBookings.forEach((booking) => {
      const meta = (booking.meta ?? {}) as Record<string, unknown>;
      const checkInMeta = meta.checkIn as Record<string, unknown> | undefined;
      const checkOutMeta = meta.checkOut as Record<string, unknown> | undefined;

      if (booking.status === 'checked_in' && checkInMeta?.timestamp) {
        const checkInTime = typeof checkInMeta.timestamp === 'string' ? new Date(checkInMeta.timestamp) : booking.updatedAt;
        events.push({
          id: `checkin-${booking.id}`,
          type: 'check_in',
          timestamp: checkInTime,
          customerName: booking.customerName,
          description: `Checked in for ${booking.serviceName}`,
          metadata: {
            bookingId: booking.id,
            bookingCode: booking.bookingCode,
          },
        });
      }
      if (booking.status === 'completed' && checkOutMeta?.timestamp) {
        const checkOutTime = typeof checkOutMeta.timestamp === 'string' ? new Date(checkOutMeta.timestamp) : booking.updatedAt;
        events.push({
          id: `checkout-${booking.id}`,
          type: 'check_out',
          timestamp: checkOutTime,
          customerName: booking.customerName,
          description: `Checked out from ${booking.serviceName}`,
          metadata: {
            bookingId: booking.id,
            bookingCode: booking.bookingCode,
          },
        });
      }
    });

    // Sort all events by timestamp (most recent first) and limit
    const sortedEvents = events
      .sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime())
      .slice(0, limit);

    return { success: true, data: sortedEvents };
  } catch (error) {
    console.error('[getActivityFeed] Error:', error);
    return { success: false, error: 'Failed to load activity feed' };
  }
}

/**
 * Get refund totals for a booking from refund records
 * Returns total refunded amount across all processed refunds for this booking
 */
export async function getBookingRefundTotals(bookingId: number) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    // Verify booking belongs to organization and get booking type
    const [booking] = await db
      .select({
        id: bookingsSchema.id,
        bookingType: bookingsSchema.bookingType,
      })
      .from(bookingsSchema)
      .where(
        and(
          eq(bookingsSchema.id, bookingId),
          eq(bookingsSchema.organizationId, organization.id),
        ),
      )
      .limit(1);

    if (!booking) {
      return { success: false, error: 'Booking not found' };
    }

    // Fetch all processed refund records for this booking
    const refunds = await db
      .select({
        refundAmount: dashboardRefundRecords.refundAmount,
        refundStatus: dashboardRefundRecords.refundStatus,
        refundCurrency: dashboardRefundRecords.refundCurrency,
        processedAt: dashboardRefundRecords.processedAt,
        evidencedMinor: evidencedRefundAmountMinor().mapWith(String),
      })
      .from(dashboardRefundRecords)
      .where(
        and(
          eq(dashboardRefundRecords.organizationId, organization.id),
          eq(dashboardRefundRecords.bookingType, booking.bookingType),
          eq(dashboardRefundRecords.bookingId, bookingId),
          // Only count processed refunds
          eq(dashboardRefundRecords.refundStatus, 'processed'),
        ),
      );

    // Sum all processed refund amounts
    const totalRefunded = refunds.reduce((minor, refund) => {
      return minor + Math.round(Number(refund.refundAmount) * 100);
    }, 0) / 100;

    const currency = refunds[0]?.refundCurrency || 'USD';
    const verified = new Map<string, bigint>();
    let unresolvedCount = 0;
    for (const refund of refunds) {
      const code = refund.refundCurrency?.toUpperCase();
      if (refund.processedAt && refund.evidencedMinor && code && isServiceCheckoutCurrency(code)) {
        verified.set(code, (verified.get(code) ?? 0n) + BigInt(refund.evidencedMinor));
      } else {
        unresolvedCount++;
      }
    }


    return {
      success: true,
      data: {
        totalRefunded,
        currency,
        refundCount: refunds.length,
        verified: Array.from(verified, ([currency, minor]) => ({ currency, amountMinor: String(minor) })),
        unresolvedCount,
      },
    };
  } catch (error) {
    console.error('[getBookingRefundTotals] Error:', error);
    return { success: false, error: 'Failed to fetch refund totals' };
  }
}

/**
 * Get refund records for a booking (for ledger display)
 * Returns individual refund records with details
 */
export async function getBookingRefundRecords(bookingId: number) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    // Verify booking belongs to organization and get booking type
    const [booking] = await db
      .select({
        id: bookingsSchema.id,
        bookingType: bookingsSchema.bookingType,
      })
      .from(bookingsSchema)
      .where(
        and(
          eq(bookingsSchema.id, bookingId),
          eq(bookingsSchema.organizationId, organization.id),
        ),
      )
      .limit(1);

    if (!booking) {
      return { success: false, error: 'Booking not found' };
    }

    // Fetch all processed refund records for this booking
    const refunds = await db
      .select({
        id: dashboardRefundRecords.id,
        refundAmount: dashboardRefundRecords.refundAmount,
        refundStatus: dashboardRefundRecords.refundStatus,
        refundCurrency: dashboardRefundRecords.refundCurrency,
        processedAt: dashboardRefundRecords.processedAt,
        refundMethod: sql<string>`COALESCE(${dashboardRefundRecords.refundMethod}, 'manual')`.as('refund_method'),
        updatedBy: dashboardRefundRecords.updatedBy,
      })
      .from(dashboardRefundRecords)
      .where(
        and(
          eq(dashboardRefundRecords.organizationId, organization.id),
          eq(dashboardRefundRecords.bookingType, booking.bookingType),
          eq(dashboardRefundRecords.bookingId, bookingId),
          // Only count processed refunds
          eq(dashboardRefundRecords.refundStatus, 'processed'),
        ),
      )
      .orderBy(desc(dashboardRefundRecords.processedAt));

    return {
      success: true,
      data: refunds.map(refund => ({
        id: refund.id,
        amount: Number.parseFloat(refund.refundAmount || '0'),
        currency: refund.refundCurrency,
        processedAt: refund.processedAt || new Date(),
        refundMethod: refund.refundMethod || 'manual',
        updatedBy: refund.updatedBy || null,
      })),
    };
  } catch (error) {
    console.error('[getBookingRefundRecords] Error:', error);
    return { success: false, error: 'Failed to fetch refund records' };
  }
}
