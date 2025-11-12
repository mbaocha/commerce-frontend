'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';

import { getDashboardData, getLatestPayments, getPaymentStatistics, getReportsData } from '@/app/actions/dashboard';
import MainLayout from '@/components/layout/MainLayout';

import type {
  Appointment,
  ManualBookingAvailability,
  ManualBookingForm,
  ManualBookingType,
  ReportsFilter,
  ReportsPeriod,
  SettingsTab,
} from './business-dashboard.types';
import PaymentsSection from './components/PaymentsSection';
import ReportsSection from './components/ReportsSection';
import SettingsPanel from './components/SettingsPanel';
import { ManualBookingButton } from './components/ManualBookingButton';
import { ManualBookingModal } from './components/ManualBookingModal';

type ExtractData<T> = T extends { data?: infer D } ? NonNullable<D> : never;

type DashboardDataPayload = ExtractData<Awaited<ReturnType<typeof getDashboardData>>>;
type PaymentStatsPayload = ExtractData<Awaited<ReturnType<typeof getPaymentStatistics>>>;
type ReportsDataPayload = ExtractData<Awaited<ReturnType<typeof getReportsData>>>;

type DashboardCard = {
  label: string;
  value: string;
  delta: string;
  tone: string;
};

type LatestPayment = {
  id: number;
  customer: string;
  method: string;
  amount: number;
};

const DEFAULT_CURRENCY = 'USD';

const parseNumber = (value: number | string | null | undefined): number => {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
};

const formatCurrency = (
  amount: number | string | null | undefined,
  currency = DEFAULT_CURRENCY,
): string => {
  const value = parseNumber(amount);
  const hasCents = Math.abs(value - Math.trunc(value)) > 0.001;
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
      minimumFractionDigits: hasCents ? 2 : 0,
      maximumFractionDigits: hasCents ? 2 : 0,
    }).format(value);
  } catch (error) {
    return `${currency} ${hasCents ? value.toFixed(2) : value.toFixed(0)}`;
  }
};

const formatPercentageChange = (value: number | null | undefined): string => {
  if (!Number.isFinite(value ?? Number.NaN)) {
    return '—';
  }
  const rounded = Number(value ?? 0);
  if (Math.abs(rounded) < 0.01) {
    return '0%';
  }
  const formatter = new Intl.NumberFormat('en-US', {
    signDisplay: 'always',
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  return `${formatter.format(rounded)}%`;
};

const formatChangeLabel = (value: number | null | undefined, context: string): string => {
  const formatted = formatPercentageChange(value);
  if (formatted === '—' || formatted === '0%') {
    return `No change ${context}`;
  }
  return `${formatted} ${context}`;
};

const formatDateTimeLabel = (input: Date | string | null | undefined): string => {
  if (!input) {
    return '—';
  }
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) {
    return '—';
  }
  const datePart = date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
  });
  const timePart = date.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
  });
  return `${datePart} • ${timePart}`;
};

const getStatusBadge = (status: string) => {
  const normalized = status.toLowerCase();
  if (normalized === 'completed') {
    return {
      label: 'Completed',
      className: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300',
    };
  }
  if (normalized === 'no-show') {
    return {
      label: 'No-Show',
      className: 'bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300',
    };
  }
  if (normalized === 'cancelled' || normalized === 'canceled') {
    return {
      label: 'Cancelled',
      className: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300',
    };
  }
  return {
    label: 'Upcoming',
    className: 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300',
  };
};

const getCancellationTone = (status: string | undefined, reason: string | undefined | null) => {
  const source = `${status ?? ''} ${reason ?? ''}`.toLowerCase();
  if (source.includes('no-show') || source.includes('no show')) {
    return 'text-rose-500';
  }
  if (source.includes('refund')) {
    return 'text-blue-500';
  }
  if (source.includes('resched') || source.includes('cancel')) {
    return 'text-amber-500';
  }
  return 'text-gray-600 dark:text-gray-300';
};

const LoadingState = ({ rows = 3 }: { rows?: number }) => (
  <div className="space-y-3">
    {Array.from({ length: rows }).map((_, index) => (
      <div
        key={`loading-${index}`}
        className="h-10 w-full animate-pulse rounded-lg bg-gray-100 dark:bg-zinc-800/60"
      />
    ))}
  </div>
);

const DEFAULT_ROOM_OPTIONS = ['Standard Room', 'Deluxe Room', 'Suite'];
const SERVICE_SLOT_START_HOUR = 8;
const SERVICE_SLOT_END_HOUR = 20;
const SERVICE_SLOT_INTERVAL_MINUTES = 30;

type DashboardBooking = DashboardDataPayload extends { upcomingAppointments: Array<infer U> } ? U : never;
type ManualBookingErrorMap = Partial<Record<keyof ManualBookingForm | 'form' | 'availability', string>>;

const formatDateInput = (date: Date): string => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const createServiceSlotList = () => {
  const slots: Array<{ value: string; label: string }> = [];
  const base = new Date();
  base.setHours(SERVICE_SLOT_START_HOUR, 0, 0, 0);
  const end = new Date(base);
  end.setHours(SERVICE_SLOT_END_HOUR, 0, 0, 0);

  while (base <= end) {
    const slotDate = new Date(base);
    const value = `${slotDate.getHours().toString().padStart(2, '0')}:${slotDate.getMinutes().toString().padStart(2, '0')}`;
    const label = slotDate.toLocaleTimeString('en-US', {
      hour: 'numeric',
      minute: '2-digit',
    });
    slots.push({ value, label });
    base.setMinutes(base.getMinutes() + SERVICE_SLOT_INTERVAL_MINUTES);
  }

  return slots;
};

const combineDateAndTime = (date: Date, timeValue: string): Date => {
  const parts = timeValue.split(':');
  const hours = Number.parseInt(parts[0] ?? '0', 10);
  const minutes = Number.parseInt(parts[1] ?? '0', 10);
  const result = new Date(date);
  const safeHours = Number.isFinite(hours) ? hours : 0;
  const safeMinutes = Number.isFinite(minutes) ? minutes : 0;
  result.setHours(safeHours, safeMinutes, 0, 0);
  return result;
};

