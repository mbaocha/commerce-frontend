'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';

import {
  checkInBooking,
  checkOutBooking,
  createManualBooking,
  getDashboardData,
  getLatestPayments,
  getPaymentStatistics,
  getReportsData,
  searchCustomersAction,
  type SearchCustomersResult,
} from '@/app/actions/dashboard';
import { loadRoomTypes } from '@/app/actions/room-types';
import { loadRoomExtras } from '@/app/actions/room-extras';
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
  ManualBookingAvailability,
  ManualBookingForm,
  ManualBookingStatus,
  ManualBookingType,
  ManualBookingExtraDisplay,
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

type RoomPricingMeta = {
  id?: number;
  pricePerNight: number;
  currency?: string | null;
  maxGuests?: number | null;
};

type RoomExtraOption = {
  id: number;
  name: string;
  description?: string;
  price: number;
  chargeType: 'per_night' | 'per_person' | 'one_time';
  appliesToAll: boolean;
  applicableRooms: number[];
  isActive: boolean;
  meta: Record<string, unknown>;
};

type SchedulerFilter = 'today' | 'upcoming' | 'completed' | 'cancelled';
type SchedulerBookingStatus = 'upcoming' | 'checked_in' | 'completed' | 'cancelled' | 'no-show';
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
  bookingType: ManualBookingType;
  customerName: string;
  serviceName: string;
  staffName: string | null;
  paidAmount: number;
  totalAmount: number;
  balanceDue: number;
  source?: string | null;
  roomLabel?: string | null;
  checkInDate?: Date | null;
  checkOutDate?: Date | null;
  checkInAt?: Date | null;
  checkOutAt?: Date | null;
  adults?: number | null;
  children?: number | null;
  guestNotes?: string | null;
  idVerified?: boolean | null;
  damageFees?: number | null;
  damageDescription?: string | null;
  finalNotes?: string | null;
  extras?: Array<{
    id?: string | number;
    name: string;
    quantity: number;
    chargeType: 'per_night' | 'per_person' | 'one_time';
    price: number;
  }>;
  cancellationReason?: string | null;
  cancellationType?: string | null;
  bookingReference?: string | null;
  customerEmail?: string | null;
  customerPhone?: string | null;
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

const ensureDate = (value: Date | string | null | undefined): Date => {
  if (!value) {
    return new Date(0);
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return new Date(0);
  }
  return date;
};

const toStartOfDay = (date: Date): Date => {
  const result = new Date(date);
  result.setHours(0, 0, 0, 0);
  return result;
};

