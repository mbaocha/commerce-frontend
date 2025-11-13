'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';

import { getDashboardData, getLatestPayments, getPaymentStatistics, getReportsData } from '@/app/actions/dashboard';
import MainLayout from '@/components/layout/MainLayout';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Drawer,
  DrawerBody,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer';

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

type SchedulerFilter = 'today' | 'upcoming' | 'completed' | 'cancelled';
type SchedulerBookingStatus = 'upcoming' | 'completed' | 'cancelled' | 'no-show';
type DrawerStatusFilter = 'all' | 'upcoming' | 'completed' | 'cancelled';

type SchedulerBooking = {
  id: string;
  bookingId: number;
  start: Date;
  dateKey: string;
  dateLabel: string;
  timeLabel: string;
  groupKey: string;
  status: SchedulerBookingStatus;
  customerName: string;
  serviceName: string;
  staffName: string | null;
  paidAmount: number;
  totalAmount: number;
  balanceDue: number;
  roomLabel?: string | null;
  checkInDate?: Date | null;
  checkOutDate?: Date | null;
  cancellationReason?: string | null;
  cancellationType?: string | null;
};

type BookingGroup = {
  key: string;
  timeLabel: string;
  start: Date;
  items: SchedulerBooking[];
};

type DrawerCollection = {
  key: string;
  heading: string;
  subheading?: string;
  sortValue: number;
  groups: Array<{
    key: string;
    timeLabel: string;
    sortValue: number;
    items: SchedulerBooking[];
  }>;
};


const DRAWER_STATUS_OPTIONS: Array<{ value: DrawerStatusFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'upcoming', label: 'Upcoming' },
  { value: 'completed', label: 'Completed' },
  { value: 'cancelled', label: 'Cancelled' },
];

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
const MS_IN_DAY = 86_400_000;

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

const createInitialManualBookingForm = (type: ManualBookingType): ManualBookingForm => {
  const today = new Date();
  const tomorrow = new Date(today);
  tomorrow.setDate(today.getDate() + 1);
  return {
    customerName: '',
    bookingType: type,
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
  reportsData,
  reportsLoading,
  latestPayments,
  onOpenManualBooking,
  isHospitality,
}: {
  loading: boolean;
  error: string | null;
  dashboardData: DashboardDataPayload | null;
  paymentStats: PaymentStatsPayload | null;
  reportsData: ReportsDataPayload | null;
  reportsLoading: boolean;
  latestPayments: LatestPayment[];
  onOpenManualBooking?: () => void;
  isHospitality: boolean;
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
  const [activeCancellation, setActiveCancellation] = useState<DashboardDataPayload['cancellations'][number] | null>(null);

  const renderCancellationModal = () => {
    if (!activeCancellation) {
      return null;
    }

    const appointment = activeCancellation.appointment as DashboardBooking | undefined;
    const status = activeCancellation.cancellationType === 'no_show' ? 'no-show' : 'cancelled';
    const badge = getStatusBadge(status);
    const scheduledFor = formatDateTimeLabel(
      (appointment as any)?.appointmentDatetime ?? (appointment as any)?.appointmentDate ?? null,
    );
    const cancelledAt = formatDateTimeLabel(activeCancellation.cancelledAt);
    const serviceName = appointment?.service?.name ?? 'Unknown';
    const staffName = appointment?.staff?.name ?? '—';
    const customerName = appointment?.customer?.name ?? 'Unknown';
    const customerEmail = appointment?.customer?.email ?? null;
    const customerPhone = appointment?.customer?.phone ?? null;
    const totalAmount = parseNumber(appointment?.totalAmount ?? 0);
    const paidAmount = parseNumber(appointment?.paidAmount ?? 0);
    const balanceDue = Math.max(
      0,
      parseNumber((appointment as any)?.balanceDue ?? totalAmount - paidAmount),
    );
    const cancellationTypeLabel = (activeCancellation.cancellationType ?? status)
      .replace(/_/g, ' ')
      .toLowerCase();
    const formattedReason = activeCancellation.reason?.trim() || 'No reason provided';
    const notes =
      typeof activeCancellation.notes === 'string' && activeCancellation.notes.trim().length > 0
        ? activeCancellation.notes.trim()
        : null;

  return (
      <div
        className="fixed inset-0 z-[75] flex items-center justify-center bg-black/40 px-4 py-6 backdrop-blur-sm"
        role="dialog"
        aria-modal="true"
        aria-labelledby="cancellation-details-title"
        onClick={() => setActiveCancellation(null)}
      >
        <div
          className="relative w-full max-w-2xl overflow-hidden rounded-2xl border border-gray-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-zinc-950"
          onClick={event => event.stopPropagation()}
        >
          <header className="flex items-start justify-between gap-4 border-b border-gray-200 px-6 py-5 dark:border-zinc-800">
            <div>
              <h2 id="cancellation-details-title" className="text-lg font-semibold text-gray-900 dark:text-gray-100">
                Cancellation details
              </h2>
              <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                {customerName} • {cancelledAt}
              </p>
            </div>
            <Button
              variant="outline"
              size="icon"
              onClick={() => setActiveCancellation(null)}
              aria-label="Close cancellation details"
            >
              ✕
            </Button>
          </header>

          <div className="space-y-6 px-6 py-6">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`inline-flex items-center rounded-full px-2.5 py-1 text-xs font-semibold ${badge.className}`}
              >
                {badge.label}
              </span>
              <span className="rounded-full bg-gray-100 px-2 py-1 text-xs font-semibold capitalize text-gray-600 dark:bg-zinc-900 dark:text-gray-300">
                {cancellationTypeLabel}
              </span>
            </div>

            <div className="grid gap-6 md:grid-cols-2">
              <div className="space-y-4">
                <div>
                  <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Booking summary</h3>
                  <dl className="mt-3 space-y-2 text-sm text-gray-600 dark:text-gray-300">
                    <div className="flex justify-between gap-4">
                      <dt>Service</dt>
                      <dd className="font-medium text-gray-900 dark:text-gray-100">{serviceName}</dd>
                    </div>
                    <div className="flex justify-between gap-4">
                      <dt>Staff</dt>
                      <dd>{staffName}</dd>
                    </div>
                    <div className="flex justify-between gap-4">
                      <dt>Scheduled</dt>
                      <dd>{scheduledFor}</dd>
                    </div>
                  </dl>
                </div>

                <div>
                  <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Customer</h3>
                  <dl className="mt-3 space-y-2 text-sm text-gray-600 dark:text-gray-300">
                    <div className="flex justify-between gap-4">
                      <dt>Name</dt>
                      <dd className="font-medium text-gray-900 dark:text-gray-100">{customerName}</dd>
                    </div>
                    {customerEmail ? (
                      <div className="flex justify-between gap-4">
                        <dt>Email</dt>
                        <dd className="truncate text-right text-indigo-600 dark:text-indigo-300">{customerEmail}</dd>
                      </div>
                    ) : null}
                    {customerPhone ? (
                      <div className="flex justify-between gap-4">
                        <dt>Phone</dt>
                        <dd className="text-right">{customerPhone}</dd>
                      </div>
                    ) : null}
                  </dl>
                </div>
              </div>

              <div className="space-y-4">
                <div>
                  <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Cancellation</h3>
                  <dl className="mt-3 space-y-2 text-sm text-gray-600 dark:text-gray-300">
                    <div className="flex justify-between gap-4">
                      <dt>Cancelled at</dt>
                      <dd>{cancelledAt}</dd>
                    </div>
                    <div className="flex justify-between gap-4">
                      <dt>Reason</dt>
                      <dd className="max-w-[60%] text-right">{formattedReason}</dd>
                    </div>
                  </dl>
                </div>

                <div>
                  <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Payment</h3>
                  <dl className="mt-3 space-y-2 text-sm text-gray-600 dark:text-gray-300">
                    <div className="flex justify-between gap-4">
                      <dt>Total amount</dt>
                      <dd>{formatCurrency(totalAmount)}</dd>
                    </div>
                    <div className="flex justify-between gap-4">
                      <dt>Paid</dt>
                      <dd>{formatCurrency(paidAmount)}</dd>
                    </div>
                    <div className="flex justify-between gap-4">
                      <dt>Balance</dt>
                      <dd className={`${balanceDue > 0 ? 'font-semibold text-amber-600 dark:text-amber-300' : ''}`}>
                        {formatCurrency(balanceDue)}
                      </dd>
                    </div>
                  </dl>
                </div>
              </div>
            </div>

            {notes ? (
              <div className="rounded-lg border border-gray-200 bg-gray-50 px-4 py-3 text-sm text-gray-600 dark:border-zinc-700 dark:bg-zinc-900/60 dark:text-gray-300">
                <p className="font-medium text-gray-900 dark:text-gray-100">Internal notes</p>
                <p className="mt-2 whitespace-pre-wrap">{notes}</p>
              </div>
            ) : null}

            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setActiveCancellation(null)}>
                Close
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  };

  return (
    <>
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
                      role="button"
                      tabIndex={0}
                      onClick={() => setActiveCancellation(item)}
                      onKeyDown={event => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          setActiveCancellation(item);
                        }
                      }}
                      className="cursor-pointer transition-colors duration-200 hover:bg-gray-50 focus-visible:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 focus-visible:ring-offset-white dark:hover:bg-zinc-800/60 dark:focus-visible:bg-zinc-800/60 dark:focus-visible:ring-offset-zinc-900"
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
    {renderCancellationModal()}
  </>
);
}