const parseAppointmentTimeToValue = (label: string | null | undefined): string | null => {
  if (!label) {
    return null;
  }
  const normalized = label.trim();
  if (!normalized) {
    return null;
  }

  const direct = new Date(`1970-01-01T${normalized}`);
  if (!Number.isNaN(direct.getTime())) {
    return `${direct.getHours().toString().padStart(2, '0')}:${direct.getMinutes().toString().padStart(2, '0')}`;
  }

  const match = normalized.toUpperCase().match(/(\d{1,2})(?::(\d{2}))?\s*(AM|PM)/);
  if (!match) {
    return null;
  }

  const hoursRaw = match[1] ?? '0';
  const minutesRaw = match[2];
  const period = match[3] ?? 'AM';

  let hours = Number.parseInt(hoursRaw, 10);
  const minutes = typeof minutesRaw === 'string' ? Number.parseInt(minutesRaw, 10) : 0;

  if (period === 'AM') {
    hours = hours % 12;
  } else if (period === 'PM') {
    hours = hours % 12 + 12;
  }

  return `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}`;
};

const hasDateRangeOverlap = (startA: string, endA: string, startB: string, endB: string): boolean => {
  if (!startA || !endA || !startB || !endB) {
    return false;
  }
  const rangeAStart = new Date(startA).getTime();
  const rangeAEnd = new Date(endA).getTime();
  const rangeBStart = new Date(startB).getTime();
  const rangeBEnd = new Date(endB).getTime();
  if (!Number.isFinite(rangeAStart) || !Number.isFinite(rangeAEnd) || !Number.isFinite(rangeBStart) || !Number.isFinite(rangeBEnd)) {
    return false;
  }
  return rangeAStart < rangeBEnd && rangeBStart < rangeAEnd;
};

const createInitialManualBookingForm = (): ManualBookingForm => {
  const today = new Date();
  const tomorrow = new Date(today);
  tomorrow.setDate(today.getDate() + 1);
  return {
    customerName: '',
    bookingType: 'service',
    serviceName: '',
    staffName: '',
    time: '',
    roomType: '',
    checkIn: formatDateInput(today),
    checkOut: formatDateInput(tomorrow),
    totalPrice: '',
    amountPaid: '',
    paymentMethod: 'dialogcart',
    status: 'completed',
  };
};

