'use server';

import { and, desc, eq, gte, lte, sql } from 'drizzle-orm';

import { db } from '@/libs/DB';
import {
  appointmentsSchema,
  cancellationsSchema,
  catalogItemsSchema,
  customersSchema,
  paymentsSchema,
  staffSchema,
} from '@/models/Schema';
import { getOrganization } from '@/utils/organization';

export async function getDashboardData() {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return {
        success: true,
        data: {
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
        },
      };
    }
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    // Get today's appointments
    const todayAppointments = await db
      .select({
        id: appointmentsSchema.id,
        appointmentDate: appointmentsSchema.appointmentDate,
        appointmentTime: appointmentsSchema.appointmentTime,
        appointmentDatetime: appointmentsSchema.appointmentDatetime,
        totalAmount: appointmentsSchema.totalAmount,
        paidAmount: appointmentsSchema.paidAmount,
        balanceDue: appointmentsSchema.balanceDue,
        status: appointmentsSchema.status,
        notes: appointmentsSchema.notes,
        customer: {
          id: customersSchema.id,
          name: customersSchema.name,
          email: customersSchema.email,
          phone: customersSchema.phone,
        },
        service: {
          id: catalogItemsSchema.id,
          name: catalogItemsSchema.name,
        },
        staff: {
          id: staffSchema.id,
          name: staffSchema.name,
        },
      })
      .from(appointmentsSchema)
      .innerJoin(customersSchema, eq(appointmentsSchema.customerId, customersSchema.id))
      .innerJoin(catalogItemsSchema, eq(appointmentsSchema.catalogItemId, catalogItemsSchema.id))
      .innerJoin(staffSchema, eq(appointmentsSchema.staffId, staffSchema.id))
      .where(
        and(
          eq(appointmentsSchema.organizationId, organization.id),
          eq(catalogItemsSchema.organizationId, organization.id),
          eq(catalogItemsSchema.type, 'service'),
          gte(appointmentsSchema.appointmentDatetime, today),
          lte(appointmentsSchema.appointmentDatetime, tomorrow),
        ),
      )
      .orderBy(appointmentsSchema.appointmentDatetime);

    // Get active staff count
    // Note: MySQL stores booleans as TINYINT(1), where true=1, false=0
    // We'll query all staff first, then filter in JavaScript to ensure compatibility
    const allStaff = await db
      .select({
        isAvailable: staffSchema.isAvailable,
      })
      .from(staffSchema)
      .where(eq(staffSchema.organizationId, organization.id));

    // Count staff where isAvailable is true (handles both boolean true and 1)
    const activeStaffCount = allStaff.filter(
      staff => staff.isAvailable === true || staff.isAvailable === 1,
    ).length;

    // Calculate today's revenue (from completed appointments)
    const todayRevenue = await db
      .select({
        total: sql<string>`COALESCE(SUM(${appointmentsSchema.paidAmount}), 0)`.as('total'),
      })
      .from(appointmentsSchema)
      .where(
        and(
          eq(appointmentsSchema.organizationId, organization.id),
          eq(appointmentsSchema.status, 'completed'),
          gte(appointmentsSchema.appointmentDatetime, today),
          lte(appointmentsSchema.appointmentDatetime, tomorrow),
        ),
      );

    const revenueAmount = Number(todayRevenue[0]?.total || '0');

    // Calculate yesterday's revenue for comparison
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    const yesterdayRevenue = await db
      .select({
        total: sql<string>`COALESCE(SUM(${appointmentsSchema.paidAmount}), 0)`.as('total'),
      })
      .from(appointmentsSchema)
      .where(
        and(
          eq(appointmentsSchema.organizationId, organization.id),
          eq(appointmentsSchema.status, 'completed'),
          gte(appointmentsSchema.appointmentDatetime, yesterday),
          lte(appointmentsSchema.appointmentDatetime, today),
        ),
      );

    const yesterdayAmount = Number(yesterdayRevenue[0]?.total || '0');
    const revenueChange = yesterdayAmount > 0
      ? ((revenueAmount - yesterdayAmount) / yesterdayAmount) * 100
      : revenueAmount > 0 ? 100 : 0;

    // Get outstanding balances
    const outstandingBalances = todayAppointments.filter(
      apt => Number(apt.balanceDue) > 0,
    );

    // Get cancellations
    const cancellations = await db
      .select({
        id: cancellationsSchema.id,
        bookingType: cancellationsSchema.bookingType,
        appointmentId: cancellationsSchema.bookingId,
        cancellationType: cancellationsSchema.cancellationType,
        reason: cancellationsSchema.reason,
        cancelledAt: cancellationsSchema.cancelledAt,
        notes: cancellationsSchema.notes,
        appointment: {
          id: appointmentsSchema.id,
          appointmentTime: appointmentsSchema.appointmentTime,
          totalAmount: appointmentsSchema.totalAmount,
          paidAmount: appointmentsSchema.paidAmount,
          balanceDue: appointmentsSchema.balanceDue,
          status: appointmentsSchema.status,
          customer: {
            name: customersSchema.name,
          },
          service: {
            name: catalogItemsSchema.name,
          },
          staff: {
            name: staffSchema.name,
          },
        },
      })
      .from(cancellationsSchema)
      .innerJoin(appointmentsSchema, eq(cancellationsSchema.bookingId, appointmentsSchema.id))
      .innerJoin(customersSchema, eq(appointmentsSchema.customerId, customersSchema.id))
      .innerJoin(catalogItemsSchema, eq(appointmentsSchema.catalogItemId, catalogItemsSchema.id))
      .innerJoin(staffSchema, eq(appointmentsSchema.staffId, staffSchema.id))
      .where(
        and(
          eq(cancellationsSchema.bookingType, 'appointment'),
          eq(appointmentsSchema.organizationId, organization.id),
          eq(catalogItemsSchema.organizationId, organization.id),
          eq(catalogItemsSchema.type, 'service'),
          gte(cancellationsSchema.cancelledAt, today),
          lte(cancellationsSchema.cancelledAt, tomorrow),
        ),
      )
      .orderBy(desc(cancellationsSchema.cancelledAt));

    // Separate completed and upcoming appointments
    const completed = todayAppointments.filter(apt => apt.status === 'completed');
    const upcoming = todayAppointments.filter(
      apt => apt.status === 'scheduled' || apt.status === 'upcoming',
    );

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
          outstandingBalancesAmount: outstandingBalances.reduce(
            (sum, apt) => sum + Number(apt.balanceDue),
            0,
          ),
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

