// @ts-nocheck

'use client';

import { formatInTimeZone } from 'date-fns-tz';
import { nextScheduleDate, scheduleDate, scheduleDayStart } from '@/services/scheduleTime';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  type ActivityFeedEvent,
  addCheckOutCharge,
  checkInBooking,
  checkOutBooking,
  createManualBooking,
  type ForecastDay,
  get7DayForecast,
  get7DayUtilization,
  getActivityFeed,
  getDashboardData,
  getLatestPayments,
  getPaymentCounts,
  getPaymentStatistics,
  getPaymentsWithFilters,
  getReportsData,
  getReportsFilterOptions,
  recordCheckInPayment,
  recordCheckOutPayment,
  removeCheckOutCharge,
  searchCustomersAction,
  type SearchCustomersResult,
  undoCheckInBooking,
  updateBooking,
  type UpdateBookingPayload,
  type UtilizationPoint,
} from '@/app/actions/dashboard';
import { getBookingPayments } from '@/app/actions/dashboard';
import { loadRoomExtras } from '@/app/actions/room-extras';
import { loadRoomTypes } from '@/app/actions/room-types';
import MainLayout from '@/components/layout/MainLayout';
import { Button } from '@/components/ui/button';
import { DateInput } from '@/components/ui/date-input';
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { getDefaultPaymentMethods } from '@/config/defaults';
import type { RefundMethod } from '@/types/policy';
import { getBusinessTypeForOrg } from '@/utils/businessType';
import { parseStoredBookedFor, resolveServiceRecipient } from '@/services/serviceRecipient';

import type {
  ManualBookingAvailability,
  ManualBookingExtraDisplay,
  ManualBookingForm,
  ManualBookingStatus,
  ManualBookingType,
  ReportsFilter,
  ReportsPeriod,
  SettingsTab,
} from './business-dashboard.types';
import { CancellationModal } from './components/CancellationModal';
import { EarlyCheckInModal, getEarlyCheckIn } from './components/EarlyCheckInModal';
import { EditBookingDrawer } from './components/EditBookingDrawer';
import { ManualBookingButton } from './components/ManualBookingButton';
import { ManualBookingModal } from './components/ManualBookingModal';
import PaymentsSection from './components/PaymentsSection';
import { PaymentSummaryDisplay } from './components/PaymentSummaryDisplay';
import { RecordPaymentModal } from './components/RecordPaymentModal';
import { RefundModal } from './components/RefundModal';
import { RefundPaymentButton } from './components/RefundPaymentButton';
import ReportsSection from './components/ReportsSection';
import SettingsPanel from './components/SettingsPanel';
import { UndoCheckInModal } from './components/UndoCheckInModal';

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
  paymentDate?: Date | string;
};

type RoomPricingMeta = {
  id?: number;
  pricePerNight: number;
  currency?: string | null;
  maxGuests?: number | null;
};

type RoomExtraOption = {
  id: number | string;
  name: string;
  description?: string;
  price: number;
  chargeType: 'per_night' | 'per_person' | 'one_time';
  appliesToAll: boolean;
  applicableRooms: number[];
  isActive: boolean;
  meta: Record<string, unknown>;
};

type SchedulerFilter = 'all' | 'today' | 'upcoming' | 'completed' | 'cancelled';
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
  /** Contact/account holder name (service bookings) */
  contactName?: string;
  /** Full sanitized admin booking subject snapshot (service bookings; flat) */
  bookedFor?: import('@/types/bookedFor').BookingSubjectSnapshot | null;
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
  cancelledAt?: Date | null;
  extras?: Array<{
    id?: string | number;
    name: string;
    quantity: number;
    chargeType: 'per_night' | 'per_person' | 'one_time';
    price: number;
  }>;
  cancellationReason?: string | null;
  cancellationType?: string | null;
  bookingCode?: string | null;
  bookingReference?: string | null;
  customerEmail?: string | null;
  customerPhone?: string | null;
  bookedBy?: {
    name: string;
    email?: string | null;
    phone?: string | null;
  } | null;
  endsAt?: Date | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
  notes?: string | null;
  refundTotals?: {
    totalRefunded: number;
    currency: string;
  } | null;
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

// Format payment timestamp: time only for today, date + time for previous days
const formatPaymentTimestamp = (paymentDate: Date | string | null | undefined): string => {
  if (!paymentDate) {
    return '—';
  }
  const date = paymentDate instanceof Date ? paymentDate : new Date(paymentDate);
  if (Number.isNaN(date.getTime())) {
    return '—';
  }

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const paymentDay = new Date(date);
  paymentDay.setHours(0, 0, 0, 0);

  const isToday = paymentDay.getTime() === today.getTime();

  if (isToday) {
    // Show time only for today
    return date.toLocaleTimeString('en-US', {
      hour: 'numeric',
      minute: '2-digit',
    });
  } else {
    // Show date + time for previous days
    const datePart = date.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
    });
    const timePart = date.toLocaleTimeString('en-US', {
      hour: 'numeric',
      minute: '2-digit',
    });
    return `${datePart} • ${timePart}`;
  }
};

// Get day label for grouping (Today, Dec 10, 2025, etc.)
const getDayLabel = (paymentDate: Date | string | null | undefined): string => {
  if (!paymentDate) {
    return 'Unknown';
  }
  const date = paymentDate instanceof Date ? paymentDate : new Date(paymentDate);
  if (Number.isNaN(date.getTime())) {
    return 'Unknown';
  }

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const paymentDay = new Date(date);
  paymentDay.setHours(0, 0, 0, 0);

  const isToday = paymentDay.getTime() === today.getTime();
  const isYesterday = paymentDay.getTime() === today.getTime() - 86400000;

  if (isToday) {
    return 'Today';
  } else if (isYesterday) {
    return 'Yesterday';
  } else {
    return date.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
  }
};

// Group payments by day
type GroupedPayment = {
  dayLabel: string;
  payments: Array<{
    id: number;
    customerName: string;
    method: string;
    amount: number;
    timestamp: string;
  }>;
};

const groupPaymentsByDay = (payments: LatestPayment[]): GroupedPayment[] => {
  if (!payments || payments.length === 0) {
    return [];
  }

  const groups = new Map<string, GroupedPayment>();

  payments.forEach((payment) => {
    try {
      const dayLabel = getDayLabel(payment.paymentDate);
      const timestamp = formatPaymentTimestamp(payment.paymentDate);

      if (!groups.has(dayLabel)) {
        groups.set(dayLabel, {
          dayLabel,
          payments: [],
        });
      }

      groups.get(dayLabel)!.payments.push({
        id: payment.id,
        customerName: payment.customer || 'Unknown',
        method: payment.method || 'Other',
        amount: payment.amount || 0,
        timestamp,
      });
    } catch (error) {
      console.error('[groupPaymentsByDay] Error processing payment:', error, payment);
      // Continue with next payment
    }
  });

  return Array.from(groups.values());
};