function DashboardMain({
  loading,
  error,
  dashboardData,
  paymentStats,
}: {
  loading: boolean;
  error: string | null;
  dashboardData: DashboardDataPayload | null;
  paymentStats: PaymentStatsPayload | null;
}) {
  const cards = useMemo<DashboardCard[]>(() => {
    const stats = dashboardData?.stats;
    const payments = paymentStats;
    return [
      {
        label: "Today's Revenue",
        value: payments ? formatCurrency(payments.todayRevenue) : '—',
        delta: payments ? formatChangeLabel(payments.todayChange, 'vs yesterday') : 'Loading…',
        tone: (payments?.todayChange ?? 0) < 0 ? 'text-rose-600' : 'text-emerald-600',
      },
      {
        label: "Today's Bookings",
        value: stats ? String(stats.todayAppointmentsCount) : '—',
        delta: stats
          ? `${stats.completedCount} completed • ${stats.upcomingCount} upcoming`
          : 'Loading…',
        tone: 'text-blue-600',
      },
      {
        label: 'Outstanding Balances',
        value: stats ? formatCurrency(stats.outstandingBalancesAmount) : '—',
        delta: stats
          ? `${stats.outstandingBalancesCount} bookings owe balance`
          : 'Loading…',
        tone: 'text-amber-600',
      },
      {
        label: 'Cancellations',
        value: stats ? String(stats.cancellationsCount) : '—',
        delta: stats
          ? `${stats.noShowCount} no-show • ${stats.cancelledCount} cancelled`
          : 'Loading…',
        tone: 'text-rose-600',
      },
    ];
  }, [dashboardData, paymentStats]);

  const revenueByService = paymentStats?.revenueByService ?? [];
  const revenueByMethod = paymentStats?.revenueByMethod ?? [];
  const topServices = useMemo(() => {
    if (!revenueByService.length) {
      return [];
    }
    return [...revenueByService]
      .sort((a, b) => (Number.isFinite(b.amount) ? b.amount : 0) - (Number.isFinite(a.amount) ? a.amount : 0))
      .slice(0, 5);
  }, [revenueByService]);

  const cancellations = dashboardData?.cancellations ?? [];

  return (
    <div className="space-y-8">
      <section className="grid grid-cols-1 gap-6 sm:grid-cols-2 xl:grid-cols-4">
        {cards.map(card => (
          <div
            key={card.label}
            className="rounded-xl border border-gray-200 bg-white/80 p-6 shadow-sm backdrop-blur-lg transition-transform hover:scale-[1.01] hover:shadow-[0_0_0_3px_rgba(99,102,241,0.12)] dark:border-zinc-800 dark:bg-zinc-900/60"
          >
            <p className="mb-1 text-sm text-gray-500">{card.label}</p>
            <p className={`text-3xl font-semibold ${card.tone}`}>{card.value}</p>
            <p className="mt-1 text-sm text-gray-600 dark:text-gray-300">{card.delta}</p>
          </div>
        ))}
      </section>

      <section className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div className="rounded-xl border border-gray-200 bg-white/80 p-6 shadow-sm backdrop-blur-lg dark:border-zinc-800 dark:bg-zinc-900/60">
          <h3 className="mb-4 font-semibold">Revenue by Service Type</h3>
          {loading && !revenueByService.length ? (
            <LoadingState rows={3} />
          ) : revenueByService.length ? (
          <div className="space-y-4">
              {revenueByService.map((item, index) => {
                const colors = ['bg-indigo-500', 'bg-emerald-500', 'bg-amber-500', 'bg-rose-500', 'bg-slate-500'];
                const color = colors[index % colors.length];
                return (
                  <div key={item.service}>
                    <div className="mb-1 flex justify-between text-sm">
                      <span>{item.service}</span>
                      <span>
                        {formatCurrency(item.amount)}
                        {' • '}
                        {item.percentage}%
                      </span>
                </div>
                    <div className="h-2 rounded-full bg-gray-100 dark:bg-zinc-800">
                  <div
                        className={`h-2 rounded-full ${color}`}
                        style={{ width: `${Math.min(100, Math.max(0, item.percentage))}%` }}
                  />
                </div>
              </div>
                );
              })}
          </div>
          ) : (
            <p className="text-sm text-gray-500 dark:text-gray-400">No revenue data yet.</p>
          )}
        </div>

        <div className="rounded-xl border border-gray-200 bg-white/80 p-6 shadow-sm backdrop-blur-lg dark:border-zinc-800 dark:bg-zinc-900/60">
          <h3 className="mb-4 font-semibold">Revenue by Payment Method</h3>
          {loading && !revenueByMethod.length ? (
            <LoadingState rows={3} />
          ) : revenueByMethod.length ? (
          <div className="space-y-3">
              {revenueByMethod.map((row, index) => {
                const dots = ['bg-indigo-500', 'bg-amber-500', 'bg-emerald-500', 'bg-slate-500'];
                const dot = dots[index % dots.length];
                return (
                  <div key={row.method} className="flex justify-between text-sm">
                <span className="flex items-center gap-2">
                      <span className={`h-2 w-2 rounded-full ${dot}`} />
                      {row.method.toUpperCase()}
                    </span>
                    <span>
                      {formatCurrency(row.amount)}
                      {' • '}
                      {row.percentage}%
                </span>
              </div>
                );
              })}
          </div>
          ) : (
            <p className="text-sm text-gray-500 dark:text-gray-400">No payments recorded yet.</p>
          )}
        </div>
      </section>

      <section className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div className="rounded-xl border border-gray-200 bg-white/80 p-6 shadow-sm backdrop-blur-lg dark:border-zinc-800 dark:bg-zinc-900/60">
          <h3 className="mb-4 font-semibold">Top Services Today</h3>
          {loading && !topServices.length ? (
            <LoadingState rows={5} />
          ) : topServices.length ? (
            <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
                  <tr className="rounded-lg bg-gray-50 text-xs font-medium uppercase tracking-wide text-gray-500 dark:bg-zinc-800 dark:text-gray-300">
                    <th className="rounded-l-lg py-3 pl-3 text-left">Service</th>
                <th className="py-3 text-right">Revenue</th>
                    <th className="rounded-r-lg py-3 pr-3 text-right">Share</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-200 dark:divide-zinc-800">
                  {topServices.map(item => (
                <tr
                  key={item.service}
                      className="transition-colors duration-200 hover:bg-gray-50 dark:hover:bg-zinc-800/60"
                    >
                      <td className="py-3 pl-3 font-medium text-gray-900 dark:text-gray-100">
                        {item.service}
                      </td>
                      <td className="py-3 text-right text-gray-600 dark:text-gray-300">
                        {formatCurrency(item.amount)}
                  </td>
                      <td className="py-3 pr-3 text-right text-gray-600 dark:text-gray-300">
                        {item.percentage}%
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
            </div>
          ) : (
            <p className="text-sm text-gray-500 dark:text-gray-400">No services completed yet.</p>
          )}
        </div>

        <div className="rounded-xl border border-gray-200 bg-white/80 p-6 shadow-sm backdrop-blur-lg dark:border-zinc-800 dark:bg-zinc-900/60">
          <div className="mb-4 flex items-center justify-between">
            <h3 className="font-semibold">Cancellations &amp; Issues</h3>
            {cancellations.length > 0 && (
              <span className="text-xs text-gray-500">{cancellations.length} logged</span>
            )}
          </div>
          {loading && !cancellations.length ? (
            <LoadingState rows={4} />
          ) : cancellations.length ? (
            <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
                  <tr className="rounded-lg bg-gray-50 text-xs font-medium uppercase tracking-wide text-gray-500 dark:bg-zinc-800 dark:text-gray-300">
                    <th className="rounded-l-lg py-3 pl-3 text-left">Customer</th>
                <th className="py-3 text-left">Service</th>
                <th className="py-3 text-left">Staff</th>
                    <th className="rounded-r-lg py-3 pr-3 text-right">Reason</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-200 dark:divide-zinc-800">
                  {cancellations.map((item, index) => (
                    <tr
                      key={`${item.id}-${index}`}
                      className="transition-colors duration-200 hover:bg-gray-50 dark:hover:bg-zinc-800/60"
                    >
                      <td className="py-3 pl-3">
                        <p className="font-medium text-gray-900 dark:text-gray-100">
                          {item.appointment.customer.name}
                        </p>
                        <p className="text-xs text-gray-500 dark:text-gray-400">
                          {formatDateTimeLabel(item.cancelledAt)}
                        </p>
                      </td>
                      <td className="py-3 text-gray-600 dark:text-gray-300">
                        {item.appointment.service.name}
                      </td>
                      <td className="py-3 text-gray-600 dark:text-gray-300">
                        {item.appointment.staff?.name ?? '—'}
                      </td>
                      <td
                        className={`py-3 pr-3 text-right font-medium ${getCancellationTone(item.cancellationType, item.reason)}`}
                      >
                        {item.reason || item.cancellationType.replace('_', ' ')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
            </div>
          ) : (
            <p className="text-sm text-gray-500 dark:text-gray-400">No cancellations recorded today.</p>
          )}
          {error && (
            <p className="mt-3 text-sm text-rose-500">{error}</p>
          )}
        </div>
      </section>
    </div>
  );
}

function DashboardRightPanel({
  loading,
  error,
  dashboardData,
  paymentStats,
  reportsData,
  latestPayments,
}: {
  loading: boolean;
  error: string | null;
  dashboardData: DashboardDataPayload | null;
  paymentStats: PaymentStatsPayload | null;
  reportsData: ReportsDataPayload | null;
  latestPayments: LatestPayment[];
}) {
  const toDate = (value: Date | string | null | undefined): Date => {
    if (!value) {
      return new Date(0);
    }
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? new Date(0) : date;
  };

  const todaysAppointments = useMemo(() => {
    const upcoming = dashboardData?.upcomingAppointments ?? [];
    const completed = dashboardData?.completedAppointments ?? [];
    const combined = [...upcoming, ...completed];
    combined.sort((a, b) => toDate(a.appointmentDatetime).getTime() - toDate(b.appointmentDatetime).getTime());
    return combined.slice(0, 6);
  }, [dashboardData]);

  const paymentsFallback = paymentStats?.revenueByMethod ?? [];
  const recentPayments = useMemo(() => {
    if (latestPayments.length > 0) {
      return latestPayments.map(payment => ({
        id: payment.id,
        customerName: payment.customer,
        methodLabel: payment.method,
        amount: payment.amount,
      }));
    }

    const reportTransactions = reportsData?.transactions
      ?.filter(tx => tx.type === 'Payment')
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
      .slice(0, 3)
      .map(tx => ({
        id: tx.id,
        customerName: tx.customer ?? tx.service,
        methodLabel: tx.method,
        amount: tx.amount,
      })) ?? [];

    if (reportTransactions.length > 0) {
      return reportTransactions;
    }

    const completed = dashboardData?.completedAppointments ?? [];
    if (completed.length > 0) {
      return [...completed]
        .sort((a, b) => toDate(b.appointmentDatetime).getTime() - toDate(a.appointmentDatetime).getTime())
        .slice(0, 3)
        .map(item => ({
          id: item.id,
          customerName: item.customer?.name ?? 'Unknown',
          methodLabel: 'Payment',
          amount: parseNumber(item.paidAmount),
        }));
    }

    return paymentsFallback.slice(0, 3).map((row, index) => ({
      id: index,
      customerName: row.method.toUpperCase(),
      methodLabel: row.method,
      amount: row.amount,
    }));
  }, [dashboardData, paymentsFallback, reportsData, latestPayments]);

  const appointmentsDateLabel = useMemo(() => {
    const [first] = dashboardData?.upcomingAppointments ?? [];
    if (first) {
      return new Date(first.appointmentDate).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      });
    }
    return new Date().toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
  }, [dashboardData]);

  return (
    <aside className="space-y-6">
      <div className="rounded-xl border border-gray-200 bg-white/80 p-6 shadow-sm backdrop-blur-lg dark:border-zinc-800 dark:bg-zinc-900/60">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="font-semibold">Today's Appointments</h3>
          <span className="text-xs text-gray-500">{appointmentsDateLabel}</span>
        </div>
        <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
              <tr className="border-b border-gray-200 text-xs uppercase text-gray-500 dark:border-zinc-800">
                <th className="py-2 text-left">Time</th>
                <th className="py-2 text-left">Customer</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-200 dark:divide-zinc-800">
              {loading && !todaysAppointments.length ? (
                <tr>
                  <td colSpan={2} className="py-6 text-center text-sm text-gray-500">
                    Loading appointments...
              </td>
            </tr>
              ) : todaysAppointments.length ? (
                todaysAppointments.map(appointment => {
                  const badge = getStatusBadge(appointment.status);
                  const paid = parseNumber(appointment.paidAmount);
                  const total = parseNumber(appointment.totalAmount);
                  const balance = Math.max(0, total - paid);
                  return (
                    <tr key={appointment.id}>
                      <td className="py-3 align-top text-gray-600 dark:text-gray-300">
                        {appointment.appointmentTime}
                      </td>
                      <td className="py-3">
                        <p className="font-medium text-gray-900 dark:text-gray-100">
                          {appointment.customer.name ?? appointment.customer}
                        </p>
                        <p className="text-xs text-gray-500">
                          {appointment.service.name ?? appointment.service}
                          {appointment.staff?.name ? ` • ${appointment.staff.name}` : ''}
                        </p>
                        <p className="mt-1 text-xs text-gray-600 dark:text-gray-400">
                          Paid {formatCurrency(paid)} / {formatCurrency(total)}
                          {balance > 0 ? ` (Balance ${formatCurrency(balance)})` : ''}
                        </p>
                        <span
                          className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs ${badge.className}`}
                        >
                          {badge.label}
                        </span>
              </td>
            </tr>
                  );
                })
              ) : (
                <tr>
                  <td colSpan={2} className="py-6 text-center text-sm text-gray-500">
                    No appointments scheduled today.
              </td>
            </tr>
              )}
          </tbody>
        </table>
        </div>
      </div>

      <div className="rounded-xl border border-gray-200 bg-white/80 p-6 shadow-sm backdrop-blur-lg dark:border-zinc-800 dark:bg-zinc-900/60">
        <h3 className="mb-3 font-semibold">Recent Payments</h3>
        <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
              <tr className="border-b border-gray-200 text-xs uppercase text-gray-500 dark:border-zinc-800">
                <th className="py-2 text-left">Customer</th>
                <th className="py-2 text-right">Amount</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-200 dark:divide-zinc-800">
              {loading && !recentPayments.length ? (
            <tr>
                  <td colSpan={2} className="py-6 text-center text-sm text-gray-500">
                    Loading payments...
              </td>
            </tr>
              ) : recentPayments.length ? (
                recentPayments.map(payment => (
                  <tr key={payment.id}>
                    <td className="py-3">
                      <p className="font-medium text-gray-900 dark:text-gray-100">
                        {payment.customerName}
                      </p>
                      <p className="text-xs uppercase tracking-wide text-gray-500">
                        {payment.methodLabel.toUpperCase()}
                      </p>
                    </td>
                    <td className="py-3 text-right text-gray-700 dark:text-gray-200">
                      {formatCurrency(payment.amount)}
              </td>
            </tr>
                ))
              ) : (
            <tr>
                  <td colSpan={2} className="py-6 text-center text-sm text-gray-500">
                    No payments recorded today.
              </td>
            </tr>
              )}
          </tbody>
        </table>
      </div>
        {error && (
          <p className="mt-3 text-sm text-rose-500">
            {error}
          </p>
        )}
    </div>
    </aside>
  );
}

export default function BusinessDashboard2() {
  const [dashboardData, setDashboardData] = useState<DashboardDataPayload | null>(null);
  const [paymentStats, setPaymentStats] = useState<PaymentStatsPayload | null>(null);
  const [reportsData, setReportsDataState] = useState<ReportsDataPayload | null>(null);
  const [reportsLoading, setReportsLoading] = useState(true);
  const [latestPayments, setLatestPayments] = useState<LatestPayment[]>([]);
  const [cancellations, setCancellations] = useState<Appointment[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeSection, setActiveSection] = useState<'overview' | 'payments' | 'reports' | 'settings'>('overview');
  const [activeSettingsTab, setActiveSettingsTab] = useState<SettingsTab>('profile');
  const [reportsPeriod, setReportsPeriod] = useState<ReportsPeriod>('today');
  const [reportsFilter, setReportsFilter] = useState<ReportsFilter>('all');
  const [customDateRange, setCustomDateRange] = useState({ startDate: '', endDate: '' });
  const serviceSlotOptions = useMemo(() => createServiceSlotList(), []);
  const [manualBookingOpen, setManualBookingOpen] = useState(false);
  const [manualBookingForm, setManualBookingForm] = useState<ManualBookingForm>(() => createInitialManualBookingForm());
  const [manualBookingErrors, setManualBookingErrors] = useState<ManualBookingErrorMap>({});
  const [isSavingManualBooking, setIsSavingManualBooking] = useState(false);
  const [toast, setToast] = useState<{ message: string; tone: 'success' | 'error' } | null>(null);

  const searchParams = useSearchParams();

  useEffect(() => {
    if (!toast) {
      return;
    }
    const timeout = window.setTimeout(() => setToast(null), 4000);
    return () => window.clearTimeout(timeout);
  }, [toast]);

  const mapCancellationToAppointment = (cancellation: DashboardDataPayload['cancellations'][number]): Appointment => {
    const booking = cancellation.appointment as any;
    const totalAmount = parseNumber(booking?.totalAmount ?? 0);
    const paidAmount = parseNumber(booking?.paidAmount ?? 0);
    const balanceDue = Math.max(0, parseNumber(booking?.balanceDue ?? totalAmount - paidAmount));
    const paymentStatus = balanceDue === 0 ? 'paid-in-full' : paidAmount > 0 ? 'partial-payment' : 'no-payment';
    const status = cancellation.cancellationType === 'no_show' ? 'no-show' : 'cancelled';

    return {
      id: cancellation.id,
      time: formatDateTimeLabel(
        booking?.appointmentDatetime ?? booking?.startsAt ?? booking?.appointmentDate ?? null,
      ),
      customer: booking?.customer?.name ?? 'Unknown',
      service: booking?.service?.name ?? 'Unknown',
      staff: booking?.staff?.name ?? '—',
      totalAmount: formatCurrency(totalAmount),
      reservationFee: formatCurrency(paidAmount),
      balance: formatCurrency(balanceDue),
      paymentStatus,
      status,
      issue: status === 'no-show' ? 'No Show' : 'Cancelled',
      reason: cancellation.reason ?? undefined,
    };
  };

  const resetManualBookingForm = useCallback(() => {
    setManualBookingForm(createInitialManualBookingForm());
    setManualBookingErrors({});
  }, []);

  const openManualBooking = useCallback(() => {
    resetManualBookingForm();
    setManualBookingOpen(true);
  }, [resetManualBookingForm]);

  const closeManualBooking = useCallback(() => {
    setManualBookingOpen(false);
    resetManualBookingForm();
  }, [resetManualBookingForm]);

  const handleManualBookingChange = useCallback(<Field extends keyof ManualBookingForm>(
    field: Field,
    value: ManualBookingForm[Field],
  ) => {
    setManualBookingForm(prev => {
      const next = { ...prev, [field]: value } as ManualBookingForm;
      if (field === 'staffName') {
        next.time = '' as ManualBookingForm['time'];
      }
      if (field === 'checkIn' && next.checkOut && typeof value === 'string' && next.checkOut < value) {
        next.checkOut = value as ManualBookingForm['checkOut'];
      }
      return next;
    });
    setManualBookingErrors(prev => {
      if (!prev[field] && field !== 'checkIn' && field !== 'checkOut') {
        return prev;
      }
      const nextErrors: ManualBookingErrorMap = { ...prev };
      delete nextErrors[field];
      if (field === 'staffName') {
        delete nextErrors.time;
      }
      if (field === 'checkIn' || field === 'checkOut') {
        delete nextErrors.availability;
      }
      return nextErrors;
    });
  }, []);

  const serviceOptions = useMemo(() => {
    const values = new Set<string>();
    const collect = (booking: DashboardBooking) => {
      const name = booking?.service?.name?.trim();
      if (name) {
        values.add(name);
      }
    };
    (dashboardData?.upcomingAppointments ?? []).forEach(collect);
    (dashboardData?.completedAppointments ?? []).forEach(collect);
    return Array.from(values).sort((a, b) => a.localeCompare(b));
  }, [dashboardData?.upcomingAppointments, dashboardData?.completedAppointments]);

  const staffOptions = useMemo(() => {
    const values = new Set<string>();
    const collect = (booking: DashboardBooking) => {
      const name = booking?.staff?.name?.trim();
      if (name) {
        values.add(name);
      }
    };
    (dashboardData?.upcomingAppointments ?? []).forEach(collect);
    (dashboardData?.completedAppointments ?? []).forEach(collect);
    return Array.from(values).sort((a, b) => a.localeCompare(b));
  }, [dashboardData?.upcomingAppointments, dashboardData?.completedAppointments]);

  const roomOptions = useMemo(() => {
    const values = new Set<string>();
    const collect = (booking: DashboardBooking) => {
      const metadata = (booking as any)?.manualDetails as { roomType?: string } | undefined;
      const bookingType = (booking as any)?.bookingType as ManualBookingType | undefined;
      const manualRoom = metadata?.roomType?.trim();
      if (manualRoom) {
        values.add(manualRoom);
        return;
      }
      const serviceRoom = bookingType === 'room' ? booking?.service?.name?.trim() : undefined;
      if (serviceRoom) {
        values.add(serviceRoom);
      }
    };
    (dashboardData?.upcomingAppointments ?? []).forEach(collect);
    (dashboardData?.completedAppointments ?? []).forEach(collect);
    const list = Array.from(values).filter(Boolean);
    if (list.length === 0) {
      return DEFAULT_ROOM_OPTIONS;
    }
    return list.sort((a, b) => a.localeCompare(b));
  }, [dashboardData?.upcomingAppointments, dashboardData?.completedAppointments]);

  const manualAvailability = useMemo<ManualBookingAvailability>(() => {
    const staffName = manualBookingForm.staffName.trim().toLowerCase();
    const upcoming = dashboardData?.upcomingAppointments ?? [];
    const completed = dashboardData?.completedAppointments ?? [];

    const takenSlots = new Set<string>();
    if (staffName) {
      upcoming.forEach(booking => {
        const bookingStaff = booking.staff?.name?.trim().toLowerCase() ?? '';
        if (bookingStaff === staffName) {
          const slotValue = parseAppointmentTimeToValue(booking.appointmentTime);
          if (slotValue) {
            takenSlots.add(slotValue);
          }
        }
      });
    }

    const serviceSlots = serviceSlotOptions.map(slot => ({
      ...slot,
      available: staffName ? !takenSlots.has(slot.value) : true,
      reason: staffName && takenSlots.has(slot.value) ? 'Already booked' : undefined,
    }));

    const roomConflictMap = new Map<string, ManualBookingAvailability['roomConflicts'][number]['ranges']>();
    const collectRoom = (booking: DashboardBooking) => {
      const metadata = (booking as any)?.manualDetails as {
        roomType?: string;
        checkIn?: string;
        checkOut?: string;
      } | undefined;
      const bookingType = (booking as any)?.bookingType as ManualBookingType | undefined;
      const roomType = metadata?.roomType ?? (bookingType === 'room' ? booking?.service?.name : undefined);
      if (!roomType) {
        return;
      }
      if (!roomConflictMap.has(roomType)) {
        roomConflictMap.set(roomType, []);
      }
      if (metadata?.checkIn && metadata?.checkOut) {
        roomConflictMap.get(roomType)!.push({
          checkIn: metadata.checkIn,
          checkOut: metadata.checkOut,
          customerName: booking.customer?.name ?? 'Guest',
        });
      }
    };
    upcoming.forEach(collectRoom);
    completed.forEach(collectRoom);

    const roomConflicts = Array.from(roomConflictMap.entries()).map(([roomType, ranges]) => ({
      roomType,
      ranges,
    }));

    return {
      serviceSlots,
      roomConflicts,
    };
  }, [
    dashboardData?.upcomingAppointments,
    dashboardData?.completedAppointments,
    manualBookingForm.staffName,
    serviceSlotOptions,
  ]);

  const handleSaveManualBooking = useCallback(() => {
    const trimmedCustomer = manualBookingForm.customerName.trim();
    const nextErrors: ManualBookingErrorMap = {};

    if (!trimmedCustomer) {
      nextErrors.customerName = 'Customer name is required.';
    }

    if (manualBookingForm.bookingType === 'service') {
      if (!manualBookingForm.serviceName.trim()) {
        nextErrors.serviceName = 'Service name is required.';
      }
      if (!manualBookingForm.staffName.trim()) {
        nextErrors.staffName = 'Assign a staff member.';
      }
      if (!manualBookingForm.time) {
        nextErrors.time = 'Select a time slot.';
      }
      const slotMeta = manualAvailability.serviceSlots.find(slot => slot.value === manualBookingForm.time);
      if (manualBookingForm.time && slotMeta && !slotMeta.available) {
        nextErrors.time = 'Selected slot is already booked.';
      }
    } else {
      if (!manualBookingForm.roomType.trim()) {
        nextErrors.roomType = 'Room type is required.';
      }
      if (!manualBookingForm.checkIn) {
        nextErrors.checkIn = 'Check-in date is required.';
      }
      if (!manualBookingForm.checkOut) {
        nextErrors.checkOut = 'Check-out date is required.';
      }
      if (
        manualBookingForm.checkIn
        && manualBookingForm.checkOut
        && manualBookingForm.checkOut <= manualBookingForm.checkIn
      ) {
        nextErrors.checkOut = 'Check-out must be after check-in.';
      }
      const roomConflict = manualAvailability.roomConflicts.find(conflict => conflict.roomType === manualBookingForm.roomType);
      if (
        manualBookingForm.checkIn
        && manualBookingForm.checkOut
        && roomConflict?.ranges.some(range =>
          hasDateRangeOverlap(range.checkIn, range.checkOut, manualBookingForm.checkIn, manualBookingForm.checkOut),
        )
      ) {
        nextErrors.availability = 'Selected dates overlap with an existing booking.';
      }
    }

    const totalAmount = parseNumber(manualBookingForm.totalPrice);
    if (totalAmount <= 0) {
      nextErrors.totalPrice = 'Enter the total price.';
    }

    const amountPaid = parseNumber(manualBookingForm.amountPaid);
    if (amountPaid < 0) {
      nextErrors.amountPaid = 'Amount paid cannot be negative.';
    } else if (amountPaid > totalAmount) {
      nextErrors.amountPaid = 'Amount paid cannot exceed the total.';
    }

    if (Object.keys(nextErrors).length > 0) {
      setManualBookingErrors(nextErrors);
      setToast({ message: 'Review the form to continue.', tone: 'error' });
      return;
    }

    setIsSavingManualBooking(true);
    try {
      const bookingId = Date.now();
      const now = new Date();
      const balanceDue = Math.max(0, totalAmount - amountPaid);
      const baseDate = manualBookingForm.bookingType === 'service'
        ? new Date()
        : manualBookingForm.checkIn
          ? new Date(manualBookingForm.checkIn)
          : new Date();

      const slotLabel = manualBookingForm.bookingType === 'service'
        ? manualAvailability.serviceSlots.find(slot => slot.value === manualBookingForm.time)?.label ?? 'Manual slot'
        : 'All day';

      const appointmentDatetime = manualBookingForm.bookingType === 'service' && manualBookingForm.time
        ? combineDateAndTime(new Date(), manualBookingForm.time)
        : combineDateAndTime(baseDate, '12:00');

      const manualBooking = {
        id: bookingId,
        appointmentDate: baseDate,
        appointmentTime: slotLabel,
        appointmentDatetime,
        totalAmount: totalAmount.toFixed(2),
        paidAmount: amountPaid.toFixed(2),
        balanceDue: balanceDue.toFixed(2),
        status: manualBookingForm.status === 'completed' ? 'completed' : 'pending',
        notes: 'Manual booking override created from dashboard.',
        customer: {
          id: bookingId,
          name: trimmedCustomer,
          email: null,
          phone: null,
        },
        service: {
          id: bookingId,
          name: manualBookingForm.bookingType === 'service'
            ? manualBookingForm.serviceName.trim() || 'Manual service'
            : manualBookingForm.roomType.trim() || 'Manual room',
        },
        staff: {
          id: manualBookingForm.bookingType === 'service' && manualBookingForm.staffName.trim() ? bookingId : null,
          name: manualBookingForm.bookingType === 'service' ? manualBookingForm.staffName.trim() || null : null,
        },
        source: 'dashboard_manual' as const,
        bookingType: manualBookingForm.bookingType,
        manualDetails: manualBookingForm.bookingType === 'service'
          ? {
              staffName: manualBookingForm.staffName.trim(),
              timeValue: manualBookingForm.time,
              createdAt: now.toISOString(),
            }
          : {
              roomType: manualBookingForm.roomType.trim(),
              checkIn: manualBookingForm.checkIn,
              checkOut: manualBookingForm.checkOut,
              createdAt: now.toISOString(),
            },
      } as DashboardBooking & {
        source: 'dashboard_manual';
        bookingType: ManualBookingType;
        manualDetails?: Record<string, unknown>;
      };

      setDashboardData(prev => {
        if (!prev) {
          return {
            stats: {
              todayRevenue: manualBookingForm.status === 'completed' ? amountPaid : 0,
              revenueChange: 0,
              activeStaffCount: manualBookingForm.staffName.trim() ? 1 : 0,
              todayAppointmentsCount: 1,
              completedCount: manualBookingForm.status === 'completed' ? 1 : 0,
              upcomingCount: manualBookingForm.status === 'upcoming' ? 1 : 0,
              outstandingBalancesAmount: balanceDue,
              outstandingBalancesCount: balanceDue > 0 ? 1 : 0,
              cancellationsCount: 0,
              noShowCount: 0,
              cancelledCount: 0,
            },
            completedAppointments: manualBookingForm.status === 'completed' ? [manualBooking] : [],
            upcomingAppointments: manualBookingForm.status === 'upcoming' ? [manualBooking] : [],
            outstandingBalances: balanceDue > 0 ? [manualBooking] : [],
            cancellations: [],
          };
        }

        const nextStats = prev.stats
          ? {
              ...prev.stats,
              todayAppointmentsCount: prev.stats.todayAppointmentsCount + 1,
              completedCount: prev.stats.completedCount + (manualBookingForm.status === 'completed' ? 1 : 0),
              upcomingCount: prev.stats.upcomingCount + (manualBookingForm.status === 'upcoming' ? 1 : 0),
              outstandingBalancesAmount: prev.stats.outstandingBalancesAmount + balanceDue,
              outstandingBalancesCount: prev.stats.outstandingBalancesCount + (balanceDue > 0 ? 1 : 0),
            }
          : prev.stats;

        const nextCompleted = manualBookingForm.status === 'completed'
          ? [manualBooking, ...prev.completedAppointments]
          : prev.completedAppointments;
        const nextUpcoming = manualBookingForm.status === 'upcoming'
          ? [manualBooking, ...prev.upcomingAppointments]
          : prev.upcomingAppointments;
        const nextOutstanding = balanceDue > 0
          ? [manualBooking, ...prev.outstandingBalances]
          : prev.outstandingBalances;

        return {
          ...prev,
          stats: nextStats,
          completedAppointments: nextCompleted,
          upcomingAppointments: nextUpcoming,
          outstandingBalances: nextOutstanding,
        };
      });

      if (manualBookingForm.status === 'completed' && amountPaid > 0) {
        setLatestPayments(prev => {
          const entry = {
            id: manualBooking.id,
            customer: manualBooking.customer.name,
            method: manualBookingForm.paymentMethod,
            amount: amountPaid,
          };
          const next = [entry, ...prev];
          return next.slice(0, Math.max(prev.length || 3, 5));
        });

        setPaymentStats(prev => {
          if (!prev) {
            return prev;
          }
          const serviceName = manualBooking.service?.name ?? 'Manual service';
          const serviceCopy = [...prev.revenueByService];
          const serviceIndex = serviceCopy.findIndex(item => item.service === serviceName);
          if (serviceIndex >= 0 && serviceCopy[serviceIndex]) {
            const current = serviceCopy[serviceIndex];
            serviceCopy[serviceIndex] = {
              ...current,
              amount: current.amount + amountPaid,
            };
          } else {
            serviceCopy.push({
              service: serviceName,
              amount: amountPaid,
              percentage: 0,
            });
          }
          const serviceTotal = serviceCopy.reduce((sum, item) => sum + item.amount, 0);
          const serviceWithPct = serviceCopy.map(item => ({
            ...item,
            percentage: serviceTotal > 0 ? Number(((item.amount / serviceTotal) * 100).toFixed(1)) : 0,
          }));

          const paymentMethod = manualBookingForm.paymentMethod;
          const methodCopy = [...prev.revenueByMethod];
          const methodIndex = methodCopy.findIndex(item => item.method === paymentMethod);
          if (methodIndex >= 0 && methodCopy[methodIndex]) {
            const currentMethod = methodCopy[methodIndex];
            methodCopy[methodIndex] = {
              ...currentMethod,
              amount: currentMethod.amount + amountPaid,
            };
          } else {
            methodCopy.push({
              method: paymentMethod,
              amount: amountPaid,
              percentage: 0,
            });
          }
          const methodTotal = methodCopy.reduce((sum, item) => sum + item.amount, 0);
          const methodWithPct = methodCopy.map(item => ({
            ...item,
            percentage: methodTotal > 0 ? Number(((item.amount / methodTotal) * 100).toFixed(1)) : 0,
          }));

          return {
            ...prev,
            todayRevenue: prev.todayRevenue + amountPaid,
            last7DaysRevenue: prev.last7DaysRevenue + amountPaid,
            thisMonthRevenue: prev.thisMonthRevenue + amountPaid,
            revenueByService: serviceWithPct,
            revenueByMethod: methodWithPct,
          };
        });
      }

      // TODO: Trigger WhatsApp confirmation flow when ready.
      setToast({ message: 'Manual booking added', tone: 'success' });
      resetManualBookingForm();
      setManualBookingOpen(false);
    } catch (error) {
      console.error('[BusinessDashboard2] Failed to create manual booking', error);
      setToast({ message: 'Unable to add manual booking right now.', tone: 'error' });
    } finally {
      setIsSavingManualBooking(false);
    }
  }, [manualAvailability, manualBookingForm, resetManualBookingForm]);

  useEffect(() => {
    const section = searchParams.get('section');
    const tab = searchParams.get('tab') as SettingsTab | null;

    if (section === 'settings') {
      setActiveSection('settings');
    } else if (section === 'payments') {
      setActiveSection('payments');
    } else if (section === 'reports') {
      setActiveSection('reports');
    } else {
      setActiveSection('overview');
    }

    if (tab && ['profile', 'services', 'availability', 'payment-methods', 'faqs'].includes(tab)) {
      setActiveSettingsTab(tab);
    }
  }, [searchParams]);

  useEffect(() => {
    let isMounted = true;

    const loadDashboard = async () => {
      setLoading(true);
      setError(null);
      try {
        const [dashboardResult, paymentResult, latestPaymentsResult] = await Promise.all([
          getDashboardData(),
          getPaymentStatistics(),
          getLatestPayments(3),
        ]);

        if (!isMounted) {
          return;
        }

        if (dashboardResult.success && dashboardResult.data) {
          setDashboardData(dashboardResult.data);
          if (Array.isArray(dashboardResult.data.cancellations)) {
            setCancellations(dashboardResult.data.cancellations.map(mapCancellationToAppointment));
          } else {
            setCancellations([]);
          }
        } else if (dashboardResult.error) {
          setError(prev => prev ?? dashboardResult.error ?? 'Failed to load dashboard data.');
        }

        if (paymentResult.success && paymentResult.data) {
          setPaymentStats(paymentResult.data);
        } else if (paymentResult.error) {
          setError(prev => prev ?? paymentResult.error ?? 'Failed to load payment statistics.');
        }

        if (latestPaymentsResult.success && Array.isArray(latestPaymentsResult.data)) {
          setLatestPayments(latestPaymentsResult.data as LatestPayment[]);
        }
      } catch (err) {
        console.error('[BusinessDashboard2] Failed to load data', err);
        if (isMounted) {
          setError('Unable to load dashboard data right now.');
        }
      } finally {
        if (isMounted) {
          setLoading(false);
        }
      }
    };

    loadDashboard();

    return () => {
      isMounted = false;
    };
  }, []);

  useEffect(() => {
    let isCancelled = false;

    if (reportsPeriod === 'custom' && (!customDateRange.startDate || !customDateRange.endDate)) {
      setReportsLoading(false);
      return () => {
        isCancelled = true;
      };
    }

    setReportsLoading(true);

    const fetchReports = async () => {
      try {
        const result = await getReportsData(
          reportsPeriod,
          reportsPeriod === 'custom' ? customDateRange.startDate : undefined,
          reportsPeriod === 'custom' ? customDateRange.endDate : undefined,
        );

        if (!isCancelled) {
          if (result.success && result.data) {
            setReportsDataState(result.data);
          } else if (result.error) {
            setError(prev => prev ?? result.error ?? 'Failed to load report data.');
          }
        }
      } catch (err) {
        console.error('[BusinessDashboard2] Failed to load report data', err);
        if (!isCancelled) {
          setError(prev => prev ?? 'Unable to load report data right now.');
        }
      } finally {
        if (!isCancelled) {
          setReportsLoading(false);
        }
      }
    };

    const timeoutId = window.setTimeout(fetchReports, reportsPeriod === 'custom' ? 500 : 0);

    return () => {
      isCancelled = true;
      window.clearTimeout(timeoutId);
    };
  }, [reportsPeriod, customDateRange.startDate, customDateRange.endDate]);

  const title = activeSection === 'settings'
    ? 'Settings'
    : activeSection === 'payments'
      ? 'Payments'
      : activeSection === 'reports'
        ? 'Reports'
        : 'Business Overview';

  const showRightPanel = activeSection === 'overview';

  const rightPanel = showRightPanel
    ? (
        <DashboardRightPanel
          loading={loading}
          error={error}
          dashboardData={dashboardData}
          paymentStats={paymentStats}
          reportsData={reportsData}
          latestPayments={latestPayments}
        />
      )
    : undefined;

  return (
    <>
      {toast ? (
        <div
          className={`fixed right-6 top-24 z-[80] min-w-[240px] rounded-md px-4 py-3 text-sm font-medium shadow-lg ${
            toast.tone === 'success' ? 'bg-emerald-600 text-white' : 'bg-rose-600 text-white'
          }`}
        >
          {toast.message}
        </div>
      ) : null}

      <MainLayout
        title={title}
        rightPanel={rightPanel}
        headerActions={<ManualBookingButton onClick={openManualBooking} />}
      >
        {activeSection === 'overview' && (
          <DashboardMain
            loading={loading}
            error={error}
            dashboardData={dashboardData}
            paymentStats={paymentStats}
          />
        )}

        {activeSection === 'payments' && (
          <PaymentsSection
            paymentStats={paymentStats ?? null}
            cancellations={cancellations}
            latestPayments={latestPayments}
            onOpenManualBooking={openManualBooking}
          />
        )}

        {activeSection === 'reports' && (
          <ReportsSection
            loading={reportsLoading || loading}
            transactions={reportsData?.transactions ?? []}
            summary={reportsData?.summary ?? null}
            period={reportsPeriod}
            filter={reportsFilter}
            onChangePeriod={setReportsPeriod}
            onChangeFilter={setReportsFilter}
            customDateRange={customDateRange}
            onChangeDateRange={(field, value) => setCustomDateRange(prev => ({ ...prev, [field]: value }))}
          />
        )}

        {activeSection === 'settings' && (
          <SettingsPanel activeTab={activeSettingsTab} onSelectTab={setActiveSettingsTab} />
        )}
      </MainLayout>

      <ManualBookingModal
        isOpen={manualBookingOpen}
        form={manualBookingForm}
        availability={manualAvailability}
        serviceOptions={serviceOptions}
        staffOptions={staffOptions}
        roomOptions={roomOptions}
        errors={manualBookingErrors}
        isSaving={isSavingManualBooking}
        onClose={closeManualBooking}
        onChange={handleManualBookingChange}
        onSubmit={handleSaveManualBooking}
      />
    </>
  );
}