export async function markAppointmentNoShow(appointmentId: number) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    // Update appointment status
    await db
      .update(appointmentsSchema)
      .set({
        status: 'no_show',
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(appointmentsSchema.id, appointmentId),
          eq(appointmentsSchema.organizationId, organization.id),
        ),
      );

    // Create cancellation record
    await db.insert(cancellationsSchema).values({
      organizationId: organization.id,
      bookingType: 'appointment',
      bookingId: appointmentId,
      cancellationType: 'no_show',
      reason: 'Customer didn\'t arrive',
      cancelledAt: new Date(),
    });

    return { success: true };
  } catch (error) {
    console.error('Error marking appointment as no-show:', error);
    return { success: false, error: 'Failed to mark as no-show' };
  }
}

export async function collectBalance(appointmentId: number, amount: number, paymentMethod: string) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    // Get current appointment
    const [appointment] = await db
      .select()
      .from(appointmentsSchema)
      .where(
        and(
          eq(appointmentsSchema.id, appointmentId),
          eq(appointmentsSchema.organizationId, organization.id),
        ),
      )
      .limit(1);

    if (!appointment) {
      throw new Error('Appointment not found');
    }

    const newPaidAmount = Number(appointment.paidAmount) + amount;
    const newBalanceDue = Math.max(0, Number(appointment.totalAmount) - newPaidAmount);

    // Update appointment
    await db
      .update(appointmentsSchema)
      .set({
        paidAmount: String(newPaidAmount),
        balanceDue: String(newBalanceDue),
        updatedAt: new Date(),
      })
      .where(eq(appointmentsSchema.id, appointmentId));

    // Create payment record
    await db.insert(paymentsSchema).values({
      organizationId: organization.id,
      bookingType: 'appointment',
      bookingId: appointmentId,
      amount: String(amount),
      paymentMethod,
      paymentDate: new Date(),
    });

    return { success: true };
  } catch (error) {
    console.error('Error collecting balance:', error);
    return { success: false, error: 'Failed to collect balance' };
  }
}