const normalizeDateInput = (value: string): Date | null => {
  if (!value) {
    return null;
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return toStartOfDay(parsed);
};

const deriveHospitalityStatus = (_checkIn: string, _checkOut: string): ManualBookingStatus => {
  // For new manual bookings, always start as 'upcoming'
  // Status will be changed to 'checked_in' when the guest is manually checked in
  // Status will be changed to 'completed' when the guest is manually checked out
  return 'upcoming';
};

const calculateNights = (checkIn: string, checkOut: string): number => {
  if (!checkIn || !checkOut) {
    return 0;
  }
  const start = new Date(checkIn);
  const end = new Date(checkOut);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    return 0;
  }
  const diffMs = end.getTime() - start.getTime();
  if (diffMs <= 0) {
    return 0;
  }
  return Math.ceil(diffMs / (1000 * 60 * 60 * 24));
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
  if (normalized === 'checked_in' || normalized === 'checked-in') {
    return {
      label: 'Checked In',
      className: 'bg-sky-100 text-sky-700 dark:bg-sky-900/30 dark:text-sky-300',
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
    status: 'upcoming',
    paymentSource: 'offline',
    guestIdNumber: '',
    adminNotes: '',
    adults: 1,
    children: 0,
    selectedExtras: [],
  };
};

function DashboardMain(props: {
  loading: boolean;
  error: string | null;
  dashboardData: DashboardDataPayload | null;
  paymentStats: PaymentStatsPayload | null;
}) {
  const {
    loading,
    error,
    dashboardData,
    paymentStats,
  } = props;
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
  onOpenCheckIn,
  onOpenCheckOut,
}: {
  loading: boolean;
  error: string | null;
  dashboardData: DashboardDataPayload | null;
  paymentStats: PaymentStatsPayload | null;
  reportsData: ReportsDataPayload | null;
  latestPayments: LatestPayment[];
  onOpenManualBooking?: (customer?: SearchCustomersResult) => void;
  onOpenCheckIn?: (booking: SchedulerBooking) => void;
  onOpenCheckOut?: (booking: SchedulerBooking) => void;
}) {
  const toDate = useCallback((value: Date | string | null | undefined): Date => ensureDate(value), []);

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
  const [selectedBookingId, setSelectedBookingId] = useState<number | null>(null);
  const [drawerMode, setDrawerMode] = useState<'single' | 'full'>('full');
  const drawerLoadMoreRef = React.useRef<HTMLDivElement>(null);
  
  // Customer search state
  const [customerSearchResults, setCustomerSearchResults] = useState<SearchCustomersResult[]>([]);
  const [customerSearchLoading, setCustomerSearchLoading] = useState(false);
  const customerSearchDebounceTimerRef = React.useRef<NodeJS.Timeout | null>(null);
  const [selectedCustomerForFilter, setSelectedCustomerForFilter] = useState<SearchCustomersResult | null>(null);

  const PREVIEW_LIMIT = 10;
  const DRAWER_PAGE_SIZE = 20;

  const schedulerBookings = useMemo(() => {
    if (!dashboardData) {
      return [] as SchedulerBooking[];
    }

    const mapBooking = (
      booking: DashboardBooking | null | undefined,
      fallbackStatus: SchedulerBookingStatus,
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
        checkInAt?: string | Date;
        checkOutAt?: string | Date;
        adults?: number;
        children?: number;
        guestNotes?: string;
        idVerified?: boolean;
        extras?: Array<{
          extraId?: string | number;
          name?: string;
          quantity?: number;
          chargeType?: 'per_night' | 'per_person' | 'one_time';
          price?: number;
        }>;
        source?: string;
      } | undefined;

      const bookingType = (booking.bookingType ?? manualDetails?.source ?? 'service') as ManualBookingType;
      const meta = (booking.meta ?? {}) as Record<string, any>;
      const metaCheckIn = typeof meta.checkIn === 'object' && meta.checkIn !== null ? meta.checkIn as Record<string, any> : null;
      const metaCheckOut = typeof meta.checkOut === 'object' && meta.checkOut !== null ? meta.checkOut as Record<string, any> : null;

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
      const scheduledCheckIn = manualDetails?.checkIn ?? meta.reservedCheckIn ?? null;
      const scheduledCheckOut = manualDetails?.checkOut ?? meta.reservedCheckOut ?? null;
      const checkInDate = tryParseDate(scheduledCheckIn);
      const checkOutDate = tryParseDate(scheduledCheckOut);
      const actualCheckIn = booking.checkInAt ?? manualDetails?.checkInAt ?? metaCheckIn?.timestamp ?? null;
      const actualCheckOut = booking.checkOutAt ?? manualDetails?.checkOutAt ?? metaCheckOut?.timestamp ?? null;
      const bookingReference = ((booking as any)?.bookingCode ?? (booking as any)?.reference ?? null)
        ?? (typeof (booking as any)?.meta === 'object' && (booking as any)?.meta?.booking_code
          ? String((booking as any)?.meta.booking_code)
          : null);

      const normalizedStatus = typeof booking.status === 'string'
        ? booking.status.toLowerCase().replace(/-+/g, '_')
        : '';
      let resolvedStatus: SchedulerBookingStatus = fallbackStatus;
      if (normalizedStatus === 'checked_in') {
        resolvedStatus = 'checked_in';
      } else if (normalizedStatus === 'completed') {
        resolvedStatus = 'completed';
      } else if (normalizedStatus === 'cancelled' || normalizedStatus === 'canceled') {
        resolvedStatus = 'cancelled';
      } else if (normalizedStatus === 'no_show') {
        resolvedStatus = 'no-show';
      } else if (normalizedStatus === 'pending' || normalizedStatus === 'confirmed') {
        resolvedStatus = 'upcoming';
      }

      const adults = typeof booking.adults === 'number'
        ? booking.adults
        : typeof manualDetails?.adults === 'number'
          ? manualDetails.adults
          : typeof metaCheckIn?.adults === 'number'
            ? metaCheckIn.adults as number
            : null;
      const children = typeof booking.children === 'number'
        ? booking.children
        : typeof manualDetails?.children === 'number'
          ? manualDetails.children
          : typeof metaCheckIn?.children === 'number'
            ? metaCheckIn.children as number
            : null;
      const guestNotes = (metaCheckIn?.guestNotes as string) ?? manualDetails?.guestNotes ?? booking.guestNotes ?? null;
      const idVerified = typeof booking.idVerified === 'boolean'
        ? booking.idVerified
        : typeof manualDetails?.idVerified === 'boolean'
          ? manualDetails.idVerified
          : typeof metaCheckIn?.idVerified === 'boolean'
            ? metaCheckIn.idVerified as boolean
            : null;

      const manualExtras = Array.isArray(manualDetails?.extras) ? manualDetails.extras : [];
      const metaExtras = Array.isArray(meta.extras) ? meta.extras : [];
      const extrasSource = manualExtras.length > 0 ? manualExtras : metaExtras;
      const extras = extrasSource.map(extra => ({
        id: extra?.extraId ?? extra?.id ?? null,
        name: extra?.name ?? 'Extra',
        quantity: Number.isFinite(extra?.quantity) ? Math.max(1, Number(extra.quantity)) : 1,
        chargeType: (extra?.chargeType ?? 'one_time') as 'per_night' | 'per_person' | 'one_time',
        price: Number.isFinite(extra?.price) ? Number(extra.price) : 0,
      }));

      const damageFees = parseNumber(booking.damageFees);
      const damageDescription = booking.damageDescription ?? (metaCheckOut?.damageDescription as string ?? null);
      const finalNotes = booking.finalNotes ?? (metaCheckOut?.finalNotes as string ?? null);
      const source = (manualDetails?.source ?? (booking as any)?.source ?? (typeof meta.source === 'string' ? meta.source : null)) as string | null;

      return {
        id: `${resolvedStatus}-${booking.id}`,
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
        status: resolvedStatus,
        bookingType,
        customerName: booking.customer?.name ?? 'Unknown',
        serviceName: booking.service?.name ?? 'Unknown',
        staffName: booking.staff?.name ?? null,
        paidAmount,
        totalAmount,
        balanceDue,
        source,
        roomLabel,
        checkInDate,
        checkOutDate,
        checkInAt: tryParseDate(actualCheckIn),
        checkOutAt: tryParseDate(actualCheckOut),
        adults,
        children,
        guestNotes,
        idVerified,
        damageFees: Number.isFinite(damageFees) && damageFees > 0 ? damageFees : null,
        damageDescription,
        finalNotes,
        extras,
        bookingReference,
        customerEmail: booking.customer?.email ?? null,
        customerPhone: booking.customer?.phone ?? null,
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
        // Include bookings where we're currently within the stay period OR where check-in is in the future
        if (nowTime >= stayStart && nowTime < stayEnd) {
          buckets.upcoming.push(booking);
          counts.upcoming += 1;
        } else if (stayStart > nowTime) {
          // Future booking - check-in date is after now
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
      if (booking.status === 'upcoming' || booking.status === 'checked_in') {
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
      if (booking.status === 'upcoming' || booking.status === 'checked_in') {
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
        booking => booking.status === 'upcoming' || booking.status === 'checked_in' || booking.status === 'completed',
      );
    }
    if (schedulerFilter === 'upcoming') {
      return schedulerBookings.filter(booking => booking.status === 'upcoming' || booking.status === 'checked_in');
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
    // If in single mode with selected booking, show only that booking
    if (drawerMode === 'single' && selectedBookingId !== null) {
      const selectedBooking = schedulerBookings.find(b => b.bookingId === selectedBookingId);
      return selectedBooking ? [selectedBooking] : [];
    }

    // Otherwise, apply normal filtering
    const rawSearch = drawerSearch.trim();
    const normalizedSearch = rawSearch.toLowerCase();
    const numericSearch = rawSearch.replace(/\D/g, '');

    return schedulerBookings.filter(booking => {
      // Filter by selected customer if one is selected
      if (selectedCustomerForFilter) {
        const customerMatches = 
          booking.customerName.toLowerCase() === selectedCustomerForFilter.name.toLowerCase()
          || (selectedCustomerForFilter.email && booking.customerEmail?.toLowerCase() === selectedCustomerForFilter.email.toLowerCase())
          || (selectedCustomerForFilter.phone && booking.customerPhone?.replace(/\D/g, '') === selectedCustomerForFilter.phone.replace(/\D/g, ''));
        if (!customerMatches) {
          return false;
        }
      }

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

      if (!normalizedSearch) {
        return true;
      }

      const bookingIdMatch = rawSearch && booking.bookingId.toString() === rawSearch;
      const referenceMatch = booking.bookingReference
        ? booking.bookingReference.toLowerCase() === normalizedSearch
        : false;

      const textFields = [
        booking.customerName,
        booking.serviceName,
        booking.staffName ?? '',
        booking.roomLabel ?? '',
        booking.customerEmail ?? '',
      ];
      const textMatch = textFields.some(field => field.toLowerCase().includes(normalizedSearch));

      const phoneDigits = booking.customerPhone ? booking.customerPhone.replace(/\D/g, '') : '';
      const phoneMatch = numericSearch ? phoneDigits.includes(numericSearch) : false;

      return bookingIdMatch || referenceMatch || textMatch || phoneMatch;
    });
  }, [drawerSearch, drawerStatusFilter, schedulerBookings, drawerMode, selectedBookingId, selectedCustomerForFilter]);

  const drawerVisibleBookings = useMemo(() => {
    // In single mode, show all filtered bookings (should be just one)
    if (drawerMode === 'single') {
      return drawerFilteredBookings;
    }
    // In full mode, apply pagination
    return drawerFilteredBookings.slice(0, drawerPage * DRAWER_PAGE_SIZE);
  }, [drawerFilteredBookings, drawerPage, drawerMode]);

  // Customer search handler with debouncing - runs automatically when searching
  useEffect(() => {
    const query = drawerSearch.trim();
    
    // Clear existing timer
    if (customerSearchDebounceTimerRef.current) {
      clearTimeout(customerSearchDebounceTimerRef.current);
    }

    if (!query || query.length < 2) {
      setCustomerSearchResults([]);
      setCustomerSearchLoading(false);
      return;
    }

    setCustomerSearchLoading(true);
    
    const timer = setTimeout(async () => {
      try {
        const result = await searchCustomersAction({ query, limit: 5 }); // Limit to 5 for inline display
        if (result.success) {
          setCustomerSearchResults(result.data);
        } else {
          setCustomerSearchResults([]);
        }
      } catch (error) {
        console.error('Error searching customers:', error);
        setCustomerSearchResults([]);
      } finally {
        setCustomerSearchLoading(false);
      }
    }, 300); // 300ms debounce

    customerSearchDebounceTimerRef.current = timer;

    return () => {
      if (timer) {
        clearTimeout(timer);
      }
    };
  }, [drawerSearch]);

  // Handler to view customer's bookings
  const handleViewCustomerBookings = useCallback((customer: SearchCustomersResult) => {
    setSelectedCustomerForFilter(customer);
    // Set search to customer name to filter bookings
    setDrawerSearch(customer.name);
  }, []);

  // Handler to create booking for customer
  const handleCreateBookingForCustomer = useCallback((customer: SearchCustomersResult) => {
    if (onOpenManualBooking) {
      setIsDrawerOpen(false);
      onOpenManualBooking(customer);
    }
  }, [onOpenManualBooking]);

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

  // Infinite scroll for drawer
  useEffect(() => {
    if (!isDrawerOpen || !hasMoreDrawerBookings) {
      return;
    }
    const observer = new IntersectionObserver(
      entries => {
        if (entries[0]?.isIntersecting) {
          setDrawerPage(prev => prev + 1);
        }
      },
      { threshold: 0.1 },
    );
    const currentRef = drawerLoadMoreRef.current;
    if (currentRef) {
      observer.observe(currentRef);
    }
    return () => {
      if (currentRef) {
        observer.unobserve(currentRef);
      }
    };
  }, [isDrawerOpen, hasMoreDrawerBookings]);

  const handleOpenDrawer = useCallback((bookingId?: number) => {
    if (bookingId !== undefined) {
      // Opening with a specific booking - show single booking mode
      setSelectedBookingId(bookingId);
      setDrawerMode('single');
      setDrawerSearch('');
      setDrawerPage(1);
      setDrawerStatusFilter('all');
    } else {
      // Opening without booking ID - show full list
      setSelectedBookingId(null);
      setDrawerMode('full');
    setDrawerStatusFilter(resolveDrawerStatus(schedulerFilter));
    setDrawerSearch('');
    setDrawerPage(1);
    }
    setIsDrawerOpen(true);
  }, [schedulerFilter]);

  const handleResetDrawer = useCallback(() => {
    // Reset to full list mode
    setSelectedBookingId(null);
    setDrawerMode('full');
    setDrawerStatusFilter(resolveDrawerStatus(schedulerFilter));
    setDrawerSearch('');
    setDrawerPage(1);
  }, [schedulerFilter]);

  const closeDrawer = useCallback(() => {
    setIsDrawerOpen(false);
    setDrawerSearch('');
    setDrawerPage(1);
    setDrawerStatusFilter(resolveDrawerStatus(schedulerFilter));
    setSelectedBookingId(null);
    setDrawerMode('full');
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
        {isHospitality && booking.bookingType === 'room' ? (
          <div className="mt-4 flex flex-wrap gap-2">
            {booking.status === 'upcoming' ? (
              <button
                type="button"
                onClick={() => onOpenCheckIn?.(booking)}
                className="flex items-center gap-2 rounded-md bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white shadow hover:bg-sky-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500"
              >
                Check In
              </button>
            ) : null}
            {booking.status === 'checked_in' ? (
              <button
                type="button"
                onClick={() => onOpenCheckOut?.(booking)}
                className="flex items-center gap-2 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white shadow hover:bg-emerald-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
              >
                Check Out
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }, [isHospitality, onOpenCheckIn, onOpenCheckOut]);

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
            ? { label: 'Create reservation', onClick: () => onOpenManualBooking() }
            : null,
      };
    }

    if (schedulerFilter === 'today') {
      return {
        title: 'No appointments on the books',
        description: 'Create a manual booking to fill today’s schedule.',
        action: onOpenManualBooking
          ? { label: 'Create booking', onClick: () => onOpenManualBooking() }
          : null,
      };
    }
    if (schedulerFilter === 'upcoming') {
      return {
        title: 'No upcoming bookings yet',
        description: 'Stay ready by adding a manual booking.',
        action: onOpenManualBooking
          ? { label: 'Add booking', onClick: () => onOpenManualBooking() }
          : null,
      };
    }
    if (schedulerFilter === 'completed') {
      return {
        title: 'No completed visits yet',
        description: 'Mark bookings as done once service is delivered.',
        action: schedulerBookings.length
          ? { label: 'View all bookings', onClick: () => handleOpenDrawer() }
          : null,
      };
    }
    return {
      title: 'No cancellations logged',
      description: 'All clear — open the schedule to monitor bookings.',
      action: schedulerBookings.length
          ? { label: 'Open full schedule', onClick: () => handleOpenDrawer() }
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
                  onClick={() => handleOpenDrawer()}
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
              {isHospitality ? (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-gray-200 text-xs uppercase text-gray-500 dark:border-zinc-800">
                        <th className="py-2 text-left">Guest name</th>
                        <th className="py-2 text-left">Room type</th>
                        <th className="py-2 text-left">Status</th>
                        <th className="py-2 text-left">Check-in date</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-200 dark:divide-zinc-800">
                      {previewBookings.map(booking => {
                        const badge = getStatusBadge(booking.status);
                        const roomLabel = (booking.roomLabel ?? booking.serviceName ?? 'Reservation') || 'Reservation';
                        const checkInDate = booking.checkInDate ?? booking.start;
                        const formatDate = (date: Date) => date.toLocaleDateString('en-US', {
                          month: 'short',
                          day: 'numeric',
                          year: 'numeric',
                        });
                      return (
                          <tr
                            key={booking.id}
                            role="button"
                            tabIndex={0}
                            onClick={() => {
                              handleOpenDrawer(booking.bookingId);
                            }}
                            onKeyDown={event => {
                              if (event.key === 'Enter' || event.key === ' ') {
                                event.preventDefault();
                                handleOpenDrawer(booking.bookingId);
                              }
                            }}
                            className="cursor-pointer transition-colors duration-200 hover:bg-gray-50 focus-visible:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 focus-visible:ring-offset-white dark:hover:bg-zinc-800/60 dark:focus-visible:bg-zinc-800/60 dark:focus-visible:ring-offset-zinc-900"
                          >
                            <td className="py-3 font-medium text-gray-900 dark:text-gray-100">
                              {booking.customerName}
                            </td>
                            <td className="py-3 text-gray-600 dark:text-gray-300">
                              {roomLabel}
                            </td>
                            <td className="py-3">
                              <span
                                className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold ${badge.className}`}
                              >
                                {badge.label}
                                  </span>
                            </td>
                            <td className="py-3 text-gray-600 dark:text-gray-300">
                              {formatDate(checkInDate)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="space-y-4">
                  {previewGroups.map(group => (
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
              )}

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
                    onClick={() => handleOpenDrawer()}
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
              <div className="flex-1">
                <div className="flex items-center justify-between gap-4">
              <div>
                <DrawerTitle className="text-xl font-semibold text-gray-900 dark:text-gray-100">
                  {drawerTitle}
                </DrawerTitle>
                <DrawerDescription className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                      {drawerMode === 'single'
                        ? 'Viewing a single reservation. Click "Show all reservations" to see the full list.'
                        : 'Search by customer, service, or staff. Filter by status to focus your queue.'}
                </DrawerDescription>
                  </div>
                  {drawerMode === 'single' && (
                    <button
                      type="button"
                      onClick={handleResetDrawer}
                      className="text-sm font-medium text-indigo-600 hover:text-indigo-700 dark:text-indigo-400 dark:hover:text-indigo-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 rounded"
                    >
                      Show all reservations
                    </button>
                  )}
                </div>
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
                {drawerMode === 'full' && (
                <div className="space-y-4">
                  <div className="grid gap-4 sm:grid-cols-[minmax(0,1.4fr),minmax(0,0.8fr)]">
                    <div>
                      <Label htmlFor="scheduler-search" className="text-sm font-medium text-gray-700 dark:text-gray-200">
                        Search
                      </Label>
                      <div className="mt-2 space-y-2">
                        <Input
                          id="scheduler-search"
                          value={drawerSearch}
                          onChange={event => setDrawerSearch(event.target.value)}
                          placeholder="Search by booking ID, customer, contact, service, or staff"
                        />
                        {selectedCustomerForFilter && (
                          <div className="flex items-center gap-2 rounded-md border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs dark:border-indigo-800 dark:bg-indigo-900/30">
                            <span className="text-indigo-700 dark:text-indigo-300">
                              Filtering by: <strong>{selectedCustomerForFilter.name}</strong>
                            </span>
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedCustomerForFilter(null);
                                setDrawerSearch('');
                              }}
                              className="ml-auto text-indigo-600 hover:text-indigo-800 dark:text-indigo-400 dark:hover:text-indigo-200"
                            >
                              Clear
                            </button>
                          </div>
                        )}
                        {customerSearchLoading && drawerSearch.trim().length >= 2 && (
                          <p className="text-xs text-gray-500 dark:text-gray-400">Searching...</p>
                        )}
                      </div>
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
                </div>
                )}

                {/* Customer Search Results - Shown inline when customers are found */}
                {drawerMode === 'full' && drawerSearch.trim().length >= 2 && customerSearchResults.length > 0 && (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between">
                      <p className="text-sm font-medium text-gray-700 dark:text-gray-200">
                        Customers ({customerSearchResults.length})
                      </p>
                    </div>
                    <div className="space-y-2">
                      {customerSearchResults.map(customer => {
                        const dob = customer.dob
                          ? (typeof customer.dob === 'string' ? customer.dob : customer.dob.toISOString().split('T')[0])
                          : null;
                        const meta = customer.meta || {};
                        
                        return (
                          <div
                            key={customer.id}
                            className="rounded-lg border border-gray-200 bg-white p-4 shadow-sm transition hover:shadow-md dark:border-zinc-700 dark:bg-zinc-900"
                          >
                            <div className="flex items-start justify-between">
                              <div className="flex-1">
                                <h4 className="text-base font-semibold text-gray-900 dark:text-gray-100">
                                  {customer.name}
                                </h4>
                                <div className="mt-2 space-y-1 text-sm text-gray-600 dark:text-gray-300">
                                  {customer.email && (
                                    <div className="flex items-center gap-2">
                                      <span className="text-gray-400">Email:</span>
                                      <span>{customer.email}</span>
                                    </div>
                                  )}
                                  {customer.phone && (
                                    <div className="flex items-center gap-2">
                                      <span className="text-gray-400">Phone:</span>
                                      <span>{customer.phone}</span>
                                    </div>
                                  )}
                                  {dob && (
                                    <div className="flex items-center gap-2">
                                      <span className="text-gray-400">DOB:</span>
                                      <span>{dob}</span>
                                    </div>
                                  )}
                                  {meta.address && (
                                    <div className="flex items-center gap-2">
                                      <span className="text-gray-400">Address:</span>
                                      <span>{meta.address}</span>
                                    </div>
                                  )}
                                  {(meta.idType || meta.idNumber) && (
                                    <div className="flex items-center gap-2">
                                      <span className="text-gray-400">ID:</span>
                                      <span>
                                        {meta.idType && (
                                          <span className="capitalize">{meta.idType.replace('_', ' ')}</span>
                                        )}
                                        {meta.idType && meta.idNumber && ' • '}
                                        {meta.idNumber}
                                      </span>
                                    </div>
                                  )}
                                </div>
                              </div>
                              <div className="mt-3 flex flex-wrap gap-2">
                                <Button
                                  variant="outline"
                                  size="sm"
                                  onClick={() => handleViewCustomerBookings(customer)}
                                  className="text-xs"
                                >
                                  View Bookings
                                </Button>
                                {onOpenManualBooking && (
                                  <Button
                                    size="sm"
                                    onClick={() => handleCreateBookingForCustomer(customer)}
                                    className="text-xs"
                                  >
                                    Create Booking
                                  </Button>
                                )}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Booking Results */}
                {
                  drawerFilteredBookings.length === 0 ? (
                    // Show specific message when filtering by a customer with no bookings
                    selectedCustomerForFilter ? (
                      <div className="rounded-xl border border-dashed border-gray-300 bg-white/70 px-6 py-10 text-center text-sm text-gray-600 dark:border-zinc-700 dark:bg-zinc-900/50 dark:text-gray-300">
                        <p className="text-base font-semibold text-gray-900 dark:text-gray-100">
                          No bookings found for {selectedCustomerForFilter.name}
                        </p>
                        <p className="mt-2 text-sm text-gray-600 dark:text-gray-300">
                          This customer doesn't have any bookings yet. Create a booking to get started.
                        </p>
                        {drawerMode === 'full' && (
                          <div className="mt-4 flex flex-wrap justify-center gap-2">
                            <Button variant="outline" size="sm" onClick={() => {
                              setSelectedCustomerForFilter(null);
                              setDrawerSearch('');
                            }}>
                              Clear filter
                            </Button>
                            {onOpenManualBooking ? (
                              <Button
                                size="sm"
                                onClick={() => {
                                  closeDrawer();
                                  onOpenManualBooking(selectedCustomerForFilter);
                                }}
                              >
                                {isHospitality ? 'Create reservation' : 'Create booking'}
                              </Button>
                            ) : null}
                          </div>
                        )}
                      </div>
                    ) : (
                      // Only show generic empty state if there are no customer results (to avoid redundancy)
                      !(drawerMode === 'full' && drawerSearch.trim().length >= 2 && customerSearchResults.length > 0) ? (
                        <div className="rounded-xl border border-dashed border-gray-300 bg-white/70 px-6 py-10 text-center text-sm text-gray-600 dark:border-zinc-700 dark:bg-zinc-900/50 dark:text-gray-300">
                          <p className="text-base font-semibold text-gray-900 dark:text-gray-100">
                            {drawerMode === 'single' ? 'Booking not found' : 'No bookings match your filters'}
                          </p>
                          <p className="mt-2 text-sm text-gray-600 dark:text-gray-300">
                            {drawerMode === 'single'
                              ? 'The selected booking could not be found.'
                              : 'Try adjusting the status filter or add a manual booking.'}
                          </p>
                          {drawerMode === 'full' && (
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
                          )}
                          {drawerMode === 'single' && (
                            <div className="mt-4 flex flex-wrap justify-center gap-2">
                              <Button variant="outline" size="sm" onClick={handleResetDrawer}>
                                Show all reservations
                              </Button>
                            </div>
                          )}
                        </div>
                      ) : null
                    )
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
                  )
                }

                {drawerMode === 'full' && hasMoreDrawerBookings ? (
                  <div ref={drawerLoadMoreRef} className="flex items-center justify-center py-4">
                    <div className="text-sm text-gray-500 dark:text-gray-400">
                      Loading more...
                    </div>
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
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeSection, setActiveSection] = useState<'overview' | 'payments' | 'reports' | 'settings'>('overview');
  const [activeSettingsTab, setActiveSettingsTab] = useState<SettingsTab>('profile');
  const [activePaymentsTab, setActivePaymentsTab] = useState<'overview' | 'refunds'>('overview');
  const [reportsPeriod, setReportsPeriod] = useState<ReportsPeriod>('today');
  const [reportsFilter, setReportsFilter] = useState<ReportsFilter>('all');
  const [customDateRange, setCustomDateRange] = useState({ startDate: '', endDate: '' });
  const serviceSlotOptions = useMemo(() => createServiceSlotList(), []);
  const [manualBookingOpen, setManualBookingOpen] = useState(false);
  const [roomPricing, setRoomPricing] = useState<Record<string, RoomPricingMeta>>({});
  const [configuredRoomOptions, setConfiguredRoomOptions] = useState<string[]>([]);
  const [roomExtras, setRoomExtras] = useState<RoomExtraOption[]>([]);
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
  const [guestRequirements, setGuestRequirements] = useState<import('@/types/AvailabilitySettings').GuestRequirements | null>(null);
  const [toast, setToast] = useState<{ message: string; tone: 'success' | 'error' } | null>(null);
  const [checkInState, setCheckInState] = useState<{ open: boolean; booking: SchedulerBooking | null }>({
    open: false,
    booking: null,
  });
  const [checkOutState, setCheckOutState] = useState<{ open: boolean; booking: SchedulerBooking | null }>({
    open: false,
    booking: null,
  });
  const [isProcessingCheckIn, setIsProcessingCheckIn] = useState(false);
  const [isProcessingCheckOut, setIsProcessingCheckOut] = useState(false);

  const openCheckInModal = useCallback(async (booking: SchedulerBooking) => {
    // Ensure guest requirements are loaded before opening drawer
    if (!guestRequirements) {
      try {
        const { loadGuestRequirements } = await import('@/app/actions/guest-requirements');
        const result = await loadGuestRequirements();
        if (result.success && result.data) {
          setGuestRequirements(result.data);
        }
      } catch (error) {
        console.error('[BusinessDashboard2] Error loading guest requirements for check-in:', error);
      }
    }
    setCheckInState({ open: true, booking });
  }, [guestRequirements]);

  const closeCheckInModal = useCallback(() => {
    setCheckInState({ open: false, booking: null });
  }, []);

  const openCheckOutModal = useCallback((booking: SchedulerBooking) => {
    setCheckOutState({ open: true, booking });
  }, []);

  const closeCheckOutModal = useCallback(() => {
    setCheckOutState({ open: false, booking: null });
  }, []);

  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    if (!toast) {
      return;
    }
    const timeout = window.setTimeout(() => setToast(null), 4000);
    return () => window.clearTimeout(timeout);
  }, [toast]);

  const resetManualBookingForm = useCallback(() => {
    setManualBookingForm(createInitialManualBookingForm(manualBookingBusinessType));
    setManualBookingErrors({});
  }, [manualBookingBusinessType]);

  const openManualBooking = useCallback((customer?: SearchCustomersResult) => {
    const initialForm = createInitialManualBookingForm(manualBookingBusinessType);
    
    // Pre-fill customer data if provided
    if (customer) {
      initialForm.customerName = customer.name;
      // Optionally pre-fill guest ID number if available
      if (customer.meta?.idNumber) {
        initialForm.guestIdNumber = customer.meta.idNumber;
      }
    }
    
    setManualBookingForm(initialForm);
    setManualBookingErrors({});
    setManualBookingOpen(true);
  }, [manualBookingBusinessType]);

  useEffect(() => {
    setManualBookingForm(prev => {
      if (prev.bookingType === manualBookingBusinessType) {
        return prev;
      }
      return createInitialManualBookingForm(manualBookingBusinessType);
    });
    setManualBookingErrors({});
  }, [manualBookingBusinessType]);

  // Removed auto-status update - bookings now always start as 'upcoming' and only change via manual check-in/out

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

  const applyLocalCheckIn = useCallback((
    bookingId: number,
    payload: {
      adults: number;
      children: number;
      guestNotes?: string | null;
      idVerified?: boolean | null;
      additionalGuests?: Array<{
        name: string;
        isAdult: boolean;
        dateOfBirth?: string;
        idType?: string;
        idNumber?: string;
      }>;
    },
    timestamp: Date,
  ) => {
    setDashboardData(prev => {
      if (!prev) {
        return prev;
      }
      const cleanNotes = payload.guestNotes?.trim() || null;
      const mapBooking = (booking: any) => {
        if (booking?.id !== bookingId) {
          return booking;
        }
        const checkInData: Record<string, unknown> = {
          adults: payload.adults,
          children: payload.children,
          guestNotes: cleanNotes,
          idVerified: payload.idVerified ?? null,
          timestamp: timestamp.toISOString(),
        };
        
        // Add additional guests if provided
        if (payload.additionalGuests && payload.additionalGuests.length > 0) {
          checkInData.additionalGuests = payload.additionalGuests;
        }
        
        const nextMeta = {
          ...(booking.meta ?? {}),
          checkIn: {
            ...((booking.meta ?? {}).checkIn ?? {}),
            ...checkInData,
          },
        };
        const updated = {
          ...booking,
          status: 'checked_in',
          adults: payload.adults,
          children: payload.children,
          guestNotes: cleanNotes,
          idVerified: payload.idVerified ?? null,
          checkInAt: timestamp,
          meta: nextMeta,
        };
        if (updated.manualDetails) {
          updated.manualDetails = {
            ...updated.manualDetails,
            adults: payload.adults,
            children: payload.children,
            guestNotes: cleanNotes,
            idVerified: payload.idVerified ?? null,
            checkInAt: timestamp,
          };
        }
        return updated;
      };

      return {
        ...prev,
        upcomingAppointments: prev.upcomingAppointments.map(mapBooking),
        completedAppointments: prev.completedAppointments.map(mapBooking),
        outstandingBalances: prev.outstandingBalances.map(mapBooking),
      };
    });
  }, []);

  const applyLocalCheckOut = useCallback((
    bookingId: number,
    update: {
      checkOutAt: Date;
      totalAmount: number;
      paidAmount: number;
      balanceDue: number;
      damageFees: number;
      damageDescription: string | null;
      finalNotes: string | null;
      balanceCollected: number;
    },
  ) => {
    setDashboardData(prev => {
      if (!prev) {
        return prev;
      }
      let updatedBooking: any = null;
      const toCurrencyString = (value: number) => value.toFixed(2);

      const transform = (booking: any) => {
        if (booking?.id !== bookingId) {
          return booking;
        }
        const nextMeta = {
          ...(booking.meta ?? {}),
          checkOut: {
            ...((booking.meta ?? {}).checkOut ?? {}),
            balanceCollected: update.balanceCollected,
            damageFees: update.damageFees,
            damageDescription: update.damageDescription,
            finalNotes: update.finalNotes,
            timestamp: update.checkOutAt.toISOString(),
          },
        };
        const updated = {
          ...booking,
          status: 'completed',
          checkOutAt: update.checkOutAt,
          totalAmount: toCurrencyString(update.totalAmount),
          paidAmount: toCurrencyString(update.paidAmount),
          balanceDue: toCurrencyString(update.balanceDue),
          damageFees: update.damageFees > 0 ? toCurrencyString(update.damageFees) : null,
          damageDescription: update.damageDescription,
          finalNotes: update.finalNotes,
          meta: nextMeta,
        };
        if (updated.manualDetails) {
          updated.manualDetails = {
            ...updated.manualDetails,
            checkOutAt: update.checkOutAt,
            totalAmount: toCurrencyString(update.totalAmount),
            paidAmount: toCurrencyString(update.paidAmount),
            balanceDue: toCurrencyString(update.balanceDue),
            damageFees: update.damageFees > 0 ? toCurrencyString(update.damageFees) : null,
            damageDescription: update.damageDescription,
            finalNotes: update.finalNotes,
          };
        }
        updatedBooking = updated;
        return updated;
      };

      const updatedUpcoming = prev.upcomingAppointments.map(transform);
      const updatedOutstanding = prev.outstandingBalances.map(transform);

      if (!updatedBooking) {
        return prev;
      }

      const filteredUpcoming = updatedUpcoming.filter(booking => booking.id !== bookingId);
      const filteredOutstanding = updatedOutstanding.filter(booking => booking.id !== bookingId);
      const remainingCompleted = prev.completedAppointments.filter(booking => booking.id !== bookingId);
      const completedAppointments = [...remainingCompleted, updatedBooking].sort(
        (a, b) => ensureDate(a.appointmentDatetime ?? a.appointmentDate).getTime()
          - ensureDate(b.appointmentDatetime ?? b.appointmentDate).getTime(),
      );

      return {
        ...prev,
        upcomingAppointments: filteredUpcoming,
        outstandingBalances: filteredOutstanding,
        completedAppointments,
      };
    });
  }, []);

  const handleSubmitCheckIn = useCallback(async (payload: {
    adults: number;
    children: number;
    guestNotes?: string;
    idVerified?: boolean;
    primaryGuestDob?: string;
    primaryGuestAddress?: string;
    primaryGuestIdType?: string;
    primaryGuestIdNumber?: string;
    primaryGuestIdNotes?: string;
    additionalGuests?: Array<{
      name: string;
      isAdult: boolean;
      dateOfBirth?: string;
      idType?: string;
      idNumber?: string;
    }>;
  }) => {
    if (!checkInState.booking || isProcessingCheckIn) {
      return;
    }
    const booking = checkInState.booking;
    const normalizedAdults = Number.isFinite(payload.adults) ? Math.max(0, Math.trunc(payload.adults)) : 0;
    const normalizedChildren = Number.isFinite(payload.children) ? Math.max(0, Math.trunc(payload.children)) : 0;
    const normalizedNotes = payload.guestNotes?.trim() || null;
    const timestamp = new Date();

    setIsProcessingCheckIn(true);
    try {
      if (booking.source !== 'dashboard_manual') {
        const response = await checkInBooking(booking.bookingId, {
          adults: normalizedAdults,
          children: normalizedChildren,
          guestNotes: normalizedNotes ?? undefined,
          idVerified: payload.idVerified,
          primaryGuestDob: payload.primaryGuestDob,
          primaryGuestAddress: payload.primaryGuestAddress,
          primaryGuestIdType: payload.primaryGuestIdType,
          primaryGuestIdNumber: payload.primaryGuestIdNumber,
          primaryGuestIdNotes: payload.primaryGuestIdNotes,
          additionalGuests: payload.additionalGuests,
        });
        if (!response?.success) {
          throw new Error(response?.error ?? 'Failed to check in booking.');
        }
      }

      applyLocalCheckIn(
        booking.bookingId,
        {
          adults: normalizedAdults,
          children: normalizedChildren,
          guestNotes: normalizedNotes,
          idVerified: typeof payload.idVerified === 'boolean' ? payload.idVerified : null,
          additionalGuests: payload.additionalGuests,
        },
        timestamp,
      );
      setToast({ message: 'Guest checked in successfully.', tone: 'success' });
      setCheckInState({ open: false, booking: null });
    } catch (error) {
      console.error('[BusinessDashboard2] check-in failed', error);
      setToast({ message: 'Could not complete check-in. Try again.', tone: 'error' });
    } finally {
      setIsProcessingCheckIn(false);
    }
  }, [applyLocalCheckIn, checkInState.booking, isProcessingCheckIn]);

  const handleSubmitCheckOut = useCallback(async (payload: {
    balanceCollected: number;
    damageFees: number;
    damageDescription?: string;
    finalNotes?: string;
  }) => {
    if (!checkOutState.booking || isProcessingCheckOut) {
      return;
    }
    const booking = checkOutState.booking;
    const balanceCollected = Number.isFinite(payload.balanceCollected)
      ? Math.max(0, Number(payload.balanceCollected))
      : 0;
    const damageFees = Number.isFinite(payload.damageFees)
      ? Math.max(0, Number(payload.damageFees))
      : 0;
    const damageDescription = payload.damageDescription?.trim() || null;
    const finalNotes = payload.finalNotes?.trim() || null;

    const adjustedTotal = booking.totalAmount + damageFees;
    const adjustedPaid = booking.paidAmount + balanceCollected;
    const adjustedBalance = Math.max(0, adjustedTotal - adjustedPaid);
    const timestamp = new Date();

    setIsProcessingCheckOut(true);
    try {
      if (booking.source !== 'dashboard_manual') {
        const response = await checkOutBooking(booking.bookingId, {
          balanceCollected,
          damageFees,
          damageDescription: damageDescription ?? undefined,
          finalNotes: finalNotes ?? undefined,
        });
        if (!response?.success) {
          throw new Error(response?.error ?? 'Failed to check out booking.');
        }
      }

      applyLocalCheckOut(booking.bookingId, {
        checkOutAt: timestamp,
        totalAmount: adjustedTotal,
        paidAmount: adjustedPaid,
        balanceDue: adjustedBalance,
        damageFees,
        damageDescription,
        finalNotes,
        balanceCollected,
      });

      if (balanceCollected > 0) {
        setLatestPayments(prev => [
          {
            id: Date.now(),
            customer: booking.customerName,
            method: 'Offline',
            amount: balanceCollected,
          },
          ...prev,
        ].slice(0, 10));
      }

      setToast({ message: 'Checkout completed.', tone: 'success' });
      setCheckOutState({ open: false, booking: null });
    } catch (error) {
      console.error('[BusinessDashboard2] check-out failed', error);
      setToast({ message: 'Could not complete checkout.', tone: 'error' });
    } finally {
      setIsProcessingCheckOut(false);
    }
  }, [applyLocalCheckOut, checkOutState.booking, isProcessingCheckOut, setLatestPayments]);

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

  const handlePaymentsTabChange = useCallback((tab: 'overview' | 'refunds') => {
    setActivePaymentsTab(tab);
    const params = new URLSearchParams(searchParams.toString());
    params.set('section', 'payments');
    if (tab === 'refunds') {
      params.set('tab', 'refunds');
    } else if (params.get('tab') === 'refunds') {
      params.delete('tab');
    }
    const queryString = params.toString();
    router.replace(`${pathname}${queryString ? `?${queryString}` : ''}`, { scroll: false });
  }, [pathname, router, searchParams]);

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
    configuredRoomOptions.forEach(option => {
      const trimmed = option.trim();
      if (trimmed) {
        values.add(trimmed);
      }
    });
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
  }, [configuredRoomOptions, dashboardData?.upcomingAppointments, dashboardData?.completedAppointments]);

  const selectedRoomMeta = useMemo(() => {
    if (!manualBookingForm.roomType.trim()) {
      return null;
    }
    return roomPricing[manualBookingForm.roomType.trim().toLowerCase()] ?? null;
  }, [manualBookingForm.roomType, roomPricing]);

  const availableExtras = useMemo(() => {
    if (!isHospitality || manualBookingForm.bookingType !== 'room') {
      return [] as ManualBookingExtraDisplay[];
    }
    const roomId = selectedRoomMeta?.id;
    return roomExtras
      .filter(extra => {
        if (!extra.isActive) {
          return false;
        }
        if (extra.appliesToAll) {
          return true;
        }
        if (!roomId) {
          return false;
        }
        return extra.applicableRooms.includes(roomId);
      })
      .map<ManualBookingExtraDisplay>(extra => ({
        id: extra.id,
        name: extra.name,
        description: extra.description,
        price: Number(extra.price) || 0,
        chargeType: extra.chargeType,
        allowQuantity: Boolean(
          (extra.meta && typeof extra.meta === 'object')
            ? (extra.meta as any).allowQuantity ?? (extra.meta as any).supportsQuantity
            : false,
        ),
      }));
  }, [isHospitality, manualBookingForm.bookingType, manualBookingForm.roomType, roomExtras, selectedRoomMeta?.id]);

  const stayNights = useMemo(
    () => calculateNights(manualBookingForm.checkIn, manualBookingForm.checkOut),
    [manualBookingForm.checkIn, manualBookingForm.checkOut],
  );

  const selectedExtrasWithMeta = useMemo(() => {
    if (!availableExtras.length) {
      return [];
    }
    const extrasMap = new Map(availableExtras.map(extra => [String(extra.id), extra]));
    return manualBookingForm.selectedExtras
      .map(selection => {
        const option = extrasMap.get(selection.extraId);
        if (!option) {
          return null;
        }
        const quantity = Math.max(1, selection.quantity || 1);
        return { option, quantity };
      })
      .filter(Boolean) as Array<{ option: ManualBookingExtraDisplay; quantity: number }>;
  }, [availableExtras, manualBookingForm.selectedExtras]);

  useEffect(() => {
    if (!isHospitality || manualBookingForm.bookingType !== 'room') {
      return;
    }
    const allowedIds = new Set(availableExtras.map(extra => String(extra.id)));
    const quantityLookup = new Map(availableExtras.map(extra => [String(extra.id), extra.allowQuantity]));
    setManualBookingForm(prev => {
      let changed = false;
      const filtered = prev.selectedExtras
        .filter(item => {
          const keep = allowedIds.has(item.extraId);
          if (!keep) {
            changed = true;
          }
          return keep;
        })
        .map(item => {
          const allowQuantity = quantityLookup.get(item.extraId);
          if (allowQuantity === false && item.quantity !== 1) {
            changed = true;
            return { ...item, quantity: 1 };
          }
          return item;
        });
      if (!changed) {
        return prev;
      }
      return {
        ...prev,
        selectedExtras: filtered,
      };
    });
  }, [availableExtras, isHospitality, manualBookingForm.bookingType]);

  useEffect(() => {
    if (!isHospitality || manualBookingForm.bookingType !== 'room') {
      return;
    }
    const maxGuestsValue = selectedRoomMeta?.maxGuests;
    if (!maxGuestsValue || maxGuestsValue <= 0) {
      return;
    }
    setManualBookingForm(prev => {
      const total = prev.adults + prev.children;
      if (total <= maxGuestsValue) {
        return prev;
      }
      const adjustedChildren = Math.max(0, maxGuestsValue - prev.adults);
      if (adjustedChildren === prev.children) {
        return prev;
      }
      return {
        ...prev,
        children: adjustedChildren,
        selectedExtras: prev.selectedExtras,
      };
    });
  }, [isHospitality, manualBookingForm.bookingType, manualBookingForm.adults, manualBookingForm.children, selectedRoomMeta?.maxGuests]);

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

  const handleSaveManualBooking = useCallback(async () => {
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
      if (isHospitality) {
        if (manualBookingForm.adults < 1) {
          nextErrors.adults = 'At least one adult is required.';
        }
        if (manualBookingForm.children < 0) {
          nextErrors.children = 'Children cannot be negative.';
        }
        if (
          selectedRoomMeta?.maxGuests
          && manualBookingForm.adults + manualBookingForm.children > selectedRoomMeta.maxGuests
        ) {
          nextErrors.children = `Maximum ${selectedRoomMeta.maxGuests} guests allowed for this room.`;
        }
        // ID collection is only during check-in, not during booking
      }
    }

    const totalAmount = parseNumber(manualBookingForm.totalPrice);
    if (totalAmount <= 0) {
      nextErrors.totalPrice = 'Total price is required.';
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

    const derivedStatus: ManualBookingStatus = (isHospitality && manualBookingForm.bookingType === 'room')
      ? deriveHospitalityStatus(manualBookingForm.checkIn, manualBookingForm.checkOut)
      : manualBookingForm.status;

    const extrasPayload = selectedExtrasWithMeta.map(({ option, quantity }) => ({
      extraId: option.id,
      name: option.name,
      price: option.price,
      chargeType: option.chargeType,
      quantity,
    }));

    setIsSavingManualBooking(true);
    try {
      // Prepare payload for server action
      const payload = {
        bookingType: manualBookingForm.bookingType,
        customerName: trimmedCustomer,
        customerEmail: null,
        customerPhone: null,
        totalPrice: totalAmount,
        amountPaid,
        status: derivedStatus,
        adminNotes: manualBookingForm.adminNotes?.trim() || null,
        extras: extrasPayload.length > 0 ? extrasPayload : undefined,
        ...(manualBookingForm.bookingType === 'service'
          ? {
              serviceName: manualBookingForm.serviceName.trim(),
              staffName: manualBookingForm.staffName.trim(),
              time: manualBookingForm.time,
            }
          : {
              roomType: manualBookingForm.roomType.trim(),
              checkIn: manualBookingForm.checkIn,
              checkOut: manualBookingForm.checkOut,
              adults: manualBookingForm.adults,
              children: manualBookingForm.children,
              guestIdNumber: manualBookingForm.guestIdNumber?.trim(),
            }),
      };

      // Call server action to persist booking
      const result = await createManualBooking(payload);

      if (!result.success) {
        setToast({
          message: result.error || 'Unable to create manual booking.',
          tone: 'error',
        });
        return;
      }

      // Reload dashboard data to get the real booking from database
      const [dashboardResult, paymentResult, latestPaymentsResult] = await Promise.all([
        getDashboardData(),
        getPaymentStatistics(),
        getLatestPayments(3),
      ]);

      if (dashboardResult.success && dashboardResult.data) {
        setDashboardData(dashboardResult.data);
      }

      if (paymentResult.success && paymentResult.data) {
        setPaymentStats(paymentResult.data);
      }

      if (latestPaymentsResult.success && Array.isArray(latestPaymentsResult.data)) {
        setLatestPayments(latestPaymentsResult.data as LatestPayment[]);
      }

      setToast({ message: 'Manual booking created successfully', tone: 'success' });
      resetManualBookingForm();
      setManualBookingOpen(false);
    } catch (error) {
      console.error('[BusinessDashboard2] Failed to create manual booking', error);
      setToast({ message: 'Unable to create manual booking right now.', tone: 'error' });
    } finally {
      setIsSavingManualBooking(false);
    }
  }, [manualAvailability, manualBookingForm, resetManualBookingForm, getDashboardData, getPaymentStatistics, getLatestPayments]);

  useEffect(() => {
    const section = searchParams.get('section');
    const tabParam = searchParams.get('tab');

    if (section === 'settings') {
      setActiveSection('settings');
    } else if (section === 'payments') {
      setActiveSection('payments');
      setActivePaymentsTab(tabParam === 'refunds' ? 'refunds' : 'overview');
    } else if (section === 'reports') {
      setActiveSection('reports');
    } else {
      setActiveSection('overview');
      setActivePaymentsTab('overview');
    }

    if (tabParam && ['profile', 'services', 'availability', 'payment-methods', 'faqs'].includes(tabParam)) {
      setActiveSettingsTab(tabParam as SettingsTab);
    }
  }, [searchParams]);

  useEffect(() => {
    let isMounted = true;

    const loadDashboard = async () => {
      setLoading(true);
      setError(null);
      try {
        const [
          dashboardResult,
          paymentResult,
          latestPaymentsResult,
          roomTypesResult,
          roomExtrasResult,
          guestRequirementsResult,
        ] = await Promise.all([
          getDashboardData(),
          getPaymentStatistics(),
          getLatestPayments(3),
          loadRoomTypes(),
          loadRoomExtras(),
          (async () => {
            try {
              const { loadGuestRequirements } = await import('@/app/actions/guest-requirements');
              return await loadGuestRequirements();
            } catch {
              return { success: true, data: null };
            }
          })(),
        ]);

        if (!isMounted) {
          return;
        }

        if (dashboardResult.success && dashboardResult.data) {
          setDashboardData(dashboardResult.data);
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

        if (roomTypesResult.success && Array.isArray(roomTypesResult.data)) {
          const pricingMap: Record<string, RoomPricingMeta> = {};
          const roomNames = new Set<string>();
          roomTypesResult.data.forEach((room: any) => {
            const name = typeof room?.name === 'string' ? room.name.trim() : '';
            if (!name) {
              return;
            }
            roomNames.add(name);
            const lowerName = name.toLowerCase();
            const config = (room?.config ?? {}) as Record<string, unknown>;
            const price = Number(config.pricePerNight ?? room?.price_per_night ?? 0);
            const maxGuests = Number.isFinite(config.maxGuests)
              ? Number(config.maxGuests)
              : Number.isFinite(room?.max_guests)
                ? Number(room?.max_guests)
                : null;
            pricingMap[lowerName] = {
              id: typeof room?.id === 'number' ? room.id : undefined,
              pricePerNight: Number.isFinite(price) ? price : 0,
              currency: (config.currency ?? room?.currency ?? null) as string | null,
              maxGuests: maxGuests ?? null,
            };
          });
          setRoomPricing(pricingMap);
          setConfiguredRoomOptions(Array.from(roomNames).sort((a, b) => a.localeCompare(b)));
        } else if (!roomTypesResult.success) {
          setRoomPricing({});
          setConfiguredRoomOptions([]);
        }

        if (roomExtrasResult.success && Array.isArray(roomExtrasResult.data)) {
          const extrasList = (roomExtrasResult.data as RoomExtraOption[]).filter(extra => extra.isActive !== false);
          setRoomExtras(extrasList);
        } else if (!roomExtrasResult.success) {
          setRoomExtras([]);
        }

        if (guestRequirementsResult.success && guestRequirementsResult.data) {
          setGuestRequirements(guestRequirementsResult.data);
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
          onOpenCheckIn={openCheckInModal}
          onOpenCheckOut={openCheckOutModal}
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
            transactions={reportsData?.transactions ?? []}
            isLoading={reportsLoading || loading}
            initialTab={activePaymentsTab}
            onTabChange={handlePaymentsTabChange}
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
        isHospitality={isHospitality}
        roomMeta={selectedRoomMeta}
        extras={availableExtras}
        selectedExtras={selectedExtrasWithMeta}
        maxGuests={selectedRoomMeta?.maxGuests ?? null}
        errors={manualBookingErrors}
        isSaving={isSavingManualBooking}
        onClose={closeManualBooking}
        onChange={handleManualBookingChange}
        onSubmit={handleSaveManualBooking}
      />

      <CheckInDrawer
        isOpen={checkInState.open}
        booking={checkInState.booking}
        onClose={closeCheckInModal}
        onSubmit={handleSubmitCheckIn}
        isSaving={isProcessingCheckIn}
        guestRequirements={guestRequirements}
      />

      <CheckOutDrawer
        isOpen={checkOutState.open}
        booking={checkOutState.booking}
        onClose={closeCheckOutModal}
        onSubmit={handleSubmitCheckOut}
        isSaving={isProcessingCheckOut}
      />
    </>
  );
}

type AdditionalGuest = {
  id: string;
  name: string;
  isAdult: boolean;
  dateOfBirth?: string; // YYYY-MM-DD format
};

type CheckInDrawerProps = {
  isOpen: boolean;
  booking: SchedulerBooking | null;
  onClose: () => void;
  onSubmit: (payload: { 
    adults: number; 
    children: number; 
    guestNotes?: string; 
    idVerified?: boolean;
    primaryGuestDob?: string;
    primaryGuestAddress?: string;
    primaryGuestIdType?: string;
    primaryGuestIdNumber?: string;
    primaryGuestIdNotes?: string;
    additionalGuests?: Array<{
      name: string;
      isAdult: boolean;
      dateOfBirth?: string;
      idType?: string;
      idNumber?: string;
    }>;
  }) => void;
  isSaving: boolean;
  guestRequirements: import('@/types/AvailabilitySettings').GuestRequirements | null;
};

function CheckInDrawer({
  isOpen,
  booking,
  onClose,
  onSubmit,
  isSaving,
  guestRequirements,
}: CheckInDrawerProps) {
  // Use default values if guestRequirements is null - memoized to prevent infinite loops
  const requirements = useMemo(() => {
    if (guestRequirements) {
      // Merge with defaults to ensure new fields are included even if missing from saved data
      return {
        requirementLevel: guestRequirements.requirementLevel ?? 'primary_on_checkin',
        allowedTypes: guestRequirements.allowedTypes ?? ['passport', 'national_id', 'driver_license'],
        captureMode: guestRequirements.captureMode ?? 'number_only',
        requireVerificationCheckbox: guestRequirements.requireVerificationCheckbox ?? true,
        allowIdNotes: guestRequirements.allowIdNotes ?? true,
        collectDobForPrimary: guestRequirements.collectDobForPrimary ?? false,
        collectDobForOtherAdults: guestRequirements.collectDobForOtherAdults ?? false,
        collectDobForMinors: guestRequirements.collectDobForMinors ?? false,
        collectAddressForPrimary: guestRequirements.collectAddressForPrimary ?? false,
      };
    }
    // Default configuration when nothing is set
    return {
      requirementLevel: 'primary_on_checkin' as const,
      allowedTypes: ['passport', 'national_id', 'driver_license'] as const,
      captureMode: 'number_only' as const,
      requireVerificationCheckbox: true,
      allowIdNotes: true,
      collectDobForPrimary: false,
      collectDobForOtherAdults: false,
      collectDobForMinors: false,
      collectAddressForPrimary: false,
    };
  }, [guestRequirements]);

  // Map ID type options based on allowedTypes - memoized to prevent infinite loops
  const idTypeOptions = useMemo(() => {
    const allOptions = [
      { value: 'passport', label: 'Passport' },
      { value: 'national_id', label: 'National ID' },
      { value: 'driver_license', label: 'Driver License' },
      { value: 'voter_id', label: 'Voter ID' },
      { value: 'other', label: 'Other' },
    ];
    return allOptions.filter(option => requirements.allowedTypes.includes(option.value as any));
  }, [requirements]);

  // Show ID fields in check-in drawer if:
  // - primary_on_checkin: show for primary guest
  // - all_on_checkin: show for all guests
  const shouldShowIdFields = 
    requirements.requirementLevel === 'primary_on_checkin' || 
    requirements.requirementLevel === 'all_on_checkin';
  const shouldShowIdForAllGuests = requirements.requirementLevel === 'all_on_checkin';
  const shouldShowIdType = shouldShowIdFields && requirements.captureMode === 'number_and_type';
  const shouldShowVerificationCheckbox = shouldShowIdFields && requirements.requireVerificationCheckbox;
  const shouldShowIdNotes = requirements.allowIdNotes;

  // Debug logging (remove in production)
  useEffect(() => {
    if (isOpen) {
      console.log('[CheckInDrawer] Guest Requirements Debug:', {
        guestRequirements,
        requirements,
        shouldShowIdFields,
        shouldShowIdType,
        idTypeOptionsCount: idTypeOptions.length,
        idTypeOptions,
        requirementLevel: requirements.requirementLevel,
        captureMode: requirements.captureMode,
        allowedTypes: requirements.allowedTypes,
        collectDobForPrimary: requirements.collectDobForPrimary,
        collectDobForOtherAdults: requirements.collectDobForOtherAdults,
        collectDobForMinors: requirements.collectDobForMinors,
        collectAddressForPrimary: requirements.collectAddressForPrimary,
      });
      // Also log to help debug
      if (!shouldShowIdFields) {
        console.warn('[CheckInDrawer] ID fields are hidden because requirementLevel is:', requirements.requirementLevel);
      }
      if (shouldShowIdFields && !shouldShowIdType) {
        console.info('[CheckInDrawer] ID Type dropdown is hidden because captureMode is:', requirements.captureMode);
      }
      if (!requirements.collectDobForPrimary && !requirements.collectDobForOtherAdults && !requirements.collectDobForMinors) {
        console.info('[CheckInDrawer] DOB fields are hidden - all DOB collection options are disabled');
      }
      if (!requirements.collectAddressForPrimary) {
        console.info('[CheckInDrawer] Address field is hidden - address collection is disabled');
      }
    }
  }, [isOpen, guestRequirements, requirements, shouldShowIdFields, shouldShowIdType, idTypeOptions]);

  const [primaryGuestName, setPrimaryGuestName] = useState(booking?.customerName ?? '');
  const [primaryGuestIdType, setPrimaryGuestIdType] = useState<string>('passport');
  const [primaryGuestIdNumber, setPrimaryGuestIdNumber] = useState('');
  const [primaryGuestDob, setPrimaryGuestDob] = useState<string>('');
  const [primaryGuestAddress, setPrimaryGuestAddress] = useState<string>('');
  const [additionalGuests, setAdditionalGuests] = useState<Array<AdditionalGuest & { idType?: string; idNumber?: string }>>([]);
  const [adults, setAdults] = useState(booking?.adults ?? 1);
  const [children, setChildren] = useState(booking?.children ?? 0);
  const [guestNotes, setGuestNotes] = useState(booking?.guestNotes ?? '');
  const [idNotes, setIdNotes] = useState('');
  const [idVerified, setIdVerified] = useState<boolean>(Boolean(booking?.idVerified));

  useEffect(() => {
    // Only update when drawer opens/closes or booking changes, not when idTypeOptions changes
    if (isOpen && booking) {
      const currentDefaultIdType = idTypeOptions.length > 0 && idTypeOptions[0] ? idTypeOptions[0].value : 'passport';
      setPrimaryGuestName(booking.customerName ?? '');
      setPrimaryGuestIdType(currentDefaultIdType);
      setPrimaryGuestIdNumber('');
      setPrimaryGuestDob('');
      setPrimaryGuestAddress('');
      setAdditionalGuests([]);
      setAdults(Math.max(1, booking.adults ?? 1));
      setChildren(Math.max(0, booking.children ?? 0));
      setGuestNotes(booking.guestNotes ?? '');
      setIdNotes('');
      setIdVerified(Boolean(booking.idVerified));
    } else if (!isOpen) {
      const currentDefaultIdType = idTypeOptions.length > 0 && idTypeOptions[0] ? idTypeOptions[0].value : 'passport';
      setPrimaryGuestName('');
      setPrimaryGuestIdType(currentDefaultIdType);
      setPrimaryGuestIdNumber('');
      setPrimaryGuestDob('');
      setPrimaryGuestAddress('');
      setAdditionalGuests([]);
      setAdults(1);
      setChildren(0);
      setGuestNotes('');
      setIdNotes('');
      setIdVerified(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [booking, isOpen]);

  if (!booking) {
    return null;
  }

  const handleClose = (open: boolean) => {
    if (!open) {
      onClose();
    }
  };

  const handleAddGuest = () => {
    const defaultIdType = idTypeOptions.length > 0 && idTypeOptions[0] ? idTypeOptions[0].value : undefined;
    setAdditionalGuests(prev => [
      ...prev,
      {
        id: Date.now().toString(),
        name: '',
        isAdult: true,
        idType: defaultIdType,
        idNumber: '',
        dateOfBirth: undefined,
      },
    ]);
  };

  const handleRemoveGuest = (id: string) => {
    setAdditionalGuests(prev => prev.filter(g => g.id !== id));
  };

  const handleGuestChange = (id: string, field: 'name' | 'isAdult' | 'idType' | 'idNumber' | 'dateOfBirth', value: string | boolean) => {
    setAdditionalGuests(prev =>
      prev.map(g => (g.id === id ? { ...g, [field]: value } : g)),
    );
  };

  const handleSubmit = () => {
    // Calculate adults/children from additional guests if overridden
    const additionalAdults = additionalGuests.filter(g => g.isAdult).length;
    const additionalChildren = additionalGuests.filter(g => !g.isAdult).length;
    const finalAdults = Math.max(1, adults + additionalAdults);
    const finalChildren = Math.max(0, children + additionalChildren);

    // Build additional guests array with full data
    const additionalGuestsData = additionalGuests.map(g => ({
      name: g.name.trim(),
      isAdult: g.isAdult,
      ...((g.isAdult && requirements.collectDobForOtherAdults) || (!g.isAdult && requirements.collectDobForMinors)) && g.dateOfBirth
        ? { dateOfBirth: g.dateOfBirth }
        : {},
      ...(shouldShowIdForAllGuests && g.idType && { idType: g.idType }),
      ...(shouldShowIdForAllGuests && g.idNumber && { idNumber: g.idNumber.trim() }),
    })).filter(g => g.name.length > 0); // Only include guests with names

    onSubmit({
      adults: finalAdults,
      children: finalChildren,
      guestNotes: guestNotes.trim() || undefined,
      idVerified,
      // Primary guest customer data
      primaryGuestDob: requirements.collectDobForPrimary && primaryGuestDob ? primaryGuestDob : undefined,
      primaryGuestAddress: requirements.collectAddressForPrimary && primaryGuestAddress ? primaryGuestAddress.trim() : undefined,
      primaryGuestIdType: shouldShowIdFields && shouldShowIdType && primaryGuestIdType ? primaryGuestIdType : undefined,
      primaryGuestIdNumber: shouldShowIdFields && primaryGuestIdNumber ? primaryGuestIdNumber.trim() : undefined,
      primaryGuestIdNotes: shouldShowIdNotes && shouldShowIdFields && idNotes ? idNotes.trim() : undefined,
      // Additional guests (booking-specific)
      additionalGuests: additionalGuestsData.length > 0 ? additionalGuestsData : undefined,
    });
  };

  return (
    <Drawer open={isOpen} onOpenChange={handleClose}>
      <DrawerContent className="bg-white/95 backdrop-blur-sm dark:bg-zinc-950/95">
        <DrawerHeader className="border-b border-border bg-white/60 px-6 py-5 dark:bg-zinc-900/70">
          <DrawerTitle className="text-lg font-semibold text-foreground">
            Check In Guest
          </DrawerTitle>
          <DrawerDescription className="text-sm text-muted-foreground">
            Confirm guest arrival details for {booking.customerName}.
          </DrawerDescription>
        </DrawerHeader>

        <DrawerBody className="px-6 py-5">
          <div className="space-y-6">
            {/* Primary Guest Section */}
            <div className="space-y-4 rounded-lg border border-border bg-muted/20 p-4">
              <h4 className="text-sm font-semibold text-foreground">Primary Guest</h4>
              <div>
                <Label className="mb-1 block text-sm font-medium text-foreground">Full name</Label>
                <Input
                  type="text"
                  value={primaryGuestName}
                  onChange={event => setPrimaryGuestName(event.target.value)}
                  placeholder="Guest full name"
                />
              </div>
              {/* ID Fields - shown based on guest requirements */}
              {shouldShowIdFields ? (
                <div className={shouldShowIdType ? 'grid grid-cols-1 gap-4 sm:grid-cols-2' : 'space-y-4'}>
                  {shouldShowIdType && idTypeOptions.length > 0 && (
                    <div>
                      <Label className="mb-1 block text-sm font-medium text-foreground">ID Type</Label>
                      <select
                        value={primaryGuestIdType}
                        onChange={event => setPrimaryGuestIdType(event.target.value)}
                        className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"
                      >
                        {idTypeOptions.map(option => (
                          <option key={option.value} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                  <div>
                    <Label className="mb-1 block text-sm font-medium text-foreground">
                      ID Number{shouldShowIdType ? '' : ' (required)'}
                    </Label>
                    <Input
                      type="text"
                      value={primaryGuestIdNumber}
                      onChange={event => setPrimaryGuestIdNumber(event.target.value)}
                      placeholder="ID number"
                      required={shouldShowIdFields}
                    />
                  </div>
                </div>
              ) : (
                <div className="text-xs text-muted-foreground">
                  ID fields are hidden (requirementLevel: {requirements.requirementLevel})
                </div>
              )}
              
              {/* Date of Birth for Primary Guest */}
              {requirements.collectDobForPrimary && (
                <div>
                  <Label className="mb-1 block text-sm font-medium text-foreground">Date of Birth</Label>
                  <Input
                    type="date"
                    value={primaryGuestDob}
                    onChange={event => setPrimaryGuestDob(event.target.value)}
                    className="text-sm"
                  />
                </div>
              )}

              {/* Address for Primary Guest */}
              {requirements.collectAddressForPrimary && (
                <div>
                  <Label className="mb-1 block text-sm font-medium text-foreground">Address</Label>
                  <Input
                    type="text"
                    value={primaryGuestAddress}
                    onChange={event => setPrimaryGuestAddress(event.target.value)}
                    placeholder="Street address"
                    className="text-sm"
                  />
                </div>
              )}
            </div>

            {/* Additional Guests Section */}
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <h4 className="text-sm font-semibold text-foreground">Additional Guests</h4>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handleAddGuest}
                >
                  Add Guest
                </Button>
              </div>
              {additionalGuests.length > 0 && (
                <div className="space-y-3">
                  {additionalGuests.map(guest => (
                    <div
                      key={guest.id}
                      className="flex flex-col gap-3 rounded-lg border border-border bg-muted/10 p-3 sm:flex-row sm:items-end"
                    >
                      <div className="flex-1">
                        <Label className="mb-1 block text-xs font-medium text-foreground">Name</Label>
                        <Input
                          type="text"
                          value={guest.name}
                          onChange={event => handleGuestChange(guest.id, 'name', event.target.value)}
                          placeholder="Guest name"
                          className="text-sm"
                        />
                      </div>
                      {shouldShowIdForAllGuests && (
                        <>
                          {shouldShowIdType && (
                            <div className="flex-1">
                              <Label className="mb-1 block text-xs font-medium text-foreground">ID Type</Label>
                              <select
                                value={guest.idType || (idTypeOptions.length > 0 && idTypeOptions[0] ? idTypeOptions[0].value : '')}
                                onChange={event => handleGuestChange(guest.id, 'idType', event.target.value)}
                                className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"
                              >
                                {idTypeOptions.map(option => (
                                  <option key={option.value} value={option.value}>
                                    {option.label}
                                  </option>
                                ))}
                              </select>
                            </div>
                          )}
                          <div className="flex-1">
                            <Label className="mb-1 block text-xs font-medium text-foreground">ID Number</Label>
                            <Input
                              type="text"
                              value={guest.idNumber || ''}
                              onChange={event => handleGuestChange(guest.id, 'idNumber', event.target.value)}
                              placeholder="ID number"
                              className="text-sm"
                            />
                          </div>
                        </>
                      )}
                      
                      {/* Date of Birth for Additional Guests */}
                      {((guest.isAdult && requirements.collectDobForOtherAdults) || (!guest.isAdult && requirements.collectDobForMinors)) && (
                        <div className="flex-1">
                          <Label className="mb-1 block text-xs font-medium text-foreground">Date of Birth</Label>
                          <Input
                            type="date"
                            value={guest.dateOfBirth || ''}
                            onChange={event => handleGuestChange(guest.id, 'dateOfBirth', event.target.value)}
                            className="text-sm"
                          />
                        </div>
                      )}
                      <div className="flex items-center gap-2 sm:w-auto">
                        <label className="flex items-center gap-2 text-sm text-foreground">
                          <input
                            type="checkbox"
                            checked={guest.isAdult}
                            onChange={event => handleGuestChange(guest.id, 'isAdult', event.target.checked)}
                            className="size-4 rounded border border-input text-primary focus:ring-primary/60"
                          />
                          <span className="text-xs">Adult</span>
                        </label>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => handleRemoveGuest(guest.id)}
                          className="text-xs"
                        >
                          Remove
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Guest Counters (with override capability) */}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <Label className="mb-1 block text-sm font-medium text-foreground">Adults</Label>
                <Input
                  type="number"
                  min={1}
                  value={adults}
                  onChange={event => setAdults(Math.max(1, Number(event.target.value) || 1))}
                />
              </div>
              <div>
                <Label className="mb-1 block text-sm font-medium text-foreground">Children</Label>
                <Input
                  type="number"
                  min={0}
                  value={children}
                  onChange={event => setChildren(Math.max(0, Number(event.target.value) || 0))}
                />
              </div>
            </div>

            {/* Guest Notes */}
            <div>
              <Label className="mb-1 block text-sm font-medium text-foreground">Guest notes (optional)</Label>
              <textarea
                className="h-24 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"
                value={guestNotes}
                onChange={event => setGuestNotes(event.target.value)}
                placeholder="Early arrival, dietary needs, or other notes for the team."
              />
            </div>

            {/* ID Notes - only show if allowIdNotes is true */}
            {shouldShowIdNotes && shouldShowIdFields && (
              <div>
                <Label className="mb-1 block text-sm font-medium text-foreground">ID Notes (optional)</Label>
                <textarea
                  className="h-20 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"
                  value={idNotes}
                  onChange={event => setIdNotes(event.target.value)}
                  placeholder="Notes about the ID document (e.g., expiration date, special conditions)."
                />
              </div>
            )}

            {/* ID Verified Checkbox - only show if requireVerificationCheckbox is true */}
            {shouldShowVerificationCheckbox && (
              <label className="flex items-center gap-3 text-sm text-foreground">
                <input
                  type="checkbox"
                  checked={idVerified}
                  onChange={event => setIdVerified(event.target.checked)}
                  className="size-4 rounded border border-input text-primary focus:ring-primary/60"
                />
                ID verified on arrival
              </label>
            )}
          </div>
        </DrawerBody>

        <DrawerFooter className="flex flex-wrap items-center justify-end gap-3 border-t border-border bg-white/60 px-6 py-4 dark:bg-zinc-900/70">
          <DrawerClose asChild>
            <Button variant="outline" disabled={isSaving}>
              Cancel
            </Button>
          </DrawerClose>
          <Button onClick={handleSubmit} disabled={isSaving}>
            {isSaving ? 'Checking in…' : 'Confirm Check In'}
          </Button>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  );
}

type CheckOutDrawerProps = {
  isOpen: boolean;
  booking: SchedulerBooking | null;
  onClose: () => void;
  onSubmit: (payload: { balanceCollected: number; damageFees: number; damageDescription?: string; finalNotes?: string }) => void;
  isSaving: boolean;
};

function CheckOutDrawer({
  isOpen,
  booking,
  onClose,
  onSubmit,
  isSaving,
}: CheckOutDrawerProps) {
  const outstanding = booking ? Math.max(0, booking.balanceDue) : 0;
  const [balanceCollected, setBalanceCollected] = useState(outstanding);
  const [damageFees, setDamageFees] = useState(0);
  const [damageDescription, setDamageDescription] = useState('');
  const [finalNotes, setFinalNotes] = useState('');

  useEffect(() => {
    if (isOpen && booking) {
      const nextOutstanding = Math.max(0, booking.balanceDue);
      setBalanceCollected(nextOutstanding);
      setDamageFees(0);
      setDamageDescription('');
      setFinalNotes('');
    } else if (!isOpen) {
      setBalanceCollected(0);
      setDamageFees(0);
      setDamageDescription('');
      setFinalNotes('');
    }
  }, [booking, isOpen]);

  if (!booking) {
    return null;
  }

  const handleClose = (open: boolean) => {
    if (!open) {
      onClose();
    }
  };

  const handleSubmit = () => {
    onSubmit({
      balanceCollected,
      damageFees,
      damageDescription: damageDescription.trim() || undefined,
      finalNotes: finalNotes.trim() || undefined,
    });
  };

  return (
    <Drawer open={isOpen} onOpenChange={handleClose}>
      <DrawerContent className="bg-white/95 backdrop-blur-sm dark:bg-zinc-950/95">
        <DrawerHeader className="border-b border-border bg-white/60 px-6 py-5 dark:bg-zinc-900/70">
          <DrawerTitle className="text-lg font-semibold text-foreground">
            Check Out Guest
          </DrawerTitle>
          <DrawerDescription className="text-sm text-muted-foreground">
            Finalise departure for {booking.customerName}.
          </DrawerDescription>
        </DrawerHeader>

        <DrawerBody className="px-6 py-5">
          <div className="space-y-5">
            <div className="rounded-lg border border-border bg-muted/20 p-4 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-muted-foreground">Outstanding balance</span>
                <span className="text-base font-semibold text-foreground">{formatCurrency(outstanding)}</span>
              </div>
            </div>

            <div>
              <Label className="mb-1 block text-sm font-medium text-foreground">Collect balance</Label>
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  type="number"
                  min={0}
                  step="0.01"
                  value={balanceCollected}
                  onChange={event => setBalanceCollected(Math.max(0, Number(event.target.value) || 0))}
                  className="w-40"
                />
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setBalanceCollected(outstanding)}
                  disabled={outstanding === 0}
                >
                  Collect full balance
                </Button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <Label className="mb-1 block text-sm font-medium text-foreground">Damage / extras amount</Label>
                <Input
                  type="number"
                  min={0}
                  step="0.01"
                  value={damageFees}
                  onChange={event => setDamageFees(Math.max(0, Number(event.target.value) || 0))}
                />
              </div>
              <div>
                <Label className="mb-1 block text-sm font-medium text-foreground">Damage / extras description</Label>
                <Input
                  type="text"
                  value={damageDescription}
                  onChange={event => setDamageDescription(event.target.value)}
                  placeholder="Mini-bar, late checkout, etc."
                />
              </div>
            </div>

            <div>
              <Label className="mb-1 block text-sm font-medium text-foreground">Final notes (optional)</Label>
              <textarea
                className="h-24 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"
                value={finalNotes}
                onChange={event => setFinalNotes(event.target.value)}
                placeholder="Great stay, follow-up requirements, or housekeeping notes."
              />
            </div>
          </div>
        </DrawerBody>

        <DrawerFooter className="flex flex-wrap items-center justify-end gap-3 border-t border-border bg-white/60 px-6 py-4 dark:bg-zinc-900/70">
          <DrawerClose asChild>
            <Button variant="outline" disabled={isSaving}>
              Cancel
            </Button>
          </DrawerClose>
          <Button onClick={handleSubmit} disabled={isSaving}>
            {isSaving ? 'Checking out…' : 'Confirm Check Out'}
          </Button>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  );
}
