'use server';

import { and, desc, eq, gte, lt, sql, inArray } from 'drizzle-orm';

import { db } from '@/libs/DB';
import {
  bookingsSchema,
  cancellationsSchema,
  catalogItemsSchema,
  customersSchema,
  paymentsSchema,
  staffSchema,
} from '@/models/Schema';
import { getOrganization } from '@/utils/organization';
import type { ReportsFilter } from '@/features/business-dashboard/business-dashboard.types';

const COMPLETED_STATUS = 'completed';
const UPCOMING_STATUSES = ['pending', 'confirmed'];
const DASHBOARD_BOOKING_TYPES: ('service' | 'room')[] = ['service', 'room'];

interface DashboardBooking {
  id: number;
  appointmentDate: Date;
  appointmentTime: string;
  appointmentDatetime: Date;
  totalAmount: string;
  paidAmount: string;
  balanceDue: string;
  status: string;
  notes: string | null;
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
}

interface DashboardStats {
  todayRevenue: number;
  revenueChange: number;
  activeStaffCount: number;
  todayAppointmentsCount: number;
  completedCount: number;
  upcomingCount: number;
  outstandingBalancesAmount: number;
  outstandingBalancesCount: number;
  cancellationsCount: number;
  noShowCount: number;
  cancelledCount: number;
}

interface DashboardCancellation {
  id: number;
  bookingType: string;
  cancellationType: string;
  reason: string | null;
  cancelledAt: Date;
  notes: string | null;
  appointment: DashboardBooking;
}

interface DashboardData {
  stats: DashboardStats;
  completedAppointments: DashboardBooking[];
  upcomingAppointments: DashboardBooking[];
  outstandingBalances: DashboardBooking[];
  cancellations: DashboardCancellation[];
}

interface PaymentStats {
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
  revenueByService: Array<{ service: string; amount: number; percentage: number }>;
  revenueByMethod: Array<{ method: string; amount: number; percentage: number }>;
  revenueTrends: {
    daily: number[];
    weekly: number[];
    monthly: number[];
  };
}

interface ReportTransaction {
  id: number;
  date: string;
  service: string;
  method: string;
  amount: number;
  type: 'Payment' | 'Refund';
  category?: ReportsFilter;
  customer?: string;
}

interface ReportsData {
  transactions: ReportTransaction[];
  summary: {
    totalRevenue: number;
    appointments: number;
    refunds: number;
  };
}

export async function getDashboardData() {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: true, data: defaultDashboardData() };
    }

    const today = startOfDay(new Date());
    const tomorrow = addDays(today, 1);
    const yesterday = addDays(today, -1);

    const todayBookingRows = await db
      .select(bookingSelection())
      .from(bookingsSchema)
      .innerJoin(customersSchema, eq(bookingsSchema.customerId, customersSchema.id))
      .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
      .leftJoin(staffSchema, eq(bookingsSchema.staffId, staffSchema.id))
      .where(
        and(
          eq(bookingsSchema.organizationId, organization.id),
          inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
          gte(bookingsSchema.startsAt, today),
          lt(bookingsSchema.startsAt, tomorrow),
        ),
      )
      .orderBy(bookingsSchema.startsAt);

    const todayAppointments = todayBookingRows.map(toDashboardBooking);

    const activeStaffCount = await getActiveStaffCount(organization.id);

    const revenueAmount = await sumPaidAmount(
      and(
        eq(bookingsSchema.organizationId, organization.id),
        inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
        eq(bookingsSchema.status, COMPLETED_STATUS),
        gte(bookingsSchema.startsAt, today),
        lt(bookingsSchema.startsAt, tomorrow),
      ),
    );

    const yesterdayRevenueAmount = await sumPaidAmount(
      and(
        eq(bookingsSchema.organizationId, organization.id),
        inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
        eq(bookingsSchema.status, COMPLETED_STATUS),
        gte(bookingsSchema.startsAt, yesterday),
        lt(bookingsSchema.startsAt, today),
      ),
    );

    const revenueChange = yesterdayRevenueAmount > 0
      ? ((revenueAmount - yesterdayRevenueAmount) / yesterdayRevenueAmount) * 100
      : revenueAmount > 0 ? 100 : 0;

    const outstandingBalances = todayAppointments.filter(booking => parseNumeric(booking.balanceDue) > 0);

    const cancellationsRows = await db
      .select({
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
          gte(cancellationsSchema.cancelledAt, today),
          lt(cancellationsSchema.cancelledAt, tomorrow),
        ),
      )
      .orderBy(desc(cancellationsSchema.cancelledAt));

    const cancellations: DashboardCancellation[] = cancellationsRows.map((row) => {
      const booking = row.booking ? toDashboardBooking(row.booking) : fallbackDashboardBooking();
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
    const upcoming = todayAppointments.filter(booking => UPCOMING_STATUSES.includes(normalizeStatus(booking.status)));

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
          cancellationsCount: cancellations.length,
          noShowCount: cancellations.filter(c => c.cancellationType === 'no_show').length,
          cancelledCount: cancellations.filter(c => c.cancellationType === 'cancelled').length,
        },
        completedAppointments: completed,
        upcomingAppointments: upcoming,
        outstandingBalances,
        cancellations,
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
    });

    return { success: true };
  } catch (error) {
    console.error('Error marking booking as no-show:', error);
    return { success: false, error: 'Failed to mark as no-show' };
  }
}