function DashboardRightPanel({
  loading,
  error,
  dashboardData,
  paymentStats,
  reportsData,
  latestPayments,
  onOpenManualBooking,
}: {
  loading: boolean;
  error: string | null;
  dashboardData: DashboardDataPayload | null;
  paymentStats: PaymentStatsPayload | null;
  reportsData: ReportsDataPayload | null;
  latestPayments: LatestPayment[];
  onOpenManualBooking?: () => void;
}) {
  const toDate = useCallback((value: Date | string | null | undefined): Date => {
    if (!value) {
      return new Date(0);
    }
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? new Date(0) : date;
  }, []);

  const resolveDrawerStatus = (filter: SchedulerFilter): DrawerStatusFilter => {
    if (filter === 'upcoming' || filter === 'completed') {
      return filter;
    }
    if (filter === 'cancelled') {
      return 'cancelled';
    }
    return 'all';
  };

  const [schedulerFilter, setSchedulerFilter] = useState<SchedulerFilter>('today');
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [drawerSearch, setDrawerSearch] = useState('');
  const [drawerStatusFilter, setDrawerStatusFilter] = useState<DrawerStatusFilter>('all');
  const [drawerPage, setDrawerPage] = useState(1);

  const PREVIEW_LIMIT = 6;
  const DRAWER_PAGE_SIZE = 12;

  const schedulerBookings = useMemo(() => {
    if (!dashboardData) {
      return [] as SchedulerBooking[];
    }

    const mapBooking = (
      booking: DashboardBooking | null | undefined,
      status: SchedulerBookingStatus,
    ): SchedulerBooking | null => {
      if (!booking) {
        return null;
      }

      const start = toDate(booking.appointmentDatetime ?? booking.appointmentDate ?? null);
      const safeStart = Number.isNaN(start.getTime()) ? new Date() : start;
      const timeLabel = booking.appointmentTime
        ?? safeStart.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
      const dateKey = [
        safeStart.getFullYear(),
        String(safeStart.getMonth() + 1).padStart(2, '0'),
        String(safeStart.getDate()).padStart(2, '0'),
      ].join('-');
      const dateLabel = safeStart.toLocaleDateString('en-US', {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
      });
      const totalAmount = parseNumber(booking.totalAmount);
      const paidAmount = parseNumber(booking.paidAmount);
      const balanceSource = booking.balanceDue ?? totalAmount - paidAmount;
      const balanceDue = Math.max(0, parseNumber(balanceSource));
      const manualDetails = (booking as any)?.manualDetails as {
        roomType?: string;
        checkIn?: string | Date;
        checkOut?: string | Date;
      } | undefined;
      const bookingType = (booking as any)?.bookingType as ManualBookingType | undefined;
      const resolveRoomLabel = () => {
        const manualRoom = manualDetails?.roomType?.trim();
        if (manualRoom) {
          return manualRoom;
        }
        if (bookingType === 'room') {
          const serviceRoom = booking?.service?.name?.trim();
          if (serviceRoom) {
            return serviceRoom;
          }
        }
        return booking?.service?.name ?? null;
      };
      const tryParseDate = (input: string | Date | null | undefined) => {
        if (!input) {
          return null;
        }
        const date = input instanceof Date ? input : new Date(input);
        return Number.isNaN(date.getTime()) ? null : date;
      };
      const roomLabel = resolveRoomLabel();
      const checkInDate = tryParseDate(manualDetails?.checkIn ?? (booking as any)?.checkIn ?? null);
      const checkOutDate = tryParseDate(manualDetails?.checkOut ?? (booking as any)?.checkOut ?? null);

      return {
        id: `${status}-${booking.id}`,
        bookingId: booking.id,
        start: safeStart,
        dateKey,
        dateLabel,
        timeLabel,
        groupKey: [
          safeStart.getFullYear(),
          safeStart.getMonth(),
          safeStart.getDate(),
          safeStart.getHours(),
          safeStart.getMinutes(),
        ].join('-'),
        status,
        customerName: booking.customer?.name ?? 'Unknown',
        serviceName: booking.service?.name ?? 'Unknown',
        staffName: booking.staff?.name ?? null,
        paidAmount,
        totalAmount,
        balanceDue,
        roomLabel,
        checkInDate,
        checkOutDate,
      };
    };

    const upcoming = (dashboardData.upcomingAppointments ?? [])
      .map(booking => mapBooking(booking, 'upcoming'))
      .filter(Boolean) as SchedulerBooking[];

    const completed = (dashboardData.completedAppointments ?? [])
      .map(booking => mapBooking(booking, 'completed'))
      .filter(Boolean) as SchedulerBooking[];

    const cancelled = (dashboardData.cancellations ?? [])
      .map(cancellation => {
        const status: SchedulerBookingStatus = cancellation.cancellationType === 'no_show' ? 'no-show' : 'cancelled';
        const mapped = mapBooking(cancellation.appointment as DashboardBooking, status);
        if (!mapped) {
          return null;
        }
        return {
          ...mapped,
          id: `${status}-${cancellation.id}`,
          cancellationReason: cancellation.reason ?? null,
          cancellationType: cancellation.cancellationType ?? null,
        };
      })
      .filter(Boolean) as SchedulerBooking[];

    return [...upcoming, ...completed, ...cancelled].sort(
      (a, b) => a.start.getTime() - b.start.getTime(),
    );
  }, [dashboardData, toDate]);

  const businessCategory = useMemo(() => {
    const raw =
      (dashboardData as any)?.organization?.businessCategory
      ?? (dashboardData as any)?.businessCategory
      ?? (dashboardData as any)?.profile?.businessCategory
      ?? null;
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    return null;
  }, [dashboardData]);

  const isHospitality = useMemo(() => {
    if (!businessCategory) {
      return false;
    }
    const normalized = businessCategory.toLowerCase();
    return normalized.includes('hospitality') || normalized.includes('accommodation');
  }, [businessCategory]);

  const drawerTitle = isHospitality ? 'All Reservations' : 'All Bookings';

  const hotelFiltered = useMemo<{
    buckets: Record<SchedulerFilter, SchedulerBooking[]>;
    counts: Record<SchedulerFilter, number>;
  }>(() => {
    const baseBuckets: Record<SchedulerFilter, SchedulerBooking[]> = {
      today: [],
      upcoming: [],
      completed: [],
      cancelled: [],
    };
    const baseCounts: Record<SchedulerFilter, number> = {
      today: 0,
      upcoming: 0,
      completed: 0,
      cancelled: 0,
    };

    if (!isHospitality) {
      return { buckets: baseBuckets, counts: baseCounts };
    }

    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const endOfToday = new Date(startOfToday);
    endOfToday.setDate(endOfToday.getDate() + 1);
    const isInDayRange = (input: Date | null | undefined) => {
      if (!input) {
        return false;
      }
      return input >= startOfToday && input < endOfToday;
    };
    const getEndOfDay = (input: Date | null | undefined) => {
      if (!input) {
        return null;
      }
      const end = new Date(input);
      end.setHours(0, 0, 0, 0);
      end.setDate(end.getDate() + 1);
      return end;
    };
    const buckets: Record<SchedulerFilter, SchedulerBooking[]> = {
      today: [],
      upcoming: [],
      completed: [],
      cancelled: [],
    };
    const counts: Record<SchedulerFilter, number> = {
      today: 0,
      upcoming: 0,
      completed: 0,
      cancelled: 0,
    };

    for (const booking of schedulerBookings) {
      if (booking.status === 'cancelled' || booking.status === 'no-show') {
        buckets.cancelled.push(booking);
        counts.cancelled += 1;
        continue;
      }

      const checkInDate = booking.checkInDate ?? booking.start;
      const checkOutDate = booking.checkOutDate ?? null;

      if (isInDayRange(checkInDate)) {
        buckets.today.push(booking);
        counts.today += 1;
      }

      if (isInDayRange(checkOutDate)) {
        buckets.completed.push(booking);
        counts.completed += 1;
      }

      if (checkInDate) {
        const stayStart = checkInDate.getTime();
        const stayEnd =
          getEndOfDay(checkOutDate)?.getTime() ?? stayStart + MS_IN_DAY;
        const nowTime = now.getTime();
        if (nowTime >= stayStart && nowTime < stayEnd) {
          buckets.upcoming.push(booking);
          counts.upcoming += 1;
        }
      }
    }

    for (const key of Object.keys(buckets) as SchedulerFilter[]) {
      buckets[key] = buckets[key].sort(
        (a, b) => a.start.getTime() - b.start.getTime(),
      );
    }

    return { buckets, counts };
  }, [isHospitality, schedulerBookings]);

  const serviceFilterCounts = useMemo<Record<SchedulerFilter, number>>(() => {
    const counts: Record<SchedulerFilter, number> = {
      today: 0,
      upcoming: 0,
      completed: 0,
      cancelled: 0,
    };

    for (const booking of schedulerBookings) {
      if (booking.status === 'upcoming') {
        counts.upcoming += 1;
        counts.today += 1;
      } else if (booking.status === 'completed') {
        counts.completed += 1;
        counts.today += 1;
      } else if (booking.status === 'cancelled' || booking.status === 'no-show') {
        counts.cancelled += 1;
      }
    }

    return counts;
  }, [schedulerBookings]);
  const filterCounts = isHospitality
    ? hotelFiltered.counts
    : serviceFilterCounts;

  const drawerCounts = useMemo<Record<DrawerStatusFilter, number>>(() => {
    const counts: Record<DrawerStatusFilter, number> = {
      all: schedulerBookings.length,
      upcoming: 0,
      completed: 0,
      cancelled: 0,
    };

    for (const booking of schedulerBookings) {
      if (booking.status === 'upcoming') {
        counts.upcoming += 1;
      } else if (booking.status === 'completed') {
        counts.completed += 1;
      } else if (booking.status === 'cancelled' || booking.status === 'no-show') {
        counts.cancelled += 1;
      }
    }

    return counts;
  }, [schedulerBookings]);

  const groupBookingsByTime = useCallback((bookings: SchedulerBooking[]) => {
    const groups: BookingGroup[] = [];
    for (const booking of bookings) {
      const lastGroup = groups[groups.length - 1];
      if (lastGroup && lastGroup.key === booking.groupKey) {
        lastGroup.items.push(booking);
      } else {
        groups.push({
          key: booking.groupKey,
          timeLabel: booking.timeLabel,
          start: booking.start,
          items: [booking],
        });
      }
    }
    return groups;
  }, []);

  const filteredBookings = useMemo(() => {
    if (isHospitality) {
      return hotelFiltered.buckets[schedulerFilter] ?? [];
    }
    if (schedulerFilter === 'today') {
      return schedulerBookings.filter(
        booking => booking.status === 'upcoming' || booking.status === 'completed',
      );
    }
    if (schedulerFilter === 'upcoming') {
      return schedulerBookings.filter(booking => booking.status === 'upcoming');
    }
    if (schedulerFilter === 'completed') {
      return schedulerBookings.filter(booking => booking.status === 'completed');
    }
    return schedulerBookings.filter(
      booking => booking.status === 'cancelled' || booking.status === 'no-show',
    );
  }, [hotelFiltered, isHospitality, schedulerBookings, schedulerFilter]);

  const previewBookings = useMemo(
    () => filteredBookings.slice(0, PREVIEW_LIMIT),
    [filteredBookings],
  );
  const previewGroups = useMemo(
    () => (isHospitality ? [] : groupBookingsByTime(previewBookings)),
    [groupBookingsByTime, isHospitality, previewBookings],
  );
  const hiddenCount = Math.max(0, filteredBookings.length - previewBookings.length);

  const appointmentsDateLabel = useMemo(() => {
    const [first] = schedulerBookings;
    if (first) {
      return first.start.toLocaleDateString('en-US', {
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
  }, [schedulerBookings]);

  const drawerFilteredBookings = useMemo(() => {
    const normalizedSearch = drawerSearch.trim().toLowerCase();
    return schedulerBookings.filter(booking => {
      if (drawerStatusFilter !== 'all') {
        if (drawerStatusFilter === 'upcoming' && booking.status !== 'upcoming') {
          return false;
        }
        if (drawerStatusFilter === 'completed' && booking.status !== 'completed') {
          return false;
        }
        if (
          drawerStatusFilter === 'cancelled'
          && booking.status !== 'cancelled'
          && booking.status !== 'no-show'
        ) {
          return false;
        }
      }

      if (normalizedSearch) {
        const haystack = `${booking.customerName} ${booking.serviceName} ${booking.staffName ?? ''}`.toLowerCase();
        if (!haystack.includes(normalizedSearch)) {
          return false;
        }
      }

      return true;
    });
  }, [drawerSearch, drawerStatusFilter, schedulerBookings]);

  const drawerVisibleBookings = useMemo(
    () => drawerFilteredBookings.slice(0, drawerPage * DRAWER_PAGE_SIZE),
    [drawerFilteredBookings, drawerPage],
  );

  const buildDrawerCollections = useCallback(
    (bookings: SchedulerBooking[]): DrawerCollection[] => {
      if (bookings.length === 0) {
        return [];
      }

      const collectionsMap = new Map<string, DrawerCollection>();
      const formatHospitalityTimeLabel = (start: Date, fallback: string) => {
        const datePart = start.toLocaleDateString('en-US', {
          month: 'short',
          day: 'numeric',
        });
        if (!fallback) {
          return `Check-in ${datePart}`;
        }
        return `Check-in ${datePart} • ${fallback}`;
      };

      for (const booking of bookings) {
        const rawRoom = (booking.roomLabel ?? booking.serviceName ?? 'Reservation').trim();
        const roomLabel = rawRoom.length > 0 ? rawRoom : 'Reservation';
        const checkInDate = booking.checkInDate ?? booking.start;
        const checkInKey = [
          checkInDate.getFullYear(),
          String(checkInDate.getMonth() + 1).padStart(2, '0'),
          String(checkInDate.getDate()).padStart(2, '0'),
        ].join('-');
        const normalizedRoomKey = roomLabel.toLowerCase() || 'reservation';
        const collectionKey = isHospitality
          ? `${normalizedRoomKey}-${checkInKey}`
          : booking.dateKey;
        const heading = isHospitality ? roomLabel : booking.dateLabel;
        const subheading =
          isHospitality && checkInDate
            ? `Arrive ${checkInDate.toLocaleDateString('en-US', {
                weekday: 'short',
                month: 'short',
                day: 'numeric',
              })}`
            : undefined;
        const sortTimestamp = (isHospitality ? checkInDate : booking.start).getTime();

        let collection = collectionsMap.get(collectionKey);
        if (!collection) {
          collection = {
            key: collectionKey,
            heading,
            subheading,
            sortValue: sortTimestamp,
            groups: [],
          };
          collectionsMap.set(collectionKey, collection);
        } else {
          collection.sortValue = Math.min(collection.sortValue, sortTimestamp);
          if (subheading && !collection.subheading) {
            collection.subheading = subheading;
          }
        }

        const groupKey = isHospitality
          ? `${collectionKey}-${booking.groupKey}`
          : `${booking.dateKey}-${booking.groupKey}`;
        const timeLabel = isHospitality
          ? formatHospitalityTimeLabel(checkInDate, booking.timeLabel)
          : booking.timeLabel;

        let group = collection.groups.find(item => item.key === groupKey);
        if (!group) {
          group = {
            key: groupKey,
            timeLabel,
            sortValue: sortTimestamp,
            items: [],
          };
          collection.groups.push(group);
        } else {
          group.sortValue = Math.min(group.sortValue, sortTimestamp);
        }

        group.items.push(booking);
      }

      return Array.from(collectionsMap.values())
        .map(collection => ({
          ...collection,
          groups: collection.groups
            .map(group => ({
              ...group,
              items: group.items.sort((a, b) => a.start.getTime() - b.start.getTime()),
            }))
            .sort((a, b) => a.sortValue - b.sortValue),
        }))
        .sort((a, b) => a.sortValue - b.sortValue);
    },
    [isHospitality],
  );

  const drawerCollections = useMemo<DrawerCollection[]>(
    () => buildDrawerCollections(drawerVisibleBookings),
    [buildDrawerCollections, drawerVisibleBookings],
  );
  const previewCollections = useMemo(
    () => (isHospitality ? buildDrawerCollections(previewBookings) : []),
    [buildDrawerCollections, isHospitality, previewBookings],
  );
  const hasMoreDrawerBookings = drawerVisibleBookings.length < drawerFilteredBookings.length;

  useEffect(() => {
    setDrawerPage(1);
  }, [drawerSearch, drawerStatusFilter]);

  useEffect(() => {
    if (!isDrawerOpen) {
      return;
    }
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [isDrawerOpen]);

  const handleOpenDrawer = useCallback(() => {
    setDrawerStatusFilter(resolveDrawerStatus(schedulerFilter));
    setDrawerSearch('');
    setDrawerPage(1);
    setIsDrawerOpen(true);
  }, [schedulerFilter]);

  const closeDrawer = useCallback(() => {
    setIsDrawerOpen(false);
    setDrawerSearch('');
    setDrawerPage(1);
    setDrawerStatusFilter(resolveDrawerStatus(schedulerFilter));
  }, [schedulerFilter]);

  const handleDrawerOpenChange = useCallback((open: boolean) => {
    if (!open) {
      closeDrawer();
    }
  }, [closeDrawer]);

  const renderBookingCard = useCallback((booking: SchedulerBooking) => {
    const badge = getStatusBadge(booking.status);
    const cancellationCopy = booking.status === 'cancelled' || booking.status === 'no-show'
      ? booking.cancellationReason ?? (booking.status === 'no-show' ? 'Marked as no-show' : 'Cancelled')
      : null;
    const cancellationTone = booking.status === 'cancelled' || booking.status === 'no-show'
      ? getCancellationTone(booking.cancellationType ?? booking.status, booking.cancellationReason ?? undefined)
      : '';

    const roomLabel = (booking.roomLabel ?? booking.serviceName ?? 'Reservation') || 'Reservation';
    const checkInDate = booking.checkInDate ?? booking.start;
    const checkOutDate = booking.checkOutDate ?? null;
    const formatShortDate = (input: Date | null | undefined) => {
      if (!input) {
        return '—';
      }
      return input.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    };
    const computeNights = (startDate: Date | null | undefined, endDate: Date | null | undefined) => {
      if (!startDate || !endDate) {
        return null;
      }
      const startDay = new Date(startDate);
      startDay.setHours(0, 0, 0, 0);
      const endDay = new Date(endDate);
      endDay.setHours(0, 0, 0, 0);
      const diff = Math.round((endDay.getTime() - startDay.getTime()) / MS_IN_DAY);
      return Math.max(1, diff || 0);
    };
    const nights = computeNights(checkInDate, checkOutDate);
    const staySummary = checkInDate
      ? `${formatShortDate(checkInDate)} → ${checkOutDate ? formatShortDate(checkOutDate) : 'TBD'}${
          checkOutDate ? ` • ${nights} night${nights === 1 ? '' : 's'}` : ' • Ongoing'
        }`
      : '—';

    return (
      <div
        key={booking.id}
        className="rounded-md border border-gray-100 bg-white/80 p-4 text-sm shadow-sm transition hover:border-indigo-200 dark:border-zinc-800 dark:bg-zinc-900/70 hover:dark:border-indigo-400"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <span className="inline-flex items-center rounded-md bg-indigo-50 px-2 py-0.5 text-[11px] font-medium uppercase tracking-wide text-indigo-600 dark:bg-indigo-500/10 dark:text-indigo-200">
              {booking.timeLabel}
            </span>
            <p className="font-medium text-gray-900 dark:text-gray-100">
              {booking.customerName}
            </p>
          </div>
          <span
            className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold ${badge.className}`}
          >
            {badge.label}
          </span>
        </div>

        <div className="mt-3 space-y-1 text-xs text-gray-600 dark:text-gray-300">
          {isHospitality ? (
            <>
              <p>
                <span className="font-medium text-gray-500 dark:text-gray-400">Room:</span>
                {' '}
                {roomLabel}
              </p>
              <p>
                <span className="font-medium text-gray-500 dark:text-gray-400">Stay:</span>
                {' '}
                {staySummary}
              </p>
            </>
          ) : (
            <>
              <p>
                <span className="font-medium text-gray-500 dark:text-gray-400">Service:</span>
                {' '}
                {booking.serviceName}
              </p>
              <p>
                <span className="font-medium text-gray-500 dark:text-gray-400">Staff:</span>
                {' '}
                {booking.staffName ?? 'Unassigned'}
              </p>
            </>
          )}
        </div>

        <p className="mt-3 text-xs text-gray-600 dark:text-gray-300">
          Payment • Paid {formatCurrency(booking.paidAmount)} / {formatCurrency(booking.totalAmount)}
          {booking.balanceDue > 0 ? ` • Balance ${formatCurrency(booking.balanceDue)}` : ''}
        </p>

        {cancellationCopy ? (
          <p className={`mt-2 text-xs ${cancellationTone}`}>
            {cancellationCopy}
          </p>
        ) : null}
      </div>
    );
  }, [isHospitality]);

  const emptyState = useMemo(() => {
    if (isHospitality) {
      const hospitalityCopy: Record<SchedulerFilter, { title: string; description: string }> = {
        today: {
          title: 'No check-ins today',
          description: 'Add a manual reservation to fill arrivals.',
        },
        upcoming: {
          title: 'No guests in-house',
          description: 'Add a reservation to occupy rooms.',
        },
        completed: {
          title: 'No check-outs today',
          description: 'You’re all set for departures.',
        },
        cancelled: {
          title: 'No cancellations logged',
          description: 'All clear for reservations.',
        },
      };
      const copy = hospitalityCopy[schedulerFilter];
      const showReservationAction = schedulerFilter === 'today' || schedulerFilter === 'upcoming';
      return {
        title: copy.title,
        description: copy.description,
        action:
          showReservationAction && onOpenManualBooking
            ? { label: 'Create reservation', onClick: onOpenManualBooking }
            : null,
      };
    }

    if (schedulerFilter === 'today') {
      return {
        title: 'No appointments on the books',
        description: 'Create a manual booking to fill today’s schedule.',
        action: onOpenManualBooking
          ? { label: 'Create booking', onClick: onOpenManualBooking }
          : null,
      };
    }
    if (schedulerFilter === 'upcoming') {
      return {
        title: 'No upcoming bookings yet',
        description: 'Stay ready by adding a manual booking.',
        action: onOpenManualBooking
          ? { label: 'Add booking', onClick: onOpenManualBooking }
          : null,
      };
    }
    if (schedulerFilter === 'completed') {
      return {
        title: 'No completed visits yet',
        description: 'Mark bookings as done once service is delivered.',
        action: schedulerBookings.length
          ? { label: 'View all bookings', onClick: handleOpenDrawer }
          : null,
      };
    }
    return {
      title: 'No cancellations logged',
      description: 'All clear — open the schedule to monitor bookings.',
      action: schedulerBookings.length
        ? { label: 'Open full schedule', onClick: handleOpenDrawer }
        : null,
    };
  }, [handleOpenDrawer, isHospitality, onOpenManualBooking, schedulerBookings.length, schedulerFilter]);

  const filterOptions: Array<{ key: SchedulerFilter; label: string }> = useMemo(
    () =>
      isHospitality
        ? [
            { key: 'today', label: 'Check-ins' },
            { key: 'upcoming', label: 'In-house' },
            { key: 'completed', label: 'Check-outs' },
            { key: 'cancelled', label: 'Cancelled' },
          ]
        : [
            { key: 'today', label: 'Today' },
            { key: 'upcoming', label: 'Upcoming' },
            { key: 'completed', label: 'Completed' },
            { key: 'cancelled', label: 'Cancelled' },
          ],
    [isHospitality],
  );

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

  const hasSchedulerContent = filteredBookings.length > 0;

  return (
    <>
    <aside className="space-y-6">
      <div className="rounded-xl border border-gray-200 bg-white/80 p-6 shadow-sm backdrop-blur-lg dark:border-zinc-800 dark:bg-zinc-900/60">
          <div className="mb-4 flex flex-col gap-3">
            <div className="flex items-center justify-between gap-3">
          <h3 className="font-semibold">
            {isHospitality ? "Today's Check-ins & Check-outs" : "Today's Appointments"}
          </h3>
              <div className="flex items-center gap-2">
          <span className="text-xs text-gray-500">{appointmentsDateLabel}</span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleOpenDrawer}
                >
                  View all
                </Button>
        </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {filterOptions.map(option => {
                const isActive = schedulerFilter === option.key;
                const count = filterCounts[option.key];
                  return (
                  <button
                    key={option.key}
                    type="button"
                    onClick={() => setSchedulerFilter(option.key)}
                    className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 ${
                      isActive
                        ? 'border-indigo-500 bg-indigo-500/10 text-indigo-600 dark:border-indigo-400 dark:bg-indigo-500/20 dark:text-indigo-200'
                        : 'border-gray-200 text-gray-600 hover:border-indigo-300 hover:text-indigo-500 dark:border-zinc-700 dark:text-gray-300 dark:hover:border-indigo-400 dark:hover:text-indigo-200'
                    }`}
                  >
                    <span>{option.label}</span>
                        <span
                      className={`inline-flex items-center justify-center rounded-full px-2 py-0.5 text-[10px] font-semibold leading-none ${
                        isActive
                          ? 'bg-indigo-500/10 text-indigo-600 dark:bg-indigo-500/20 dark:text-indigo-200'
                          : 'bg-gray-100 text-gray-600 dark:bg-zinc-800 dark:text-gray-200'
                      }`}
                    >
                      {count}
                        </span>
                  </button>
                );
              })}
            </div>
          </div>

          {loading && !schedulerBookings.length ? (
            <LoadingState rows={3} />
          ) : hasSchedulerContent ? (
            <>
              <div className={isHospitality ? 'space-y-5' : 'space-y-4'}>
                {isHospitality
                  ? previewCollections.map(collection => {
                      const bookingCount = collection.groups.reduce(
                        (sum, group) => sum + group.items.length,
                        0,
                      );
                      return (
                        <div
                          key={collection.key}
                          className="rounded-lg border border-gray-200 bg-white/70 p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-900/60"
                        >
                          <div className="flex flex-col gap-1.5 sm:flex-row sm:items-start sm:justify-between">
                            <div>
                              <h4 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                                {collection.heading}
                              </h4>
                              {collection.subheading ? (
                                <p className="text-xs text-gray-500 dark:text-gray-400">
                                  {collection.subheading}
                                </p>
                              ) : null}
                            </div>
                            <span className="text-xs text-gray-500 dark:text-gray-400">
                              {bookingCount}
                              {' '}
                              reservation
                              {bookingCount === 1 ? '' : 's'}
                            </span>
                          </div>
                          <div className="mt-3 space-y-4">
                            {collection.groups.map(group => (
                              <div
                                key={group.key}
                                className="flex flex-col gap-3 sm:flex-row sm:items-start"
                              >
                                <div className="sm:w-32">
                                  <span className="inline-flex items-center rounded-md bg-indigo-50 px-2 py-1 text-xs font-semibold text-indigo-600 dark:bg-indigo-500/10 dark:text-indigo-200">
                                    {group.timeLabel}
                                  </span>
                                </div>
                                <div className="flex-1 space-y-3">
                                  {group.items.map(item => renderBookingCard(item))}
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      );
                    })
                  : previewGroups.map(group => (
                      <div
                        key={group.key}
                        className="rounded-lg border border-gray-200 bg-white/70 p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-900/60"
                      >
                        <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
                          <div className="sm:w-24">
                            <span className="inline-flex items-center rounded-md bg-indigo-50 px-2 py-1 text-xs font-semibold text-indigo-600 dark:bg-indigo-500/10 dark:text-indigo-200">
                              {group.timeLabel}
                            </span>
                          </div>
                          <div className="flex-1 space-y-3">
                            {group.items.map(item => renderBookingCard(item))}
                          </div>
                        </div>
                      </div>
                    ))}
              </div>

              {hiddenCount > 0 ? (
                <div className="mt-4 rounded-md bg-indigo-50/60 p-3 text-xs text-indigo-700 dark:bg-indigo-500/10 dark:text-indigo-300">
                  <span className="font-semibold">{hiddenCount}</span>
                  {' '}
                  more
                  {' '}
                  {isHospitality ? 'reservation' : 'booking'}
                  {hiddenCount === 1 ? '' : 's'}
                  {' '}
                  await in the full schedule.
                  <Button
                    variant="link"
                    size="sm"
                    className="ml-1 px-0 align-middle"
                    onClick={handleOpenDrawer}
                  >
                    View all
                  </Button>
                </div>
              ) : null}
            </>
          ) : (
            <div className="rounded-lg border border-dashed border-gray-300 bg-white/60 p-6 text-center text-sm text-gray-600 dark:border-zinc-700 dark:bg-zinc-900/40 dark:text-gray-300">
              <p className="text-base font-semibold text-gray-900 dark:text-gray-100">
                {emptyState.title}
              </p>
              <p className="mt-2 text-sm text-gray-600 dark:text-gray-300">
                {emptyState.description}
              </p>
              {emptyState.action ? (
                <Button
                  variant="outline"
                  size="sm"
                  className="mt-4"
                  onClick={emptyState.action.onClick}
                >
                  {emptyState.action.label}
                </Button>
              ) : null}
            </div>
          )}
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

      <Drawer open={isDrawerOpen} onOpenChange={handleDrawerOpenChange}>
        <DrawerContent className="bg-gradient-to-br from-white via-white to-slate-50 dark:from-zinc-950 dark:via-zinc-900 dark:to-zinc-950">
          <div className="flex h-full flex-col overflow-hidden">
            <DrawerHeader className="sticky top-0 z-10 flex items-start justify-between gap-4 border-b border-gray-200 bg-white/90 px-6 py-5 backdrop-blur-md dark:border-zinc-800 dark:bg-zinc-900/90">
              <div>
                <DrawerTitle className="text-xl font-semibold text-gray-900 dark:text-gray-100">
                  {drawerTitle}
                </DrawerTitle>
                <DrawerDescription className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                  Search by customer, service, or staff. Filter by status to focus your queue.
                </DrawerDescription>
              </div>
              <DrawerClose asChild>
                <Button
                  variant="outline"
                  size="icon"
                  aria-label={`Close ${drawerTitle.toLowerCase()}`}
                >
                  ✕
                </Button>
              </DrawerClose>
            </DrawerHeader>

            <DrawerBody className="flex-1 overflow-y-auto px-6 py-6">
              <div className="space-y-6">
                <div className="grid gap-4 sm:grid-cols-[minmax(0,1.4fr),minmax(0,0.8fr)]">
                  <div>
                    <Label htmlFor="scheduler-search" className="text-sm font-medium text-gray-700 dark:text-gray-200">
                      Search
                    </Label>
                    <Input
                      id="scheduler-search"
                      value={drawerSearch}
                      onChange={event => setDrawerSearch(event.target.value)}
                      placeholder="Find by customer, service, or staff"
                      className="mt-2"
                    />
                  </div>
                  <div>
                    <span className="text-sm font-medium text-gray-700 dark:text-gray-200">
                      Status
                    </span>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {DRAWER_STATUS_OPTIONS.map(option => {
                        const isActive = drawerStatusFilter === option.value;
                        const count = drawerCounts[option.value];
                        return (
                          <button
                            key={option.value}
                            type="button"
                            onClick={() => setDrawerStatusFilter(option.value)}
                            className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 ${
                              isActive
                                ? 'border-indigo-500 bg-indigo-500/10 text-indigo-600 dark:border-indigo-400 dark:bg-indigo-500/20 dark:text-indigo-200'
                                : 'border-gray-300 text-gray-600 hover:border-indigo-300 hover:text-indigo-500 dark:border-zinc-700 dark:text-gray-300 dark:hover:border-indigo-400 dark:hover:text-indigo-200'
                            }`}
                          >
                            <span>{option.label}</span>
                            <span
                              className={`inline-flex items-center justify-center rounded-full px-2 py-0.5 text-[10px] font-semibold leading-none ${
                                isActive
                                  ? 'bg-indigo-500/10 text-indigo-600 dark:bg-indigo-500/20 dark:text-indigo-200'
                                  : 'bg-gray-100 text-gray-600 dark:bg-zinc-800 dark:text-gray-200'
                              }`}
                            >
                              {count}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                {drawerFilteredBookings.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-gray-300 bg-white/70 px-6 py-10 text-center text-sm text-gray-600 dark:border-zinc-700 dark:bg-zinc-900/50 dark:text-gray-300">
                    <p className="text-base font-semibold text-gray-900 dark:text-gray-100">
                      No bookings match your filters
                    </p>
                    <p className="mt-2 text-sm text-gray-600 dark:text-gray-300">
                      Try adjusting the status filter or add a manual booking.
                    </p>
                    <div className="mt-4 flex flex-wrap justify-center gap-2">
                      <Button variant="outline" size="sm" onClick={() => setDrawerSearch('')}>
                        Clear search
                      </Button>
                      {onOpenManualBooking ? (
                        <Button
                          size="sm"
                          onClick={() => {
                            closeDrawer();
                            onOpenManualBooking();
                          }}
                        >
                          {isHospitality ? 'Create reservation' : 'Create booking'}
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ) : (
                  <div className="space-y-6">
                    {drawerCollections.map(collection => {
                      const bookingCount = collection.groups.reduce(
                        (sum, group) => sum + group.items.length,
                        0,
                      );
                      return (
                        <section key={collection.key} className="space-y-4">
                          <div className="flex flex-wrap items-baseline justify-between gap-2">
                            <div>
                              <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                                {collection.heading}
                              </h3>
                              {collection.subheading ? (
                                <p className="text-xs text-gray-500 dark:text-gray-400">
                                  {collection.subheading}
                                </p>
                              ) : null}
                            </div>
                            <span className="text-xs text-gray-500 dark:text-gray-400">
                              {bookingCount}
                              {' '}
                              {isHospitality ? 'reservation' : 'booking'}
                              {bookingCount === 1 ? '' : 's'}
                            </span>
                          </div>
                          <div className="space-y-4">
                            {collection.groups.map(group => (
                              <div
                                key={group.key}
                                className="rounded-lg border border-gray-200 bg-white/70 p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-900/60"
                              >
                                <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
                                  <div className="sm:w-28">
                                    <span className="inline-flex items-center rounded-md bg-indigo-50 px-2 py-1 text-xs font-semibold text-indigo-600 dark:bg-indigo-500/10 dark:text-indigo-200">
                                      {group.timeLabel}
                                    </span>
                                  </div>
                                  <div className="flex-1 space-y-3">
                                    {group.items.map(item => renderBookingCard(item))}
                                  </div>
                                </div>
                              </div>
                            ))}
                          </div>
                        </section>
                      );
                    })}
                  </div>
                )}

                {hasMoreDrawerBookings ? (
                  <div>
                    <Button
                      variant="outline"
                      className="w-full"
                      onClick={() => setDrawerPage(prev => prev + 1)}
                    >
                      Load more
                    </Button>
                  </div>
                ) : null}
              </div>
            </DrawerBody>

            <DrawerFooter className="sticky bottom-0 flex flex-col gap-3 border-t border-gray-200 bg-white/90 px-6 py-5 backdrop-blur-md sm:flex-row sm:items-center sm:justify-between dark:border-zinc-800 dark:bg-zinc-900/90">
              <DrawerClose asChild>
                <Button
                  variant="outline"
                  className="w-full sm:w-auto"
                  aria-label={`Close ${drawerTitle.toLowerCase()}`}
                >
                  Close
                </Button>
              </DrawerClose>
              {onOpenManualBooking ? (
                <ManualBookingButton
                  onClick={() => {
                    closeDrawer();
                    onOpenManualBooking();
                  }}
                  className="w-full sm:w-auto"
                >
                  {isHospitality ? '+ Manual Reservation' : undefined}
                </ManualBookingButton>
              ) : null}
            </DrawerFooter>
          </div>
        </DrawerContent>
      </Drawer>
    </>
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
  const businessCategory = useMemo(() => {
    const raw =
      (dashboardData as any)?.organization?.businessCategory
      ?? (dashboardData as any)?.businessCategory
      ?? (dashboardData as any)?.profile?.businessCategory
      ?? null;
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    return null;
  }, [dashboardData]);
  const isHospitality = useMemo(() => {
    if (!businessCategory) {
      return false;
    }
    const normalized = businessCategory.toLowerCase();
    return normalized.includes('hospitality') || normalized.includes('accommodation');
  }, [businessCategory]);
  const manualBookingBusinessType: ManualBookingType = isHospitality ? 'room' : 'service';
  const [manualBookingForm, setManualBookingForm] = useState<ManualBookingForm>(() => createInitialManualBookingForm(manualBookingBusinessType));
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
    setManualBookingForm(createInitialManualBookingForm(manualBookingBusinessType));
    setManualBookingErrors({});
  }, [manualBookingBusinessType]);

  const openManualBooking = useCallback(() => {
    resetManualBookingForm();
    setManualBookingOpen(true);
  }, [resetManualBookingForm]);

  useEffect(() => {
    setManualBookingForm(prev => {
      if (prev.bookingType === manualBookingBusinessType) {
        return prev;
      }
      return createInitialManualBookingForm(manualBookingBusinessType);
    });
    setManualBookingErrors({});
  }, [manualBookingBusinessType]);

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

  const headerActions = showRightPanel
    ? <ManualBookingButton onClick={openManualBooking} />
    : undefined;

  const rightPanel = showRightPanel
    ? (
        <DashboardRightPanel
          loading={loading}
          error={error}
          dashboardData={dashboardData}
          paymentStats={paymentStats}
          reportsData={reportsData}
          latestPayments={latestPayments}
          onOpenManualBooking={openManualBooking}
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
        headerActions={activeSection === 'overview' ? headerActions : undefined}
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