// Payment method configuration with icons and colors
const getPaymentMethodConfig = (method: string, paymentOptions?: Array<{ id: string; displayLabel: string; fullName: string }>) => {
  const normalized = method.toLowerCase();

  // Try to find configured payment method first
  if (paymentOptions) {
    // Improved matching: check if payment method matches configured method by:
    // 1. Exact id match
    // 2. Payment method contains configured id (e.g., 'transfer/pos' contains 'pos')
    // 3. Configured id contains payment method (e.g., 'pos' matches 'pos' in 'pos/transfer')
    // 4. Full name contains payment method
    const configured = paymentOptions.find((m) => {
      const configId = m.id.toLowerCase();
      const configFullName = m.fullName.toLowerCase();

      return configId === normalized
        || normalized.includes(configId)
        || configId.includes(normalized)
        || configFullName.includes(normalized)
        || normalized.includes(configFullName);
    });

    if (configured) {
      // Use icon and colors based on method type
      let icon = '💰';
      let bgColor = 'bg-gray-50 dark:bg-gray-900/50';
      let textColor = 'text-gray-700 dark:text-gray-400';
      let borderColor = 'border-gray-200 dark:border-gray-700';

      const configId = configured.id.toLowerCase();
      if (configId.includes('cash') || normalized.includes('cash')) {
        icon = '💵';
        bgColor = 'bg-green-50 dark:bg-green-950/30';
        textColor = 'text-green-700 dark:text-green-400';
        borderColor = 'border-green-200 dark:border-green-800';
      } else if (configId.includes('pos') || configId.includes('transfer') || configId.includes('card') || normalized.includes('pos') || normalized.includes('transfer') || normalized.includes('card')) {
        icon = '💳';
        bgColor = 'bg-blue-50 dark:bg-blue-950/30';
        textColor = 'text-blue-700 dark:text-blue-400';
        borderColor = 'border-blue-200 dark:border-blue-800';
      } else if (configId.includes('mobile') || configId.includes('momo') || normalized.includes('mobile') || normalized.includes('momo')) {
        icon = '📱';
        bgColor = 'bg-purple-50 dark:bg-purple-950/30';
        textColor = 'text-purple-700 dark:text-purple-400';
        borderColor = 'border-purple-200 dark:border-purple-800';
      } else if (configId.includes('online') || configId.includes('dialog') || normalized.includes('dialogcart') || normalized.includes('dialog') || normalized.includes('online')) {
        icon = '🌐';
        bgColor = 'bg-purple-50 dark:bg-purple-950/30';
        textColor = 'text-purple-700 dark:text-purple-400';
        borderColor = 'border-purple-200 dark:border-purple-800';
      }

      return {
        label: configured.displayLabel,
        fullName: configured.fullName,
        icon,
        bgColor,
        textColor,
        borderColor,
      };
    }
  }

  // Fallback to default logic
  if (normalized.includes('cash')) {
    return {
      label: 'Cash',
      icon: '💵',
      bgColor: 'bg-green-50 dark:bg-green-950/30',
      textColor: 'text-green-700 dark:text-green-400',
      borderColor: 'border-green-200 dark:border-green-800',
    };
  }

  if (normalized.includes('pos') || normalized.includes('transfer') || normalized.includes('card')) {
    return {
      label: 'POS/Transfer',
      icon: '💳',
      bgColor: 'bg-blue-50 dark:bg-blue-950/30',
      textColor: 'text-blue-700 dark:text-blue-400',
      borderColor: 'border-blue-200 dark:border-blue-800',
    };
  }

  if (normalized.includes('dialogcart') || normalized.includes('dialog') || normalized.includes('online')) {
    return {
      label: 'Online',
      icon: '🌐',
      bgColor: 'bg-purple-50 dark:bg-purple-950/30',
      textColor: 'text-purple-700 dark:text-purple-400',
      borderColor: 'border-purple-200 dark:border-purple-800',
    };
  }

  // Default
  return {
    label: method || 'Other',
    icon: '💰',
    bgColor: 'bg-gray-50 dark:bg-gray-900/50',
    textColor: 'text-gray-700 dark:text-gray-400',
    borderColor: 'border-gray-200 dark:border-gray-700',
  };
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

const createInitialManualBookingForm = (type: ManualBookingType, timezone: string): ManualBookingForm => {
  const today = scheduleDate(new Date(), timezone);
  return {
    customerName: '',
    customerEmail: '',
    customerPhone: '',
    customerId: undefined,
    bookedForName: '',
    bookingType: type,
    serviceName: '',
    staffName: '',
    time: '',
    roomType: '',
    checkIn: today,
    checkOut: nextScheduleDate(today),
    totalPrice: '',
    amountPaid: '',
    status: 'upcoming',
    paymentSource: 'offline',
    adminNotes: '',
    adults: 1,
    children: 0,
    selectedExtras: [],
  };
};

// Helper function to compute insights from dashboard data
function computeBusinessInsights(
  stats: DashboardDataPayload['stats'] | null | undefined,
  paymentStats: PaymentStatsPayload | null,
  paymentCounts: { today: number; last7days: number; last30days: number; all: number },
  timeRange: TimeRange,
  computedRevenueFromPayments: number = 0,
  computedPaymentCountFromPayments: number = 0,
): BusinessInsightsData | null {
  // Select payment count based on time range
  let paymentCount = timeRange === 'today'
    ? paymentCounts.today
    : timeRange === 'thisWeek'
      ? paymentCounts.last7days
      : paymentCounts.last30days;

  // Select revenue based on time range, prefer API values but fallback to computed revenue
  let revenue = 0;
  if (timeRange === 'today') {
    revenue = (paymentStats?.todayRevenue != null && paymentStats.todayRevenue > 0)
      ? paymentStats.todayRevenue
      : (computedRevenueFromPayments > 0 ? computedRevenueFromPayments : 0);
  } else if (timeRange === 'thisWeek') {
    revenue = (paymentStats?.last7DaysRevenue != null && paymentStats.last7DaysRevenue > 0)
      ? paymentStats.last7DaysRevenue
      : (computedRevenueFromPayments > 0 ? computedRevenueFromPayments : 0);
  } else {
    revenue = (paymentStats?.thisMonthRevenue != null && paymentStats.thisMonthRevenue > 0)
      ? paymentStats.thisMonthRevenue
      : (computedRevenueFromPayments > 0 ? computedRevenueFromPayments : 0);
  }

  // Use computed payment count if API count is 0 but we have computed payments
  if (paymentCount === 0 && computedPaymentCountFromPayments > 0) {
    paymentCount = computedPaymentCountFromPayments;
  }

  const avgTransactionValue = paymentCount > 0 ? revenue / paymentCount : 0;

  // Return null only if we have absolutely no data at all
  // Show insights if there's any revenue, payments, or appointments to calculate ratios from
  const hasAnyData = revenue > 0
    || paymentCount > 0
    || (stats?.todayAppointmentsCount ?? 0) > 0;

  if (!hasAnyData) {
    return null;
  }

  // Calculate performance ratios (not raw counts)
  const totalAppointments = stats?.todayAppointmentsCount ?? 0;
  const completedOrCheckedOut = stats?.completedCount ?? 0;
  const cancelled = stats?.cancelledCount ?? 0;
  const noShows = stats?.noShowCount ?? 0;

  // Completion/Checkout Rate: % of appointments that were completed/checked-out
  const completionRate = totalAppointments > 0
    ? Math.round((completedOrCheckedOut / totalAppointments) * 100)
    : 0;

  // No-show Rate: % of appointments that were no-shows
  const noShowRate = totalAppointments > 0
    ? Math.round((noShows / totalAppointments) * 100)
    : 0;

  // Cancellation Rate: % of appointments that were cancelled
  const cancellationRate = totalAppointments > 0
    ? Math.round((cancelled / totalAppointments) * 100)
    : 0;

  // Pending Payments Ratio: % of revenue that's pending
  const pendingPaymentsAmount = paymentStats?.pendingPayments ?? 0;
  const pendingPaymentsRatio = revenue > 0
    ? Math.round((pendingPaymentsAmount / revenue) * 100)
    : 0;

  // Conversion rate calculation (simplified - bookings / (bookings + estimated inquiries))
  const conversionRate = totalAppointments > 0
    ? Math.min(100, Math.round((totalAppointments / (totalAppointments + 10)) * 100))
    : 0;

  return {
    completionRate,
    noShowRate,
    cancellationRate,
    averageTransactionValue: avgTransactionValue,
    pendingPaymentsRatio,
    conversionRate,
  };
}

function DashboardMain(props: {
  loading: boolean;
  error: string | null;
  dashboardData: DashboardDataPayload | null;
  paymentStats: PaymentStatsPayload | null;
  latestPayments: LatestPayment[];
  paymentsFilter: 'today' | 'last7days' | 'last30days' | 'all';
  onPaymentsFilterChange: (filter: 'today' | 'last7days' | 'last30days' | 'all') => void;
  paymentCounts: {
    today: number;
    last7days: number;
    last30days: number;
    all: number;
  };
  onViewAllPayments: () => void;
  paymentOptions: Array<{ id: string; displayLabel: string; fullName: string }> | null;
  onOpenCheckIn?: (booking: SchedulerBooking) => void;
  onOpenCheckOut?: (booking: SchedulerBooking) => void;
  onOpenUndoCheckIn?: (booking: SchedulerBooking) => void;
}) {
  const {
    loading,
    error,
    dashboardData,
    paymentStats,
    latestPayments,
    paymentsFilter,
    onPaymentsFilterChange,
    paymentCounts,
    onViewAllPayments,
    paymentOptions,
    isHospitality = false,
    onOpenCheckIn: _onOpenCheckIn,
    onOpenCheckOut: _onOpenCheckOut,
    onOpenUndoCheckIn: _onOpenUndoCheckIn,
  } = props;

  // Business Insights time range state
  const [insightsTimeRange, setInsightsTimeRange] = useState<TimeRange>('today');

  // Compute insights based on time range
  const businessInsights = useMemo(() => {
    // Calculate revenue and payment count from latestPayments if paymentStats is missing or has zero revenue
    let computedRevenue = 0;
    let computedPaymentCount = 0;

    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const weekStart = new Date(todayStart);
    weekStart.setDate(weekStart.getDate() - 7);
    const monthStart = new Date(todayStart);
    monthStart.setMonth(monthStart.getMonth() - 1);

    const filterPayments = (payment: LatestPayment, startDate: Date) => {
      if (!payment.paymentDate) {
        return false;
      }
      const paymentDate = payment.paymentDate instanceof Date
        ? payment.paymentDate
        : new Date(payment.paymentDate);
      return paymentDate >= startDate;
    };

    let filteredPayments: LatestPayment[] = [];
    if (insightsTimeRange === 'today') {
      filteredPayments = latestPayments.filter(p => filterPayments(p, todayStart));
    } else if (insightsTimeRange === 'thisWeek') {
      filteredPayments = latestPayments.filter(p => filterPayments(p, weekStart));
    } else {
      filteredPayments = latestPayments.filter(p => filterPayments(p, monthStart));
    }

    computedRevenue = filteredPayments.reduce((sum, p) => sum + (p.amount || 0), 0);
    computedPaymentCount = filteredPayments.length;

    // Always pass computed values - the function will use them as fallback if API values are missing/zero
    return computeBusinessInsights(
      dashboardData?.stats,
      paymentStats,
      paymentCounts,
      insightsTimeRange,
      computedRevenue,
      computedPaymentCount,
    );
  }, [dashboardData?.stats, paymentStats, paymentCounts, insightsTimeRange, latestPayments]);
  const cards = useMemo<DashboardCard[]>(() => {
    const stats = dashboardData?.stats;
    const payments = paymentStats;
    // Show "Loading…" only when actually loading, otherwise show empty/default values
    const isLoading = loading;
    return [
      {
        label: 'Today\'s Revenue',
        value: payments ? formatCurrency(payments.todayRevenue) : '—',
        delta: isLoading
          ? 'Loading…'
          : payments
            ? formatChangeLabel(payments.todayChange, 'vs yesterday')
            : 'No data',
        tone: (payments?.todayChange ?? 0) < 0 ? 'text-rose-600' : 'text-emerald-600',
      },
      {
        label: 'Today\'s Bookings',
        value: stats ? String(stats.todayAppointmentsCount) : '—',
        delta: isLoading
          ? 'Loading…'
          : stats
            ? `${stats.completedCount} completed • ${stats.upcomingCount} upcoming`
            : 'No data',
        tone: 'text-blue-600',
      },
      {
        label: 'Outstanding Balances',
        value: stats ? formatCurrency(stats.outstandingBalancesAmount) : '—',
        delta: isLoading
          ? 'Loading…'
          : stats
            ? `${stats.outstandingBalancesCount} bookings owe balance`
            : 'No data',
        tone: 'text-amber-600',
      },
      {
        label: 'Cancellations',
        value: stats ? String(stats.cancellationsCount) : '—',
        delta: isLoading
          ? 'Loading…'
          : stats
            ? `${stats.noShowCount} no-show • ${stats.cancelledCount} cancelled`
            : 'No data',
        tone: 'text-rose-600',
      },
    ];
  }, [dashboardData, paymentStats, loading]);

  const revenueByService = useMemo(() => {
    const services = paymentStats?.revenueByService ?? [];
    // Sort by revenue (highest first) to ensure consistent ordering
    return [...services].sort((a, b) => (Number.isFinite(b.amount) ? b.amount : 0) - (Number.isFinite(a.amount) ? a.amount : 0));
  }, [paymentStats?.revenueByService]);
  const revenueByMethod = paymentStats?.revenueByMethod ?? [];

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
    const notes
      = typeof activeCancellation.notes === 'string' && activeCancellation.notes.trim().length > 0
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
                {customerName}
                {' '}
                •
                {cancelledAt}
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

          <div className="space-y-6 p-6">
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
                    {customerEmail
                      ? (
                          <div className="flex justify-between gap-4">
                            <dt>Email</dt>
                            <dd className="truncate text-right text-indigo-600 dark:text-indigo-300">{customerEmail}</dd>
                          </div>
                        )
                      : null}
                    {customerPhone
                      ? (
                          <div className="flex justify-between gap-4">
                            <dt>Phone</dt>
                            <dd className="text-right">{customerPhone}</dd>
                          </div>
                        )
                      : null}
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

            {notes
              ? (
                  <div className="rounded-lg border border-gray-200 bg-gray-50 px-4 py-3 text-sm text-gray-600 dark:border-zinc-700 dark:bg-zinc-900/60 dark:text-gray-300">
                    <p className="font-medium text-gray-900 dark:text-gray-100">Internal notes</p>
                    <p className="mt-2 whitespace-pre-wrap">{notes}</p>
                  </div>
                )
              : null}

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

        <section className="grid grid-cols-1 gap-[18px] lg:grid-cols-2">
          <div className="rounded-xl border border-gray-200 bg-white/80 p-5 shadow-sm backdrop-blur-lg dark:border-zinc-800 dark:bg-zinc-900/60">
            <h3 className="mb-4 text-base font-semibold text-gray-900 dark:text-gray-100">Revenue Breakdown (Today)</h3>
            {loading && !revenueByService.length
              ? (
                  <LoadingState rows={5} />
                )
              : revenueByService.length
                ? (
                    <>
                      {/* Stacked Horizontal Bar Visualization */}
                      <div className="mb-4">
                        <div className="relative h-8 w-full overflow-hidden rounded-full bg-gray-100 dark:bg-zinc-800">
                          {revenueByService.map((item, index) => {
                            const colors = ['bg-indigo-500', 'bg-emerald-500', 'bg-amber-500', 'bg-rose-500', 'bg-slate-500', 'bg-purple-500', 'bg-cyan-500'];
                            const color = colors[index % colors.length];
                            const leftOffset = revenueByService.slice(0, index).reduce((sum, prev) => sum + prev.percentage, 0);
                            return (
                              <div
                                key={item.service}
                                className={`absolute top-0 h-full ${color} transition-opacity hover:opacity-80`}
                                style={{
                                  left: `${leftOffset}%`,
                                  width: `${Math.min(100, Math.max(0, item.percentage))}%`,
                                }}
                                title={`${item.service} — ${formatCurrency(item.amount)} (${item.percentage}%)`}
                              />
                            );
                          })}
                        </div>
                        {/* Segment Labels */}
                        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs">
                          {revenueByService.map((item, index) => {
                            const colors = ['bg-indigo-500', 'bg-emerald-500', 'bg-amber-500', 'bg-rose-500', 'bg-slate-500', 'bg-purple-500', 'bg-cyan-500'];
                            const color = colors[index % colors.length];
                            return (
                              <div
                                key={item.service}
                                className="flex items-center gap-1.5"
                                title={`${item.service} — ${formatCurrency(item.amount)} (${item.percentage}%)`}
                              >
                                <span className={`inline-block size-2 rounded-full ${color}`} />
                                <span className="text-gray-700 dark:text-gray-300">
                                  {item.service}
                                  {' — '}
                                  {item.percentage}
                                  %
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      </div>

                      {/* Table */}
                      <div className={revenueByService.length > 5 ? 'max-h-[180px] overflow-auto' : 'overflow-x-auto'}>
                        <table className="w-full">
                          <thead className={revenueByService.length > 5 ? 'sticky top-0 z-10 bg-white dark:bg-zinc-900' : ''}>
                            <tr className="rounded-lg bg-gray-50 text-xs font-medium uppercase tracking-wide text-gray-500 dark:bg-zinc-800 dark:text-gray-300">
                              <th className="rounded-l-lg py-2.5 pl-3 text-left">Service</th>
                              <th className="py-2.5 text-right">Revenue</th>
                              <th className="rounded-r-lg py-2.5 pr-3 text-right">Share</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-gray-200 dark:divide-zinc-800">
                            {revenueByService.map((item, index) => {
                              const colors = ['bg-indigo-500', 'bg-emerald-500', 'bg-amber-500', 'bg-rose-500', 'bg-slate-500', 'bg-purple-500', 'bg-cyan-500'];
                              const color = colors[index % colors.length];
                              return (
                                <tr
                                  key={item.service}
                                  className="transition-colors duration-200 hover:bg-gray-50 dark:hover:bg-zinc-800/60"
                                  title={`${item.service} — ${formatCurrency(item.amount)} (${item.percentage}%)`}
                                >
                                  <td className="py-2.5 pl-3 text-sm font-medium leading-tight text-gray-900 dark:text-gray-100">
                                    <div className="flex items-center gap-2">
                                      <span className={`inline-block size-2 rounded-full ${color}`} />
                                      {item.service}
                                    </div>
                                  </td>
                                  <td className="py-2.5 text-right text-sm font-medium leading-tight text-gray-900 dark:text-gray-100">
                                    {formatCurrency(item.amount)}
                                  </td>
                                  <td className="py-2.5 pr-3 text-right text-xs leading-tight text-gray-500 dark:text-gray-400">
                                    {item.percentage}
                                    %
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </>
                  )
                : (
                    <p className="text-sm text-gray-500 dark:text-gray-400">No revenue data yet.</p>
                  )}
          </div>

          <div className="rounded-xl border border-gray-200 bg-white/80 p-5 shadow-sm backdrop-blur-lg dark:border-zinc-800 dark:bg-zinc-900/60">
            <h3 className="mb-4 text-base font-semibold text-gray-900 dark:text-gray-100">Payment Methods (Today)</h3>
            {loading && !revenueByMethod.length
              ? (
                  <LoadingState rows={3} />
                )
              : revenueByMethod.length
                ? (
                    <>
                      {/* Horizontal Segmented Bar */}
                      <div className="mb-3">
                        <div className="relative h-3 w-full overflow-hidden rounded-full bg-gray-100 dark:bg-zinc-800">
                          {revenueByMethod.map((row, index) => {
                            const methodConfig = getPaymentMethodConfig(row.method, paymentOptions || undefined);
                            const colors = ['bg-indigo-500', 'bg-emerald-500', 'bg-amber-500', 'bg-rose-500', 'bg-slate-500', 'bg-purple-500', 'bg-cyan-500'];
                            const color = colors[index % colors.length];
                            const leftOffset = revenueByMethod.slice(0, index).reduce((sum, prev) => sum + prev.percentage, 0);
                            return (
                              <div
                                key={row.method}
                                className={`absolute top-0 h-full ${color} transition-opacity hover:opacity-80`}
                                style={{
                                  left: `${leftOffset}%`,
                                  width: `${Math.min(100, Math.max(0, row.percentage))}%`,
                                }}
                                title={`${methodConfig.label} — ${formatCurrency(row.amount)} (${row.percentage}%)`}
                              />
                            );
                          })}
                        </div>
                      </div>

                      {/* Compact Table */}
                      <div className={revenueByMethod.length > 6 ? 'max-h-[180px] overflow-y-auto' : ''}>
                        <table className="w-full">
                          <tbody className="divide-y divide-gray-200 dark:divide-zinc-800">
                            {revenueByMethod.map((row, index) => {
                              const methodConfig = getPaymentMethodConfig(row.method, paymentOptions || undefined);
                              const colors = ['bg-indigo-500', 'bg-emerald-500', 'bg-amber-500', 'bg-rose-500', 'bg-slate-500', 'bg-purple-500', 'bg-cyan-500'];
                              const color = colors[index % colors.length];
                              return (
                                <tr
                                  key={row.method}
                                  className="transition-colors duration-200 hover:bg-gray-50 dark:hover:bg-zinc-800/60"
                                  title={`${methodConfig.fullName || methodConfig.label} — ${formatCurrency(row.amount)} (${row.percentage}%)`}
                                >
                                  <td className="py-1.5 text-sm font-medium text-gray-900 dark:text-gray-100">
                                    <div className="flex items-center gap-1.5">
                                      <span className={`inline-block size-2 rounded-full ${color}`} />
                                      {methodConfig.label}
                                    </div>
                                  </td>
                                  <td className="py-1.5 text-right text-sm font-medium text-gray-900 dark:text-gray-100">
                                    {formatCurrency(row.amount)}
                                  </td>
                                  <td className="py-1.5 text-right text-xs text-gray-500 dark:text-gray-400">
                                    {row.percentage}
                                    %
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </>
                  )
                : (
                    <p className="text-sm text-gray-500 dark:text-gray-400">No payments recorded yet.</p>
                  )}
          </div>
        </section>

        <section className="grid grid-cols-1 gap-[18px] lg:grid-cols-2">
          <BusinessInsightsWidget
            loading={loading}
            insights={businessInsights}
            isHospitality={isHospitality}
            timeRange={insightsTimeRange}
            onTimeRangeChange={setInsightsTimeRange}
          />

          <div className="rounded-xl border border-gray-200 bg-white/80 p-5 shadow-sm backdrop-blur-lg dark:border-zinc-800 dark:bg-zinc-900/60">
            <div className="mb-4 flex items-center justify-between">
              <h3 className="text-base font-semibold text-gray-900 dark:text-gray-100">Cancellations &amp; Issues</h3>
              {cancellations.length > 0 && (
                <span className="text-xs text-gray-500">
                  {cancellations.length}
                  {' '}
                  logged
                </span>
              )}
            </div>
            {loading && !cancellations.length
              ? (
                  <LoadingState rows={4} />
                )
              : cancellations.length
                ? (
                    <div className="overflow-x-auto">
                      <table className="w-full">
                        <thead>
                          <tr className="rounded-lg bg-gray-50 text-xs font-medium uppercase tracking-wide text-gray-500 dark:bg-zinc-800 dark:text-gray-300">
                            <th className="rounded-l-lg py-2.5 pl-3 text-left">Customer</th>
                            <th className="py-2.5 text-left">Service</th>
                            <th className="py-2.5 text-left">Staff</th>
                            <th className="rounded-r-lg py-2.5 pr-3 text-right">Reason</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-200 dark:divide-zinc-800">
                          {cancellations.map((item, index) => (
                            <tr
                              key={`${item.id}-${index}`}
                              role="button"
                              tabIndex={0}
                              onClick={() => setActiveCancellation(item)}
                              onKeyDown={(event) => {
                                if (event.key === 'Enter' || event.key === ' ') {
                                  event.preventDefault();
                                  setActiveCancellation(item);
                                }
                              }}
                              className="cursor-pointer transition-colors duration-200 hover:bg-gray-50 focus-visible:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 focus-visible:ring-offset-white dark:hover:bg-zinc-800/60 dark:focus-visible:bg-zinc-800/60 dark:focus-visible:ring-offset-zinc-900"
                            >
                              <td className="py-2.5 pl-3">
                                <p className="text-sm font-medium leading-tight text-gray-900 dark:text-gray-100">
                                  {item.appointment.customer.name}
                                </p>
                                <p className="mt-0.5 text-xs leading-tight text-gray-500 dark:text-gray-400">
                                  {formatDateTimeLabel(item.cancelledAt)}
                                </p>
                              </td>
                              <td className="py-2.5 text-xs leading-tight text-gray-500 dark:text-gray-400">
                                {item.appointment.service.name}
                              </td>
                              <td className="py-2.5 text-xs leading-tight text-gray-500 dark:text-gray-400">
                                {item.appointment.staff?.name ?? '—'}
                              </td>
                              <td
                                className={`py-2.5 pr-3 text-right text-xs font-medium leading-tight ${getCancellationTone(item.cancellationType, item.reason)}`}
                              >
                                {item.reason || item.cancellationType.replace('_', ' ')}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )
                : (
                    <p className="text-sm text-gray-500 dark:text-gray-400">No cancellations recorded today.</p>
                  )}
            {error && (
              <p className="mt-3 text-sm text-rose-500">{error}</p>
            )}
          </div>
        </section>

        {/* Recent Payments and Activity Feed - Side by Side */}
        <section className="grid grid-cols-1 gap-6 lg:grid-cols-[1fr_1fr] lg:items-stretch">
          {/* Recent Payments Widget */}
          <div className="w-full min-w-0">
            <RecentPaymentsWidget
              loading={loading}
              latestPayments={latestPayments}
              paymentsFilter={paymentsFilter}
              onPaymentsFilterChange={onPaymentsFilterChange}
              paymentCounts={paymentCounts}
              onViewAllPayments={onViewAllPayments}
              paymentOptions={paymentOptions}
            />
          </div>

          {/* Activity Feed Widget */}
          <div className="size-full min-w-0">
            <ActivityFeedWidget loading={loading} />
          </div>
        </section>

      </div>
      {renderCancellationModal()}
    </>
  );
}

// Recent Payments Widget Component (extracted from DashboardRightPanel)
// Business Insights Widget Component - Improved Version
type TimeRange = 'today' | 'thisWeek' | 'thisMonth';

type BusinessInsightsData = {
  // Performance ratios (not raw counts)
  completionRate: number; // % of appointments completed/checked-out
  noShowRate: number; // % of appointments that were no-shows
  cancellationRate: number; // % of appointments cancelled
  // Revenue efficiency metrics
  averageTransactionValue: number;
  pendingPaymentsRatio: number; // % of revenue that's pending
  conversionRate: number; // % inquiries → bookings
};

type BusinessInsightsProps = {
  loading?: boolean;
  insights: BusinessInsightsData | null;
  isHospitality?: boolean;
  timeRange?: TimeRange;
  onTimeRangeChange?: (range: TimeRange) => void;
};

function BusinessInsightsWidget({
  loading = false,
  insights,
  isHospitality = false,
  timeRange = 'today',
  onTimeRangeChange,
}: BusinessInsightsProps) {
  const timeRangeOptions: Array<{ value: TimeRange; label: string }> = [
    { value: 'today', label: 'Today' },
    { value: 'thisWeek', label: 'This Week' },
    { value: 'thisMonth', label: 'This Month' },
  ];

  // Category-aware labels (no layout change when switching)
  const labels = {
    completionRate: isHospitality ? 'Checkout Rate' : 'Completion Rate',
    noShowRate: isHospitality ? 'No-show Rate' : 'Missed Rate',
    cancellationRate: 'Cancel Rate',
    avgTicket: 'Avg Ticket',
    pendingRatio: 'Pending %',
    conversion: 'Conversion',
  };

  const hasData = insights !== null && insights !== undefined;

  return (
    <div className="rounded-xl border border-gray-200 bg-white/80 p-5 shadow-sm backdrop-blur-lg dark:border-zinc-800 dark:bg-zinc-900/60">
      {/* Compact Header with Time Range Toggle */}
      <div className="mb-4 flex items-center justify-between gap-3">
        <h3 className="text-base font-semibold text-gray-900 dark:text-gray-100">
          Business Insights
        </h3>
        {onTimeRangeChange && (
          <div className="flex items-center gap-0.5 rounded-md border border-gray-200 bg-gray-50/50 p-0.5 dark:border-zinc-700 dark:bg-zinc-800/50">
            {timeRangeOptions.map((option) => {
              const isActive = timeRange === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => onTimeRangeChange(option.value)}
                  className={`rounded px-2 py-0.5 text-[11px] font-medium transition-colors ${
                    isActive
                      ? 'bg-white text-gray-900 shadow-sm dark:bg-zinc-700 dark:text-gray-100'
                      : 'text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200'
                  }`}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {loading ? (
        <div className="grid grid-cols-3 gap-3">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="h-16 animate-pulse rounded-lg bg-gray-100 dark:bg-zinc-800" />
          ))}
        </div>
      ) : !hasData ? (
        <div className="py-6 text-center">
          <p className="text-sm text-gray-500 dark:text-gray-400">No data available</p>
        </div>
      ) : (
        <div className="grid grid-cols-3 gap-3">
          {/* Row 1: Operations Performance Ratios */}
          <MetricTile
            icon="check-circle"
            iconColor="text-emerald-500 dark:text-emerald-400"
            value={`${insights?.completionRate ?? 0}%`}
            label={labels.completionRate}
          />
          <MetricTile
            icon="alert-circle"
            iconColor="text-amber-500 dark:text-amber-400"
            value={`${insights?.noShowRate ?? 0}%`}
            label={labels.noShowRate}
          />
          <MetricTile
            icon="x-circle"
            iconColor="text-red-500 dark:text-red-400"
            value={`${insights?.cancellationRate ?? 0}%`}
            label={labels.cancellationRate}
          />

          {/* Row 2: Revenue Efficiency Metrics */}
          <MetricTile
            icon="dollar-sign"
            iconColor="text-emerald-500 dark:text-emerald-400"
            value={insights?.averageTransactionValue ?? 0}
            label={labels.avgTicket}
            isCurrency
          />
          <MetricTile
            icon="clock"
            iconColor="text-amber-500 dark:text-amber-400"
            value={`${insights?.pendingPaymentsRatio ?? 0}%`}
            label={labels.pendingRatio}
          />
          <MetricTile
            icon="trending-up"
            iconColor="text-purple-500 dark:text-purple-400"
            value={`${insights?.conversionRate ?? 0}%`}
            label={labels.conversion}
          />
        </div>
      )}
    </div>
  );
}

// Compact Metric Tile Component for Grid Layout
function MetricTile({
  icon,
  iconColor,
  value,
  label,
  isCurrency = false,
}: {
  icon: 'calendar' | 'check-circle' | 'x-circle' | 'alert-circle' | 'dollar-sign' | 'clock' | 'trending-up';
  iconColor: string;
  value: string | number;
  label: string;
  isCurrency?: boolean;
}) {
  const isZero = typeof value === 'number'
    ? value === 0
    : value === '0' || value === '0%' || value === '$0.00' || value === formatCurrency(0);

  const displayValue = typeof value === 'number'
    ? (isCurrency ? formatCurrency(value) : value.toLocaleString())
    : value;

  const iconMap = {
    'calendar': (
      <svg className="size-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
      </svg>
    ),
    'check-circle': (
      <svg className="size-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
      </svg>
    ),
    'x-circle': (
      <svg className="size-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2m7-2a9 9 0 11-18 0 9 9 0 0118 0z" />
      </svg>
    ),
    'alert-circle': (
      <svg className="size-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
      </svg>
    ),
    'dollar-sign': (
      <svg className="size-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
      </svg>
    ),
    'clock': (
      <svg className="size-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
      </svg>
    ),
    'trending-up': (
      <svg className="size-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 7h8m0 0v8m0-8l-8 8-4-4-6 6" />
      </svg>
    ),
  };

  return (
    <div className="flex flex-col items-center rounded-lg border border-gray-100 bg-gray-50/50 p-3 text-center transition-colors hover:bg-gray-100/50 dark:border-zinc-800 dark:bg-zinc-800/30 dark:hover:bg-zinc-800/50">
      {/* Icon above value */}
      <div className={`mb-1.5 ${iconColor} opacity-70`}>
        {iconMap[icon]}
      </div>
      {/* Value (largest, bold) */}
      <div className={`mb-0.5 text-lg font-bold leading-tight ${
        isZero
          ? 'text-gray-400 dark:text-gray-600'
          : 'text-gray-900 dark:text-gray-100'
      }`}
      >
        {displayValue}
      </div>
      {/* Label (small, muted, single line) */}
      <div className="text-[10px] font-medium leading-tight text-gray-500 dark:text-gray-400">
        {label}
      </div>
    </div>
  );
}

function RecentPaymentsWidget({
  loading,
  latestPayments,
  paymentsFilter,
  onPaymentsFilterChange,
  paymentCounts,
  onViewAllPayments,
  paymentOptions,
}: {
  loading: boolean;
  latestPayments: LatestPayment[];
  paymentsFilter: 'today' | 'last7days' | 'last30days' | 'all';
  onPaymentsFilterChange: (filter: 'today' | 'last7days' | 'last30days' | 'all') => void;
  paymentCounts: {
    today: number;
    last7days: number;
    last30days: number;
    all: number;
  };
  onViewAllPayments: () => void;
  paymentOptions: Array<{ id: string; displayLabel: string; fullName: string }> | null;
}) {
  const PAYMENTS_PREVIEW_LIMIT = 20;
  const recentPayments = useMemo(() => {
    if (latestPayments.length > 0) {
      const sorted = [...latestPayments]
        .filter(p => p)
        .sort((a, b) => {
          try {
            const dateA = a.paymentDate
              ? (a.paymentDate instanceof Date ? a.paymentDate : new Date(a.paymentDate))
              : new Date(0);
            const dateB = b.paymentDate
              ? (b.paymentDate instanceof Date ? b.paymentDate : new Date(b.paymentDate))
              : new Date(0);

            if (Number.isNaN(dateA.getTime())) {
              return 1;
            }
            if (Number.isNaN(dateB.getTime())) {
              return -1;
            }

            return dateB.getTime() - dateA.getTime();
          } catch {
            return 0;
          }
        })
        .slice(0, PAYMENTS_PREVIEW_LIMIT);

      return sorted.map(payment => ({
        id: payment.id,
        customer: payment.customer,
        customerName: payment.customer, // Add customerName for compatibility
        method: payment.method,
        amount: payment.amount,
        paymentDate: payment.paymentDate,
        timestamp: formatPaymentTimestamp(payment.paymentDate),
      }));
    }
    return [];
  }, [latestPayments]);

  const groupedPayments = useMemo(() => {
    return groupPaymentsByDay(recentPayments);
  }, [recentPayments]);

  return (
    <div className="w-full min-w-0 rounded-2xl border border-gray-200/60 bg-slate-50/80 p-6 shadow-[0_2px_8px_rgba(0,0,0,0.04)] backdrop-blur-sm dark:border-zinc-800/60 dark:bg-zinc-900/60">
      {/* Header */}
      <header className="mb-4 flex items-start justify-between gap-3">
        <div>
          <h3 className="text-[15px] font-semibold text-gray-900 dark:text-gray-50">
            Recent Payments
          </h3>
          <p className="mt-1 text-[13px] text-gray-500 dark:text-gray-400">
            Recent payment transactions.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={onViewAllPayments}
        >
          View all
        </Button>
      </header>

      {/* Filter Pills */}
      <div className="mb-5 flex flex-wrap items-center gap-2">
        {[
          { key: 'today' as const, label: 'Today' },
          { key: 'last7days' as const, label: 'Last 7 Days' },
          { key: 'last30days' as const, label: 'Last 30 Days' },
          { key: 'all' as const, label: 'All Time' },
        ].map((option) => {
          const isActive = paymentsFilter === option.key;
          const count = paymentCounts[option.key];

          return (
            <button
              key={option.key}
              onClick={() => onPaymentsFilterChange(option.key)}
              className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-[13px] font-medium transition ${
                isActive
                  ? 'border-indigo-500 bg-indigo-500/10 text-indigo-600 dark:border-indigo-400 dark:bg-indigo-500/20 dark:text-indigo-200'
                  : 'border-gray-200 text-gray-600 hover:border-indigo-300 hover:text-indigo-500 dark:border-zinc-700 dark:text-gray-300 dark:hover:border-indigo-400 dark:hover:text-indigo-200'
              }`}
            >
              <span>{option.label}</span>
              <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${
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

      {/* Payments List - Grouped by Day */}
      <div className="max-h-[300px] overflow-x-hidden overflow-y-scroll" style={{ scrollbarWidth: 'thin', scrollbarColor: '#cbd5e1 #f1f5f9' }}>
        <div className="w-full space-y-2">
          {loading && latestPayments.length === 0 ? (
            <div className="py-8">
              <LoadingState rows={3} />
            </div>
          ) : groupedPayments.length > 0 ? (
            groupedPayments.map(group => (
              <div key={group.dayLabel} className="space-y-2">
                {/* Day Header */}
                <div className="px-1">
                  <h4 className="text-[10px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                    {group.dayLabel}
                  </h4>
                </div>

                {/* Payments for this day */}
                <div className="space-y-1.5">
                  {group.payments.map((payment) => {
                    const methodConfig = getPaymentMethodConfig(payment.method, paymentOptions || undefined);
                    return (
                      <div
                        key={payment.id}
                        className="group flex w-full items-center justify-between gap-3 rounded-lg border border-gray-200/60 bg-white px-3 py-2.5 shadow-sm transition-all hover:border-gray-300 hover:shadow-md dark:border-zinc-700/60 dark:bg-zinc-900/80 dark:hover:border-zinc-600"
                      >
                        {/* Left: Customer & Method */}
                        <div className="flex min-w-0 flex-1 items-center gap-3">
                          {/* Payment Method Chip */}
                          <div
                            className={`flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1 ${methodConfig.bgColor} ${methodConfig.borderColor}`}
                            title={methodConfig.fullName || methodConfig.label}
                          >
                            <span className="text-xs">{methodConfig.icon}</span>
                            <span className={`text-[11px] font-medium ${methodConfig.textColor}`}>
                              {methodConfig.label}
                            </span>
                          </div>

                          {/* Customer Name */}
                          <div className="min-w-0 flex-1">
                            <div className="text-xs font-medium text-gray-900 dark:text-gray-100">
                              {payment.customerName}
                            </div>
                          </div>
                        </div>

                        {/* Right: Amount & Timestamp */}
                        <div className="flex shrink-0 items-center gap-4">
                          {/* Timestamp */}
                          <div className="text-right">
                            <div className="text-[10px] text-gray-500 dark:text-gray-400">
                              {payment.timestamp}
                            </div>
                          </div>

                          {/* Amount */}
                          <div className="text-right">
                            <div className="text-xs font-semibold text-gray-900 dark:text-gray-50">
                              {formatCurrency(payment.amount)}
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))
          ) : (
            <div className="py-8 text-center">
              <p className="text-sm text-gray-500 dark:text-gray-400">
                No payments found.
              </p>
            </div>
          )}
        </div>
      </div>

      {/* View All Footer */}
      {recentPayments.length > 0 && (
        <div className="mt-5 flex justify-end border-t border-gray-200/60 pt-4 dark:border-zinc-800/60">
          <button
            type="button"
            onClick={onViewAllPayments}
            className="text-xs font-medium text-indigo-600 hover:text-indigo-700 hover:underline dark:text-indigo-400 dark:hover:text-indigo-300"
          >
            View All →
          </button>
        </div>
      )}
    </div>
  );
}

// Activity Feed Widget Component
function ActivityFeedWidget({ loading }: { loading: boolean }) {
  const [activityEvents, setActivityEvents] = useState<ActivityFeedEvent[]>([]);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    const loadActivityFeed = async () => {
      setIsLoading(true);
      try {
        const result = await getActivityFeed(25);
        if (result.success && result.data) {
          setActivityEvents(result.data);
        }
      } catch (error) {
        console.error('[ActivityFeedWidget] Error loading activity feed:', error);
      } finally {
        setIsLoading(false);
      }
    };

    loadActivityFeed();
  }, []);

  const getActivityIcon = (type: ActivityFeedEvent['type']) => {
    switch (type) {
      case 'booking_created':
        return '📅';
      case 'booking_updated':
        return '✏️';
      case 'payment_recorded':
        return '💳';
      case 'refund_processed':
        return '↩️';
      case 'check_in':
        return '✅';
      case 'check_out':
        return '🚪';
      case 'cancellation':
        return '❌';
      default:
        return '📋';
    }
  };

  const getActivityColor = (type: ActivityFeedEvent['type']) => {
    switch (type) {
      case 'booking_created':
        return 'bg-blue-50 text-blue-700 dark:bg-blue-950/30 dark:text-blue-400';
      case 'payment_recorded':
        return 'bg-green-50 text-green-700 dark:bg-green-950/30 dark:text-green-400';
      case 'check_in':
        return 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/30 dark:text-emerald-400';
      case 'check_out':
        return 'bg-purple-50 text-purple-700 dark:bg-purple-950/30 dark:text-purple-400';
      case 'cancellation':
        return 'bg-rose-50 text-rose-700 dark:bg-rose-950/30 dark:text-rose-400';
      default:
        return 'bg-gray-50 text-gray-700 dark:bg-gray-900/50 dark:text-gray-400';
    }
  };

  const formatActivityTime = (timestamp: Date) => {
    const date = timestamp instanceof Date ? timestamp : new Date(timestamp);
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffMins = Math.floor(diffMs / 60000);
    const diffHours = Math.floor(diffMs / 3600000);
    const diffDays = Math.floor(diffMs / 86400000);

    if (diffMins < 1) {
      return 'Just now';
    } else if (diffMins < 60) {
      return `${diffMins}m ago`;
    } else if (diffHours < 24) {
      return `${diffHours}h ago`;
    } else if (diffDays < 7) {
      return `${diffDays}d ago`;
    } else {
      return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    }
  };

  return (
    <div className="w-full min-w-0 rounded-2xl border border-gray-200/60 bg-slate-50/80 p-6 shadow-[0_2px_8px_rgba(0,0,0,0.04)] backdrop-blur-sm dark:border-zinc-800/60 dark:bg-zinc-900/60">
      {/* Header */}
      <header className="mb-4">
        <h3 className="text-[15px] font-semibold text-gray-900 dark:text-gray-50">
          Activity Feed
        </h3>
        <p className="mt-1 text-[13px] text-gray-500 dark:text-gray-400">
          Recent system events and updates.
        </p>
      </header>

      {/* Activity List */}
      <div className="max-h-[300px] overflow-x-hidden overflow-y-scroll" style={{ scrollbarWidth: 'thin', scrollbarColor: '#cbd5e1 #f1f5f9' }}>
        <div className="w-full space-y-2">
          {isLoading || loading ? (
            <div className="py-8">
              <LoadingState rows={5} />
            </div>
          ) : activityEvents.length > 0 ? (
            activityEvents.slice(0, 25).map(event => (
              <div
                key={event.id}
                className="flex w-full items-start gap-3 rounded-lg border border-gray-200/60 bg-white px-3 py-2.5 shadow-sm transition-all hover:border-gray-300 hover:shadow-md dark:border-zinc-700/60 dark:bg-zinc-900/80 dark:hover:border-zinc-600"
              >
                {/* Icon */}
                <div className={`flex shrink-0 items-center justify-center rounded-full p-1.5 ${getActivityColor(event.type)}`}>
                  <span className="text-xs">{getActivityIcon(event.type)}</span>
                </div>

                {/* Content */}
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium text-gray-900 dark:text-gray-100">
                    {event.customerName}
                  </div>
                  <div className="mt-0.5 text-[11px] text-gray-600 dark:text-gray-400">
                    {event.description}
                  </div>
                  {event.metadata?.amount && (
                    <div className="mt-1 text-[10px] font-semibold text-gray-700 dark:text-gray-300">
                      {formatCurrency(event.metadata.amount)}
                    </div>
                  )}
                </div>

                {/* Timestamp */}
                <div className="shrink-0 text-right">
                  <div className="text-[10px] text-gray-500 dark:text-gray-400">
                    {formatActivityTime(event.timestamp)}
                  </div>
                </div>
              </div>
            ))
          ) : (
            <div className="py-8 text-center">
              <p className="text-sm text-gray-500 dark:text-gray-400">
                No activity yet.
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function mapSchedulerBooking(
  booking: DashboardBooking | null | undefined,
  fallbackStatus: SchedulerBookingStatus,
  timezone: string,
): SchedulerBooking | null {
  if (!booking) {
    return null;
  }

  const start = ensureDate(booking.appointmentDatetime ?? booking.appointmentDate ?? null);
  const safeStart = Number.isNaN(start.getTime()) ? new Date() : start;
  const timeLabel = formatInTimeZone(safeStart, timezone, 'h:mm a');
  const dateKey = formatInTimeZone(safeStart, timezone, 'yyyy-MM-dd');
  const dateLabel = formatInTimeZone(safeStart, timezone, 'EEE, MMM d');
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

  // Extract booked_by information from meta
  const bookedByMeta = typeof meta.booked_by === 'object' && meta.booked_by !== null ? meta.booked_by as Record<string, any> : null;
  const bookedBy = bookedByMeta
    ? {
        name: typeof bookedByMeta.name === 'string' ? bookedByMeta.name : '',
        email: typeof bookedByMeta.email === 'string' ? bookedByMeta.email : null,
        phone: typeof bookedByMeta.phone === 'string' ? bookedByMeta.phone : null,
      }
    : null;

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
  // Prioritize booking.checkOutDate (from database endsAt) over manualDetails or meta
  // This ensures saved checkout dates are displayed correctly
  const scheduledCheckIn = booking.checkInDate ?? manualDetails?.checkIn ?? meta.reservedCheckIn ?? null;
  const scheduledCheckOut = booking.checkOutDate ?? manualDetails?.checkOut ?? meta.reservedCheckOut ?? (booking as any)?.endsAt ?? null;
  const checkInDate = tryParseDate(scheduledCheckIn);
  const checkOutDate = tryParseDate(scheduledCheckOut);
  const actualCheckIn = booking.checkInAt ?? manualDetails?.checkInAt ?? metaCheckIn?.timestamp ?? null;
  const actualCheckOut = booking.checkOutAt ?? manualDetails?.checkOutAt ?? metaCheckOut?.timestamp ?? null;
  // Prioritize top-level booking_code column, then fallback to meta.booking_code for legacy data
  const bookingReference = (booking as any)?.bookingCode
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
  const _source = (manualDetails?.source ?? (booking as any)?.source ?? (typeof meta.source === 'string' ? meta.source : null)) as string | null;

  const result: SchedulerBooking = {
    id: `${resolvedStatus}-${booking.id}`,
    bookingId: booking.id,
    start: safeStart,
    dateKey,
    dateLabel,
    timeLabel,
    groupKey: formatInTimeZone(safeStart, timezone, "yyyy-MM-dd'T'HH:mmxxx"),
    status: resolvedStatus,
    bookingType,
    contactName: booking.customer?.name?.trim() || 'Unknown',
    bookedFor: bookingType === 'service'
      ? parseStoredBookedFor(booking.bookedFor)
      : null,
    customerName: bookingType === 'room'
      ? ((metaCheckIn?.primaryGuestName as string)?.trim()
        || (meta?.customerName as string)?.trim()
        || booking.customer?.name?.trim()
        || 'Unknown')
      : resolveServiceRecipient({
          bookingType: 'service',
          bookedFor: booking.bookedFor ?? null,
          meta,
          contactName: booking.customer?.name?.trim() || 'Unknown',
        }).name,
    serviceName: booking.service?.name ?? 'Unknown',
    staffName: booking.staff?.name ?? null,
    paidAmount,
    totalAmount,
    balanceDue,
    source: manualDetails?.source ?? (booking as any)?.source ?? null,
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
    bookingCode: bookingReference,
    bookingReference,
    customerEmail: booking.customer?.email ?? null,
    customerPhone: booking.customer?.phone ?? null,
    bookedBy,
    endsAt: checkOutDate, // Include endsAt for consistency and fallback in EditBookingDrawer
    createdAt: tryParseDate((booking as any)?.createdAt ?? null),
    updatedAt: tryParseDate(booking.updatedAt),
    ...(bookingType === 'service' && { notes: booking.notes }),
  };

  return result;
}

function DashboardRightPanel({
  loading,
  error: _error,
  dashboardData,
  paymentStats: _paymentStats,
  reportsData: _reportsData,
  latestPayments,
  utilizationData: _utilizationData,
  utilizationLoading: _utilizationLoading,
  forecastData,
  forecastLoading,
  isHospitality,
  onOpenManualBooking,
  onOpenCheckIn,
  onOpenCheckOut,
  onOpenUndoCheckIn,
  onOpenEditBooking,
  onIssueRefund,
  onViewAllPayments: _onViewAllPayments,
  paymentsFilter: _paymentsFilter,
  onPaymentsFilterChange: _onPaymentsFilterChange,
  paymentCounts: _paymentCounts,
}: {
  loading: boolean;
  error: string | null;
  dashboardData: DashboardDataPayload | null;
  paymentStats: PaymentStatsPayload | null;
  reportsData: ReportsDataPayload | null;
  latestPayments: LatestPayment[];
  utilizationData: UtilizationPoint[];
  utilizationLoading: boolean;
  forecastData: ForecastDay[];
  forecastLoading: boolean;
  isHospitality: boolean;
  onOpenManualBooking?: (customer?: SearchCustomersResult) => void;
  onOpenCheckIn?: (booking: SchedulerBooking) => void;
  onOpenCheckOut?: (booking: SchedulerBooking) => void;
  onOpenUndoCheckIn?: (booking: SchedulerBooking) => void;
  onOpenEditBooking?: (booking: SchedulerBooking) => void;
  onIssueRefund?: (booking: SchedulerBooking) => void;
  onViewAllPayments: () => void;
  paymentsFilter: 'today' | 'last7days' | 'last30days' | 'all';
  onPaymentsFilterChange: (filter: 'today' | 'last7days' | 'last30days' | 'all') => void;
  paymentCounts: {
    today: number;
    last7days: number;
    last30days: number;
    all: number;
  };
}) {

  const resolveDrawerStatus = (filter: SchedulerFilter): DrawerStatusFilter => {
    if (filter === 'upcoming' || filter === 'completed') {
      return filter;
    }
    if (filter === 'cancelled') {
      return 'cancelled';
    }
    return 'all';
  };

  const [schedulerFilter, setSchedulerFilter] = useState<SchedulerFilter>('all');
  const [dateFilter, setDateFilter] = useState<'today' | 'tomorrow' | 'next24hours'>('today');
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
  const suppressCustomerSearchRef = React.useRef<boolean>(false);

  const PREVIEW_LIMIT = 20;
  const DRAWER_PAGE_SIZE = 20;

  const schedulerBookings = useMemo(() => {
    if (!dashboardData) {
      return [] as SchedulerBooking[];
    }
    const timezone = dashboardData.organization?.timezone ?? 'UTC';
    const upcoming = (dashboardData.upcomingAppointments ?? [])
      .map(booking => mapSchedulerBooking(booking, 'upcoming', timezone))
      .filter(Boolean) as SchedulerBooking[];

    const completed = (dashboardData.completedAppointments ?? [])
      .map(booking => mapSchedulerBooking(booking, 'completed', timezone))
      .filter(Boolean) as SchedulerBooking[];

    const cancelled = (dashboardData.cancellations ?? [])
      .map((cancellation) => {
        const status: SchedulerBookingStatus = cancellation.cancellationType === 'no_show' ? 'no-show' : 'cancelled';
        const mapped = mapSchedulerBooking(cancellation.appointment as DashboardBooking, status, timezone);
        if (!mapped) {
          return null;
        }
        const cancelledAtDate = cancellation.cancelledAt instanceof Date
          ? cancellation.cancelledAt
          : new Date(cancellation.cancelledAt);
        return {
          ...mapped,
          id: `${status}-${cancellation.id}`,
          cancellationReason: cancellation.reason ?? null,
          cancellationType: cancellation.cancellationType ?? null,
          cancelledAt: Number.isNaN(cancelledAtDate.getTime()) ? null : cancelledAtDate,
          refundTotals: cancellation.refundTotals ?? null,
        };
      })
      .filter(Boolean) as SchedulerBooking[];

    return [...upcoming, ...completed, ...cancelled].sort(
      (a, b) => {
        // Prioritize most recently created bookings (createdAt descending)
        // If createdAt is not available, fall back to start time
        const aCreatedAt = a.createdAt?.getTime() ?? a.start.getTime();
        const bCreatedAt = b.createdAt?.getTime() ?? b.start.getTime();

        // Most recent first (descending order)
        return bCreatedAt - aCreatedAt;
      },
    );
  }, [dashboardData]);

  const _businessCategory = useMemo(() => {
    const raw
      = (dashboardData as any)?.organization?.businessCategory
      ?? (dashboardData as any)?.businessCategory
      ?? (dashboardData as any)?.profile?.businessCategory
      ?? null;
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    return null;
  }, [dashboardData]);

  const drawerTitle = isHospitality ? 'All Reservations' : 'All Bookings';

  // Helper function to get date range based on date filter
  const getDateRange = useCallback((filter: 'today' | 'tomorrow' | 'next24hours') => {
    const now = new Date();
    if (filter === 'next24hours') {
      return { start: now, end: new Date(now.getTime() + 86400000) };
    }
    const timezone = dashboardData?.organization?.timezone ?? 'UTC';
    const today = formatInTimeZone(now, timezone, 'yyyy-MM-dd');
    const date = filter === 'today' ? today : nextScheduleDate(today);
    return { start: scheduleDayStart(date, timezone), end: scheduleDayStart(nextScheduleDate(date), timezone) };
  }, [dashboardData?.organization?.timezone]);

  const hotelFiltered = useMemo<{
    buckets: Record<SchedulerFilter, SchedulerBooking[]>;
    counts: Record<SchedulerFilter, number>;
  }>(() => {
    const baseBuckets: Record<SchedulerFilter, SchedulerBooking[]> = {
      all: [],
      today: [],
      upcoming: [],
      completed: [],
      cancelled: [],
    };
    const baseCounts: Record<SchedulerFilter, number> = {
      all: 0,
      today: 0,
      upcoming: 0,
      completed: 0,
      cancelled: 0,
    };

    if (!isHospitality) {
      return { buckets: baseBuckets, counts: baseCounts };
    }

    const { start: filterStart, end: filterEnd } = getDateRange(dateFilter);
    const filterStartTime = filterStart.getTime();
    const filterEndTime = filterEnd.getTime();

    // Helper: Check if two dates are the same day
    const isSameDay = (date1: Date | null | undefined, date2: Date | null | undefined): boolean => {
      if (!date1 || !date2) {
        return false;
      }
      return (
        formatInTimeZone(date1, dashboardData?.organization?.timezone ?? 'UTC', 'yyyy-MM-dd')
        === formatInTimeZone(date2, dashboardData?.organization?.timezone ?? 'UTC', 'yyyy-MM-dd')
      );
    };

    // Helper: Check if date is within filter range
    const _isInFilterRange = (date: Date | null | undefined): boolean => {
      if (!date) {
        return false;
      }
      const dateTime = date.getTime();
      return dateTime >= filterStartTime && dateTime < filterEndTime;
    };

    // Helper: Check if date is same day as filter start (for "today" and "tomorrow" filters)
    const isSameDayAsFilter = (date: Date | null | undefined): boolean => {
      if (!date) {
        return false;
      }
      return isSameDay(date, filterStart);
    };

    const buckets: Record<SchedulerFilter, SchedulerBooking[]> = {
      all: [],
      today: [],
      upcoming: [],
      completed: [],
      cancelled: [],
    };
    const counts: Record<SchedulerFilter, number> = {
      all: 0,
      today: 0,
      upcoming: 0,
      completed: 0,
      cancelled: 0,
    };

    for (const booking of schedulerBookings) {
      const checkInDate = booking.checkInDate ?? booking.start;
      const checkOutDate = booking.checkOutDate ?? null;
      const cancelledAt = booking.cancelledAt ?? null;

      // CHECK-INS TAB: check-in date matches filter date
      // For "today" and "tomorrow": check-in date must be same day as filter start
      // For "next24hours": check-in date must be within the 24-hour window
      if (checkInDate) {
        const checkInTime = checkInDate.getTime();
        if (dateFilter === 'next24hours') {
          if (checkInTime >= filterStartTime && checkInTime < filterEndTime) {
            buckets.today.push(booking);
            counts.today += 1;
          }
        } else {
          // For "today" and "tomorrow", check-in must be same day as filter start
          if (isSameDayAsFilter(checkInDate) && checkInTime >= filterStartTime && checkInTime < filterEndTime) {
            buckets.today.push(booking);
            counts.today += 1;
          }
        }
      }

      // CHECK-OUTS TAB: check-out date matches filter date
      // For "today" and "tomorrow": check-out date must be same day as filter start
      // For "next24hours": check-out date must be within the 24-hour window
      if (checkOutDate) {
        const checkOutTime = checkOutDate.getTime();
        if (dateFilter === 'next24hours') {
          if (checkOutTime >= filterStartTime && checkOutTime < filterEndTime) {
            buckets.completed.push(booking);
            counts.completed += 1;
          }
        } else {
          // For "today" and "tomorrow", check-out must be same day as filter start
          if (isSameDayAsFilter(checkOutDate) && checkOutTime >= filterStartTime && checkOutTime < filterEndTime) {
            buckets.completed.push(booking);
            counts.completed += 1;
          }
        }
      }

      // IN-HOUSE TAB: guests staying during the filter period
      // For "today" and "tomorrow": check-in < filter start AND check-out > filter start
      // For "next24hours": check-in < filter start AND check-out > filter start (within 24h window)
      if (checkInDate && checkOutDate) {
        const checkInTime = checkInDate.getTime();
        const checkOutTime = checkOutDate.getTime();

        if (dateFilter === 'next24hours') {
          // For next24hours: guest is in-house if they checked in before filter start and check out after filter start
          if (checkInTime < filterStartTime && checkOutTime > filterStartTime) {
            buckets.upcoming.push(booking);
            counts.upcoming += 1;
          }
        } else {
          // For "today" and "tomorrow": guest is in-house if they checked in before filter start and check out after filter start
          if (checkInTime < filterStartTime && checkOutTime > filterStartTime) {
            buckets.upcoming.push(booking);
            counts.upcoming += 1;
          }
        }
      }

      // CANCELLED TAB: status = cancelled AND cancelledAt matches filter date
      if ((booking.status === 'cancelled' || booking.status === 'no-show') && cancelledAt) {
        const cancelledTime = cancelledAt.getTime();
        if (dateFilter === 'next24hours') {
          if (cancelledTime >= filterStartTime && cancelledTime < filterEndTime) {
            buckets.cancelled.push(booking);
            counts.cancelled += 1;
          }
        } else {
          if (isSameDayAsFilter(cancelledAt) && cancelledTime >= filterStartTime && cancelledTime < filterEndTime) {
            buckets.cancelled.push(booking);
            counts.cancelled += 1;
          }
        }
      }

      // ALL TAB: Include if ANY of the following are true (filter-relevant bookings):
      // 1. Arriving during filter period
      // 2. Currently in-house during filter period
      // 3. Checking out during filter period
      // 4. Cancelled during filter period

      // 1. Arriving during filter period
      let isArrivingInFilter = false;
      if (checkInDate) {
        const checkInTime = checkInDate.getTime();
        if (dateFilter === 'next24hours') {
          isArrivingInFilter = checkInTime >= filterStartTime && checkInTime < filterEndTime;
        } else {
          isArrivingInFilter = isSameDayAsFilter(checkInDate) && checkInTime >= filterStartTime && checkInTime < filterEndTime;
        }
      }

      // 2. Currently in-house during filter period
      const isCurrentlyInHouse = checkInDate && checkOutDate
        && checkInDate.getTime() < filterStartTime
        && checkOutDate.getTime() > filterStartTime;

      // 3. Checking out during filter period
      let isCheckingOutInFilter = false;
      if (checkOutDate) {
        const checkOutTime = checkOutDate.getTime();
        if (dateFilter === 'next24hours') {
          isCheckingOutInFilter = checkOutTime >= filterStartTime && checkOutTime < filterEndTime;
        } else {
          isCheckingOutInFilter = isSameDayAsFilter(checkOutDate) && checkOutTime >= filterStartTime && checkOutTime < filterEndTime;
        }
      }

      // 4. Cancelled during filter period
      let isCancelledInFilter = false;
      if ((booking.status === 'cancelled' || booking.status === 'no-show') && cancelledAt) {
        const cancelledTime = cancelledAt.getTime();
        if (dateFilter === 'next24hours') {
          isCancelledInFilter = cancelledTime >= filterStartTime && cancelledTime < filterEndTime;
        } else {
          isCancelledInFilter = isSameDayAsFilter(cancelledAt) && cancelledTime >= filterStartTime && cancelledTime < filterEndTime;
        }
      }

      // Only include if it matches one of the filter-relevant criteria
      if (isArrivingInFilter || isCurrentlyInHouse || isCheckingOutInFilter || isCancelledInFilter) {
        buckets.all.push(booking);
        counts.all += 1;
      }
    }

    // Remove duplicates within each bucket and sort
    for (const key of Object.keys(buckets) as SchedulerFilter[]) {
      const seenIds = new Set<string>();
      buckets[key] = buckets[key]
        .filter((booking) => {
          if (seenIds.has(booking.id)) {
            return false;
          }
          seenIds.add(booking.id);
          return true;
        })
        .sort((a, b) => {
          // Prioritize most recently created bookings (createdAt descending)
          // If createdAt is not available, fall back to start time
          const aCreatedAt = a.createdAt?.getTime() ?? a.start.getTime();
          const bCreatedAt = b.createdAt?.getTime() ?? b.start.getTime();

          // Most recent first (descending order)
          return bCreatedAt - aCreatedAt;
        });
    }

    return { buckets, counts };
  }, [isHospitality, schedulerBookings, dateFilter, getDateRange]);

  const serviceFilterCounts = useMemo<Record<SchedulerFilter, number>>(() => {
    const counts: Record<SchedulerFilter, number> = {
      all: 0,
      today: 0,
      upcoming: 0,
      completed: 0,
      cancelled: 0,
    };

    for (const booking of schedulerBookings) {
      if (booking.status === 'upcoming' || booking.status === 'checked_in') {
        counts.upcoming += 1;
        counts.today += 1;
        counts.all += 1;
      } else if (booking.status === 'completed') {
        counts.completed += 1;
        counts.today += 1;
        counts.all += 1;
      } else if (booking.status === 'cancelled' || booking.status === 'no-show') {
        counts.cancelled += 1;
        counts.all += 1;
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
    if (!isHospitality) {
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
    }

    // For hospitality, use date filter
    const { start: filterStart } = getDateRange(dateFilter);
    if (dateFilter === 'today') {
      return filterStart.toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      });
    }
    if (dateFilter === 'tomorrow') {
      return filterStart.toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      });
    }
    // next24hours: show "Next 24 Hours"
    return 'Next 24 Hours';
  }, [schedulerBookings, isHospitality, dateFilter, getDateRange]);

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

    return schedulerBookings.filter((booking) => {
      // Filter by selected customer if one is selected
      if (selectedCustomerForFilter) {
        const customerName = booking.customerName?.trim().toLowerCase() || '';
        const filterName = selectedCustomerForFilter.name.trim().toLowerCase();

        const customerMatches
          = customerName === filterName
          || customerName.includes(filterName)
          || filterName.includes(customerName)
          || (selectedCustomerForFilter.email && booking.customerEmail?.toLowerCase() === selectedCustomerForFilter.email.toLowerCase())
          || (selectedCustomerForFilter.phone && booking.customerPhone?.replace(/\D/g, '') === selectedCustomerForFilter.phone.replace(/\D/g, ''));

        // Debug logging
        if (process.env.NODE_ENV === 'development') {
          console.log('[Drawer Filter] Checking booking:', {
            bookingId: booking.bookingId,
            bookingCustomerName: booking.customerName,
            filterCustomerName: selectedCustomerForFilter.name,
            customerNameLower: customerName,
            filterNameLower: filterName,
            customerMatches,
            bookingEmail: booking.customerEmail,
            filterEmail: selectedCustomerForFilter.email,
            bookingPhone: booking.customerPhone,
            filterPhone: selectedCustomerForFilter.phone,
          });
        }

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
      // Search by booking code: supports full code (POP-000123), partial number (000123), or just number (123)
      const referenceMatch = booking.bookingReference
        ? booking.bookingReference.toLowerCase().includes(normalizedSearch)
        || booking.bookingReference.replace(/\D/g, '').includes(normalizedSearch.replace(/\D/g, ''))
        : false;

      const textFields = [
        booking.customerName,
        booking.serviceName,
        booking.staffName ?? '',
        booking.roomLabel ?? '',
        booking.customerEmail ?? '',
        // Include booker's name in search so bookings can be found by either booker or primary guest
        booking.bookedBy?.name ?? '',
        booking.bookedBy?.email ?? '',
      ];
      const textMatch = textFields.some(field => field.toLowerCase().includes(normalizedSearch));

      const phoneDigits = booking.customerPhone ? booking.customerPhone.replace(/\D/g, '') : '';
      const phoneMatch = numericSearch ? phoneDigits.includes(numericSearch) : false;

      // Also search booker's phone if available
      const bookerPhoneDigits = booking.bookedBy?.phone ? booking.bookedBy.phone.replace(/\D/g, '') : '';
      const bookerPhoneMatch = numericSearch ? bookerPhoneDigits.includes(numericSearch) : false;

      return bookingIdMatch || referenceMatch || textMatch || phoneMatch || bookerPhoneMatch;
    });
  }, [drawerSearch, drawerStatusFilter, schedulerBookings, drawerMode, selectedBookingId, selectedCustomerForFilter]);

  // Debug: Log filtered bookings count
  useEffect(() => {
    if (process.env.NODE_ENV === 'development' && selectedCustomerForFilter) {
      console.log('[Drawer Filter] Filtered bookings summary:', {
        totalSchedulerBookings: schedulerBookings.length,
        filteredBookingsCount: drawerFilteredBookings.length,
        selectedCustomerFilter: selectedCustomerForFilter.name,
        drawerSearch,
        drawerStatusFilter,
        filteredBookings: drawerFilteredBookings.map(b => ({
          id: b.bookingId,
          customerName: b.customerName,
          status: b.status,
        })),
      });
    }
  }, [drawerFilteredBookings, selectedCustomerForFilter, drawerSearch, drawerStatusFilter, schedulerBookings.length]);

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
      suppressCustomerSearchRef.current = false;
      return;
    }

    // Don't search for customers if we're suppressing (e.g., after booking creation)
    if (suppressCustomerSearchRef.current) {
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

  // Clear customer search results when dashboard data updates (e.g., after booking creation)
  // This ensures bookings show instead of stale customer search results
  useEffect(() => {
    if (dashboardData && drawerSearch.trim().length >= 2 && !selectedCustomerForFilter) {
      const searchQuery = drawerSearch.trim().toLowerCase();

      // If we have customer search results, try to find a matching customer
      if (customerSearchResults.length > 0) {
        const matchingCustomer = customerSearchResults.find(
          (c) => {
            const customerName = c.name.trim().toLowerCase();
            return customerName === searchQuery || customerName.includes(searchQuery) || searchQuery.includes(customerName);
          },
        );

        if (matchingCustomer) {
          // Set the customer as filter to show bookings instead of customer results
          setSelectedCustomerForFilter(matchingCustomer);
          // Suppress customer search to prevent it from re-running
          suppressCustomerSearchRef.current = true;
          setCustomerSearchResults([]);
          // Re-enable after a delay
          setTimeout(() => {
            suppressCustomerSearchRef.current = false;
          }, 2000);
          return;
        }
      }

      // If no customer in search results but we have a search query,
      // try to find a booking with matching customer name and use that
      // This handles the case where a booking was just created
      if (searchQuery.length >= 2 && schedulerBookings.length > 0) {
        // Debug logging
        if (process.env.NODE_ENV === 'development') {
          console.log('[Auto Filter] Looking for booking match:', {
            searchQuery,
            totalBookings: schedulerBookings.length,
            bookingCustomerNames: schedulerBookings.map(b => b.customerName),
          });
        }

        // Find a booking that matches the search query
        const matchingBooking = schedulerBookings.find((booking) => {
          const bookingCustomerName = booking.customerName?.trim().toLowerCase() || '';
          return bookingCustomerName.includes(searchQuery) || searchQuery.includes(bookingCustomerName);
        });

        if (matchingBooking && matchingBooking.customerName) {
          // Debug logging
          if (process.env.NODE_ENV === 'development') {
            console.log('[Auto Filter] Found matching booking, setting filter:', {
              bookingId: matchingBooking.bookingId,
              customerName: matchingBooking.customerName,
              searchQuery,
            });
          }

          // Use the actual customer name from the booking
          const syntheticCustomer: SearchCustomersResult = {
            id: 0,
            name: matchingBooking.customerName.trim(),
            email: matchingBooking.customerEmail || null,
            phone: matchingBooking.customerPhone || null,
            dob: null,
            meta: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          };
          setSelectedCustomerForFilter(syntheticCustomer);
          suppressCustomerSearchRef.current = true;
          setCustomerSearchResults([]);
          setTimeout(() => {
            suppressCustomerSearchRef.current = false;
          }, 2000);
        } else {
          // Debug logging
          if (process.env.NODE_ENV === 'development') {
            console.log('[Auto Filter] No matching booking found, using search query as filter:', {
              searchQuery,
              availableBookings: schedulerBookings.map(b => ({
                id: b.bookingId,
                customerName: b.customerName,
              })),
            });
          }

          // Fallback: create synthetic customer from search query
          const syntheticCustomer: SearchCustomersResult = {
            id: 0,
            name: drawerSearch.trim(),
            email: null,
            phone: null,
            dob: null,
            meta: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          };
          setSelectedCustomerForFilter(syntheticCustomer);
          suppressCustomerSearchRef.current = true;
          setCustomerSearchResults([]);
          setTimeout(() => {
            suppressCustomerSearchRef.current = false;
          }, 2000);
        }
      }
    }
  }, [dashboardData, customerSearchResults.length, drawerSearch, selectedCustomerForFilter, schedulerBookings]);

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
        const subheading
          = isHospitality && checkInDate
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
    // Check if we're in the browser before accessing document
    if (typeof document === 'undefined') {
      return;
    }
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      if (typeof document !== 'undefined') {
        document.body.style.overflow = previousOverflow;
      }
    };
  }, [isDrawerOpen]);

  // Infinite scroll for drawer
  useEffect(() => {
    if (!isDrawerOpen || !hasMoreDrawerBookings) {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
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
    const _cancellationCopy = booking.status === 'cancelled' || booking.status === 'no-show'
      ? booking.cancellationReason ?? (booking.status === 'no-show' ? 'Marked as no-show' : 'Cancelled')
      : null;
    const _cancellationTone = booking.status === 'cancelled' || booking.status === 'no-show'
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
          <div className="flex-1 space-y-1">
            <span className="inline-flex items-center rounded-md bg-indigo-50 px-2 py-0.5 text-[11px] font-medium uppercase tracking-wide text-indigo-600 dark:bg-indigo-500/10 dark:text-indigo-200">
              {booking.timeLabel}
            </span>
            <div className="flex items-center gap-2">
              <p className="font-medium text-gray-900 dark:text-gray-100">
                {booking.customerName}
              </p>
              {onOpenEditBooking && (booking.status === 'upcoming' || booking.status === 'checked_in' || booking.status === 'cancelled' || booking.status === 'no-show') && (
                <button
                  type="button"
                  onClick={() => onOpenEditBooking(booking)}
                  className="text-gray-400 hover:text-indigo-600"
                  title="Edit booking"
                >
                  <svg className="size-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                  </svg>
                </button>
              )}
            </div>
            {booking.bookingReference && (
              <p className="select-all text-xs text-gray-500 dark:text-gray-400">
                {booking.bookingReference}
              </p>
            )}
          </div>
          <span
            className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold ${badge.className}`}
          >
            {badge.label}
          </span>
        </div>

        <div className="mt-3 space-y-1 text-xs text-gray-600 dark:text-gray-300">
          {isHospitality
            ? (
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
              )
            : (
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

        <PaymentSummaryDisplay
          bookingId={booking.bookingId}
          paidAmount={booking.paidAmount}
          totalAmount={booking.totalAmount}
          balanceDue={booking.balanceDue}
          status={booking.status}
          formatCurrency={formatCurrency}
          initialRefundTotals={booking.refundTotals}
        />

        {(booking.status === 'cancelled' || booking.status === 'no-show') && booking.cancellationReason
          ? (
              <p className="mt-2 text-xs text-muted-foreground">
                Reason •
                {' '}
                {(() => {
                  // Capitalize first letter of each word for readability
                  const reason = booking.cancellationReason || '';
                  if (!reason.trim()) {
                    return '';
                  }
                  return reason.split(' ').map((word) => {
                    if (!word) {
                      return '';
                    }
                    return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
                  }).join(' ');
                })()}
              </p>
            )
          : null}
        <div className="mt-4 flex flex-wrap gap-2">
          {isHospitality && booking.bookingType === 'room'
            ? (
                <>
                  {booking.status === 'upcoming'
                    ? (
                        <button
                          type="button"
                          onClick={() => onOpenCheckIn?.(booking)}
                          className="flex items-center gap-2 rounded-md bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white shadow hover:bg-sky-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500"
                        >
                          Check In
                        </button>
                      )
                    : null}
                  {booking.status === 'checked_in'
                    ? (
                        <>
                          <button
                            type="button"
                            onClick={() => onOpenCheckOut?.(booking)}
                            className="flex items-center gap-2 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white shadow hover:bg-emerald-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
                          >
                            Check Out
                          </button>
                          {onOpenEditBooking && (
                            <button
                              type="button"
                              onClick={() => onOpenEditBooking(booking)}
                              className="flex items-center gap-2 rounded-md border border-input bg-background px-3 py-1.5 text-xs font-semibold text-foreground shadow hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              Edit Booking
                            </button>
                          )}
                          {onOpenUndoCheckIn && (
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <button
                                  type="button"
                                  className="flex items-center justify-center rounded-md border border-input bg-background px-2 py-1.5 text-xs font-semibold text-foreground shadow hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                  aria-label="More options"
                                >
                                  <svg
                                    className="size-4"
                                    fill="none"
                                    stroke="currentColor"
                                    viewBox="0 0 24 24"
                                  >
                                    <path
                                      strokeLinecap="round"
                                      strokeLinejoin="round"
                                      strokeWidth={2}
                                      d="M12 5v.01M12 12v.01M12 19v.01M12 6a1 1 0 110-2 1 1 0 010 2zm0 7a1 1 0 110-2 1 1 0 010 2zm0 7a1 1 0 110-2 1 1 0 010 2z"
                                    />
                                  </svg>
                                </button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                <DropdownMenuItem
                                  onClick={() => onOpenUndoCheckIn(booking)}
                                  className="text-red-600 focus:bg-red-50 focus:text-red-600 dark:focus:bg-red-900/20"
                                >
                                  Undo Check-In
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          )}
                        </>
                      )
                    : null}
                </>
              )
            : null}
          {/* Edit Booking button - visible for upcoming, checked_in, and cancelled bookings */}
          {onOpenEditBooking && (booking.status === 'upcoming' || booking.status === 'checked_in' || booking.status === 'cancelled' || booking.status === 'no-show') && (
            <button
              type="button"
              onClick={() => onOpenEditBooking(booking)}
              className="flex items-center gap-2 rounded-md border border-input bg-background px-3 py-1.5 text-xs font-semibold text-foreground shadow hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              Edit Booking
            </button>
          )}
          {/* Refund Payment button - visible for cancelled bookings with netPaid > 0 */}
          {/* Uses batch-fetched refundTotals for immediate display */}
          {(booking.status === 'cancelled' || booking.status === 'no-show') && booking.paidAmount > 0 && onIssueRefund && (
            <RefundPaymentButton
              bookingId={booking.bookingId}
              paidAmount={booking.paidAmount}
              refundTotals={booking.refundTotals}
              onIssueRefund={() => onIssueRefund(booking)}
            />
          )}
        </div>
      </div>
    );
  }, [isHospitality, onOpenCheckIn, onOpenCheckOut, onOpenUndoCheckIn, onOpenEditBooking, onIssueRefund, formatCurrency]);

  const emptyState = useMemo(() => {
    if (isHospitality) {
      const hospitalityCopy: Record<SchedulerFilter, { title: string; description: string }> = {
        all: {
          title: 'No activity today',
          description: 'No check-ins, in-house guests, check-outs, or cancellations for today.',
        },
        today: {
          title: 'No check-ins today',
          description: 'Add a manual reservation to fill arrivals.',
        },
        upcoming: {
          title: 'No guests in-house',
          description: 'Add a reservation to occupy rooms.',
        },
        completed: {
          title: 'No departures today',
          description: 'No guests scheduled to check out today.',
        },
        cancelled: {
          title: 'No cancellations logged',
          description: 'All clear for reservations.',
        },
      };
      const copy = hospitalityCopy[schedulerFilter];
      const showReservationAction = schedulerFilter === 'all' || schedulerFilter === 'today' || schedulerFilter === 'upcoming';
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
            { key: 'all', label: 'All' },
            { key: 'today', label: 'Check-ins' },
            { key: 'upcoming', label: 'In-house' },
            { key: 'completed', label: 'Check-outs' },
            { key: 'cancelled', label: 'Cancelled' },
          ]
        : [
            { key: 'all', label: 'All' },
            { key: 'today', label: 'Today' },
            { key: 'upcoming', label: 'Upcoming' },
            { key: 'completed', label: 'Completed' },
            { key: 'cancelled', label: 'Cancelled' },
          ],
    [isHospitality],
  );

  const PAYMENTS_PREVIEW_LIMIT = 20;
  const recentPayments = useMemo(() => {
    if (latestPayments.length > 0) {
      // Sort by paymentDate (most recent first) and take top 20
      // Handle cases where paymentDate might be missing
      const sorted = [...latestPayments]
        .filter(p => p) // Filter out any null/undefined entries
        .sort((a, b) => {
          try {
            const dateA = a.paymentDate
              ? (a.paymentDate instanceof Date ? a.paymentDate : new Date(a.paymentDate))
              : new Date(0);
            const dateB = b.paymentDate
              ? (b.paymentDate instanceof Date ? b.paymentDate : new Date(b.paymentDate))
              : new Date(0);

            // If dates are invalid, put them at the end
            if (Number.isNaN(dateA.getTime())) {
              return 1;
            }
            if (Number.isNaN(dateB.getTime())) {
              return -1;
            }

            return dateB.getTime() - dateA.getTime();
          } catch {
            return 0;
          }
        });
      return sorted.slice(0, PAYMENTS_PREVIEW_LIMIT);
    }
    return [];
  }, [latestPayments]);

  const _groupedPayments = useMemo(() => {
    return groupPaymentsByDay(recentPayments);
  }, [recentPayments]);

  const hasSchedulerContent = filteredBookings.length > 0;

  return (
    <>

      <aside className="space-y-6">

        {/* ---------------------------------------------- */}
        {/* TODAY'S CHECK-INS & CHECK-OUTS (CLEAN VERSION) */}
        {/* ---------------------------------------------- */}
        <section className="rounded-xl border border-gray-200 bg-white/90 p-5 shadow-sm backdrop-blur-sm dark:border-zinc-800 dark:bg-zinc-900/80">

          {/* Header with Summary Info */}
          <header className="mb-4 flex items-start justify-between gap-3">
            <div className="flex-1">
              <h3 className="text-[15px] font-semibold text-gray-900 dark:text-gray-50">
                {isHospitality ? 'Today\'s Check-ins & Check-outs' : 'Today\'s Appointments'}
              </h3>
              {isHospitality && filterCounts && (
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                  {appointmentsDateLabel}
                  {' • '}
                  <span className="font-medium text-indigo-600 dark:text-indigo-400">{filterCounts.today || 0}</span>
                  {' check-ins • '}
                  <span className="font-medium text-purple-600 dark:text-purple-400">{filterCounts.completed || 0}</span>
                  {' check-outs • '}
                  <span className="font-medium text-blue-600 dark:text-blue-400">{filterCounts.upcoming || 0}</span>
                  {' in-house'}
                </p>
              )}
            </div>

            <Button variant="outline" size="sm" onClick={() => handleOpenDrawer()}>
              View all
            </Button>
          </header>

          {/* Sticky Filter Bar */}
          <div className="sticky top-0 z-10 mb-4 space-y-3 bg-white/95 py-2 backdrop-blur-sm dark:bg-zinc-900/95">
            {/* Date Filter Group */}
            {isHospitality && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[11px] font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">Date:</span>
                {[
                  { key: 'today' as const, label: 'Today', icon: '📅' },
                  { key: 'tomorrow' as const, label: 'Tomorrow', icon: '📆' },
                  { key: 'next24hours' as const, label: 'Next 24 Hours', icon: '⏰' },
                ].map((option) => {
                  const isActive = dateFilter === option.key;
                  return (
                    <button
                      key={option.key}
                      onClick={() => setDateFilter(option.key)}
                      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] font-medium transition ${
                        isActive
                          ? 'border-indigo-500 bg-indigo-500/10 text-indigo-600 dark:border-indigo-400 dark:bg-indigo-500/20 dark:text-indigo-200'
                          : 'border-gray-200 text-gray-600 hover:border-indigo-300 hover:text-indigo-500 dark:border-zinc-700 dark:text-gray-300 dark:hover:border-indigo-400 dark:hover:text-indigo-200'
                      }`}
                    >
                      <span>{option.icon}</span>
                      <span>{option.label}</span>
                    </button>
                  );
                })}
              </div>
            )}

            {/* Category Filter Group */}
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">Filter:</span>
              {filterOptions.map((option) => {
                const isActive = schedulerFilter === option.key;
                const count = filterCounts[option.key];
                const icons: Record<string, string> = {
                  all: '📋',
                  today: '🚪',
                  upcoming: '🏨',
                  completed: '🚶',
                  cancelled: '❌',
                };
                const icon = icons[option.key] || '📋';

                return (
                  <button
                    key={option.key}
                    onClick={() => setSchedulerFilter(option.key)}
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] font-medium transition ${
                      isActive
                        ? 'border-indigo-500 bg-indigo-500/10 text-indigo-600 dark:border-indigo-400 dark:bg-indigo-500/20 dark:text-indigo-200'
                        : 'border-gray-200 text-gray-600 hover:border-indigo-300 hover:text-indigo-500 dark:border-zinc-700 dark:text-gray-300 dark:hover:border-indigo-400 dark:hover:text-indigo-200'
                    }`}
                  >
                    <span>{icon}</span>
                    <span>{option.label}</span>
                    <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${
                      isActive
                        ? 'bg-indigo-500/20 text-indigo-600 dark:bg-indigo-500/30 dark:text-indigo-200'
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

          {/* Content */}
          {loading && !schedulerBookings.length ? (
            <LoadingState rows={3} />
          ) : hasSchedulerContent ? (
            <>
              {/* Hospitality Card Layout */}
              {isHospitality ? (
                <>
                  <div className="max-h-[320px] overflow-y-auto overflow-x-hidden">
                    <div className="space-y-2">
                      {previewBookings.map((booking, index) => {
                        const badge = getStatusBadge(booking.status);
                        const roomLabel = booking.roomLabel ?? booking.serviceName ?? 'Reservation';

                        // Guest name formatting
                        const rawName = booking.customerName ?? '';
                        const fullGuestName = rawName.trim();
                        const namecaseGuestName = fullGuestName
                          .split(/\s+/)
                          .map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
                          .join(' ');

                        // Room name formatting
                        const fullRoomName = roomLabel.trim();
                        const namecaseRoomName = fullRoomName
                          .split(/\s+/)
                          .map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
                          .join(' ');

                        // Stay duration calculation
                        const checkInDate = booking.checkInDate ?? booking.start;
                        const checkOutDate = booking.checkOutDate ?? null;

                        let stayLength: string | null = null;
                        if (checkInDate && checkOutDate) {
                          const startDay = new Date(checkInDate);
                          startDay.setHours(0, 0, 0, 0);
                          const endDay = new Date(checkOutDate);
                          endDay.setHours(0, 0, 0, 0);
                          const nights = Math.max(
                            1,
                            Math.round((endDay.getTime() - startDay.getTime()) / (1000 * 60 * 60 * 24)) || 1,
                          );
                          stayLength = `${nights} night${nights > 1 ? 's' : ''}`;
                        } else if (checkInDate) {
                          stayLength = 'Ongoing';
                        }

                        return (
                          <div
                            key={booking.id}
                            className={`group cursor-pointer rounded-lg border border-gray-200 p-3 shadow-sm transition-all hover:border-indigo-300 hover:shadow-md dark:border-zinc-700 dark:hover:border-indigo-500 ${
                              index % 2 === 0
                                ? 'bg-white/95 dark:bg-zinc-900/80'
                                : 'bg-gray-50/50 dark:bg-zinc-900/40'
                            }`}
                            onClick={() => handleOpenDrawer(booking.bookingId)}
                          >
                            <div className="flex items-start justify-between gap-3">
                              {/* Left: Guest Info */}
                              <div className="min-w-0 flex-1">
                                {/* Line 1: Guest Name + Booking ID */}
                                <div className="flex items-center gap-2">
                                  <span className="text-xs">👤</span>
                                  <p className="truncate text-sm font-semibold text-gray-900 dark:text-gray-100">
                                    {namecaseGuestName}
                                  </p>
                                  {booking.bookingReference && (
                                    <span className="whitespace-nowrap text-[10px] text-gray-500 dark:text-gray-400">
                                      #
                                      {booking.bookingReference}
                                    </span>
                                  )}
                                </div>

                                {/* Line 2: Room/Service • Stay length */}
                                <div className="mt-1 flex items-center gap-2 text-xs text-gray-600 dark:text-gray-400">
                                  <span className="truncate" title={fullRoomName}>
                                    🏨
                                    {' '}
                                    {namecaseRoomName}
                                  </span>
                                  {stayLength && (
                                    <>
                                      <span>•</span>
                                      <span>{stayLength}</span>
                                    </>
                                  )}
                                </div>
                              </div>

                              {/* Right: Status Badge */}
                              <div className="shrink-0">
                                <span
                                  className={`inline-flex items-center rounded-full px-2.5 py-1 text-[10px] font-semibold ${badge.className}`}
                                >
                                  {badge.label}
                                </span>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {hiddenCount > 0 && (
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
                  )}
                </>
              ) : (
              /* Non-hospitality layout */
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

              {hiddenCount > 0 && (
                <div className="mt-3 text-center text-xs text-indigo-600 dark:text-indigo-300">
                  <span className="font-semibold">{hiddenCount}</span>
                  {' '}
                  more
                  {' '}
                  {isHospitality ? 'reservation' : 'booking'}
                  {hiddenCount > 1 ? 's' : ''}
                  .
                  <span className="ml-1 cursor-pointer underline" onClick={() => handleOpenDrawer()}>
                    View all
                  </span>
                </div>
              )}
            </>
          ) : (
            <div className="rounded-lg border border-dashed border-gray-300 bg-white/60 p-6 text-center text-sm text-gray-600 dark:border-zinc-700 dark:bg-zinc-900/40 dark:text-gray-300">
              <p className="text-base font-semibold text-gray-900 dark:text-gray-100">{emptyState.title}</p>
              <p className="mt-2 text-sm text-gray-600 dark:text-gray-300">{emptyState.description}</p>
            </div>
          )}

          {/* View All Footer - Always at bottom */}
          <div className="mt-4 flex justify-end border-t border-gray-200 p-3 dark:border-zinc-800">
            <button
              type="button"
              onClick={() => handleOpenDrawer()}
              className="text-xs text-indigo-600 hover:underline dark:text-indigo-400"
            >
              View All →
            </button>
          </div>
        </section>

        {/* Forecast & Occupancy Outlook */}
        {isHospitality && (
          <section className="rounded-xl border border-gray-200 bg-white/80 p-5 shadow-sm backdrop-blur-lg dark:border-zinc-800 dark:bg-zinc-900/60">
            <h3 className="mb-1 text-base font-semibold text-gray-900 dark:text-gray-100">
              Forecast & Occupancy Outlook
            </h3>
            <p className="mb-4 text-sm text-gray-500 dark:text-gray-400">
              Forward-looking occupancy, arrivals, and departures for the next 7 days
            </p>
            {forecastLoading ? (
              <LoadingState rows={4} />
            ) : forecastData.length > 0 ? (
              <div className="max-h-[300px] overflow-y-auto overflow-x-hidden">
                <div className="space-y-3">
                  {forecastData.map((day) => {
                    // Color coding based on occupancy
                    let occupancyColor = 'text-gray-600 dark:text-gray-400';
                    let occupancyBg = 'bg-gray-100 dark:bg-zinc-800';
                    if (day.occupancyPercent >= 80) {
                      occupancyColor = 'text-emerald-700 dark:text-emerald-400';
                      occupancyBg = 'bg-emerald-50 dark:bg-emerald-950/30';
                    } else if (day.occupancyPercent >= 50) {
                      occupancyColor = 'text-amber-700 dark:text-amber-400';
                      occupancyBg = 'bg-amber-50 dark:bg-amber-950/30';
                    } else if (day.occupancyPercent < 30) {
                      occupancyColor = 'text-rose-700 dark:text-rose-400';
                      occupancyBg = 'bg-rose-50 dark:bg-rose-950/30';
                    }

                    return (
                      <div
                        key={day.date}
                        className="rounded-lg border border-gray-200 bg-white/95 p-3 shadow-sm transition-all hover:border-gray-300 hover:shadow-md dark:border-zinc-700 dark:bg-zinc-900/80 dark:hover:border-zinc-600"
                      >
                        {/* Date and Occupancy */}
                        <div className="mb-2 flex items-center justify-between">
                          <h4 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                            {day.label}
                          </h4>
                          <div className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 ${occupancyBg}`}>
                            <span className={`text-xs font-semibold ${occupancyColor}`}>
                              {day.occupancyPercent}
                              %
                            </span>
                            <span className="text-[10px] text-gray-500 dark:text-gray-400">
                              Occupied
                            </span>
                          </div>
                        </div>

                        {/* Arrivals, Departures, In-house */}
                        <div className="flex flex-wrap items-center gap-3 text-xs text-gray-600 dark:text-gray-400">
                          <div className="flex items-center gap-1.5">
                            <span className="font-medium text-gray-900 dark:text-gray-100">Arrivals:</span>
                            <span className="font-semibold text-indigo-600 dark:text-indigo-400">
                              {day.arrivals}
                            </span>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <span className="font-medium text-gray-900 dark:text-gray-100">Departures:</span>
                            <span className="font-semibold text-purple-600 dark:text-purple-400">
                              {day.departures}
                            </span>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <span className="font-medium text-gray-900 dark:text-gray-100">In-house:</span>
                            <span className="font-semibold text-blue-600 dark:text-blue-400">
                              {day.inHouse}
                            </span>
                          </div>
                          {day.pendingPayments > 0 && (
                            <div className="ml-auto">
                              <span className="inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-900/30 dark:text-amber-300">
                                {day.pendingPayments}
                                {' '}
                                pending payment
                                {day.pendingPayments !== 1 ? 's' : ''}
                              </span>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : (
              <div className="py-8 text-center">
                <p className="text-sm text-gray-500 dark:text-gray-400">
                  No forecast data available.
                </p>
              </div>
            )}
          </section>
        )}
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
                      className="rounded text-sm font-medium text-indigo-600 hover:text-indigo-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 dark:text-indigo-400 dark:hover:text-indigo-300"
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

            <DrawerBody className="flex-1 overflow-y-auto p-6">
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
                                Filtering by:
                                {' '}
                                <strong>{selectedCustomerForFilter.name}</strong>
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
                          {DRAWER_STATUS_OPTIONS.map((option) => {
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
                {/* Don't show customer results if we're filtering by a specific customer */}
                {drawerMode === 'full' && drawerSearch.trim().length >= 2 && customerSearchResults.length > 0 && !selectedCustomerForFilter && (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between">
                      <p className="text-sm font-medium text-gray-700 dark:text-gray-200">
                        Customers (
                        {customerSearchResults.length}
                        )
                      </p>
                    </div>
                    <div className="space-y-2">
                      {customerSearchResults.map((customer) => {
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
                          No bookings found for
                          {' '}
                          {selectedCustomerForFilter.name}
                        </p>
                        <p className="mt-2 text-sm text-gray-600 dark:text-gray-300">
                          This customer doesn't have any bookings yet. Create a booking to get started.
                        </p>
                        {drawerMode === 'full' && (
                          <div className="mt-4 flex flex-wrap justify-center gap-2">
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => {
                                setSelectedCustomerForFilter(null);
                                setDrawerSearch('');
                              }}
                            >
                              Clear filter
                            </Button>
                            {onOpenManualBooking
                              ? (
                                  <Button
                                    size="sm"
                                    onClick={() => {
                                      closeDrawer();
                                      onOpenManualBooking(selectedCustomerForFilter);
                                    }}
                                  >
                                    {isHospitality ? 'Create reservation' : 'Create booking'}
                                  </Button>
                                )
                              : null}
                          </div>
                        )}
                      </div>
                    ) : (
                      // Only show generic empty state if there are no customer results (to avoid redundancy)
                      !(drawerMode === 'full' && drawerSearch.trim().length >= 2 && customerSearchResults.length > 0)
                        ? (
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
                                  {onOpenManualBooking
                                    ? (
                                        <Button
                                          size="sm"
                                          onClick={() => {
                                            closeDrawer();
                                            onOpenManualBooking();
                                          }}
                                        >
                                          {isHospitality ? 'Create reservation' : 'Create booking'}
                                        </Button>
                                      )
                                    : null}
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
                          )
                        : null
                    )
                  ) : (
                    <div className="space-y-6">
                      {drawerCollections.map((collection) => {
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
                                {collection.subheading
                                  ? (
                                      <p className="text-xs text-gray-500 dark:text-gray-400">
                                        {collection.subheading}
                                      </p>
                                    )
                                  : null}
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

                {drawerMode === 'full' && hasMoreDrawerBookings
                  ? (
                      <div ref={drawerLoadMoreRef} className="flex items-center justify-center py-4">
                        <div className="text-sm text-gray-500 dark:text-gray-400">
                          Loading more...
                        </div>
                      </div>
                    )
                  : null}
              </div>
            </DrawerBody>

            <DrawerFooter className="sticky bottom-0 flex flex-col gap-3 border-t border-gray-200 bg-white/90 px-6 py-5 backdrop-blur-md dark:border-zinc-800 dark:bg-zinc-900/90 sm:flex-row sm:items-center sm:justify-between">
              <DrawerClose asChild>
                <Button
                  variant="outline"
                  className="w-full sm:w-auto"
                  aria-label={`Close ${drawerTitle.toLowerCase()}`}
                >
                  Close
                </Button>
              </DrawerClose>
              {onOpenManualBooking
                ? (
                    <ManualBookingButton
                      onClick={() => {
                        closeDrawer();
                        onOpenManualBooking();
                      }}
                      className="w-full sm:w-auto"
                    >
                      {isHospitality ? '+ Manual Reservation' : undefined}
                    </ManualBookingButton>
                  )
                : null}
            </DrawerFooter>
          </div>
        </DrawerContent>
      </Drawer>
    </>
  );
}

// PaymentsDrawer component removed - "View All" now redirects to Reports tab

export default function BusinessDashboard2() {
  const [dashboardData, setDashboardData] = useState<DashboardDataPayload | null>(null);
  const [paymentStats, setPaymentStats] = useState<PaymentStatsPayload | null>(null);
  const [reportsData, setReportsDataState] = useState<ReportsDataPayload | null>(null);
  const [reportsLoading, setReportsLoading] = useState(true);
  const [latestPayments, setLatestPayments] = useState<LatestPayment[]>([]);
  const [paymentOptions, setPaymentOptions] = useState<Array<{ id: string; displayLabel: string; fullName: string }> | null>(null);
  const [utilizationData, setUtilizationData] = useState<UtilizationPoint[]>([]);
  const [utilizationLoading, setUtilizationLoading] = useState(true);
  const [forecastData, setForecastData] = useState<ForecastDay[]>([]);
  const [forecastLoading, setForecastLoading] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Payments filter state (for Recent Payments widget only)
  const [paymentsFilter, setPaymentsFilter] = useState<'today' | 'last7days' | 'last30days' | 'all'>('all');
  const [paymentCounts, setPaymentCounts] = useState({
    today: 0,
    last7days: 0,
    last30days: 0,
    all: 0,
  });

  // Load payment options for display labels
  useEffect(() => {
    const loadPaymentOptions = async () => {
      try {
        const { getPaymentOptionsSettings } = await import('@/app/actions/payment-options');
        const result = await getPaymentOptionsSettings();

        if (result.success && result.data?.config?.paymentMethods) {
          setPaymentOptions(result.data.config.paymentMethods.map((m: any) => ({
            id: m.id,
            displayLabel: m.displayLabel,
            fullName: m.fullName,
          })));
        }
      } catch (error) {
        console.error('[BusinessDashboard2] Error loading payment options:', error);
      }
    };

    loadPaymentOptions();
  }, []);

  // Helper function to process payment options into refund methods
  const processPaymentOptionsToRefundMethods = useCallback((
    paymentOptions: Array<{ id: string; enabled: boolean; fullName: string }>,
    hasStripePayments: boolean,
  ): Array<{ refundMethod: RefundMethod; label: string }> => {
    const mapPaymentMethodToRefundMethod = (paymentMethodId: string, hasStripe: boolean): RefundMethod | null => {
      if (paymentMethodId === 'stripe' && hasStripe) {
        return 'stripe_automatic';
      }
      const mapping: Record<string, RefundMethod> = {
        cash: 'cash',
        pos: 'pos',
        transfer: 'transfer',
        mobile_money: 'mobile_money',
      };
      return mapping[paymentMethodId] || null;
    };

    const methods: Array<{ refundMethod: RefundMethod; label: string }> = [];
    const enabled = paymentOptions.filter(m => m.enabled);

    for (const method of enabled) {
      const refundMethod = mapPaymentMethodToRefundMethod(method.id, hasStripePayments);
      if (refundMethod) {
        if (method.id === 'stripe' && hasStripePayments) {
          methods.push(
            { refundMethod: 'stripe_automatic', label: `${method.fullName} (Automatic)` },
            { refundMethod: 'stripe_manual', label: `${method.fullName} (Manual)` },
          );
        } else {
          methods.push({ refundMethod, label: method.fullName });
        }
      }
    }

    return methods;
  }, []);

  const PAYMENTS_PREVIEW_LIMIT = 20;
  const [activeSection, setActiveSection] = useState<'overview' | 'payments' | 'reports' | 'settings'>('overview');
  const [activeSettingsTab, setActiveSettingsTab] = useState<SettingsTab>('profile');
  const [activePaymentsTab, setActivePaymentsTab] = useState<'overview' | 'refunds'>('overview');
  const [reportsPeriod, setReportsPeriod] = useState<ReportsPeriod>('last30days');
  const [reportsFilter, setReportsFilter] = useState<ReportsFilter>('all');
  const [customDateRange, setCustomDateRange] = useState({ startDate: '', endDate: '' });
  const [reportsPage, setReportsPage] = useState(1);
  const [reportsPageSize, setReportsPageSize] = useState(25);
  const [reportsFilters, setReportsFilters] = useState<{
    paymentMethod?: string | null;
    serviceType?: string | null;
    status?: 'completed' | 'refunded' | null;
  }>({});
  const [availablePaymentMethods, setAvailablePaymentMethods] = useState<string[]>([]);
  const [availableServices, setAvailableServices] = useState<string[]>([]);
  const serviceSlotOptions = useMemo(() => createServiceSlotList(), []);
  const [manualBookingOpen, setManualBookingOpen] = useState(false);
  const [createdManualBookingId, setCreatedManualBookingId] = useState<number | null>(null);
  const [createdManualBookingCode, setCreatedManualBookingCode] = useState<string | null>(null);
  const [roomPricing, setRoomPricing] = useState<Record<string, RoomPricingMeta>>({});
  const [configuredRoomOptions, setConfiguredRoomOptions] = useState<string[]>([]);
  const [roomExtras, setRoomExtras] = useState<RoomExtraOption[]>([]);
  const organization = useMemo(() => (dashboardData as any)?.organization ?? null, [dashboardData]);
  const businessCategory = useMemo(() => {
    const raw
      = (dashboardData as any)?.organization?.businessCategory
      ?? (dashboardData as any)?.businessCategory
      ?? (dashboardData as any)?.profile?.businessCategory
      ?? null;
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    return null;
  }, [dashboardData]);
  const derivedBusinessType = useMemo(() => getBusinessTypeForOrg(organization), [organization]);

  const legacyHospitalityFallback = useMemo(() => {
    if (!businessCategory) {
      return false;
    }
    const normalized = businessCategory.toLowerCase();
    return normalized.includes('hospitality') || normalized.includes('accommodation');
  }, [businessCategory]);

  const isHospitality = useMemo(() => {
    if (derivedBusinessType === 'reservations') {
      return true;
    }
    if (derivedBusinessType === 'services') {
      return false;
    }
    // Fallback for legacy orgs without category id
    return legacyHospitalityFallback;
  }, [derivedBusinessType, legacyHospitalityFallback]);

  const bookingTimezone = organization?.timezone ?? 'UTC';
  const manualBookingBusinessType: ManualBookingType = isHospitality ? 'room' : 'service';
  const [manualBookingForm, setManualBookingForm] = useState<ManualBookingForm>(() => createInitialManualBookingForm(manualBookingBusinessType, bookingTimezone));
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
  const [editBookingState, setEditBookingState] = useState<{ open: boolean; booking: SchedulerBooking | null }>({
    open: false,
    booking: null,
  });

  // Cancellation and refund modal state
  const [cancellationModalOpen, setCancellationModalOpen] = useState(false);
  const [refundModalOpen, setRefundModalOpen] = useState(false);
  const [selectedBookingForAction, setSelectedBookingForAction] = useState<SchedulerBooking | null>(null);
  const [refundPayments, setRefundPayments] = useState<Array<{
    id: number;
    amount: number;
    currency: string;
    paymentMethod: string;
    stripePaymentIntentId?: string | null;
  }>>([]);
  const [selectedCancellationId, setSelectedCancellationId] = useState<number | null>(null);
  const [refundMethods, setRefundMethods] = useState<Array<{
    refundMethod: 'cash' | 'pos' | 'transfer' | 'mobile_money' | 'stripe_automatic' | 'stripe_manual';
    label: string;
  }>>([]);

  const [isProcessingCheckIn, setIsProcessingCheckIn] = useState(false);
  const [isProcessingCheckOut, setIsProcessingCheckOut] = useState(false);
  const [isProcessingEditBooking, setIsProcessingEditBooking] = useState(false);
  const [earlyCheckInModal, setEarlyCheckInModal] = useState<{
    open: boolean;
    booking: SchedulerBooking | null;
    scheduledCheckInDate: Date | null;
    checkInTime: string;
  }>({
    open: false,
    booking: null,
    scheduledCheckInDate: null,
    checkInTime: '14:00', // Default check-in time
  });

  // Track when we're transitioning from early check-in modal to drawer
  const [isTransitioningToDrawer, setIsTransitioningToDrawer] = React.useState(false);

  // Undo check-in modal state
  const [undoCheckInModal, setUndoCheckInModal] = useState<{
    open: boolean;
    booking: SchedulerBooking | null;
  }>({
    open: false,
    booking: null,
  });

  const [_isProcessingUndoCheckIn, setIsProcessingUndoCheckIn] = useState(false);

  // Use ref to access latest guestRequirements without causing callback recreation
  const guestRequirementsRef = useRef(guestRequirements);
  const dashboardLoadedRef = useRef(false);
  useEffect(() => {
    guestRequirementsRef.current = guestRequirements;
  }, [guestRequirements]);

  const openCheckInModal = useCallback(async (booking: SchedulerBooking) => {
    // Ensure guest requirements are loaded before opening drawer (load if needed, but don't block)
    if (!guestRequirementsRef.current) {
      try {
        const { loadGuestRequirements } = await import('@/app/actions/guest-requirements');
        const result = await loadGuestRequirements();
        if (result.success && result.data) {
          setGuestRequirements(result.data);
          guestRequirementsRef.current = result.data;
        }
      } catch (error) {
        console.error('[BusinessDashboard2] Error loading guest requirements for check-in:', error);
      }
    }

    // Check if this is an early check-in
    if (booking.bookingType === 'room') {
      try {
        // Get scheduled check-in date - use checkInDate if available, otherwise use booking start date
        const scheduledCheckInDateRaw = booking.checkInDate || booking.start;
        if (!scheduledCheckInDateRaw) {
          // No check-in date available, proceed with normal check-in
          setCheckInState({ open: true, booking });
          return;
        }

        const early = getEarlyCheckIn(new Date(scheduledCheckInDateRaw), Date.now(), bookingTimezone);
        if (early) {
          setEarlyCheckInModal({ open: true, booking, ...early });
          return;
        }
      } catch (error) {
        console.error('[BusinessDashboard2] Error checking early check-in:', error);
        // If error, proceed with normal check-in
      }
    }

    // Normal check-in flow (not early or not a room booking)
    setCheckInState({ open: true, booking });
  }, [bookingTimezone]);

  const closeCheckInModal = useCallback(() => {
    setCheckInState({ open: false, booking: null });
  }, []);

  const openUndoCheckInModal = useCallback((booking: SchedulerBooking) => {
    // Only allow undo if booking is checked in and not checked out
    if (booking.status === 'checked_in') {
      setUndoCheckInModal({ open: true, booking });
    }
  }, []);

  const closeUndoCheckInModal = useCallback(() => {
    setUndoCheckInModal({ open: false, booking: null });
  }, []);

  const handleUndoCheckIn = useCallback(async () => {
    if (!undoCheckInModal.booking) {
      return;
    }

    setIsProcessingUndoCheckIn(true);
    try {
      const result = await undoCheckInBooking(undoCheckInModal.booking.bookingId);
      if (result.success) {
        // Refresh dashboard data to reflect the status change
        const freshData = await getDashboardData();
        if (freshData.success && freshData.data) {
          setDashboardData(freshData.data);
        }
        closeUndoCheckInModal();
      } else {
        console.error('Failed to undo check-in:', result.error);
        // TODO: Show error toast/notification
        alert(`Failed to undo check-in: ${result.error}`); // Temporary error handling
      }
    } catch (error) {
      console.error('Error undoing check-in:', error);
      // TODO: Show error toast/notification
      alert('An error occurred while undoing check-in. Please try again.'); // Temporary error handling
    } finally {
      setIsProcessingUndoCheckIn(false);
    }
  }, [undoCheckInModal.booking, closeUndoCheckInModal, setDashboardData]);

  const openCheckOutModal = useCallback((booking: SchedulerBooking) => {
    setCheckOutState({ open: true, booking });
  }, []);

  const closeCheckOutModal = useCallback(() => {
    setCheckOutState({ open: false, booking: null });
  }, []);

  const openEditBookingModal = useCallback((booking: SchedulerBooking) => {
    // CRITICAL FIX: If both checkOutDate and endsAt are missing, this booking didn't go through mapBooking
    // Look up the raw booking from dashboardData and transform it using the same logic as mapBooking
    if (!booking.checkOutDate && !booking.endsAt && dashboardData) {
      const allBookings = [
        ...(dashboardData.upcomingAppointments ?? []),
        ...(dashboardData.completedAppointments ?? []),
        ...(dashboardData.cancellations ?? []).map((c: any) => c.appointment),
      ];
      const rawBooking = allBookings.find((b: any) => b.id === booking.bookingId);

      if (rawBooking) {
        // Determine fallback status based on which array the booking came from
        let _fallbackStatus: SchedulerBookingStatus = 'upcoming';
        if (dashboardData.completedAppointments?.some((b: any) => b.id === booking.bookingId)) {
          _fallbackStatus = 'completed';
        } else if (dashboardData.cancellations?.some((c: any) => c.appointment?.id === booking.bookingId)) {
          const cancellation = dashboardData.cancellations.find((c: any) => c.appointment?.id === booking.bookingId);
          _fallbackStatus = cancellation?.cancellationType === 'no_show' ? 'no-show' : 'cancelled';
        }

        // Transform using the exact same logic as mapBooking (replicating lines 1070-1076)
        const tryParseDate = (input: string | Date | null | undefined) => {
          if (!input) {
            return null;
          }
          const date = input instanceof Date ? input : new Date(input);
          return Number.isNaN(date.getTime()) ? null : date;
        };

        const manualDetails = (rawBooking as any)?.manualDetails as {
          checkOut?: string | Date;
        } | undefined;
        const meta = (rawBooking.meta ?? {}) as Record<string, any>;
        const metaReservedCheckOut = meta.reservedCheckOut;

        // Exact same priority order as mapBooking line 1074:
        // booking.checkOutDate ?? manualDetails?.checkOut ?? meta.reservedCheckOut ?? endsAt
        const scheduledCheckOut = rawBooking.checkOutDate
          ?? manualDetails?.checkOut
          ?? metaReservedCheckOut
          ?? (rawBooking as any)?.endsAt
          ?? null;

        const transformedCheckOutDate = tryParseDate(scheduledCheckOut);

        // Create a properly transformed SchedulerBooking with checkOutDate and endsAt set
        // Preserve all other fields from the incoming booking
        const transformedBooking: SchedulerBooking = {
          ...booking,
          checkOutDate: transformedCheckOutDate,
          endsAt: transformedCheckOutDate, // Set both for consistency (same as mapBooking line 1208)
        };

        // Continue with the transformed booking
        // Allow editing upcoming, checked_in, and cancelled bookings
        const normalizedStatus = transformedBooking.status.toLowerCase();
        if (normalizedStatus !== 'upcoming'
          && normalizedStatus !== 'pending'
          && normalizedStatus !== 'checked_in'
          && normalizedStatus !== 'checked-in'
          && normalizedStatus !== 'cancelled'
          && normalizedStatus !== 'no-show') {
          return;
        }
        setEditBookingState({ open: true, booking: transformedBooking });
        return;
      }
    }

    // If the booking already has checkOutDate and endsAt, use it directly (it's already transformed)
    if (booking.checkOutDate || booking.endsAt) {
      // Allow editing upcoming, checked_in, and cancelled bookings
      const normalizedStatus = booking.status.toLowerCase();
      if (normalizedStatus !== 'upcoming'
        && normalizedStatus !== 'pending'
        && normalizedStatus !== 'checked_in'
        && normalizedStatus !== 'checked-in'
        && normalizedStatus !== 'cancelled'
        && normalizedStatus !== 'no-show') {
        return;
      }
      // Ensure both checkOutDate and endsAt are set for consistency
      const bookingToUse = {
        ...booking,
        checkOutDate: booking.checkOutDate || booking.endsAt || null,
        endsAt: booking.endsAt || booking.checkOutDate || null,
      };
      setEditBookingState({ open: true, booking: bookingToUse });
      return;
    }

    // If checkOutDate/endsAt are missing, rehydrate from dashboardData using the same fallback logic as mapBooking
    let bookingToUse = booking;

    if (dashboardData) {
      const allBookings = [
        ...(dashboardData.upcomingAppointments ?? []),
        ...(dashboardData.completedAppointments ?? []),
        ...(dashboardData.cancellations ?? []).map((c: any) => c.appointment),
      ];
      const dashboardBooking = allBookings.find((b: any) => b.id === booking.bookingId);

      if (dashboardBooking) {
        const tryParseDate = (input: string | Date | null | undefined) => {
          if (!input) {
            return null;
          }
          const date = input instanceof Date ? input : new Date(input);
          return Number.isNaN(date.getTime()) ? null : date;
        };

        // Use the same fallback logic as mapBooking (line 1074)
        const manualDetails = (dashboardBooking as any)?.manualDetails as {
          checkOut?: string | Date;
        } | undefined;
        const meta = (dashboardBooking.meta ?? {}) as Record<string, any>;
        const metaReservedCheckOut = meta.reservedCheckOut;

        // Same priority order as mapBooking: booking.checkOutDate ?? manualDetails?.checkOut ?? meta.reservedCheckOut ?? endsAt
        const scheduledCheckOut = dashboardBooking.checkOutDate
          ?? manualDetails?.checkOut
          ?? metaReservedCheckOut
          ?? (dashboardBooking as any)?.endsAt
          ?? null;

        const freshCheckOutDate = tryParseDate(scheduledCheckOut);

        // Update the booking with the rehydrated checkOutDate
        bookingToUse = {
          ...booking,
          checkOutDate: freshCheckOutDate,
          endsAt: freshCheckOutDate, // Set both for consistency
        };
      }
    }

    // Final fallback: if checkOutDate is still null but endsAt is set, use endsAt
    if (!bookingToUse.checkOutDate && bookingToUse.endsAt) {
      bookingToUse = { ...bookingToUse, checkOutDate: bookingToUse.endsAt };
    }

    // Allow editing upcoming, checked_in, and cancelled bookings
    // Cancelled bookings can be opened to access refund functionality
    const normalizedStatus = bookingToUse.status.toLowerCase();
    if (normalizedStatus !== 'upcoming'
      && normalizedStatus !== 'pending'
      && normalizedStatus !== 'checked_in'
      && normalizedStatus !== 'checked-in'
      && normalizedStatus !== 'cancelled'
      && normalizedStatus !== 'no-show') {
      return;
    }
    setEditBookingState({ open: true, booking: bookingToUse });
  }, [dashboardData]);

  const closeEditBookingModal = useCallback(() => {
    setEditBookingState({ open: false, booking: null });
  }, []);

  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();

  // Navigation handler for Recent Payments "View All" button
  const handleViewAllPayments = useCallback(() => {
    router.push('/business-dashboard/v2?section=reports');
  }, [router]);

  useEffect(() => {
    if (!toast) {
      return;
    }
    const timeout = window.setTimeout(() => setToast(null), 4000);
    return () => window.clearTimeout(timeout);
  }, [toast]);

  const resetManualBookingForm = useCallback(() => {
    setManualBookingForm(createInitialManualBookingForm(manualBookingBusinessType, bookingTimezone));
    setManualBookingErrors({});
  }, [manualBookingBusinessType, bookingTimezone]);

  const openManualBooking = useCallback((customer?: SearchCustomersResult) => {
    const initialForm = createInitialManualBookingForm(manualBookingBusinessType, bookingTimezone);

    // Pre-fill customer data if provided
    if (customer) {
      initialForm.customerName = customer.name;
      initialForm.customerEmail = customer.email || '';
      initialForm.customerPhone = customer.phone || '';
      initialForm.customerId = customer.id; // Store customer ID to use directly
    }

    setManualBookingForm(initialForm);
    setManualBookingErrors({});
    setManualBookingOpen(true);
  }, [manualBookingBusinessType, bookingTimezone]);

  useEffect(() => {
    setManualBookingForm((prev) => {
      if (prev.bookingType === manualBookingBusinessType) {
        return prev;
      }
      return createInitialManualBookingForm(manualBookingBusinessType, bookingTimezone);
    });
    setManualBookingErrors({});
  }, [manualBookingBusinessType, bookingTimezone]);

  // Removed auto-status update - bookings now always start as 'upcoming' and only change via manual check-in/out

  const closeManualBooking = useCallback(() => {
    setManualBookingOpen(false);
    resetManualBookingForm();
  }, [resetManualBookingForm]);

  const handleManualBookingChange = useCallback(<Field extends keyof ManualBookingForm>(
    field: Field,
    value: ManualBookingForm[Field],
  ) => {
    setManualBookingForm((prev) => {
      const next = { ...prev, [field]: value } as ManualBookingForm;
      if (field === 'staffName') {
        next.time = '' as ManualBookingForm['time'];
      }
      if (field === 'checkIn' && next.checkOut && typeof value === 'string' && next.checkOut < value) {
        next.checkOut = value as ManualBookingForm['checkOut'];
      }
      return next;
    });
    setManualBookingErrors((prev) => {
      if (!prev[field] && field !== 'checkIn' && field !== 'checkOut') {
        return prev;
      }
      const nextErrors: ManualBookingErrorMap = { ...prev };
      delete nextErrors[field];
      if (field === 'staffName') {
        delete nextErrors.time;
      }
      if (field === 'checkIn' || field === 'checkOut' || field === 'roomType') {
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
    setDashboardData((prev) => {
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
    setDashboardData((prev) => {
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
    primaryGuestName?: string;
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
          primaryGuestName: payload.primaryGuestName?.trim() || undefined,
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

      // Refetch all dashboard data to show updated booking status
      await refetchDashboardData();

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

      // Refetch all dashboard data to show updated booking status and payment
      // Note: refetchDashboardData is defined later, but we'll call it inline here
      const [
        dashboardResultAfterCheckout,
        paymentResultAfterCheckout,
        latestPaymentsResultAfterCheckout,
        paymentCountsResultAfterCheckout,
      ] = await Promise.all([
        getDashboardData(),
        getPaymentStatistics(),
        getPaymentsWithFilters(PAYMENTS_PREVIEW_LIMIT, 0, 'all'),
        getPaymentCounts(),
      ]);

      if (dashboardResultAfterCheckout.success && dashboardResultAfterCheckout.data) {
        setDashboardData(dashboardResultAfterCheckout.data);
      }
      if (paymentResultAfterCheckout.success && paymentResultAfterCheckout.data) {
        setPaymentStats(paymentResultAfterCheckout.data);
      }
      if (latestPaymentsResultAfterCheckout.success && Array.isArray(latestPaymentsResultAfterCheckout.data)) {
        const payments = latestPaymentsResultAfterCheckout.data.map((p: any) => ({
          id: p.id,
          customer: p.customer,
          method: p.method,
          amount: p.amount,
          paymentDate: p.paymentDate,
        }));
        setLatestPayments(payments);
      }
      if (paymentCountsResultAfterCheckout.success && paymentCountsResultAfterCheckout.data) {
        setPaymentCounts(paymentCountsResultAfterCheckout.data);
      }

      setToast({ message: 'Checkout completed.', tone: 'success' });
      setCheckOutState({ open: false, booking: null });
    } catch (error) {
      console.error('[BusinessDashboard2] check-out failed', error);
      setToast({ message: 'Could not complete checkout.', tone: 'error' });
    } finally {
      setIsProcessingCheckOut(false);
    }
  }, [applyLocalCheckOut, checkOutState.booking, isProcessingCheckOut, PAYMENTS_PREVIEW_LIMIT]);

  const reloadServiceEditBooking = useCallback(async (booking: SchedulerBooking, rejectedRevision?: string) => {
    const fresh = await getDashboardData();
    if (!fresh.success || !fresh.data) return null;
    const { upcomingAppointments, completedAppointments, cancellations, organization } = fresh.data;
    const current = [...upcomingAppointments, ...completedAppointments]
      .find(row => row.id === booking.bookingId)
      ?? cancellations.find(row => row.appointment?.id === booking.bookingId)?.appointment;
    const timezone = organization?.timezone ?? 'UTC';
    const mapped = mapSchedulerBooking(current, 'upcoming', timezone);
    if (!mapped?.updatedAt || mapped.bookingType !== 'service'
      || mapped.updatedAt.toISOString() === rejectedRevision) return null;

    setDashboardData(fresh.data);
    setEditBookingState(prev => prev.booking === booking ? { ...prev, booking: mapped } : prev);
    return { booking: mapped, timezone };
  }, [setDashboardData]);

  const handleSubmitEditBooking = useCallback(async (payload: UpdateBookingPayload) => {
    if (!editBookingState.booking || isProcessingEditBooking) {
      return;
    }
    const booking = editBookingState.booking;

    setIsProcessingEditBooking(true);
    try {
      const response = await updateBooking(booking.bookingId, payload);
      if ('stale' in response && response.stale) return { stale: true };
      if (!response.success) {
        throw new Error(response.error ?? 'Failed to update booking.');
      }

      // Refetch all dashboard data to show updated booking and stats
      await refetchDashboardData();
      if (booking.bookingType === 'service') {
        await reloadServiceEditBooking(booking);
        setToast({ message: 'Booking updated successfully.', tone: 'success' });
        return { stale: false };
      }

      // Get fresh dashboard data for finding the updated booking
      const freshData = await getDashboardData();
      if (freshData.success && freshData.data) {
        // Find the updated booking in the fresh data and update checkOutDate in editBookingState
        const allBookings = [
          ...(freshData.data.upcomingAppointments ?? []),
          ...(freshData.data.completedAppointments ?? []),
          ...(freshData.data.cancellations ?? []).map((c: any) => c.appointment),
        ];
        const updatedDashboardBooking = allBookings.find((b: any) => b.id === booking.bookingId);

        if (updatedDashboardBooking && editBookingState.open) {
          // Rehydrate checkOutDate using the same fallback logic as mapBooking
          const tryParseDate = (input: string | Date | null | undefined) => {
            if (!input) {
              return null;
            }
            const date = input instanceof Date ? input : new Date(input);
            return Number.isNaN(date.getTime()) ? null : date;
          };

          // Use the same fallback logic as mapBooking (line 1074)
          const manualDetails = (updatedDashboardBooking as any)?.manualDetails as {
            checkOut?: string | Date;
          } | undefined;
          const meta = (updatedDashboardBooking.meta ?? {}) as Record<string, any>;
          const metaReservedCheckOut = meta.reservedCheckOut;

          // Same priority order as mapBooking: booking.checkOutDate ?? manualDetails?.checkOut ?? meta.reservedCheckOut ?? endsAt
          const scheduledCheckOut = updatedDashboardBooking.checkOutDate
            ?? manualDetails?.checkOut
            ?? metaReservedCheckOut
            ?? (updatedDashboardBooking as any)?.endsAt
            ?? null;

          const freshCheckOutDate = tryParseDate(scheduledCheckOut);

          // Update the booking in editBookingState with the rehydrated checkOutDate
          setEditBookingState(prev => ({
            ...prev,
            booking: prev.booking ? {
              ...prev.booking,
              checkOutDate: freshCheckOutDate,
              endsAt: freshCheckOutDate, // Set both for consistency
            } : null,
          }));
        }
      }

      setToast({ message: 'Booking updated successfully.', tone: 'success' });
      // Keep drawer open - booking has been updated in editBookingState
    } catch (error) {
      console.error('[BusinessDashboard2] edit booking failed', error);
      setToast({ message: 'Could not update booking. Try again.', tone: 'error' });
    } finally {
      setIsProcessingEditBooking(false);
    }
  }, [editBookingState.booking, editBookingState.open, isProcessingEditBooking, reloadServiceEditBooking]);

  const handleRecordPaymentForEdit = useCallback(async (payload: {
    amount: number;
    paymentMethod: string;
    notes?: string | null;
    expectedRevision?: string;
  }) => {
    if (!editBookingState.booking) {
      console.error('[Edit Booking Payment] No booking selected');
      return { success: false, error: 'No booking selected' };
    }

    const booking = editBookingState.booking;
    try {
      console.log('[Edit Booking Payment] Starting payment recording:', { bookingId: booking.bookingId, payload });

      // Use appropriate payment function based on booking status
      // Always use 'booking_edit_payment' as source when recording from Edit Booking
      const result = booking.status === 'checked_in' || booking.status === 'completed'
        ? await recordCheckOutPayment(booking.bookingId, payload.amount, payload.paymentMethod, payload.notes || null, 'booking_edit_payment', payload.expectedRevision)
        : await recordCheckInPayment(booking.bookingId, payload.amount, payload.paymentMethod, payload.notes || null, 'booking_edit_payment', payload.expectedRevision);

      console.log('[Edit Booking Payment] Server response:', result);

      if (result.success && result.data) {
        // Refetch all dashboard data to show updated payment and stats
        await refetchDashboardData();
        console.log('[Edit Booking Payment] Dashboard data refreshed');
      }

      return result;
    } catch (error) {
      console.error('[Edit Booking Payment] Exception during payment recording:', error);
      return { success: false, error: error instanceof Error ? error.message : 'Failed to record payment' };
    }
  }, [editBookingState.booking, isHospitality, setDashboardData]);

  const handleRecordPaymentForManualBooking = useCallback(async (bookingId: number, payload: {
    amount: number;
    paymentMethod: string;
    notes?: string | null;
  }) => {
    try {
      console.log('[Record Payment] Starting payment recording:', { bookingId, payload });
      const result = await recordCheckInPayment(bookingId, payload.amount, payload.paymentMethod, payload.notes || null, 'manual_booking');
      console.log('[Record Payment] Server response:', result);

      if (result.success && result.data) {
        // Refetch all dashboard data to show updated payment and stats
        await refetchDashboardData();
        console.log('[Record Payment] Dashboard data refreshed');
        return {
          success: true,
          data: {
            paidAmount: result.data.paidAmount,
            balanceDue: result.data.balanceDue,
          },
        };
      } else {
        console.error('[Record Payment] Payment recording failed:', result.error);
        return result;
      }
    } catch (error) {
      console.error('[Record Payment] Exception during payment recording:', error);
      return { success: false, error: error instanceof Error ? error.message : 'Failed to record payment' };
    }
  }, [setDashboardData]);

  const handleManualBookingPaymentSuccess = useCallback(() => {
    setToast({ message: 'Payment recorded successfully.', tone: 'success' });
  }, [setToast]);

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
    configuredRoomOptions.forEach((option) => {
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
      .filter((extra) => {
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
        id: Number(extra.id),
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

  const _stayNights = useMemo(
    () => calculateNights(manualBookingForm.checkIn, manualBookingForm.checkOut),
    [manualBookingForm.checkIn, manualBookingForm.checkOut],
  );

  const selectedExtrasWithMeta = useMemo(() => {
    if (!availableExtras.length) {
      return [];
    }
    const extrasMap = new Map(availableExtras.map(extra => [String(extra.id), extra]));
    return manualBookingForm.selectedExtras
      .map((selection) => {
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
    setManualBookingForm((prev) => {
      let changed = false;
      const filtered = prev.selectedExtras
        .filter((item) => {
          const keep = allowedIds.has(item.extraId);
          if (!keep) {
            changed = true;
          }
          return keep;
        })
        .map((item) => {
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
    setManualBookingForm((prev) => {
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
      upcoming.forEach((booking) => {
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

    // Validate phone number - required and must be valid E.164 format (at least +{code}{8digits})
    if (!manualBookingForm.customerPhone || !manualBookingForm.customerPhone.trim()) {
      nextErrors.customerPhone = 'Enter a valid phone number.';
    } else {
      // Check if it's a valid E.164 format (starts with + and has at least 8 digits after country code)
      const phoneDigits = manualBookingForm.customerPhone.replace(/\D/g, '');
      if (phoneDigits.length < 10) { // +{1-3digits}{8digits} minimum = 10 digits total
        nextErrors.customerPhone = 'Enter a valid phone number.';
      }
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

    // Amount paid is no longer collected during booking creation
    // Payments are recorded separately via the Record Payment modal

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
        customerEmail: manualBookingForm.customerEmail?.trim() || null,
        customerPhone: manualBookingForm.customerPhone?.trim() || null,
        customerId: manualBookingForm.customerId, // Pass customer ID if customer was selected
        totalPrice: totalAmount,
        amountPaid: 0, // Payments are recorded separately via Record Payment modal after booking creation
        status: derivedStatus,
        adminNotes: manualBookingForm.adminNotes?.trim() || null,
        extras: extrasPayload.length > 0 ? extrasPayload : undefined,
        ...(manualBookingForm.bookingType === 'service'
          ? {
              serviceName: manualBookingForm.serviceName.trim(),
              staffName: manualBookingForm.staffName.trim(),
              time: manualBookingForm.time,
              bookedForName: manualBookingForm.bookedForName?.trim() || null,
            }
          : {
              roomType: manualBookingForm.roomType.trim(),
              checkIn: manualBookingForm.checkIn,
              checkOut: manualBookingForm.checkOut,
              adults: manualBookingForm.adults,
              children: manualBookingForm.children,
            }),
      };

      // Call server action to persist booking
      const result = await createManualBooking(payload);

      if (!result.success) {
        // Check if error is related to room availability/conflicts
        const errorMessage = result.error || 'Unable to create manual booking.';
        const isAvailabilityError = errorMessage.toLowerCase().includes('booked')
          || errorMessage.toLowerCase().includes('room')
          || errorMessage.toLowerCase().includes('inventory')
          || errorMessage.toLowerCase().includes('available');

        if (isAvailabilityError && manualBookingForm.bookingType === 'room') {
          setManualBookingErrors(prev => ({
            ...prev,
            availability: errorMessage,
          }));
        }

        setToast({
          message: errorMessage,
          tone: 'error',
        });
        return;
      }

      // Reload dashboard data to get the real booking from database
      const [dashboardResult, paymentResult, latestPaymentsResult, utilizationResult, forecastResult] = await Promise.all([
        getDashboardData(),
        getPaymentStatistics(),
        getLatestPayments(3),
        get7DayUtilization(),
        get7DayForecast(),
      ]);

      if (dashboardResult.success && dashboardResult.data) {
        // Debug logging
        if (process.env.NODE_ENV === 'development') {
          console.log('[Booking Created] Dashboard data refreshed:', {
            upcomingCount: dashboardResult.data.upcomingAppointments?.length || 0,
            completedCount: dashboardResult.data.completedAppointments?.length || 0,
            upcomingBookings: dashboardResult.data.upcomingAppointments?.map((b: any) => ({
              id: b.id,
              customerName: b.customerName,
              bookingType: b.bookingType,
            })) || [],
          });
        }
        setDashboardData(dashboardResult.data);
      }

      if (paymentResult.success && paymentResult.data) {
        setPaymentStats(paymentResult.data);
      }

      if (latestPaymentsResult.success && Array.isArray(latestPaymentsResult.data)) {
        setLatestPayments(latestPaymentsResult.data as LatestPayment[]);
      }

      if (utilizationResult.success && utilizationResult.data) {
        setUtilizationData(utilizationResult.data);
        setUtilizationLoading(false);
      }

      if (forecastResult.success && forecastResult.data) {
        setForecastData(forecastResult.data);
        setForecastLoading(false);
      }

      // Find the created booking in dashboard data and switch to Edit Booking mode
      // Get fresh dashboard data after refetch
      const freshDashboardData = await getDashboardData();
      if (result.data?.bookingId && freshDashboardData.success && freshDashboardData.data) {
        // Find the booking in the dashboard data
        const allBookings = [
          ...(freshDashboardData.data.upcomingAppointments ?? []),
          ...(freshDashboardData.data.completedAppointments ?? []),
        ];
        const createdBooking = allBookings.find((b: any) => b.id === result.data.bookingId);

        if (createdBooking) {
          // Convert to SchedulerBooking format using the same mapping logic
          const toDate = (value: Date | string | null | undefined): Date => {
            if (!value) {
              return new Date();
            }
            const date = value instanceof Date ? value : new Date(value);
            return Number.isNaN(date.getTime()) ? new Date() : date;
          };

          const start = toDate(createdBooking.appointmentDatetime ?? createdBooking.appointmentDate ?? null);
          const safeStart = Number.isNaN(start.getTime()) ? new Date() : start;
          const timezone = dashboardData?.organization?.timezone ?? 'UTC';
          const timeLabel = formatInTimeZone(safeStart, timezone, 'h:mm a');
          const dateKey = formatInTimeZone(safeStart, timezone, 'yyyy-MM-dd');
          const dateLabel = formatInTimeZone(safeStart, timezone, 'EEE, MMM d');
          const totalAmount = parseNumber(createdBooking.totalAmount);
          const paidAmount = parseNumber(createdBooking.paidAmount);
          const balanceSource = createdBooking.balanceDue ?? totalAmount - paidAmount;
          const balanceDue = Math.max(0, parseNumber(balanceSource));

          const manualDetails = (createdBooking as any)?.manualDetails as any;
          const bookingType = (createdBooking.bookingType ?? manualDetails?.source ?? 'service') as ManualBookingType;
          const meta = (createdBooking.meta ?? {}) as Record<string, any>;

          const normalizedStatus = typeof createdBooking.status === 'string'
            ? createdBooking.status.toLowerCase().replace(/-+/g, '_')
            : '';
          let resolvedStatus: SchedulerBookingStatus = 'upcoming';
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

          const tryParseDate = (input: string | Date | null | undefined) => {
            if (!input) {
              return null;
            }
            const date = input instanceof Date ? input : new Date(input);
            return Number.isNaN(date.getTime()) ? null : date;
          };

          // Use the same fallback chain as mapBooking (line 1073-1074)
          // Prioritize booking.checkOutDate (from database endsAt) over manualDetails or meta
          const scheduledCheckIn = createdBooking.checkInDate ?? manualDetails?.checkIn ?? meta.reservedCheckIn ?? null;
          const scheduledCheckOut = createdBooking.checkOutDate ?? manualDetails?.checkOut ?? meta.reservedCheckOut ?? (createdBooking as any)?.endsAt ?? null;
          const checkInDate = tryParseDate(scheduledCheckIn);
          const checkOutDate = tryParseDate(scheduledCheckOut);

          const bookingReference = (createdBooking as any)?.bookingCode
            ?? (typeof (createdBooking as any)?.meta === 'object' && (createdBooking as any)?.meta?.booking_code
              ? String((createdBooking as any)?.meta.booking_code)
              : null);

          const schedulerBooking: SchedulerBooking = {
            id: `${resolvedStatus}-${createdBooking.id}`,
            bookingId: createdBooking.id,
            updatedAt: tryParseDate(createdBooking.updatedAt),
            ...(bookingType === 'service' && { notes: createdBooking.notes }),
            start: safeStart,
            dateKey,
            dateLabel,
            timeLabel,
            groupKey: formatInTimeZone(safeStart, timezone, "yyyy-MM-dd'T'HH:mmxxx"),
            status: resolvedStatus,
            bookingType,
            contactName: createdBooking.customer?.name?.trim() || 'Unknown',
            bookedFor: bookingType === 'service'
              ? parseStoredBookedFor(createdBooking.bookedFor)
              : null,
            customerName: bookingType === 'room'
              ? ((metaCheckIn?.primaryGuestName as string)?.trim()
                || (meta?.customerName as string)?.trim()
                || createdBooking.customer?.name?.trim()
                || 'Unknown')
              : resolveServiceRecipient({
                  bookingType: 'service',
                  bookedFor: createdBooking.bookedFor ?? null,
                  meta,
                  contactName: createdBooking.customer?.name?.trim() || 'Unknown',
                }).name,
            serviceName: createdBooking.service?.name ?? 'Unknown',
            staffName: createdBooking.staff?.name ?? null,
            paidAmount,
            totalAmount,
            balanceDue,
            source: (manualDetails?.source ?? (createdBooking as any)?.source ?? (typeof meta.source === 'string' ? meta.source : null)) as string | null,
            roomLabel: manualDetails?.roomType?.trim() ?? createdBooking?.service?.name ?? null,
            checkInDate,
            checkOutDate,
            checkInAt: tryParseDate(createdBooking.checkInAt ?? manualDetails?.checkInAt ?? null),
            checkOutAt: tryParseDate(createdBooking.checkOutAt ?? manualDetails?.checkOutAt ?? null),
            adults: typeof createdBooking.adults === 'number' ? createdBooking.adults : manualDetails?.adults ?? null,
            children: typeof createdBooking.children === 'number' ? createdBooking.children : manualDetails?.children ?? null,
            guestNotes: manualDetails?.guestNotes ?? createdBooking.guestNotes ?? null,
            idVerified: typeof createdBooking.idVerified === 'boolean' ? createdBooking.idVerified : manualDetails?.idVerified ?? null,
            damageFees: null,
            damageDescription: null,
            finalNotes: null,
            extras: Array.isArray(manualDetails?.extras)
              ? manualDetails.extras.map((extra: any) => ({
                id: extra?.extraId ?? extra?.id ?? null,
                name: extra?.name ?? 'Extra',
                quantity: Number.isFinite(extra?.quantity) ? Math.max(1, Number(extra.quantity)) : 1,
                chargeType: (extra?.chargeType ?? 'one_time') as 'per_night' | 'per_person' | 'one_time',
                price: Number.isFinite(extra?.price) ? Number(extra.price) : 0,
              }))
              : [],
            bookingReference,
            customerEmail: createdBooking.customer?.email ?? null,
            customerPhone: createdBooking.customer?.phone ?? null,
            bookedBy: null,
            endsAt: checkOutDate, // Include endsAt for consistency and fallback in EditBookingDrawer (same as mapBooking line 1208)
            createdAt: tryParseDate((createdBooking as any)?.createdAt ?? null),
          };

          // Close Manual Booking drawer and reset form
          resetManualBookingForm();
          setManualBookingOpen(false);
          setCreatedManualBookingId(null);
          setCreatedManualBookingCode(null);

          // Open Edit Booking drawer with the created booking
          setEditBookingState({ open: true, booking: schedulerBooking });

          setToast({
            message: 'Booking created successfully. You can now edit details or record a payment.',
            tone: 'success',
          });
        } else {
          // Fallback if booking not found
          resetManualBookingForm();
          setManualBookingOpen(false);
          setCreatedManualBookingId(null);
          setCreatedManualBookingCode(null);
          setToast({ message: 'Manual booking created successfully', tone: 'success' });
        }
      } else {
        // If no booking ID, close and reset as before
        resetManualBookingForm();
        setManualBookingOpen(false);
        setCreatedManualBookingId(null);
        setCreatedManualBookingCode(null);
        setToast({ message: 'Manual booking created successfully', tone: 'success' });
      }

      // Note: Customer search results will be cleared by the useEffect that watches dashboardData
      // This ensures bookings show instead of stale customer search results
    } catch (error) {
      console.error('[BusinessDashboard2] Failed to create manual booking', error);
      setToast({ message: 'Unable to create manual booking right now.', tone: 'error' });
    } finally {
      setIsSavingManualBooking(false);
    }
  }, [manualAvailability, manualBookingForm, resetManualBookingForm, getDashboardData, getPaymentStatistics, getLatestPayments]);

  // Centralized function to refetch all dashboard data after mutations
  // This ensures real-time updates across all widgets
  const refetchDashboardData = useCallback(async () => {
    try {
      const [
        dashboardResult,
        paymentResult,
        latestPaymentsResult,
        paymentCountsResult,
        utilizationResult,
        forecastResult,
      ] = await Promise.all([
        getDashboardData(),
        getPaymentStatistics(),
        getPaymentsWithFilters(PAYMENTS_PREVIEW_LIMIT, 0, 'all'),
        getPaymentCounts(),
        get7DayUtilization(),
        get7DayForecast(),
      ]);

      if (dashboardResult.success && dashboardResult.data) {
        setDashboardData(dashboardResult.data);
      }

      if (paymentResult.success && paymentResult.data) {
        setPaymentStats(paymentResult.data);
      }

      if (latestPaymentsResult.success && Array.isArray(latestPaymentsResult.data)) {
        const payments = latestPaymentsResult.data.map((p: any) => ({
          id: p.id,
          customer: p.customer,
          method: p.method,
          amount: p.amount,
          paymentDate: p.paymentDate,
        }));
        setLatestPayments(payments);
      }

      if (paymentCountsResult.success && paymentCountsResult.data) {
        setPaymentCounts(paymentCountsResult.data);
      }

      if (utilizationResult.success && utilizationResult.data) {
        setUtilizationData(utilizationResult.data);
        setUtilizationLoading(false);
      }

      if (forecastResult.success && forecastResult.data) {
        setForecastData(forecastResult.data);
        setForecastLoading(false);
      }
    } catch (error) {
      console.error('[BusinessDashboard2] Failed to refetch dashboard data:', error);
    }
  }, [PAYMENTS_PREVIEW_LIMIT]);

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

    if (tabParam && ['profile', 'services', 'availability', 'billing-subscription', 'payment-options', 'faqs'].includes(tabParam)) {
      setActiveSettingsTab(tabParam as SettingsTab);
    }
  }, [searchParams]);

  useEffect(() => {
    let isMounted = true;
    const initialSection = searchParams.get('section') ?? 'overview';

    // Settings tab loads its own data via SettingsPanel — skip the 9 heavy calls
    if (initialSection === 'settings') {
      setLoading(false);
      setUtilizationLoading(false);
      setForecastLoading(false);
      return () => { isMounted = false; };
    }

    dashboardLoadedRef.current = true;

    const loadDashboard = async () => {
      setLoading(true);
      setError(null);
      try {
        const [
          dashboardResult,
          paymentResult,
          latestPaymentsResult,
          paymentCountsResult,
          roomTypesResult,
          roomExtrasResult,
          guestRequirementsResult,
          utilizationResult,
          forecastResult,
        ] = await Promise.all([
          getDashboardData(),
          getPaymentStatistics(),
          getPaymentsWithFilters(PAYMENTS_PREVIEW_LIMIT, 0, 'all'),
          getPaymentCounts(),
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
          get7DayUtilization(),
          get7DayForecast(),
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
          console.log('[BusinessDashboard2] Initial payments load:', {
            count: latestPaymentsResult.data.length,
            rawData: latestPaymentsResult.data.slice(0, 3), // First 3 for debugging
          });

          const payments = latestPaymentsResult.data.map((p: any) => ({
            id: p.id,
            customer: p.customer,
            method: p.method,
            amount: p.amount,
            paymentDate: p.paymentDate,
          }));

          console.log('[BusinessDashboard2] Initial mapped payments:', {
            count: payments.length,
            customers: payments.map(p => ({ id: p.id, customer: p.customer })),
            uniqueCustomers: [...new Set(payments.map(p => p.customer))],
          });

          setLatestPayments(payments);
        }

        // Handle payment counts
        if (paymentCountsResult.success && paymentCountsResult.data) {
          setPaymentCounts(paymentCountsResult.data);
        }

        if (utilizationResult.success && utilizationResult.data) {
          setUtilizationData(utilizationResult.data);
          setUtilizationLoading(false);
        } else {
          setUtilizationLoading(false);
        }

        if (forecastResult.success && forecastResult.data) {
          setForecastData(forecastResult.data);
          setForecastLoading(false);
        } else {
          setForecastLoading(false);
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

  // Lazy-load dashboard data when navigating from settings to another section
  useEffect(() => {
    // Use searchParams directly — activeSection state lags behind URL on first render
    const currentSection = searchParams.get('section') ?? 'overview';
    if (currentSection === 'settings' || dashboardLoadedRef.current) return;
    dashboardLoadedRef.current = true;
    let isMounted = true;

    (async () => {
      setLoading(true);
      try {
        const [dashboardResult, paymentResult, latestPaymentsResult, paymentCountsResult, utilizationResult, forecastResult] = await Promise.all([
          getDashboardData(),
          getPaymentStatistics(),
          getPaymentsWithFilters(PAYMENTS_PREVIEW_LIMIT, 0, 'all'),
          getPaymentCounts(),
          get7DayUtilization(),
          get7DayForecast(),
        ]);
        if (!isMounted) return;
        if (dashboardResult.success && dashboardResult.data) setDashboardData(dashboardResult.data);
        if (paymentResult.success && paymentResult.data) setPaymentStats(paymentResult.data);
        if (latestPaymentsResult.success && Array.isArray(latestPaymentsResult.data)) {
          setLatestPayments(latestPaymentsResult.data.map((p: any) => ({
            id: p.id, customer: p.customer, method: p.method, amount: p.amount, paymentDate: p.paymentDate,
          })));
        }
        if (paymentCountsResult.success && paymentCountsResult.data) setPaymentCounts(paymentCountsResult.data);
        if (utilizationResult.success && utilizationResult.data) { setUtilizationData(utilizationResult.data); setUtilizationLoading(false); } else { setUtilizationLoading(false); }
        if (forecastResult.success && forecastResult.data) { setForecastData(forecastResult.data); setForecastLoading(false); } else { setForecastLoading(false); }
      } catch (err) {
        console.error('[BusinessDashboard2] Lazy dashboard load failed', err);
      } finally {
        if (isMounted) setLoading(false);
      }
    })();

    return () => { isMounted = false; };
  }, [activeSection]);

  // Fetch filter options only when Reports section is first visited
  useEffect(() => {
    if (activeSection !== 'reports') return;
    const fetchFilterOptions = async () => {
      try {
        const result = await getReportsFilterOptions();
        if (result.success && result.data) {
          setAvailablePaymentMethods(result.data.paymentMethods);
          setAvailableServices(result.data.services);
        }
      } catch (error) {
        console.error('[BusinessDashboard2] Failed to load filter options', error);
      }
    };
    fetchFilterOptions();
  }, [activeSection]);

  // Fetch reports data with pagination and filters
  useEffect(() => {
    let isCancelled = false;

    if (activeSection !== 'reports') {
      return () => { isCancelled = true; };
    }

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
          reportsPage,
          reportsPageSize,
          reportsFilters,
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
  }, [activeSection, reportsPeriod, customDateRange.startDate, customDateRange.endDate, reportsPage, reportsPageSize, reportsFilters]);

  // Reset to page 1 when filters change
  useEffect(() => {
    setReportsPage(1);
  }, [reportsPeriod, reportsFilters, customDateRange.startDate, customDateRange.endDate]);

  // Fetch payments preview when filter changes
  useEffect(() => {
    let isCancelled = false;

    const fetchPayments = async () => {
      try {
        const result = await getPaymentsWithFilters(PAYMENTS_PREVIEW_LIMIT, 0, paymentsFilter);

        if (!isCancelled) {
          if (result.success && Array.isArray(result.data)) {
            console.log('[BusinessDashboard2] Payments preview received:', {
              filter: paymentsFilter,
              count: result.data.length,
              rawData: result.data.slice(0, 3), // First 3 for debugging
            });

            const payments = result.data.map((p: any) => ({
              id: p.id,
              customer: p.customer,
              method: p.method,
              amount: p.amount,
              paymentDate: p.paymentDate,
            }));

            console.log('[BusinessDashboard2] Mapped payments preview:', {
              count: payments.length,
              customers: payments.map(p => ({ id: p.id, customer: p.customer })),
              uniqueCustomers: [...new Set(payments.map(p => p.customer))],
            });

            setLatestPayments(payments);
          }
        }
      } catch (err) {
        console.error('[BusinessDashboard2] Failed to load payments preview', err);
      }
    };

    fetchPayments();

    return () => {
      isCancelled = true;
    };
  }, [paymentsFilter]);

  // Removed payments drawer useEffect - drawer functionality removed

  const businessName = dashboardData?.organization?.name ?? 'Business';
  const title = activeSection === 'settings'
    ? 'Settings'
    : activeSection === 'payments'
      ? 'Payments'
      : activeSection === 'reports'
        ? 'Reports'
        : `${businessName} – Overview`;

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
          utilizationData={utilizationData}
          utilizationLoading={utilizationLoading}
          forecastData={forecastData}
          forecastLoading={forecastLoading}
          isHospitality={isHospitality}
          onOpenManualBooking={openManualBooking}
          onOpenCheckIn={openCheckInModal}
          onOpenCheckOut={openCheckOutModal}
          onOpenUndoCheckIn={openUndoCheckInModal}
          onOpenEditBooking={openEditBookingModal}
          onIssueRefund={async (booking) => {
            setSelectedBookingForAction(booking);

            // Pre-fetch ALL data BEFORE opening modal to avoid loading states
            try {
              const preFetchStart = performance.now();
              console.log('[BusinessDashboard2] ⏱️ Pre-fetching refund data (DashboardMain)', {
                bookingId: booking.bookingId,
                timestamp: preFetchStart,
              });

              // Resolve organization once at request boundary
              const organizationId = dashboardData?.organization?.id;
              if (!organizationId) {
                setToast({ message: 'Organization not found', tone: 'error' });
                return;
              }

              const [paymentsResult, cancellationResult, paymentOptionsResult] = await Promise.all([
                getBookingPayments(booking.bookingId),
                fetch(`/api/internal/bookings/${booking.bookingId}/cancellation`, {
                  credentials: 'include',
                }).then(r => r.ok ? r.json() : Promise.resolve({ success: false })),
                import('@/app/actions/payment-options').then(m => m.getPaymentOptionsSettings()),
              ]);

              const preFetchEnd = performance.now();
              console.log('[BusinessDashboard2] ⏱️ Pre-fetch complete (DashboardMain)', {
                totalTime: preFetchEnd - preFetchStart,
                paymentsSuccess: paymentsResult.success,
                cancellationSuccess: cancellationResult.success,
                paymentOptionsSuccess: paymentOptionsResult.success,
                timestamp: preFetchEnd,
              });

              if (paymentsResult.success && paymentsResult.data) {
                const payments = paymentsResult.data.map(p => ({
                  id: p.id,
                  amount: p.amount,
                  currency: p.currency || 'USD',
                  paymentMethod: p.paymentMethod,
                  stripePaymentIntentId: p.stripePaymentIntentId || null,
                }));

                const hasStripePayments = payments.some(p => p.stripePaymentIntentId);

                // Process payment options into refund methods
                let processedRefundMethods: Array<{ refundMethod: RefundMethod; label: string }> = [];
                if (paymentOptionsResult.success && paymentOptionsResult.data?.config?.paymentMethods) {
                  processedRefundMethods = processPaymentOptionsToRefundMethods(
                    paymentOptionsResult.data.config.paymentMethods,
                    hasStripePayments,
                  );
                } else {
                  // Fallback to defaults
                  const defaults = getDefaultPaymentMethods().filter(m => m.enabled);
                  processedRefundMethods = processPaymentOptionsToRefundMethods(
                    defaults.map(m => ({ id: m.id, enabled: m.enabled, fullName: m.fullName })),
                    hasStripePayments,
                  );
                }

                setRefundPayments(payments);
                setRefundMethods(processedRefundMethods);
                setSelectedCancellationId(
                  cancellationResult.success && cancellationResult.data?.cancellation_id
                    ? cancellationResult.data.cancellation_id
                    : null,
                );

                // Open modal AFTER all data is ready
                setRefundModalOpen(true);
              } else {
                setToast({ message: 'Failed to load payment information', tone: 'error' });
              }
            } catch (error) {
              console.error('[BusinessDashboard2] Failed to fetch refund data:', error);
              setToast({ message: 'Failed to load payment information', tone: 'error' });
            }
          }}
          onViewAllPayments={handleViewAllPayments}
          paymentsFilter={paymentsFilter}
          onPaymentsFilterChange={setPaymentsFilter}
          paymentCounts={paymentCounts}
        />
      )
    : undefined;

  return (
    <>
      {toast
        ? (
            <div
              className={`fixed right-6 top-24 z-[80] min-w-[240px] rounded-md px-4 py-3 text-sm font-medium shadow-lg ${
                toast.tone === 'success' ? 'bg-emerald-600 text-white' : 'bg-rose-600 text-white'
              }`}
            >
              {toast.message}
            </div>
          )
        : null}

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
            latestPayments={latestPayments}
            paymentsFilter={paymentsFilter}
            onPaymentsFilterChange={setPaymentsFilter}
            paymentCounts={paymentCounts}
            onViewAllPayments={handleViewAllPayments}
            paymentOptions={paymentOptions}
            isHospitality={isHospitality}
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
            analytics={reportsData?.analytics ?? null}
            pagination={reportsData?.pagination ?? null}
            period={reportsPeriod}
            filter={reportsFilter}
            onChangePeriod={setReportsPeriod}
            onChangeFilter={setReportsFilter}
            customDateRange={customDateRange}
            onChangeDateRange={(field, value) => setCustomDateRange(prev => ({ ...prev, [field]: value }))}
            onPageChange={setReportsPage}
            onPageSizeChange={(size) => {
              setReportsPageSize(size);
              setReportsPage(1);
            }}
            onFiltersChange={setReportsFilters}
            currentFilters={reportsFilters}
            availablePaymentMethods={availablePaymentMethods}
            availableServices={availableServices}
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
        defaultCountryCode={dashboardData?.organization?.country || undefined}
        onClose={() => {
          closeManualBooking();
          setCreatedManualBookingId(null);
          setCreatedManualBookingCode(null);
        }}
        onChange={handleManualBookingChange}
        onSubmit={handleSaveManualBooking}
        onRecordPayment={handleRecordPaymentForManualBooking}
        createdBookingId={createdManualBookingId}
        createdBookingCode={createdManualBookingCode}
        onPaymentSuccess={handleManualBookingPaymentSuccess}
      />

      <EarlyCheckInModal
        isOpen={earlyCheckInModal.open}
        checkInDate={earlyCheckInModal.scheduledCheckInDate || new Date()}
        checkInTime={earlyCheckInModal.checkInTime}
        timezone={bookingTimezone}
        onConfirm={() => {
          if (earlyCheckInModal.booking) {
            const bookingToOpen = earlyCheckInModal.booking;
            // Mark that we're transitioning to prevent drawer from closing
            setIsTransitioningToDrawer(true);
            // Close modal first
            setEarlyCheckInModal({ open: false, booking: null, scheduledCheckInDate: null, checkInTime: '14:00' });
            // Open drawer immediately - the transition flag will prevent premature closing
            // Use requestAnimationFrame to ensure modal state update is processed first
            requestAnimationFrame(() => {
              requestAnimationFrame(() => {
                setCheckInState({ open: true, booking: bookingToOpen });
                // Clear the transition flag after drawer has had time to fully open
                setTimeout(() => {
                  setIsTransitioningToDrawer(false);
                }, 1000);
              });
            });
          }
        }}
        onCancel={() => {
          setEarlyCheckInModal({ open: false, booking: null, scheduledCheckInDate: null, checkInTime: '14:00' });
        }}
      />

      <UndoCheckInModal
        isOpen={undoCheckInModal.open}
        onConfirm={handleUndoCheckIn}
        onCancel={closeUndoCheckInModal}
      />

      <CheckInDrawer
        isOpen={checkInState.open}
        booking={checkInState.booking}
        onClose={closeCheckInModal}
        onSubmit={handleSubmitCheckIn}
        isSaving={isProcessingCheckIn}
        guestRequirements={guestRequirements}
        earlyCheckInModalOpen={earlyCheckInModal.open}
        isTransitioningFromModal={isTransitioningToDrawer}
        onPaymentRecorded={async () => {
          // Refresh dashboard data to get updated booking with new payment amounts
          const freshData = await getDashboardData();
          if (freshData.success && freshData.data) {
            setDashboardData(freshData.data);
            // The booking object will be updated via the useEffect that watches booking.paidAmount
          }
        }}
      />

      <CheckOutDrawer
        isOpen={checkOutState.open}
        booking={checkOutState.booking}
        onClose={closeCheckOutModal}
        onSubmit={handleSubmitCheckOut}
        isSaving={isProcessingCheckOut}
        onPaymentRecorded={async () => {
          // Refetch all dashboard data to show updated payment and stats
          await refetchDashboardData();
        }}
      />

      {/* PaymentsDrawer removed - "View All" redirects to Reports tab */}

      <EditBookingDrawer
        key={editBookingState.booking?.bookingId}
        onReload={async rejectedRevision => editBookingState.booking
          ? reloadServiceEditBooking(editBookingState.booking, rejectedRevision)
          : null}
        timezone={dashboardData?.organization?.timezone}
        isOpen={editBookingState.open}
        booking={editBookingState.booking}
        organizationId={dashboardData?.organization?.id || 0} // Organization resolved at request boundary
        onClose={closeEditBookingModal}
        onSubmit={handleSubmitEditBooking}
        isSaving={isProcessingEditBooking}
        serviceOptions={serviceOptions}
        staffOptions={staffOptions}
        roomOptions={configuredRoomOptions}
        roomPricing={roomPricing}
        roomExtras={roomExtras}
        isHospitality={isHospitality}
        defaultCountryCode={dashboardData?.organization?.country || undefined}
        onPaymentRecorded={async () => {
          if (editBookingState.booking?.bookingType === 'service') {
            await reloadServiceEditBooking(editBookingState.booking);
            setToast({ message: 'Payment recorded successfully.', tone: 'success' });
            return;
          }
          const freshData = await getDashboardData();
          if (freshData.success && freshData.data) {
            setDashboardData(freshData.data);
            // Update the booking in editBookingState if drawer is open
            if (editBookingState.open && editBookingState.booking) {
              const allBookings = [
                ...(freshData.data.upcomingAppointments ?? []),
                ...(freshData.data.completedAppointments ?? []),
              ];
              const updatedBooking = allBookings.find((b: any) => b.id === editBookingState.booking?.bookingId);
              if (updatedBooking) {
                // Update payment amounts in the booking state
                const totalAmount = parseNumber(updatedBooking.totalAmount);
                const paidAmount = parseNumber(updatedBooking.paidAmount);
                const balanceSource = updatedBooking.balanceDue ?? totalAmount - paidAmount;
                const balanceDue = Math.max(0, parseNumber(balanceSource));
                setEditBookingState(prev => ({
                  ...prev,
                  booking: prev.booking
                    ? {
                        ...prev.booking,
                        paidAmount,
                        totalAmount,
                        balanceDue,
                      }
                    : null,
                }));
              }
            }
          }
          setToast({ message: 'Payment recorded successfully.', tone: 'success' });
        }}
        onRecordPayment={handleRecordPaymentForEdit}
        onCancelBooking={(booking) => {
          setSelectedBookingForAction(booking);
          setCancellationModalOpen(true);
        }}
        onIssueRefund={async (booking) => {
          setSelectedBookingForAction(booking);

          // Pre-fetch ALL data BEFORE opening modal to avoid loading states
          try {
            const preFetchStart = performance.now();
            console.log('[BusinessDashboard2] ⏱️ Pre-fetching refund data (EditBookingDrawer)', {
              bookingId: booking.bookingId,
              timestamp: preFetchStart,
            });

            // Resolve organization once at request boundary
            const organizationId = dashboardData?.organization?.id;
            if (!organizationId) {
              setToast({ message: 'Organization not found', tone: 'error' });
              return;
            }

            const [paymentsResult, cancellationResult, paymentOptionsResult] = await Promise.all([
              getBookingPayments(booking.bookingId),
              fetch(`/api/internal/bookings/${booking.bookingId}/cancellation`, {
                credentials: 'include',
              }).then(r => r.ok ? r.json() : Promise.resolve({ success: false })),
              import('@/app/actions/payment-options').then(m => m.getPaymentOptionsSettings()),
            ]);

            const preFetchEnd = performance.now();
            console.log('[BusinessDashboard2] ⏱️ Pre-fetch complete (EditBookingDrawer)', {
              totalTime: preFetchEnd - preFetchStart,
              paymentsSuccess: paymentsResult.success,
              cancellationSuccess: cancellationResult.success,
              paymentOptionsSuccess: paymentOptionsResult.success,
              timestamp: preFetchEnd,
            });

            if (paymentsResult.success && paymentsResult.data) {
              const payments = paymentsResult.data.map(p => ({
                id: p.id,
                amount: p.amount,
                currency: p.currency || 'USD',
                paymentMethod: p.paymentMethod,
                stripePaymentIntentId: p.stripePaymentIntentId || null,
              }));

              const hasStripePayments = payments.some(p => p.stripePaymentIntentId);

              // Process payment options into refund methods
              let processedRefundMethods: Array<{ refundMethod: RefundMethod; label: string }> = [];
              if (paymentOptionsResult.success && paymentOptionsResult.data?.config?.paymentMethods) {
                processedRefundMethods = processPaymentOptionsToRefundMethods(
                  paymentOptionsResult.data.config.paymentMethods,
                  hasStripePayments,
                );
              } else {
                // Fallback to defaults
                const defaults = getDefaultPaymentMethods().filter(m => m.enabled);
                processedRefundMethods = processPaymentOptionsToRefundMethods(
                  defaults.map(m => ({ id: m.id, enabled: m.enabled, fullName: m.fullName })),
                  hasStripePayments,
                );
              }

              setRefundPayments(payments);
              setRefundMethods(processedRefundMethods);
              setSelectedCancellationId(
                cancellationResult.success && cancellationResult.data?.cancellation_id
                  ? cancellationResult.data.cancellation_id
                  : null,
              );

              // Open modal AFTER all data is ready
              setRefundModalOpen(true);
            } else {
              setToast({ message: 'Failed to load payment information', tone: 'error' });
            }
          } catch (error) {
            console.error('[BusinessDashboard2] Failed to fetch refund data:', error);
            setToast({ message: 'Failed to load payment information', tone: 'error' });
          }
        }}
      />

      {/* Cancellation Modal */}
      {selectedBookingForAction && (
        <CancellationModal
          isOpen={cancellationModalOpen}
          booking={{
            id: selectedBookingForAction.bookingId,
            bookingId: selectedBookingForAction.bookingId,
            organizationId: 0,
            customerId: 0,
            serviceId: 0,
            bookingType: selectedBookingForAction.bookingType,
            status: selectedBookingForAction.status === 'upcoming' ? 'confirmed' : selectedBookingForAction.status === 'checked_in' ? 'checked_in' : selectedBookingForAction.status === 'completed' ? 'completed' : selectedBookingForAction.status === 'cancelled' ? 'cancelled' : 'pending',
            scheduledStart: selectedBookingForAction.start,
            scheduledEnd: selectedBookingForAction.endsAt || selectedBookingForAction.start,
            totalAmount: selectedBookingForAction.totalAmount,
            paidAmount: selectedBookingForAction.paidAmount,
            balanceDue: selectedBookingForAction.balanceDue,
            currency: 'USD',
            metadata: {
              serviceName: selectedBookingForAction.serviceName,
            },
            bookingCode: selectedBookingForAction.bookingReference || selectedBookingForAction.bookingCode || undefined,
            createdAt: selectedBookingForAction.createdAt || new Date(),
            updatedAt: selectedBookingForAction.updatedAt ?? null,
          }}
          serviceName={selectedBookingForAction.serviceName}
          customerName={selectedBookingForAction.customerName}
          onClose={() => {
            setCancellationModalOpen(false);
            setSelectedBookingForAction(null);
          }}
          onRefreshBooking={async () => {
            const freshData = await getDashboardData();
            if (!freshData.success || !freshData.data) {
              throw new Error('Could not refresh the booking.');
            }
            setDashboardData(freshData.data);
            const fresh = [
              ...freshData.data.upcomingAppointments,
              ...freshData.data.completedAppointments,
              ...freshData.data.cancellations.map(cancellation => cancellation.appointment),
            ].find(booking => booking?.id === selectedBookingForAction.bookingId);
            if (!fresh?.updatedAt) {
              throw new Error('Booking is no longer available in the dashboard.');
            }

            const totalAmount = parseNumber(fresh.totalAmount);
            const paidAmount = parseNumber(fresh.paidAmount);
            setSelectedBookingForAction(current => current === selectedBookingForAction ? {
              ...current,
              start: new Date(fresh.appointmentDatetime),
              endsAt: fresh.checkOutDate ? new Date(fresh.checkOutDate) : null,
              updatedAt: new Date(fresh.updatedAt),
              totalAmount,
              paidAmount,
              balanceDue: Math.max(0, parseNumber(fresh.balanceDue ?? totalAmount - paidAmount)),
              serviceName: fresh.service?.name ?? 'Unknown',
              customerName: resolveServiceRecipient({
                bookingType: 'service',
                bookedFor: fresh.bookedFor ?? null,
                meta: (fresh.meta ?? {}) as Record<string, unknown>,
                contactName: fresh.customer?.name?.trim() || 'Unknown',
              }).name,
            } : current);
          }}
          onSuccess={async (cancellationId?: number) => {
            setToast({ message: 'Booking cancelled successfully', tone: 'success' });
            // Store cancellation ID if available (for immediate refund access)
            if (cancellationId && selectedBookingForAction) {
              setSelectedCancellationId(cancellationId);
            }
            setCancellationModalOpen(false);
            setSelectedBookingForAction(null);
            // Refresh dashboard data
            const freshData = await getDashboardData();
            if (freshData.success && freshData.data) {
              setDashboardData(freshData.data);
            }
            // Close edit drawer if open
            if (editBookingState.open) {
              closeEditBookingModal();
            }
          }}
        />
      )}

      {/* Refund Modal */}
      {selectedBookingForAction && (
        <RefundModal
          isOpen={refundModalOpen}
          cancellationId={selectedCancellationId}
          bookingId={selectedBookingForAction.bookingId}
          bookingType={selectedBookingForAction.bookingType}
          organizationId={dashboardData?.organization?.id || 0} // Organization resolved at request boundary
          bookingCode={selectedBookingForAction.bookingReference || selectedBookingForAction.bookingCode || undefined}
          payments={refundPayments.length > 0 ? refundPayments : undefined} // Optional - modal will fetch if not provided
          initialRefundMethods={refundMethods.length > 0 ? refundMethods : undefined} // Pre-processed refund methods
          onClose={() => {
            setRefundModalOpen(false);
            setSelectedBookingForAction(null);
            setSelectedCancellationId(null);
            setRefundPayments([]);
            setRefundMethods([]);
          }}
          onSuccess={async () => {
            setToast({ message: 'Refund processed successfully', tone: 'success' });
            setRefundModalOpen(false);
            setSelectedBookingForAction(null);
            setSelectedCancellationId(null);
            setRefundPayments([]);
            setRefundMethods([]);
            // Refresh dashboard data
            const freshData = await getDashboardData();
            if (freshData.success && freshData.data) {
              setDashboardData(freshData.data);
            }
            // Refresh payment stats
            const paymentResult = await getPaymentStatistics();
            if (paymentResult.success && paymentResult.data) {
              setPaymentStats(paymentResult.data);
            }
          }}
        />
      )}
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
    primaryGuestName?: string;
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
  onPaymentRecorded?: () => Promise<void>;
};

function CheckInDrawer({
  isOpen,
  booking,
  onClose,
  onSubmit,
  isSaving,
  guestRequirements,
  earlyCheckInModalOpen = false,
  isTransitioningFromModal = false,
  onPaymentRecorded,
}: CheckInDrawerProps & { earlyCheckInModalOpen?: boolean; isTransitioningFromModal?: boolean }) {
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
  const shouldShowIdFields
    = requirements.requirementLevel === 'primary_on_checkin'
    || requirements.requirementLevel === 'all_on_checkin';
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

  // Payment state
  const [isPaymentModalOpen, setIsPaymentModalOpen] = useState(false);
  const [isRecordingPayment, setIsRecordingPayment] = useState(false);
  const [currentBookingData, setCurrentBookingData] = useState<{
    totalAmount: number;
    paidAmount: number;
    balanceDue: number;
  } | null>(null);

  useEffect(() => {
    // Only update when drawer opens/closes or booking changes, not when idTypeOptions changes
    if (isOpen && booking) {
      const currentDefaultIdType = idTypeOptions.length > 0 && idTypeOptions[0] ? idTypeOptions[0].value : 'passport';
      // Primary guest name should be blank by default - do NOT pre-fill with customerName
      // The customerName may be the booker, not the actual guest
      setPrimaryGuestName('');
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

      // Initialize payment data from booking
      setCurrentBookingData({
        totalAmount: booking.totalAmount,
        paidAmount: booking.paidAmount,
        balanceDue: booking.balanceDue,
      });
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
      setCurrentBookingData(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [booking, isOpen]);

  // Update payment data when booking changes (e.g., after payment is recorded)
  useEffect(() => {
    if (booking && isOpen) {
      setCurrentBookingData({
        totalAmount: booking.totalAmount,
        paidAmount: booking.paidAmount,
        balanceDue: booking.balanceDue,
      });
    }
  }, [booking?.totalAmount, booking?.paidAmount, booking?.balanceDue, isOpen]);

  if (!booking) {
    return null;
  }

  const handleClose = (open: boolean) => {
    // Only close if explicitly requested
    if (!open) {
      // Prevent closing if we're transitioning from early check-in modal
      if (isTransitioningFromModal) {
        // Don't close during transition - the transition flag will be cleared after drawer opens
        return;
      }
      // Prevent closing if early check-in modal is still open
      if (earlyCheckInModalOpen) {
        return;
      }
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

  const handleRecordPayment = async (payload: {
    amount: number;
    paymentMethod: string;
    notes?: string | null;
  }) => {
    if (!booking || !currentBookingData) {
      return;
    }

    setIsRecordingPayment(true);
    try {
      const result = await recordCheckInPayment(booking.bookingId, payload.amount, payload.paymentMethod, payload.notes || null);
      if (result.success && result.data) {
        // Update local state
        setCurrentBookingData({
          totalAmount: currentBookingData.totalAmount,
          paidAmount: result.data.paidAmount,
          balanceDue: result.data.balanceDue,
        });

        // Update booking object to reflect new payment (mutation for immediate UI update)
        if (booking) {
          booking.paidAmount = result.data.paidAmount;
          booking.balanceDue = result.data.balanceDue;
        }

        // Close modal and refresh booking data
        setIsPaymentModalOpen(false);
        if (onPaymentRecorded) {
          await onPaymentRecorded();
        }
      } else {
        alert(result.error || 'Failed to record payment');
      }
    } catch (error) {
      console.error('Error recording payment:', error);
      alert('An error occurred while recording payment. Please try again.');
    } finally {
      setIsRecordingPayment(false);
    }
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
      primaryGuestName: primaryGuestName.trim() !== (booking?.customerName ?? '').trim() ? primaryGuestName.trim() : undefined,
      primaryGuestDob: requirements.collectDobForPrimary && primaryGuestDob ? primaryGuestDob : undefined,
      primaryGuestAddress: requirements.collectAddressForPrimary && primaryGuestAddress ? primaryGuestAddress.trim() : undefined,
      primaryGuestIdType: shouldShowIdFields && shouldShowIdType && primaryGuestIdType ? primaryGuestIdType : undefined,
      primaryGuestIdNumber: shouldShowIdFields && primaryGuestIdNumber ? primaryGuestIdNumber.trim() : undefined,
      primaryGuestIdNotes: shouldShowIdNotes && shouldShowIdFields && idNotes ? idNotes.trim() : undefined,
      // Additional guests (booking-specific)
      additionalGuests: additionalGuestsData.length > 0 ? additionalGuestsData : undefined,
    });
  };

  // Format currency helper
  const formatCurrency = (amount: number) => {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount);
  };

  // Get current payment data (use currentBookingData if available, otherwise fallback to booking)
  const paymentData = currentBookingData || (booking
    ? {
        totalAmount: booking.totalAmount,
        paidAmount: booking.paidAmount,
        balanceDue: booking.balanceDue,
      }
    : null);

  return (
    <Drawer open={isOpen} onOpenChange={handleClose}>
      <DrawerContent className="bg-white/95 backdrop-blur-sm dark:bg-zinc-950/95">
        <DrawerHeader className="border-b border-border bg-white/60 px-6 py-5 dark:bg-zinc-900/70">
          <DrawerTitle className="text-lg font-semibold text-foreground">
            Check In Guest
          </DrawerTitle>
          <DrawerDescription className="text-sm text-muted-foreground">
            Confirm guest arrival details for this reservation.
          </DrawerDescription>
        </DrawerHeader>

        <DrawerBody className="px-6 py-5">
          <div className="space-y-6">
            {/* Booking Summary Panel */}
            {(() => {
              const bookingCode = booking.bookingCode ?? booking.bookingReference ?? null;
              const createdAt = (booking as any).createdAt as Date | undefined | null;
              const channelRaw = booking.source ?? null;

              const fullBookerName = (booking.bookedBy?.name?.trim()
                || booking.customerName?.trim()
                || '') as string;

              const shortenName = (name: string | undefined | null): string => {
                if (!name) {
                  return '';
                }
                const parts = name.split(/\s+/).filter(Boolean);
                if (parts.length === 0) {
                  return '';
                }
                if (parts.length === 1) {
                  return parts[0] ?? '';
                }
                const last = parts[1] ?? '';
                if (!last) {
                  return parts[0] ?? '';
                }
                return `${parts[0] ?? ''} ${last.charAt(0).toUpperCase()}.`;
              };

              const bookedByDisplay = shortenName(fullBookerName);

              const primaryNameSource = (primaryGuestName ?? booking.customerName ?? '').trim();
              const bookedBySomeoneElse = !!fullBookerName
                && !!primaryNameSource
                && fullBookerName.toLowerCase() !== primaryNameSource.toLowerCase();

              const formatDate = (value: Date | string | null | undefined): string => {
                if (!value) {
                  return '—';
                }
                const date = value instanceof Date ? value : new Date(value);
                if (Number.isNaN(date.getTime())) {
                  return '—';
                }
                return date.toLocaleDateString('en-US', {
                  year: 'numeric',
                  month: 'short',
                  day: 'numeric',
                });
              };

              const channel = channelRaw
                ? channelRaw.charAt(0).toUpperCase() + channelRaw.slice(1)
                : '—';

              return (
                <div className="space-y-1 rounded-md border border-gray-200 bg-gray-50 p-4">
                  <div className="mb-1 flex items-center justify-between">
                    <span className="text-sm font-semibold text-gray-900">
                      Booking summary
                    </span>
                    {bookedBySomeoneElse && (
                      <span className="ml-2 inline-block rounded-full bg-amber-100 px-2 py-0.5 text-[11px] text-amber-700">
                        Booked by someone else
                      </span>
                    )}
                  </div>
                  <div className="space-y-1 text-sm text-gray-600">
                    <div className="flex justify-between gap-3">
                      <span className="text-gray-500">Booking ID</span>
                      <span className="font-mono text-gray-800">
                        {bookingCode ?? '—'}
                      </span>
                    </div>
                    <div className="flex justify-between gap-3">
                      <span className="text-gray-500">Booked by</span>
                      <span className="text-gray-700">
                        {bookedByDisplay || '—'}
                      </span>
                    </div>
                    <div className="flex justify-between gap-3">
                      <span className="text-gray-500">Booked on</span>
                      <span className="text-gray-700">
                        {formatDate(createdAt as any)}
                      </span>
                    </div>
                    <div className="flex justify-between gap-3">
                      <span className="text-gray-500">Channel</span>
                      <span className="text-gray-700">
                        {channel}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })()}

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
              {shouldShowIdFields
                ? (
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
                          ID Number
                          {shouldShowIdType ? '' : ' (required)'}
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
                  )
                : (
                    <div className="text-xs text-muted-foreground">
                      ID fields are hidden (requirementLevel:
                      {' '}
                      {requirements.requirementLevel}
                      )
                    </div>
                  )}

              {/* Date of Birth for Primary Guest */}
              {requirements.collectDobForPrimary && (
                <div>
                  <Label className="mb-1 block text-sm font-medium text-foreground">Date of Birth</Label>
                  <DateInput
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
                          <DateInput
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

            {/* Payment Summary Card */}
            {paymentData && (
              <div className="rounded-lg border border-border bg-muted/30 p-4">
                <h4 className="mb-3 text-sm font-semibold text-foreground">Payment Summary</h4>
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-muted-foreground">Total Price:</span>
                    <span className="font-medium text-foreground">{formatCurrency(paymentData.totalAmount)}</span>
                  </div>
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-muted-foreground">Paid:</span>
                    <span className="font-medium text-foreground">{formatCurrency(paymentData.paidAmount)}</span>
                  </div>
                  <div className="flex items-center justify-between border-t border-border pt-2 text-sm">
                    <span className="text-muted-foreground">Balance Due:</span>
                    {paymentData.balanceDue > 0
                      ? (
                          <span className="font-semibold text-amber-600 dark:text-amber-500">
                            {formatCurrency(paymentData.balanceDue)}
                          </span>
                        )
                      : (
                          <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-semibold text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400">
                            ✓ Fully Paid
                          </span>
                        )}
                  </div>
                </div>
              </div>
            )}

            {/* Record Payment Button - Only show if balance > 0 */}
            {paymentData && paymentData.balanceDue > 0 && (
              <div className="rounded-lg border border-border bg-muted/20 p-4">
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => setIsPaymentModalOpen(true)}
                  className="w-full"
                >
                  Record Payment
                </Button>
              </div>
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

      {/* Record Payment Modal */}
      {paymentData && (
        <RecordPaymentModal
          isOpen={isPaymentModalOpen}
          onClose={() => setIsPaymentModalOpen(false)}
          onRecord={handleRecordPayment}
          balanceDue={paymentData.balanceDue}
          totalAmount={paymentData.totalAmount}
          paidAmount={paymentData.paidAmount}
          isProcessing={isRecordingPayment}
        />
      )}
    </Drawer>
  );
}

type CheckOutDrawerProps = {
  isOpen: boolean;
  booking: SchedulerBooking | null;
  onClose: () => void;
  onSubmit: (payload: { balanceCollected: number; damageFees: number; damageDescription?: string; finalNotes?: string }) => void;
  isSaving: boolean;
  onPaymentRecorded?: () => Promise<void>;
};

type CheckOutAdjustment = {
  id: string;
  type: 'charge' | 'discount';
  description: string;
  amount: number;
  reason?: string;
  addedAt: string;
};

function CheckOutDrawer({
  isOpen,
  booking,
  onClose,
  onSubmit,
  isSaving,
  onPaymentRecorded,
}: CheckOutDrawerProps) {
  // Payment state
  const [isPaymentModalOpen, setIsPaymentModalOpen] = useState(false);
  const [isRecordingPayment, setIsRecordingPayment] = useState(false);

  // Charge/Discount state
  const [showAddCharge, setShowAddCharge] = useState(false);
  const [showAddDiscount, setShowAddDiscount] = useState(false);
  const [chargeDescription, setChargeDescription] = useState('');
  const [chargeAmount, setChargeAmount] = useState('');
  const [discountReason, setDiscountReason] = useState('goodwill');
  const [discountAmount, setDiscountAmount] = useState('');
  const [isAddingCharge, setIsAddingCharge] = useState(false);

  // Final notes
  const [finalNotes, setFinalNotes] = useState('');

  // Current booking data (updated after charges/payments)
  const [currentBookingData, setCurrentBookingData] = useState<{
    totalAmount: number;
    paidAmount: number;
    balanceDue: number;
    adjustments: CheckOutAdjustment[];
  } | null>(null);

  // Calculate nights stayed
  const nightsStayed = useMemo(() => {
    if (!booking) {
      return 0;
    }
    const checkIn = booking.checkInDate || booking.start;
    const checkOut = booking.checkOutDate || new Date();
    if (!checkIn || !checkOut) {
      return 0;
    }
    const diffTime = checkOut.getTime() - checkIn.getTime();
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    return Math.max(1, diffDays);
  }, [booking]);

  // Calculate room charges breakdown
  const roomCharges = useMemo(() => {
    if (!booking) {
      return [];
    }
    const baseRate = booking.totalAmount / Math.max(1, nightsStayed);
    return Array.from({ length: nightsStayed }, (_, i) => ({
      night: i + 1,
      amount: baseRate,
    }));
  }, [booking, nightsStayed]);

  // Get adjustments from booking meta (accessing via any since meta is not in type but exists in data)
  const adjustments = useMemo(() => {
    if (!booking) {
      return [];
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const bookingWithMeta = booking as any;
    const meta = (bookingWithMeta.meta ?? {}) as Record<string, unknown>;
    const checkoutAdjustments = Array.isArray(meta.checkout_adjustments)
      ? meta.checkout_adjustments as CheckOutAdjustment[]
      : [];
    return checkoutAdjustments;
  }, [booking]);

  // Initialize state when drawer opens
  useEffect(() => {
    if (isOpen && booking) {
      setCurrentBookingData({
        totalAmount: booking.totalAmount,
        paidAmount: booking.paidAmount,
        balanceDue: booking.balanceDue,
        adjustments,
      });
      setFinalNotes('');
      setShowAddCharge(false);
      setShowAddDiscount(false);
      setChargeDescription('');
      setChargeAmount('');
      setDiscountAmount('');
    } else if (!isOpen) {
      setFinalNotes('');
      setCurrentBookingData(null);
    }
  }, [booking, isOpen, adjustments]);

  // Update when booking changes
  useEffect(() => {
    if (booking && isOpen) {
      setCurrentBookingData((prev) => {
        if (!prev) {
          return null;
        }
        return {
          totalAmount: booking.totalAmount,
          paidAmount: booking.paidAmount,
          balanceDue: booking.balanceDue,
          adjustments,
        };
      });
    }
  }, [booking?.totalAmount, booking?.paidAmount, booking?.balanceDue, adjustments, isOpen]);

  // Calculate payment data (must be before early return)
  const paymentData = useMemo(() => {
    if (!booking) {
      return {
        totalAmount: 0,
        paidAmount: 0,
        balanceDue: 0,
        adjustments: [],
      };
    }
    return currentBookingData || {
      totalAmount: booking.totalAmount,
      paidAmount: booking.paidAmount,
      balanceDue: booking.balanceDue,
      adjustments: [],
    };
  }, [booking, currentBookingData]);

  // Calculate base total (before adjustments) - must be before early return
  const _baseTotal = useMemo(() => {
    let base = paymentData.totalAmount;
    for (const adj of paymentData.adjustments) {
      if (adj.type === 'charge') {
        base -= adj.amount;
      } else {
        base += adj.amount;
      }
    }
    return Math.max(0, base);
  }, [paymentData.totalAmount, paymentData.adjustments]);

  // Calculate extras total - must be before early return
  const extrasTotal = useMemo(() => {
    return paymentData.adjustments
      .filter(adj => adj.type === 'charge')
      .reduce((sum, adj) => sum + adj.amount, 0);
  }, [paymentData.adjustments]);

  // Calculate discounts total - must be before early return
  const discountsTotal = useMemo(() => {
    return paymentData.adjustments
      .filter(adj => adj.type === 'discount')
      .reduce((sum, adj) => sum + adj.amount, 0);
  }, [paymentData.adjustments]);

  if (!booking) {
    return null;
  }

  const handleClose = (open: boolean) => {
    if (!open) {
      onClose();
    }
  };

  const formatCurrency = (amount: number) => {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount);
  };

  const handleAddCharge = async () => {
    if (!booking || !chargeDescription.trim() || !chargeAmount) {
      return;
    }

    const amount = Number.parseFloat(chargeAmount);
    if (!Number.isFinite(amount) || amount <= 0) {
      alert('Please enter a valid charge amount');
      return;
    }

    setIsAddingCharge(true);
    try {
      const result = await addCheckOutCharge(booking.bookingId, {
        type: 'charge',
        description: chargeDescription.trim(),
        amount,
      });

      if (result.success && result.data) {
        setCurrentBookingData(prev => prev
          ? {
              ...prev,
              totalAmount: result.data!.totalAmount,
              balanceDue: result.data!.balanceDue,
              adjustments: [...prev.adjustments, result.data!.adjustment as CheckOutAdjustment],
            }
          : null);

        // Update booking object
        booking.totalAmount = result.data.totalAmount;
        booking.balanceDue = result.data.balanceDue;

        setChargeDescription('');
        setChargeAmount('');
        setShowAddCharge(false);

        // Refresh booking data
        if (onPaymentRecorded) {
          await onPaymentRecorded();
        }
      } else {
        alert(result.error || 'Failed to add charge');
      }
    } catch (error) {
      console.error('Error adding charge:', error);
      alert('An error occurred while adding charge. Please try again.');
    } finally {
      setIsAddingCharge(false);
    }
  };

  const handleAddDiscount = async () => {
    if (!booking || !discountAmount) {
      return;
    }

    const amount = Number.parseFloat(discountAmount);
    if (!Number.isFinite(amount) || amount <= 0) {
      alert('Please enter a valid discount amount');
      return;
    }

    setIsAddingCharge(true);
    try {
      const result = await addCheckOutCharge(booking.bookingId, {
        type: 'discount',
        description: `Discount (${discountReason})`,
        amount,
        reason: discountReason,
      });

      if (result.success && result.data) {
        setCurrentBookingData(prev => prev
          ? {
              ...prev,
              totalAmount: result.data!.totalAmount,
              balanceDue: result.data!.balanceDue,
              adjustments: [...prev.adjustments, result.data!.adjustment as CheckOutAdjustment],
            }
          : null);

        booking.totalAmount = result.data.totalAmount;
        booking.balanceDue = result.data.balanceDue;

        setDiscountAmount('');
        setShowAddDiscount(false);

        if (onPaymentRecorded) {
          await onPaymentRecorded();
        }
      } else {
        alert(result.error || 'Failed to add discount');
      }
    } catch (error) {
      console.error('Error adding discount:', error);
      alert('An error occurred while adding discount. Please try again.');
    } finally {
      setIsAddingCharge(false);
    }
  };

  const handleRemoveAdjustment = async (adjustmentId: string) => {
    if (!booking) {
      return;
    }

    setIsAddingCharge(true);
    try {
      const result = await removeCheckOutCharge(booking.bookingId, adjustmentId);
      if (result.success && result.data) {
        setCurrentBookingData(prev => prev
          ? {
              ...prev,
              totalAmount: result.data!.totalAmount,
              balanceDue: result.data!.balanceDue,
              adjustments: prev.adjustments.filter(adj => adj.id !== adjustmentId),
            }
          : null);

        booking.totalAmount = result.data.totalAmount;
        booking.balanceDue = result.data.balanceDue;

        if (onPaymentRecorded) {
          await onPaymentRecorded();
        }
      } else {
        alert(result.error || 'Failed to remove adjustment');
      }
    } catch (error) {
      console.error('Error removing adjustment:', error);
      alert('An error occurred while removing adjustment. Please try again.');
    } finally {
      setIsAddingCharge(false);
    }
  };

  const handleRecordPayment = async (payload: {
    amount: number;
    paymentMethod: string;
    notes?: string | null;
  }) => {
    if (!booking || !currentBookingData) {
      return;
    }

    setIsRecordingPayment(true);
    try {
      const result = await recordCheckOutPayment(booking.bookingId, payload.amount, payload.paymentMethod, payload.notes || null);
      if (result.success && result.data) {
        setCurrentBookingData({
          ...currentBookingData,
          paidAmount: result.data.paidAmount,
          balanceDue: result.data.balanceDue,
        });

        booking.paidAmount = result.data.paidAmount;
        booking.balanceDue = result.data.balanceDue;

        // Close modal
        setIsPaymentModalOpen(false);

        if (onPaymentRecorded) {
          await onPaymentRecorded();
        }
      } else {
        alert(result.error || 'Failed to record payment');
      }
    } catch (error) {
      console.error('Error recording payment:', error);
      alert('An error occurred while recording payment. Please try again.');
    } finally {
      setIsRecordingPayment(false);
    }
  };

  const handleSubmit = () => {
    // Final balance collection is handled by the payment section
    // Just submit with final notes
    onSubmit({
      balanceCollected: 0, // Payments are recorded separately
      damageFees: 0, // Charges are added separately
      finalNotes: finalNotes.trim() || undefined,
    });
  };

  const formatDate = (date: Date | null) => {
    if (!date) {
      return '—';
    }
    return date.toLocaleDateString('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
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
            Finalise departure and collect payment.
          </DrawerDescription>
        </DrawerHeader>

        <DrawerBody className="px-6 py-5">
          <div className="space-y-6">
            {/* Section 1: Guest & Stay Summary */}
            <div className="rounded-lg border border-border bg-muted/30 p-4">
              <h4 className="mb-3 text-sm font-semibold text-foreground">Guest & Stay Summary</h4>
              <div className="space-y-2 text-sm">
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Guest:</span>
                  <span className="font-medium text-foreground">{booking.customerName}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Room:</span>
                  <span className="font-medium text-foreground">{booking.roomLabel || booking.serviceName}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Check-in:</span>
                  <span className="font-medium text-foreground">{formatDate(booking.checkInDate || booking.start)}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Check-out:</span>
                  <span className="font-medium text-foreground">{formatDate(booking.checkOutDate || new Date())}</span>
                </div>
                <div className="flex items-center justify-between border-t border-border pt-2">
                  <span className="text-muted-foreground">Nights:</span>
                  <span className="font-semibold text-foreground">
                    {nightsStayed}
                    {' '}
                    {nightsStayed === 1 ? 'night' : 'nights'}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Status:</span>
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-blue-100 px-2 py-0.5 text-xs font-semibold text-blue-700 dark:bg-blue-900/30 dark:text-blue-400">
                    In-House
                  </span>
                </div>
              </div>
            </div>

            {/* Section 2: Charges (Read-Only) */}
            <div className="rounded-lg border border-border bg-muted/30 p-4">
              <h4 className="mb-3 text-sm font-semibold text-foreground">Charges</h4>
              <div className="space-y-3">
                {/* Room Charges */}
                {roomCharges.length > 0 && (
                  <div>
                    <div className="mb-1 text-xs font-medium text-muted-foreground">Room Charges</div>
                    <div className="space-y-1">
                      {roomCharges.map((charge, idx) => (
                        <div key={idx} className="flex items-center justify-between text-sm">
                          <span className="text-foreground">
                            Night
                            {charge.night}
                          </span>
                          <span className="text-right font-medium text-foreground">{formatCurrency(charge.amount)}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Extras */}
                {extrasTotal > 0 && (
                  <div>
                    <div className="mb-1 text-xs font-medium text-muted-foreground">Extras</div>
                    <div className="space-y-1">
                      {paymentData.adjustments
                        .filter(adj => adj.type === 'charge')
                        .map(adj => (
                          <div key={adj.id} className="flex items-center justify-between text-sm">
                            <span className="text-foreground">{adj.description}</span>
                            <span className="text-right font-medium text-foreground">{formatCurrency(adj.amount)}</span>
                          </div>
                        ))}
                    </div>
                  </div>
                )}

                {/* Discounts */}
                {discountsTotal > 0 && (
                  <div>
                    <div className="mb-1 text-xs font-medium text-muted-foreground">Discounts</div>
                    <div className="space-y-1">
                      {paymentData.adjustments
                        .filter(adj => adj.type === 'discount')
                        .map(adj => (
                          <div key={adj.id} className="flex items-center justify-between text-sm text-emerald-600 dark:text-emerald-400">
                            <span>{adj.description}</span>
                            <span className="text-right font-medium">
                              -
                              {formatCurrency(adj.amount)}
                            </span>
                          </div>
                        ))}
                    </div>
                  </div>
                )}

                {/* Total Charges */}
                <div className="border-t border-border pt-2">
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-semibold text-foreground">Total Charges</span>
                    <span className="text-lg font-bold text-foreground">{formatCurrency(paymentData.totalAmount)}</span>
                  </div>
                </div>
              </div>
            </div>

            {/* Section 3: Manage Extras & Adjustments */}
            <div className="rounded-lg border border-border bg-muted/20 p-4">
              <h4 className="mb-3 text-sm font-semibold text-foreground">Manage Extras & Adjustments</h4>
              <div className="space-y-3">
                {/* Add Charge */}
                {!showAddCharge
                  ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => setShowAddCharge(true)}
                        className="w-full"
                      >
                        + Add Charge
                      </Button>
                    )
                  : (
                      <div className="space-y-2 rounded-md border border-border bg-background p-3">
                        <div>
                          <Label className="mb-1 block text-xs font-medium text-foreground">Description</Label>
                          <Input
                            type="text"
                            value={chargeDescription}
                            onChange={e => setChargeDescription(e.target.value)}
                            placeholder="e.g., Mini-bar, Late checkout"
                            className="text-sm"
                          />
                        </div>
                        <div>
                          <Label className="mb-1 block text-xs font-medium text-foreground">Amount</Label>
                          <Input
                            type="number"
                            min="0.01"
                            step="0.01"
                            value={chargeAmount}
                            onChange={e => setChargeAmount(e.target.value)}
                            placeholder="0.00"
                            className="text-sm"
                          />
                        </div>
                        <div className="flex gap-2">
                          <Button
                            type="button"
                            variant="default"
                            size="sm"
                            onClick={handleAddCharge}
                            disabled={isAddingCharge || !chargeDescription.trim() || !chargeAmount}
                            className="flex-1"
                          >
                            {isAddingCharge ? 'Adding…' : 'Add'}
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => {
                              setShowAddCharge(false);
                              setChargeDescription('');
                              setChargeAmount('');
                            }}
                            className="flex-1"
                          >
                            Cancel
                          </Button>
                        </div>
                      </div>
                    )}

                {/* Add Discount */}
                {!showAddDiscount
                  ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => setShowAddDiscount(true)}
                        className="w-full"
                      >
                        + Add Discount
                      </Button>
                    )
                  : (
                      <div className="space-y-2 rounded-md border border-border bg-background p-3">
                        <div>
                          <Label className="mb-1 block text-xs font-medium text-foreground">Reason</Label>
                          <select
                            value={discountReason}
                            onChange={e => setDiscountReason(e.target.value)}
                            className="h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"
                          >
                            <option value="goodwill">Goodwill</option>
                            <option value="manual">Manual</option>
                            <option value="corporate">Corporate</option>
                          </select>
                        </div>
                        <div>
                          <Label className="mb-1 block text-xs font-medium text-foreground">Amount</Label>
                          <Input
                            type="number"
                            min="0.01"
                            step="0.01"
                            value={discountAmount}
                            onChange={e => setDiscountAmount(e.target.value)}
                            placeholder="0.00"
                            className="text-sm"
                          />
                        </div>
                        <div className="flex gap-2">
                          <Button
                            type="button"
                            variant="default"
                            size="sm"
                            onClick={handleAddDiscount}
                            disabled={isAddingCharge || !discountAmount}
                            className="flex-1"
                          >
                            {isAddingCharge ? 'Adding…' : 'Add'}
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => {
                              setShowAddDiscount(false);
                              setDiscountAmount('');
                            }}
                            className="flex-1"
                          >
                            Cancel
                          </Button>
                        </div>
                      </div>
                    )}

                {/* List of adjustments with remove buttons */}
                {paymentData.adjustments.length > 0 && (
                  <div className="mt-3 space-y-2">
                    {paymentData.adjustments.map(adj => (
                      <div key={adj.id} className="flex items-center justify-between rounded-md border border-border bg-background px-3 py-2 text-sm">
                        <div className="flex-1">
                          <div className="font-medium text-foreground">{adj.description}</div>
                          {adj.reason && (
                            <div className="text-xs text-muted-foreground">{adj.reason}</div>
                          )}
                        </div>
                        <div className="flex items-center gap-2">
                          <span className={`font-medium ${adj.type === 'discount' ? 'text-emerald-600 dark:text-emerald-400' : 'text-foreground'}`}>
                            {adj.type === 'discount' ? '-' : '+'}
                            {formatCurrency(adj.amount)}
                          </span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => handleRemoveAdjustment(adj.id)}
                            disabled={isAddingCharge}
                            className="size-6 p-0 text-red-600 hover:text-red-700 dark:text-red-400"
                          >
                            ×
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Section 4: Payment Summary + Receive Payment */}
            <div className="rounded-lg border border-border bg-muted/30 p-4">
              <h4 className="mb-3 text-sm font-semibold text-foreground">Payment Summary</h4>
              <div className="space-y-2 text-sm">
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Total Charges:</span>
                  <span className="font-medium text-foreground">{formatCurrency(paymentData.totalAmount)}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Paid so far:</span>
                  <span className="font-medium text-foreground">{formatCurrency(paymentData.paidAmount)}</span>
                </div>
                <div className="flex items-center justify-between border-t border-border pt-2">
                  <span className="text-muted-foreground">Balance due:</span>
                  {paymentData.balanceDue > 0
                    ? (
                        <span className="font-semibold text-amber-600 dark:text-amber-500">
                          {formatCurrency(paymentData.balanceDue)}
                        </span>
                      )
                    : (
                        <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-semibold text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400">
                          ✓ Fully Paid
                        </span>
                      )}
                </div>
              </div>

              {/* Record Payment Button */}
              {paymentData.balanceDue > 0 && (
                <div className="mt-4">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => setIsPaymentModalOpen(true)}
                    className="w-full"
                  >
                    Record Payment
                  </Button>
                </div>
              )}
            </div>

            {/* Section 5: Final Notes */}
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
          <Button onClick={handleSubmit} disabled={isSaving || !booking.customerName}>
            {isSaving ? 'Checking out…' : 'Complete Check-Out'}
          </Button>
        </DrawerFooter>
      </DrawerContent>

      {/* Record Payment Modal */}
      {paymentData && (
        <RecordPaymentModal
          isOpen={isPaymentModalOpen}
          onClose={() => setIsPaymentModalOpen(false)}
          onRecord={handleRecordPayment}
          balanceDue={paymentData.balanceDue}
          totalAmount={paymentData.totalAmount}
          paidAmount={paymentData.paidAmount}
          isProcessing={isRecordingPayment}
        />
      )}
    </Drawer>
  );
}