export async function collectBalance(bookingId: number, amount: number, paymentMethod: string) {
  try {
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
    });

    return { success: true };
  } catch (error) {
    console.error('Error collecting balance:', error);
    return { success: false, error: 'Failed to collect balance' };
  }
}

export async function revertNoShow(bookingId: number) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    const now = new Date();

    await db
      .update(bookingsSchema)
      .set({
        status: 'pending',
        updatedAt: now,
      })
      .where(
        and(
          eq(bookingsSchema.id, bookingId),
          eq(bookingsSchema.organizationId, organization.id),
        ),
      );

    await db
      .delete(cancellationsSchema)
      .where(
        and(
          eq(cancellationsSchema.bookingId, bookingId),
          eq(cancellationsSchema.organizationId, organization.id),
          eq(cancellationsSchema.cancellationType, 'no_show'),
        ),
      );

    return { success: true };
  } catch (error) {
    console.error('Error reverting no-show:', error);
    return { success: false, error: 'Failed to revert no-show' };
  }
}

export async function getPaymentStatistics() {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: true, data: defaultPaymentStats() };
    }

    const today = startOfDay(new Date());
    const tomorrow = addDays(today, 1);
    const last7DaysStart = addDays(today, -7);
    const previous7DaysStart = addDays(today, -14);
    const thisMonthStart = new Date(today.getFullYear(), today.getMonth(), 1);
    const nextMonthStart = new Date(today.getFullYear(), today.getMonth() + 1, 1);
    const lastMonthStart = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    const thisMonthStartCopy = new Date(thisMonthStart);

    const todayRevenueAmount = await sumPaidAmount(
      and(
        eq(bookingsSchema.organizationId, organization.id),
        inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
        eq(bookingsSchema.status, COMPLETED_STATUS),
        gte(bookingsSchema.startsAt, today),
        lt(bookingsSchema.startsAt, tomorrow),
      ),
    );

    const yesterdayRevenueAmount = await sumPaidAmount(
      and(
        eq(bookingsSchema.organizationId, organization.id),
        inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
        eq(bookingsSchema.status, COMPLETED_STATUS),
        gte(bookingsSchema.startsAt, addDays(today, -1)),
        lt(bookingsSchema.startsAt, today),
      ),
    );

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

    const todayRefundsData = await db
      .select({
        total: sql<number>`COALESCE(SUM((${bookingsSchema.paidAmount})::numeric), 0)`,
        count: sql<number>`COUNT(*)`,
      })
      .from(cancellationsSchema)
      .innerJoin(bookingsSchema, eq(cancellationsSchema.bookingId, bookingsSchema.id))
      .where(
        and(
          eq(cancellationsSchema.organizationId, organization.id),
          inArray(cancellationsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
          eq(cancellationsSchema.cancellationType, 'cancelled'),
          gte(cancellationsSchema.cancelledAt, today),
          lt(cancellationsSchema.cancelledAt, tomorrow),
        ),
      );

    const todayRefundsRow = todayRefundsData[0];
    const todayRefunds = parseNumeric(todayRefundsRow?.total ?? 0);
    const todayRefundsCount = Number(todayRefundsRow?.count ?? 0);

    const pendingRefundsData = await db
      .select({
        total: sql<number>`COALESCE(SUM((${bookingsSchema.paidAmount})::numeric), 0)`,
        count: sql<number>`COUNT(*)`,
      })
      .from(cancellationsSchema)
      .innerJoin(bookingsSchema, eq(cancellationsSchema.bookingId, bookingsSchema.id))
      .where(
        and(
          eq(cancellationsSchema.organizationId, organization.id),
          inArray(cancellationsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
          sql`(${bookingsSchema.paidAmount})::numeric > 0`,
        ),
      );

    const pendingRefundsRow = pendingRefundsData[0];
    const pendingRefunds = parseNumeric(pendingRefundsRow?.total ?? 0);
    const pendingRefundsCount = Number(pendingRefundsRow?.count ?? 0);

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
          eq(bookingsSchema.status, COMPLETED_STATUS),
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
        eq(bookingsSchema.organizationId, organization.id),
        inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
          eq(bookingsSchema.status, COMPLETED_STATUS),
        inArray(paymentsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
        ),
      )
      .groupBy(paymentsSchema.paymentMethod);

    const totalRevenueByMethod = revenueByMethodRows.reduce((sum, row) => sum + parseNumeric(row.total ?? '0'), 0);
    const revenueByMethod = revenueByMethodRows.map(row => {
      const amount = parseNumeric(row.total ?? 0);
      return {
        method: mapPaymentMethod(row.paymentMethod),
        amount,
        percentage: totalRevenueByMethod > 0 ? Math.round((amount / totalRevenueByMethod) * 100) : 0,
      };
    });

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

    return {
      success: true,
      data: {
        todayRevenue: todayRevenueAmount,
        todayChange,
        last7DaysRevenue: last7DaysRevenue,
        last7DaysChange,
        thisMonthRevenue: thisMonthRevenue,
        thisMonthChange,
        pendingPayments,
        pendingPaymentsCount,
        todayRefunds,
        todayRefundsCount,
        pendingRefunds,
        pendingRefundsCount,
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

export async function getReportsData(
  period: 'today' | 'last7days' | 'last30days' | 'custom' | 'latest',
  customStartDate?: string,
  customEndDate?: string,
) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return {
        success: true,
        data: defaultReportsData(),
      };
    }

    const today = startOfDay(new Date());
    let startDate = today;
    let endDate = addDays(today, 1);

    if (period === 'last7days') {
      startDate = addDays(today, -6);
      endDate = addDays(today, 1);
    } else if (period === 'last30days') {
      startDate = addDays(today, -29);
      endDate = addDays(today, 1);
    } else if (period === 'custom' && customStartDate && customEndDate) {
      startDate = startOfDay(new Date(customStartDate));
      endDate = addDays(startOfDay(new Date(customEndDate)), 1);
    } else if (period === 'latest') {
      startDate = addDays(today, -1); // Default to last 24 hours
      endDate = addDays(today, 1);
    }

    const transactions: ReportTransaction[] = [];

    const paymentRows = await db
      .select({
        paymentId: paymentsSchema.id,
        paymentDate: paymentsSchema.paymentDate,
        amount: paymentsSchema.amount,
        paymentMethod: paymentsSchema.paymentMethod,
        serviceName: catalogItemsSchema.name,
        customerName: customersSchema.name,
      })
      .from(paymentsSchema)
      .innerJoin(bookingsSchema, eq(paymentsSchema.bookingId, bookingsSchema.id))
      .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
      .innerJoin(customersSchema, eq(bookingsSchema.customerId, customersSchema.id))
      .where(
        and(
          eq(bookingsSchema.organizationId, organization.id),
          inArray(bookingsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
          gte(paymentsSchema.paymentDate, startDate),
          lt(paymentsSchema.paymentDate, endDate),
          inArray(paymentsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
        ),
      )
      .orderBy(desc(paymentsSchema.paymentDate));

    paymentRows.forEach((row) => {
      const paymentDate = row.paymentDate instanceof Date ? row.paymentDate : new Date(row.paymentDate ?? Date.now());
      const [transactionDate] = paymentDate.toISOString().split('T');
      const serviceName = row.serviceName ?? 'Unknown';
      const amount = parseNumeric(row.amount ?? 0);

      transactions.push({
        id: row.paymentId,
        date: transactionDate ?? '',
        service: serviceName,
        method: mapPaymentMethod(row.paymentMethod),
        amount,
        type: 'Payment',
        customer: row.customerName ?? 'Unknown',
        category: 'payments',
      });
    });

    const cancellationRows = await db
      .select({
        cancellationId: cancellationsSchema.id,
        cancelledAt: cancellationsSchema.cancelledAt,
        paidAmount: bookingsSchema.paidAmount,
        serviceName: catalogItemsSchema.name,
        bookingId: bookingsSchema.id,
        customerName: customersSchema.name,
      })
      .from(cancellationsSchema)
      .innerJoin(bookingsSchema, eq(cancellationsSchema.bookingId, bookingsSchema.id))
      .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
      .innerJoin(customersSchema, eq(bookingsSchema.customerId, customersSchema.id))
      .where(
        and(
          eq(cancellationsSchema.organizationId, organization.id),
          inArray(cancellationsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
          gte(cancellationsSchema.cancelledAt, startDate),
          lt(cancellationsSchema.cancelledAt, endDate),
          sql`(${bookingsSchema.paidAmount})::numeric > 0`,
        ),
      )
      .orderBy(desc(cancellationsSchema.cancelledAt));

    for (const cancellation of cancellationRows) {
      const [paymentMethodRow] = await db
        .select({ paymentMethod: paymentsSchema.paymentMethod })
          .from(paymentsSchema)
          .where(
            and(
            eq(paymentsSchema.bookingId, cancellation.bookingId),
            inArray(paymentsSchema.bookingType, DASHBOARD_BOOKING_TYPES),
            ),
          )
          .orderBy(desc(paymentsSchema.paymentDate))
          .limit(1);

      const cancelledDate = cancellation.cancelledAt instanceof Date
        ? cancellation.cancelledAt
        : new Date(cancellation.cancelledAt ?? Date.now());
      const [cancelledDateStr] = cancelledDate.toISOString().split('T');

      transactions.push({
        id: cancellation.cancellationId,
        date: cancelledDateStr ?? '',
        service: cancellation.serviceName ?? 'Unknown',
        method: mapPaymentMethod(paymentMethodRow?.paymentMethod ?? null),
        amount: parseNumeric(cancellation.paidAmount),
        type: 'Refund',
        customer: cancellation.customerName ?? 'Unknown',
        category: 'cancellations',
      });
    }

    transactions.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

    const paymentsOnly = transactions.filter(tx => tx.type === 'Payment');
    const refundsOnly = transactions.filter(tx => tx.type === 'Refund');

    return {
      success: true,
      data: {
        transactions,
        summary: {
          totalRevenue: paymentsOnly.reduce((sum, tx) => sum + tx.amount, 0),
          appointments: paymentsOnly.length,
          refunds: refundsOnly.length,
        },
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
        paymentMethod: paymentsSchema.paymentMethod,
        serviceName: catalogItemsSchema.name,
        customerName: customersSchema.name,
      })
      .from(paymentsSchema)
      .innerJoin(bookingsSchema, eq(paymentsSchema.bookingId, bookingsSchema.id))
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
      paymentDate: row.paymentDate instanceof Date ? row.paymentDate : new Date(row.paymentDate ?? Date.now()),
    }));

    return { success: true, data: payments };
  } catch (error) {
    console.error('Error fetching latest payments:', error);
    return { success: false, error: 'Failed to fetch latest payments' };
  }
}