export async function revertNoShow(appointmentId: number) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    // Update appointment status back to scheduled
    await db
      .update(appointmentsSchema)
      .set({
        status: 'scheduled',
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(appointmentsSchema.id, appointmentId),
          eq(appointmentsSchema.organizationId, organization.id),
        ),
      );

    // Remove cancellation record
    await db
      .delete(cancellationsSchema)
      .where(
        and(
          eq(cancellationsSchema.bookingType, 'appointment'),
          eq(cancellationsSchema.bookingId, appointmentId),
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
      return {
        success: true,
        data: {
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
          revenueTrends: { daily: [], weekly: [], monthly: [] },
        },
      };
    }
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    // Last 7 days
    const last7Days = new Date(today);
    last7Days.setDate(last7Days.getDate() - 7);

    // Last 7 days previous period (for comparison)
    const last7DaysPrevious = new Date(last7Days);
    last7DaysPrevious.setDate(last7DaysPrevious.getDate() - 7);

    // This month
    const thisMonthStart = new Date(today.getFullYear(), today.getMonth(), 1);

    // Last month
    const lastMonthStart = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    const lastMonthEnd = new Date(today.getFullYear(), today.getMonth(), 0);

    // Yesterday
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);

    // Today's revenue (from completed appointments)
    const todayRevenue = await db
      .select({
        total: sql<string>`COALESCE(SUM(${appointmentsSchema.paidAmount}), 0)`.as('total'),
      })
      .from(appointmentsSchema)
      .where(
        and(
          eq(appointmentsSchema.organizationId, organization.id),
          eq(appointmentsSchema.status, 'completed'),
          gte(appointmentsSchema.appointmentDatetime, today),
          lte(appointmentsSchema.appointmentDatetime, tomorrow),
        ),
      );

    const todayRevenueAmount = Number(todayRevenue[0]?.total || '0');

    // Yesterday's revenue
    const yesterdayRevenue = await db
      .select({
        total: sql<string>`COALESCE(SUM(${appointmentsSchema.paidAmount}), 0)`.as('total'),
      })
      .from(appointmentsSchema)
      .where(
        and(
          eq(appointmentsSchema.organizationId, organization.id),
          eq(appointmentsSchema.status, 'completed'),
          gte(appointmentsSchema.appointmentDatetime, yesterday),
          lte(appointmentsSchema.appointmentDatetime, today),
        ),
      );

    const yesterdayRevenueAmount = Number(yesterdayRevenue[0]?.total || '0');
    const todayChange = yesterdayRevenueAmount > 0
      ? ((todayRevenueAmount - yesterdayRevenueAmount) / yesterdayRevenueAmount) * 100
      : todayRevenueAmount > 0 ? 100 : 0;

    // Last 7 days revenue
    const last7DaysRevenue = await db
      .select({
        total: sql<string>`COALESCE(SUM(${appointmentsSchema.paidAmount}), 0)`.as('total'),
      })
      .from(appointmentsSchema)
      .where(
        and(
          eq(appointmentsSchema.organizationId, organization.id),
          eq(appointmentsSchema.status, 'completed'),
          gte(appointmentsSchema.appointmentDatetime, last7Days),
          lte(appointmentsSchema.appointmentDatetime, tomorrow),
        ),
      );

    const last7DaysAmount = Number(last7DaysRevenue[0]?.total || '0');

    // Previous 7 days revenue
    const previous7DaysRevenue = await db
      .select({
        total: sql<string>`COALESCE(SUM(${appointmentsSchema.paidAmount}), 0)`.as('total'),
      })
      .from(appointmentsSchema)
      .where(
        and(
          eq(appointmentsSchema.organizationId, organization.id),
          eq(appointmentsSchema.status, 'completed'),
          gte(appointmentsSchema.appointmentDatetime, last7DaysPrevious),
          lte(appointmentsSchema.appointmentDatetime, last7Days),
        ),
      );

    const previous7DaysAmount = Number(previous7DaysRevenue[0]?.total || '0');
    const last7DaysChange = previous7DaysAmount > 0
      ? ((last7DaysAmount - previous7DaysAmount) / previous7DaysAmount) * 100
      : last7DaysAmount > 0 ? 100 : 0;

    // This month revenue
    const thisMonthRevenue = await db
      .select({
        total: sql<string>`COALESCE(SUM(${appointmentsSchema.paidAmount}), 0)`.as('total'),
      })
      .from(appointmentsSchema)
      .where(
        and(
          eq(appointmentsSchema.organizationId, organization.id),
          eq(appointmentsSchema.status, 'completed'),
          gte(appointmentsSchema.appointmentDatetime, thisMonthStart),
          lte(appointmentsSchema.appointmentDatetime, tomorrow),
        ),
      );

    const thisMonthAmount = Number(thisMonthRevenue[0]?.total || '0');

    // Last month revenue
    const lastMonthRevenue = await db
      .select({
        total: sql<string>`COALESCE(SUM(${appointmentsSchema.paidAmount}), 0)`.as('total'),
      })
      .from(appointmentsSchema)
      .where(
        and(
          eq(appointmentsSchema.organizationId, organization.id),
          eq(appointmentsSchema.status, 'completed'),
          gte(appointmentsSchema.appointmentDatetime, lastMonthStart),
          lte(appointmentsSchema.appointmentDatetime, lastMonthEnd),
        ),
      );

    const lastMonthAmount = Number(lastMonthRevenue[0]?.total || '0');
    const thisMonthChange = lastMonthAmount > 0
      ? ((thisMonthAmount - lastMonthAmount) / lastMonthAmount) * 100
      : thisMonthAmount > 0 ? 100 : 0;

    // Pending payments (scheduled appointments with balance due)
    const pendingPayments = await db
      .select({
        total: sql<string>`COALESCE(SUM(${appointmentsSchema.balanceDue}), 0)`.as('total'),
        count: sql<number>`COUNT(*)`.as('count'),
      })
      .from(appointmentsSchema)
      .where(
        and(
          eq(appointmentsSchema.organizationId, organization.id),
          eq(appointmentsSchema.status, 'scheduled'),
          sql`${appointmentsSchema.balanceDue} > 0`,
        ),
      );

    const pendingAmount = Number(pendingPayments[0]?.total || '0');
    const pendingCount = Number(pendingPayments[0]?.count || 0);

    // Refunds (today) - from cancellations with paid amounts scoped to appointments
    const todayRefunds = await db
      .select({
        total: sql<string>`COALESCE(SUM(${appointmentsSchema.paidAmount}), 0)`.as('total'),
        count: sql<number>`COUNT(*)`.as('count'),
      })
      .from(cancellationsSchema)
      .innerJoin(appointmentsSchema, eq(cancellationsSchema.bookingId, appointmentsSchema.id))
      .where(
        and(
          eq(cancellationsSchema.bookingType, 'appointment'),
          eq(appointmentsSchema.organizationId, organization.id),
          gte(cancellationsSchema.cancelledAt, today),
          lte(cancellationsSchema.cancelledAt, tomorrow),
          eq(cancellationsSchema.cancellationType, 'cancelled'),
        ),
      );

    const todayRefundsAmount = Number(todayRefunds[0]?.total || '0');
    const todayRefundsCount = Number(todayRefunds[0]?.count || 0);

    // Pending refunds (all cancellations with paid amounts)
    const pendingRefunds = await db
      .select({
        total: sql<string>`COALESCE(SUM(${appointmentsSchema.paidAmount}), 0)`.as('total'),
        count: sql<number>`COUNT(*)`.as('count'),
      })
      .from(cancellationsSchema)
      .innerJoin(appointmentsSchema, eq(cancellationsSchema.bookingId, appointmentsSchema.id))
      .where(
        and(
          eq(cancellationsSchema.bookingType, 'appointment'),
          eq(appointmentsSchema.organizationId, organization.id),
          sql`${appointmentsSchema.paidAmount} > 0`,
        ),
      );

    const pendingRefundsAmount = Number(pendingRefunds[0]?.total || '0');
    const pendingRefundsCount = Number(pendingRefunds[0]?.count || 0);

    // Revenue by service type
    const revenueByService = await db
      .select({
        serviceName: catalogItemsSchema.name,
        total: sql<string>`COALESCE(SUM(${appointmentsSchema.paidAmount}), 0)`.as('total'),
      })
      .from(appointmentsSchema)
      .innerJoin(catalogItemsSchema, eq(appointmentsSchema.catalogItemId, catalogItemsSchema.id))
      .where(
        and(
          eq(appointmentsSchema.organizationId, organization.id),
          eq(catalogItemsSchema.organizationId, organization.id),
          eq(catalogItemsSchema.type, 'service'),
          eq(appointmentsSchema.status, 'completed'),
        ),
      )
      .groupBy(catalogItemsSchema.id, catalogItemsSchema.name)
      .orderBy(desc(sql`SUM(${appointmentsSchema.paidAmount})`));

    const totalRevenueByService = revenueByService.reduce((sum, s) => sum + Number(s.total), 0);

    // Revenue by payment method
    const revenueByMethod = await db
      .select({
        paymentMethod: paymentsSchema.paymentMethod,
        total: sql<string>`COALESCE(SUM(${paymentsSchema.amount}), 0)`.as('total'),
      })
      .from(paymentsSchema)
      .innerJoin(
        appointmentsSchema,
        and(
          eq(paymentsSchema.bookingId, appointmentsSchema.id),
          eq(paymentsSchema.bookingType, 'appointment'),
        ),
      )
      .where(
        and(
          eq(appointmentsSchema.organizationId, organization.id),
          eq(appointmentsSchema.status, 'completed'),
        ),
      )
      .groupBy(paymentsSchema.paymentMethod);

    const totalRevenueByMethod = revenueByMethod.reduce((sum, m) => sum + Number(m.total || '0'), 0);

    // Get daily revenue for trends (last 14 days)
    const dailyRevenueData: number[] = [];
    for (let i = 13; i >= 0; i--) {
      const date = new Date(today);
      date.setDate(date.getDate() - i);
      const dateStart = new Date(date);
      dateStart.setHours(0, 0, 0, 0);
      const dateEnd = new Date(dateStart);
      dateEnd.setDate(dateEnd.getDate() + 1);

      const dayRevenue = await db
        .select({
          total: sql<string>`COALESCE(SUM(${appointmentsSchema.paidAmount}), 0)`.as('total'),
        })
        .from(appointmentsSchema)
        .where(
          and(
            eq(appointmentsSchema.organizationId, organization.id),
            eq(appointmentsSchema.status, 'completed'),
            gte(appointmentsSchema.appointmentDatetime, dateStart),
            lte(appointmentsSchema.appointmentDatetime, dateEnd),
          ),
        );

      dailyRevenueData.push(Number(dayRevenue[0]?.total || '0'));
    }

    // Weekly data (last 12 weeks)
    const weeklyRevenueData: number[] = [];
    for (let i = 11; i >= 0; i--) {
      const weekStart = new Date(today);
      weekStart.setDate(weekStart.getDate() - (i * 7) - 6);
      weekStart.setHours(0, 0, 0, 0);
      const weekEnd = new Date(weekStart);
      weekEnd.setDate(weekEnd.getDate() + 7);

      const weekRevenue = await db
        .select({
          total: sql<string>`COALESCE(SUM(${appointmentsSchema.paidAmount}), 0)`.as('total'),
        })
        .from(appointmentsSchema)
        .where(
          and(
            eq(appointmentsSchema.organizationId, organization.id),
            eq(appointmentsSchema.status, 'completed'),
            gte(appointmentsSchema.appointmentDatetime, weekStart),
            lte(appointmentsSchema.appointmentDatetime, weekEnd),
          ),
        );

      weeklyRevenueData.push(Number(weekRevenue[0]?.total || '0'));
    }

    // Monthly data (last 12 months)
    const monthlyRevenueData: number[] = [];
    for (let i = 11; i >= 0; i--) {
      const monthStart = new Date(today.getFullYear(), today.getMonth() - i, 1);
      const monthEnd = new Date(today.getFullYear(), today.getMonth() - i + 1, 0);
      monthEnd.setHours(23, 59, 59, 999);

      const monthRevenue = await db
        .select({
          total: sql<string>`COALESCE(SUM(${appointmentsSchema.paidAmount}), 0)`.as('total'),
        })
        .from(appointmentsSchema)
        .where(
          and(
            eq(appointmentsSchema.organizationId, organization.id),
            eq(appointmentsSchema.status, 'completed'),
            gte(appointmentsSchema.appointmentDatetime, monthStart),
            lte(appointmentsSchema.appointmentDatetime, monthEnd),
          ),
        );

      monthlyRevenueData.push(Number(monthRevenue[0]?.total || '0'));
    }

    return {
      success: true,
      data: {
        todayRevenue: todayRevenueAmount,
        todayChange,
        last7DaysRevenue: last7DaysAmount,
        last7DaysChange,
        thisMonthRevenue: thisMonthAmount,
        thisMonthChange,
        pendingPayments: pendingAmount,
        pendingPaymentsCount: pendingCount,
        todayRefunds: todayRefundsAmount,
        todayRefundsCount,
        pendingRefunds: pendingRefundsAmount,
        pendingRefundsCount,
        revenueByService: revenueByService.map(s => ({
          service: s.serviceName,
          amount: Number(s.total),
          percentage: totalRevenueByService > 0 ? Math.round((Number(s.total) / totalRevenueByService) * 100) : 0,
        })),
        revenueByMethod: revenueByMethod.map(m => ({
          method: m.paymentMethod || 'unknown',
          amount: Number(m.total || '0'),
          percentage: totalRevenueByMethod > 0 ? Math.round((Number(m.total || '0') / totalRevenueByMethod) * 100) : 0,
        })),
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
  period: 'today' | 'last7days' | 'last30days' | 'custom',
  customStartDate?: string,
  customEndDate?: string,
) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return {
        success: true,
        data: {
          transactions: [],
          summary: { totalRevenue: 0, appointments: 0, refunds: 0 },
        },
      };
    }

    // Calculate date range based on period
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    let startDate: Date;
    let endDate: Date = new Date();
    endDate.setHours(23, 59, 59, 999);

    if (period === 'today') {
      startDate = new Date(today);
    } else if (period === 'last7days') {
      startDate = new Date(today);
      startDate.setDate(startDate.getDate() - 6); // Include today, so 6 days ago
    } else if (period === 'last30days') {
      startDate = new Date(today);
      startDate.setDate(startDate.getDate() - 29); // Include today, so 29 days ago
    } else if (period === 'custom' && customStartDate && customEndDate) {
      startDate = new Date(customStartDate);
      startDate.setHours(0, 0, 0, 0);
      endDate = new Date(customEndDate);
      endDate.setHours(23, 59, 59, 999);
    } else {
      // Default to last 7 days if custom range is invalid
      startDate = new Date(today);
      startDate.setDate(startDate.getDate() - 6);
    }

    const transactions: Array<{
      id: number;
      date: string;
      service: string;
      method: string;
      amount: number;
      type: 'Payment' | 'Refund';
    }> = [];

    // Fetch payment transactions from unified payments table
    const payments = await db
      .select({
        paymentId: paymentsSchema.id,
        paymentDate: paymentsSchema.paymentDate,
        amount: paymentsSchema.amount,
        paymentMethod: paymentsSchema.paymentMethod,
        serviceName: catalogItemsSchema.name,
      })
      .from(paymentsSchema)
      .innerJoin(
        appointmentsSchema,
        and(
          eq(paymentsSchema.bookingId, appointmentsSchema.id),
          eq(paymentsSchema.bookingType, 'appointment'),
        ),
      )
      .innerJoin(
        catalogItemsSchema,
        eq(appointmentsSchema.catalogItemId, catalogItemsSchema.id),
      )
      .where(
        and(
          eq(appointmentsSchema.organizationId, organization.id),
          eq(catalogItemsSchema.organizationId, organization.id),
          eq(catalogItemsSchema.type, 'service'),
          gte(paymentsSchema.paymentDate, startDate),
          lte(paymentsSchema.paymentDate, endDate),
        ),
      )
      .orderBy(desc(paymentsSchema.paymentDate));

    // Add payment transactions
    payments.forEach((payment) => {
      const paymentDate = payment.paymentDate instanceof Date
        ? payment.paymentDate
        : new Date(payment.paymentDate);

      // Map payment method to display format
      let method = 'cash';
      const methodLower = (payment.paymentMethod || '').toLowerCase();
      if (methodLower.includes('dialogcart') || methodLower.includes('dialog') || methodLower.includes('online')) {
        method = 'dialogcart';
      } else if (methodLower.includes('transfer') || methodLower.includes('pos') || methodLower.includes('card')) {
        method = 'transfer/pos';
      } else {
        method = 'cash';
      }

      transactions.push({
        id: payment.paymentId,
        date: paymentDate.toISOString().split('T')[0],
        service: payment.serviceName || 'Unknown',
        method,
        amount: Number(payment.amount),
        type: 'Payment',
      });
    });

    // Fetch refund transactions (cancelled appointments with payments)
    // First get cancelled appointments
    const cancelledAppointments = await db
      .select({
        cancellationId: cancellationsSchema.id,
        bookingType: cancellationsSchema.bookingType,
        appointmentId: cancellationsSchema.bookingId,
        cancelledAt: cancellationsSchema.cancelledAt,
        paidAmount: appointmentsSchema.paidAmount,
        serviceName: catalogItemsSchema.name,
      })
      .from(cancellationsSchema)
      .innerJoin(
        appointmentsSchema,
        eq(cancellationsSchema.bookingId, appointmentsSchema.id),
      )
      .innerJoin(
        catalogItemsSchema,
        eq(appointmentsSchema.catalogItemId, catalogItemsSchema.id),
      )
      .where(
        and(
          eq(cancellationsSchema.bookingType, 'appointment'),
          eq(appointmentsSchema.organizationId, organization.id),
          eq(catalogItemsSchema.organizationId, organization.id),
          eq(catalogItemsSchema.type, 'service'),
          gte(cancellationsSchema.cancelledAt, startDate),
          lte(cancellationsSchema.cancelledAt, endDate),
          sql`${appointmentsSchema.paidAmount} > 0`,
        ),
      )
      .orderBy(desc(cancellationsSchema.cancelledAt));

    // Then get payment methods for each cancelled appointment
    const refunds = await Promise.all(
      cancelledAppointments.map(async (cancelled) => {
        const paymentRecord = await db
          .select({
            paymentMethod: paymentsSchema.paymentMethod,
          })
          .from(paymentsSchema)
          .where(
            and(
              eq(paymentsSchema.bookingType, 'appointment'),
              eq(paymentsSchema.bookingId, cancelled.appointmentId),
            ),
          )
          .orderBy(desc(paymentsSchema.paymentDate))
          .limit(1);

        return {
          ...cancelled,
          paymentMethod: paymentRecord[0]?.paymentMethod || null,
        };
      }),
    );

    // Add refund transactions
    refunds.forEach((refund) => {
      const cancelledDate = refund.cancelledAt instanceof Date
        ? refund.cancelledAt
        : new Date(refund.cancelledAt);

      // Map payment method to display format
      let method = 'cash';
      const methodLower = (refund.paymentMethod || '').toLowerCase();
      if (methodLower.includes('dialogcart') || methodLower.includes('dialog') || methodLower.includes('online')) {
        method = 'dialogcart';
      } else if (methodLower.includes('transfer') || methodLower.includes('pos') || methodLower.includes('card')) {
        method = 'transfer/pos';
      } else {
        method = 'cash';
      }

      transactions.push({
        id: refund.cancellationId,
        date: cancelledDate.toISOString().split('T')[0],
        service: refund.serviceName || 'Unknown',
        method,
        amount: Number(refund.paidAmount),
        type: 'Refund',
      });
    });

    // Sort transactions by date (newest first)
    transactions.sort((a, b) => {
      const dateA = new Date(a.date);
      const dateB = new Date(b.date);
      return dateB.getTime() - dateA.getTime();
    });

    // Calculate summary statistics
    const paymentsOnly = transactions.filter(tx => tx.type === 'Payment');
    const refundsOnly = transactions.filter(tx => tx.type === 'Refund');
    const totalRevenue = paymentsOnly.reduce((sum, tx) => sum + tx.amount, 0);
    const appointmentsCount = paymentsOnly.length;
    const refundsCount = refundsOnly.length;

    return {
      success: true,
      data: {
        transactions,
        summary: {
          totalRevenue,
          appointments: appointmentsCount,
          refunds: refundsCount,
        },
      },
    };
  } catch (error) {
    console.error('Error fetching reports data:', error);
    return {
      success: false,
      error: 'Failed to fetch reports data',
      data: {
        transactions: [],
        summary: {
          totalRevenue: 0,
          appointments: 0,
          refunds: 0,
        },
      },
    };
  }
}
