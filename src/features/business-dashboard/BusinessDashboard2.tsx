'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';

import { getDashboardData, getLatestPayments, getPaymentStatistics, getReportsData } from '@/app/actions/dashboard';
import MainLayout from '@/components/layout/MainLayout';

import type { Appointment, ReportsFilter, ReportsPeriod, SettingsTab } from './business-dashboard.types';
import PaymentsSection from './components/PaymentsSection';
import ReportsSection from './components/ReportsSection';
import SettingsPanel from './components/SettingsPanel';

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

  const searchParams = useSearchParams();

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
    <MainLayout title={title} rightPanel={rightPanel}>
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
  );
}