function bookingSelection() {
  return {
    id: bookingsSchema.id,
    startsAt: bookingsSchema.startsAt,
    endsAt: bookingsSchema.endsAt,
    totalAmount: bookingsSchema.totalAmount,
    paidAmount: bookingsSchema.paidAmount,
    balanceDue: bookingsSchema.balanceDue,
    status: bookingsSchema.status,
    notes: bookingsSchema.notes,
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

function toDashboardBooking(row: any): DashboardBooking {
  const startsAt: Date = row.startsAt instanceof Date ? row.startsAt : new Date(row.startsAt ?? Date.now());
  return {
    id: row.id,
    appointmentDate: new Date(startsAt),
    appointmentTime: formatTimeFromDate(startsAt),
    appointmentDatetime: new Date(startsAt),
    totalAmount: row.totalAmount ?? '0',
    paidAmount: row.paidAmount ?? '0',
    balanceDue: row.balanceDue ?? '0',
    status: row.status ?? '',
    notes: row.notes ?? null,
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
  return (status ?? '').toLowerCase();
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

function startOfDay(date: Date): Date {
  const result = new Date(date);
  result.setHours(0, 0, 0, 0);
  return result;
}

function addDays(date: Date, days: number): Date {
  const result = new Date(date);
  result.setDate(result.getDate() + days);
  return result;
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
  if (value.includes('dialogcart') || value.includes('dialog') || value.includes('online')) {
    return 'dialogcart';
  }
  if (value.includes('transfer') || value.includes('pos') || value.includes('card')) {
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
      cancellationsCount: 0,
      noShowCount: 0,
      cancelledCount: 0,
    },
    completedAppointments: [],
    upcomingAppointments: [],
    outstandingBalances: [],
    cancellations: [],
  };
}

function defaultPaymentStats(): PaymentStats {
  return {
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
        summary: {
          totalRevenue: 0,
          appointments: 0,
          refunds: 0,
        },
  };
}

function fallbackDashboardBooking(): DashboardBooking {
  const now = new Date();
  return {
    id: 0,
    appointmentDate: now,
    appointmentTime: formatTimeFromDate(now),
    appointmentDatetime: now,
    totalAmount: '0',
    paidAmount: '0',
    balanceDue: '0',
    status: 'unknown',
    notes: null,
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
