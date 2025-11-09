'use client';
import React, { useEffect, useState } from 'react';

import FAQsForm from '@/features/onboarding/FAQsForm';
import GeneralAvailabilityForm from '@/features/onboarding/GeneralAvailabilityForm';
import HotelAvailabilityForm from '@/features/onboarding/HotelAvailabilityForm';
import PaymentMethodsForm from '@/features/onboarding/PaymentMethodsForm';
import ProfileForm from '@/features/onboarding/ProfileForm';
import RoomExtrasForm from '@/features/onboarding/RoomExtrasForm';
import RoomTypeForm from '@/features/onboarding/RoomTypeForm';
import ServicesForm from '@/features/onboarding/ServicesForm';

import type {
  Appointment,
  Period,
  RefundItem,
  ReportsFilter,
  ReportsPeriod,
  SettingsTab,
  WalkInForm,
  WebhookEvent,
} from '../business-dashboard.types';
import { WalkInModal } from './WalkInModal';

export function BusinessDashboardTabs(props: {
  activeSection: 'dashboard' | 'payments' | 'reports' | 'settings';
  setActiveSection: (s: 'dashboard' | 'payments' | 'reports' | 'settings') => void;
  activePaymentsTab: 'overview' | 'refunds';
  setActivePaymentsTab: (tab: 'overview' | 'refunds') => void;
  activeSettingsTab: SettingsTab;
  setActiveSettingsTab: (t: SettingsTab) => void;
  refunds: { pending: RefundItem[]; processed: RefundItem[]; failed: RefundItem[] };
  refundsLoading?: boolean;
  refundFilter: 'pending' | 'processed' | 'failed';
  setRefundFilter: (status: 'pending' | 'processed' | 'failed') => void;
  refundMetrics: {
    pendingCount: number;
    pendingAmount: number;
    processedCount7d: number;
    processedAmount7d: number;
    failedCount7d: number;
  };
  refundDrawer: { open: boolean; item?: RefundItem };
  onOpenRefundDrawer: (item: RefundItem) => void;
  onCloseRefundDrawer: () => void;
  onMarkRefundProcessed: (cancellationId: number, processorRef?: string, note?: string) => void;
  onCopyRefundMemo: (item: RefundItem) => void;
  webhookEvents: WebhookEvent[];
  webhookLoading?: boolean;
  webhookNextCursor?: number;
  onRefreshWebhooks: () => void;
  onLoadMoreWebhooks: () => void;
  paymentHealth: { outstandingCount: number; lastSyncedAt: string | null };
  paymentHealthLoading?: boolean;
  showAdvancedReconciliation: boolean;
  onToggleAdvancedReconciliation: () => void;
  completedAppointments: Appointment[];
  upcomingAppointments: Appointment[];
  cancelledAppointments: Appointment[];
  transactions: Array<{ id: number; title: string; customer: string; amount: number; status: 'Completed' | 'Pending' | 'Failed'; method: string; type: 'payment' | 'refund'; reason?: string }>;
  onMarkAsNoShow: (id: number) => void;
  onRevertNoShow: (id: number) => void;
  onCollectBalance: (id: number) => void;
  dashboardStats: {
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
  };
  paymentStats: {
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
  };
  loading?: boolean;
  revenuePeriod: Period;
  setRevenuePeriod: (p: Period) => void;
  reportsPeriod: ReportsPeriod;
  setReportsPeriod: (p: ReportsPeriod) => void;
  reportsFilter: ReportsFilter;
  setReportsFilter: (f: ReportsFilter) => void;
  customDateRange: { startDate: string; endDate: string };
  handleCustomDateChange: (field: 'startDate' | 'endDate', value: string) => void;
  handleCustomSearch: () => void;
  appointmentsWithBalance: Appointment[];
  totalOutstandingBalances: number;
  showWalkInModal: boolean;
  walkInForm: WalkInForm;
  onOpenWalkInModal: () => void;
  onCloseWalkInModal: () => void;
  onSaveWalkIn: () => void;
  onSetWalkIn: (field: keyof WalkInForm, value: string) => void;
  getFilteredTransactions: () => Array<{ id: number; date: string; service: string; method: string; amount: number; type: string }>;
  getFilteredSummary: () => { totalRevenue: number; appointments: number; refunds: number };
  exportToCSV: (period: ReportsPeriod, filter: ReportsFilter, custom: { startDate: string; endDate: string }) => void;
  reportsLoading?: boolean;
  reportsSummary?: { totalRevenue: number; appointments: number; refunds: number };
}) {
  const {
    activeSection,
    setActiveSection,
    activePaymentsTab,
    setActivePaymentsTab,
    activeSettingsTab,
    setActiveSettingsTab,
    refunds,
    refundsLoading = false,
    refundFilter,
    setRefundFilter,
    refundMetrics,
    refundDrawer,
    onOpenRefundDrawer,
    onCloseRefundDrawer,
    onMarkRefundProcessed,
    onCopyRefundMemo,
    webhookEvents,
    webhookLoading = false,
    webhookNextCursor,
    onRefreshWebhooks,
    onLoadMoreWebhooks,
    paymentHealth,
    paymentHealthLoading = false,
    showAdvancedReconciliation,
    onToggleAdvancedReconciliation,
    completedAppointments,
    upcomingAppointments,
    cancelledAppointments,
    transactions,
    onMarkAsNoShow,
    onRevertNoShow,
    onCollectBalance,
    dashboardStats,
    paymentStats,
    loading = false,
    revenuePeriod,
    setRevenuePeriod,
    reportsPeriod,
    setReportsPeriod,
    reportsFilter,
    setReportsFilter,
    customDateRange,
    handleCustomDateChange,
    handleCustomSearch,
    appointmentsWithBalance,
    totalOutstandingBalances,
    showWalkInModal,
    walkInForm,
    onOpenWalkInModal,
    onCloseWalkInModal,
    onSaveWalkIn,
    onSetWalkIn,
    getFilteredTransactions,
    getFilteredSummary,
    exportToCSV,
    reportsLoading = false,
    reportsSummary,
  } = props;

  // Load business category to determine which forms to show
  const [businessCategory, setBusinessCategory] = useState<string | null>(null);
  const [isLoadingCategory, setIsLoadingCategory] = useState(true);
  const [webhookDetail, setWebhookDetail] = useState<WebhookEvent | null>(null);

  useEffect(() => {
    const loadBusinessCategory = async () => {
      try {
        const { loadOrganization } = await import('@/app/actions/organization');
        const result = await loadOrganization();
        if (result.success && result.data?.businessCategory) {
          setBusinessCategory(result.data.businessCategory);
          console.log('[BusinessDashboardTabs] Loaded business category:', result.data.businessCategory);
        }
      } catch (error) {
        console.error('Error loading business category:', error);
      } finally {
        setIsLoadingCategory(false);
      }
    };

    loadBusinessCategory();
  }, []);

  // Check if business category is hospitality/accommodation related
  // Handles variations: "Hospitality & Accommodation", "hospitality", "Accommodation", etc.
  const isHospitality = businessCategory
    ? businessCategory.toLowerCase().includes('hospitality')
    || businessCategory.toLowerCase().includes('accommodation')
    : false;

  const filteredRefunds = refunds[refundFilter] ?? [];
  const refCurrency
    = filteredRefunds[0]?.refundCurrency
    || refunds.pending[0]?.refundCurrency
    || refunds.processed[0]?.refundCurrency
    || refunds.failed[0]?.refundCurrency
    || 'USD';
  const drawerItem = refundDrawer.item;
  const mismatchedEvents = webhookEvents.filter(event => !(event.matched ?? Boolean(event.matchedBookingCode)));
  const sparklineData = paymentStats.revenueTrends.daily?.slice(-10) ?? [];

  const formatCurrency = (amount: number, currency?: string) => {
    const curr = currency || refCurrency || 'USD';
    try {
      return new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency: curr,
      }).format(Number.isFinite(amount) ? amount : 0);
    } catch (error) {
      return `${curr} ${amount.toFixed(2)}`;
    }
  };

  const formatDateTime = (iso: string | undefined) => {
    if (!iso) {
      return '—';
    }
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) {
      return '—';
    }
    return date.toLocaleString();
  };

  const shortId = (id: string) => {
    if (!id) {
      return '—';
    }
    return id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
  };

  const paymentHealthIsHealthy = paymentHealth.outstandingCount === 0;
  const paymentHealthStatusLabel = paymentHealthLoading
    ? 'Checking…'
    : paymentHealthIsHealthy
      ? 'All synced with Stripe'
      : `${paymentHealth.outstandingCount} ${paymentHealth.outstandingCount === 1 ? 'payment needs a quick check' : 'payments need a quick check'}`;
  const paymentHealthLastChecked = paymentHealthLoading
    ? 'Checking…'
    : paymentHealth.lastSyncedAt
      ? formatDateTime(paymentHealth.lastSyncedAt)
      : 'Not yet checked';

  const handleMarkProcessedClick = (item: RefundItem) => {
    if (item.refundStatus !== 'pending') {
      return;
    }
    const confirmUpdate = window.confirm('Mark this refund as processed? This updates your records only.');
    if (!confirmUpdate) {
      return;
    }
    const processorRefInput = window.prompt('Processor reference (optional)', item.processorRef || '') || undefined;
    const noteInput = window.prompt('Add note (optional)') || undefined;
    onMarkRefundProcessed(item.cancellationId, processorRefInput || undefined, noteInput || undefined);
  };

  const handleCopyRefundDetails = async (item?: RefundItem) => {
    if (!item) {
      return;
    }
    const payload = JSON.stringify(item, null, 2);
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(payload);
      } else {
        throw new Error('Clipboard not available');
      }
    } catch (error) {
      console.error('Failed to copy refund details:', error);
    }
  };

  const Sparkline = ({ data }: { data: number[] }) => {
    if (!data || data.length === 0) {
      return (
        <div className="flex h-20 items-center justify-center rounded-md bg-muted text-xs text-muted-foreground">
          No trend data
        </div>
      );
    }
    const width = 160;
    const height = 80;
    const min = Math.min(...data);
    const max = Math.max(...data);
    const range = Math.max(1, max - min);
    const stepX = width / Math.max(data.length - 1, 1);
    const points = data.map((value, index) => {
      const x = index * stepX;
      const y = height - ((value - min) / range) * height;
      return `${x},${y}`;
    });
    const path = `M ${points.join(' L ')}`;
    return (
      <svg viewBox={`0 0 ${width} ${height}`} className="h-20 w-full">
        <polyline
          fill="none"
          stroke="hsl(var(--primary))"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          points={points.join(' ')}
        />
      </svg>
    );
  };

  const LineChart = ({ data, height = 240 }: { data: number[]; height?: number }) => {
    const width = 800;
    const paddingX = 24;
    const paddingY = 24;
    const minVal = Math.min(...data);
    const maxVal = Math.max(...data);
    const range = Math.max(1, maxVal - minVal);
    const stepX = (width - paddingX * 2) / (data.length - 1);
    const points = data.map((v, i) => {
      const x = paddingX + i * stepX;
      const y = paddingY + (1 - (v - minVal) / range) * (height - paddingY * 2);
      return `${x},${y}`;
    });
    const path = `M ${points.join(' L ')}`;
    const area = `${path} L ${width - paddingX},${height - paddingY} L ${paddingX},${height - paddingY} Z`;
    return (
      <svg viewBox={`0 0 ${width} ${height}`} className="h-60 w-full">
        <defs>
          <linearGradient id="revGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="hsl(var(--primary))" stopOpacity="0.25" />
            <stop offset="100%" stopColor="hsl(var(--primary))" stopOpacity="0.05" />
          </linearGradient>
        </defs>
        <line x1={paddingX} y1={height - paddingY} x2={width - paddingX} y2={height - paddingY} stroke="hsl(var(--muted-foreground))" strokeOpacity="0.25" />
        <line x1={paddingX} y1={paddingY} x2={paddingX} y2={height - paddingY} stroke="hsl(var(--muted-foreground))" strokeOpacity="0.25" />
        <path d={area} fill="url(#revGrad)" />
        <path d={path} fill="none" stroke="hsl(var(--primary))" strokeWidth={2} />
      </svg>
    );
  };

  // Use real revenue trends data or fallback to empty arrays
  const revenueSeries: Record<Period, number[]> = {
    daily: paymentStats.revenueTrends.daily.length > 0 ? paymentStats.revenueTrends.daily : [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    weekly: paymentStats.revenueTrends.weekly.length > 0 ? paymentStats.revenueTrends.weekly : [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    monthly: paymentStats.revenueTrends.monthly.length > 0 ? paymentStats.revenueTrends.monthly : [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  };

  // Base classes for sections
  const getSectionClasses = (isActive: boolean, base: string) => {
    return isActive ? base : `${base} hidden`;
  };

  const baseSectionClasses = 'space-y-6 relative z-10 bg-card border border-border rounded-xl p-6 shadow-xl';
  const settingsBaseClasses = 'flex space-x-6 relative z-10 bg-card border border-border rounded-xl p-6 shadow-xl';

  const dashboardClasses = getSectionClasses(activeSection === 'dashboard', baseSectionClasses);
  const paymentsClasses = getSectionClasses(activeSection === 'payments', baseSectionClasses);
  const reportsClasses = getSectionClasses(activeSection === 'reports', baseSectionClasses);
  const settingsClasses = getSectionClasses(activeSection === 'settings', settingsBaseClasses);

  return (
    <>
      {/* Dashboard section - Keep mounted at all times */}
      <div className={dashboardClasses}>
        <h2 className="text-xl font-semibold text-foreground">Dashboard Overview</h2>

        {loading
          ? (
              <div className="py-8 text-center">
                <p className="text-muted-foreground">Loading dashboard data...</p>
              </div>
            )
          : (
              <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-5">
                <div className="rounded-lg border border-green-200 bg-gradient-to-br from-green-50 to-green-100 p-6">
                  <h3 className="mb-2 text-sm font-medium text-green-700">Today's Revenue</h3>
                  <p className="text-3xl font-bold text-green-800">
                    $
                    {dashboardStats.todayRevenue.toFixed(2)}
                  </p>
                  <p className="mt-1 text-sm text-green-600">
                    {dashboardStats.revenueChange > 0 ? '+' : ''}
                    {dashboardStats.revenueChange.toFixed(1)}
                    % from yesterday
                  </p>
                </div>

                <div className="rounded-lg border border-blue-200 bg-gradient-to-br from-blue-50 to-blue-100 p-6">
                  <h3 className="mb-2 text-sm font-medium text-blue-700">Active Staff</h3>
                  <p className="text-3xl font-bold text-blue-800">{dashboardStats.activeStaffCount}</p>
                  <p className="mt-1 text-sm text-blue-600">All available</p>
                </div>

                <div className="rounded-lg border border-purple-200 bg-gradient-to-br from-purple-50 to-purple-100 p-6">
                  <h3 className="mb-2 text-sm font-medium text-purple-700">Today's Appointments</h3>
                  <p className="text-3xl font-bold text-purple-800">{dashboardStats.todayAppointmentsCount}</p>
                  <p className="mt-1 text-sm text-purple-600">
                    {dashboardStats.completedCount}
                    {' '}
                    completed,
                    {' '}
                    {dashboardStats.upcomingCount}
                    {' '}
                    upcoming
                  </p>
                </div>

                <div className="rounded-lg border border-orange-200 bg-gradient-to-br from-orange-50 to-orange-100 p-6">
                  <h3 className="mb-2 text-sm font-medium text-orange-700">Outstanding Balances</h3>
                  <p className="text-3xl font-bold text-orange-800">
                    $
                    {dashboardStats.outstandingBalancesAmount.toFixed(2)}
                  </p>
                  <p className="mt-1 text-sm text-orange-600">
                    {dashboardStats.outstandingBalancesCount}
                    {' '}
                    appointments with balance due
                  </p>
                </div>

                <div className="rounded-lg border border-red-200 bg-gradient-to-br from-red-50 to-red-100 p-6">
                  <h3 className="mb-2 text-sm font-medium text-red-700">Cancellations</h3>
                  <p className="text-3xl font-bold text-red-800">{dashboardStats.cancellationsCount}</p>
                  <p className="mt-1 text-sm text-red-600">
                    {dashboardStats.noShowCount}
                    {' '}
                    no-show,
                    {' '}
                    {dashboardStats.cancelledCount}
                    {' '}
                    cancelled
                  </p>
                </div>
              </div>
            )}

        {appointmentsWithBalance.length > 0 && (
          <div className="rounded-lg border border-border bg-card p-6">
            <h3 className="mb-4 text-lg font-semibold text-foreground">Outstanding Balances</h3>
            <div className="space-y-3">
              {appointmentsWithBalance.map(appointment => (
                <div key={appointment.id} className="flex items-center justify-between rounded-lg bg-orange-50 p-3">
                  <div>
                    <div className="font-medium">{appointment.customer}</div>
                    <div className="text-sm text-muted-foreground">
                      {appointment.service}
                      {' '}
                      -
                      {' '}
                      {appointment.time}
                      {' '}
                      -
                      {' '}
                      {appointment.staff}
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="font-semibold text-orange-700">
                      {appointment.balance}
                      {' '}
                      due
                    </div>
                    <div className="text-xs text-muted-foreground">
                      Paid
                      {appointment.reservationFee}
                      {' '}
                      of
                      {appointment.totalAmount}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        <WalkInModal isOpen={showWalkInModal} form={walkInForm} onClose={onCloseWalkInModal} onSave={onSaveWalkIn} onChange={onSetWalkIn} />

        {/* Today's Appointments - Split Tables */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          {/* Completed Appointments */}
          <div className="rounded-lg border border-border bg-card p-6">
            <h3 className="mb-4 text-lg font-semibold text-foreground">Completed Today</h3>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[900px] table-fixed text-sm">
                <thead>
                  <tr className="border-b border-border">
                    <th className="px-2 py-3 text-left">Time</th>
                    <th className="px-2 py-3 text-left">Customer</th>
                    <th className="px-2 py-3 text-left">Service</th>
                    <th className="px-2 py-3 text-left">Staff</th>
                    <th className="px-2 py-3 text-left">Payment</th>
                    <th className="px-2 py-3 text-left">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {completedAppointments.map((appointment, index) => (
                    <tr key={appointment.id} className={index % 2 === 0 ? 'bg-green-50/30' : 'bg-white'}>
                      <td className="px-2 py-3">{appointment.time}</td>
                      <td className="px-2 py-3 font-medium">{appointment.customer}</td>
                      <td className="px-2 py-3">{appointment.service}</td>
                      <td className="px-2 py-3">{appointment.staff}</td>
                      <td className="px-2 py-3">
                        <div className="flex flex-col gap-1">
                          <div className="text-sm font-medium">
                            Total:
                            {appointment.totalAmount}
                          </div>
                          <div className="text-xs text-muted-foreground">
                            Paid:
                            {appointment.reservationFee}
                          </div>
                          {appointment.balance !== '$0' && (
                            <div className="text-xs font-medium text-orange-600">
                              Balance:
                              {appointment.balance}
                            </div>
                          )}
                        </div>
                      </td>
                      <td className="px-2 py-3">
                        {appointment.paymentStatus === 'paid-in-full' && (
                          <span className="inline-flex items-center rounded-full bg-green-100 px-2 py-1 text-xs font-medium text-green-800">✓ Paid</span>
                        )}
                        {appointment.paymentStatus === 'partial-payment' && (
                          <span className="inline-flex items-center rounded-full bg-orange-100 px-2 py-1 text-xs font-medium text-orange-800">⚠ Balance Due</span>
                        )}
                        {appointment.paymentStatus === 'no-payment' && (
                          <span className="inline-flex items-center rounded-full bg-red-100 px-2 py-1 text-xs font-medium text-red-800">❌ No Payment</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="mt-4 rounded-md bg-green-50 p-3">
              <p className="text-sm font-medium text-green-800">
                Total Completed:
                {' '}
                $
                {completedAppointments.reduce((sum, apt) => sum + Number.parseFloat(apt.totalAmount.replace('$', '')), 0).toFixed(2)}
              </p>
            </div>
          </div>

          {/* Upcoming Appointments */}
          <div className="rounded-lg border border-border bg-card p-6">
            <h3 className="mb-4 text-lg font-semibold text-foreground">Upcoming Today</h3>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[900px] table-fixed text-sm">
                <thead>
                  <tr className="border-b border-border">
                    <th className="px-2 py-3 text-left">Time</th>
                    <th className="px-2 py-3 text-left">Customer</th>
                    <th className="px-2 py-3 text-left">Service</th>
                    <th className="px-2 py-3 text-left">Staff</th>
                    <th className="px-2 py-3 text-left">Payment</th>
                    <th className="px-2 py-3 text-left">Status</th>
                    <th className="px-2 py-3 text-left">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {upcomingAppointments.map((appointment, index) => (
                    <tr key={appointment.id} className={index % 2 === 0 ? 'bg-blue-50/30' : 'bg-white'}>
                      <td className="px-2 py-3">{appointment.time}</td>
                      <td className="px-2 py-3 font-medium">{appointment.customer}</td>
                      <td className="px-2 py-3">{appointment.service}</td>
                      <td className="px-2 py-3">{appointment.staff}</td>
                      <td className="px-2 py-3">
                        <div className="flex flex-col gap-1">
                          <div className="text-sm font-medium">
                            Total:
                            {appointment.totalAmount}
                          </div>
                          <div className="text-xs text-muted-foreground">
                            Paid:
                            {appointment.reservationFee}
                          </div>
                          {appointment.balance !== '$0' && (
                            <div className="text-xs font-medium text-orange-600">
                              Balance:
                              {appointment.balance}
                            </div>
                          )}
                        </div>
                      </td>
                      <td className="px-2 py-3">
                        {appointment.paymentStatus === 'paid-in-full' && (
                          <span className="inline-flex items-center rounded-full bg-green-100 px-2 py-1 text-xs font-medium text-green-800">✓ Paid</span>
                        )}
                        {appointment.paymentStatus === 'partial-payment' && (
                          <span className="inline-flex items-center rounded-full bg-orange-100 px-2 py-1 text-xs font-medium text-orange-800">⚠ Balance Due</span>
                        )}
                        {appointment.paymentStatus === 'no-payment' && (
                          <span className="inline-flex items-center rounded-full bg-red-100 px-2 py-1 text-xs font-medium text-red-800">❌ No Payment</span>
                        )}
                      </td>
                      <td className="px-2 py-3">
                        <div className="flex gap-2">
                          <button onClick={() => onMarkAsNoShow(appointment.id)} className="rounded-full bg-red-100 px-3 py-1 text-xs text-red-800 transition-colors hover:bg-red-200">No Show</button>
                          {appointment.balance !== '$0' && (
                            <button onClick={() => onCollectBalance(appointment.id)} className="rounded-full bg-green-100 px-3 py-1 text-xs text-green-800 transition-colors hover:bg-green-200">Collect</button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="mt-4 rounded-md bg-blue-50 p-3">
              <p className="text-sm font-medium text-blue-800">
                Total Upcoming:
                {' '}
                $
                {upcomingAppointments.reduce((sum, apt) => sum + Number.parseFloat(apt.totalAmount.replace('$', '')), 0).toFixed(2)}
              </p>
            </div>
          </div>
        </div>

        {/* Cancellations & Issues */}
        <div className="rounded-lg border border-border bg-card p-6">
          <h3 className="mb-4 text-lg font-semibold text-foreground">Cancellations & Issues</h3>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[900px] table-fixed text-sm">
              <thead>
                <tr className="border-b border-border">
                  <th className="px-2 py-3 text-left">Time</th>
                  <th className="px-2 py-3 text-left">Customer</th>
                  <th className="px-2 py-3 text-left">Service</th>
                  <th className="px-2 py-3 text-left">Staff</th>
                  <th className="px-2 py-3 text-left">Payment</th>
                  <th className="px-2 py-3 text-left">Issue</th>
                  <th className="px-2 py-3 text-left">Reason</th>
                  <th className="px-2 py-3 text-left">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {cancelledAppointments.map((appointment, index) => (
                  <tr key={appointment.id} className={index % 2 === 0 ? 'bg-orange-50/30' : 'bg-white'}>
                    <td className="px-2 py-3">{appointment.time}</td>
                    <td className="px-2 py-3 font-medium">{appointment.customer}</td>
                    <td className="px-2 py-3">{appointment.service}</td>
                    <td className="px-2 py-3">{appointment.staff}</td>
                    <td className="px-2 py-3">
                      <div className="flex flex-col gap-1">
                        <div className="text-sm font-medium">
                          Total:
                          {appointment.totalAmount}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          Paid:
                          {appointment.reservationFee}
                        </div>
                        {appointment.balance !== '$0' && (
                          <div className="text-xs font-medium text-orange-600">
                            Balance:
                            {appointment.balance}
                          </div>
                        )}
                      </div>
                    </td>
                    <td className="px-2 py-3">
                      <span className={`rounded-full px-2 py-1 text-xs ${appointment.status === 'no-show' ? 'bg-red-100 text-red-800' : 'bg-orange-100 text-orange-800'}`}>{appointment.issue}</span>
                    </td>
                    <td className="px-2 py-3 text-muted-foreground">{appointment.reason}</td>
                    <td className="px-2 py-3">
                      {appointment.status === 'no-show' && (
                        <button onClick={() => onRevertNoShow(appointment.id)} className="rounded-full bg-green-100 px-3 py-1 text-xs text-green-800 transition-colors hover:bg-green-200">Revert</button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* Payments section - Keep mounted at all times */}
      <div className={paymentsClasses}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-xl font-semibold text-foreground">Payments</h2>
          <button
            onClick={onOpenWalkInModal}
            className="rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground hover:bg-primary/90"
          >
            + Walk‑in Booking/Payment
          </button>
        </div>

        <div className="mt-4 flex flex-wrap gap-2">
          {[
            { key: 'overview', label: 'Overview' },
            { key: 'refunds', label: 'Cancellations & Refunds' },
          ].map((tab) => {
            const isActive = activePaymentsTab === tab.key;
            return (
              <button
                key={tab.key}
                onClick={() => setActivePaymentsTab(tab.key as 'overview' | 'refunds')}
                className={`rounded-md px-3 py-1 text-sm transition-colors ${
                  isActive
                    ? 'bg-primary text-primary-foreground'
                    : 'bg-muted text-muted-foreground hover:bg-muted/80'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {activePaymentsTab === 'overview' && (
          <>
            {loading
              ? (
                  <div className="py-8 text-center text-muted-foreground">Loading payment data...</div>
                )
              : (
                  <>
                    <div className="mt-6 grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-6">
                      <div className="rounded-lg border border-border bg-card p-6">
                        <h3 className="mb-2 text-sm font-medium text-muted-foreground">Total Revenue (Today)</h3>
                        <p className="text-3xl font-bold text-foreground">
                          $
                          {paymentStats.todayRevenue.toFixed(2)}
                        </p>
                        <p className={`mt-1 text-sm ${paymentStats.todayChange >= 0 ? 'text-green-600' : 'text-red-600'}`}>
                          {paymentStats.todayChange >= 0 ? '+' : ''}
                          {paymentStats.todayChange.toFixed(1)}
                          % from yesterday
                        </p>
                      </div>
                      <div className="rounded-lg border border-border bg-card p-6">
                        <h3 className="mb-2 text-sm font-medium text-muted-foreground">Past 7 Days</h3>
                        <p className="text-3xl font-bold text-foreground">
                          $
                          {paymentStats.last7DaysRevenue.toFixed(2)}
                        </p>
                        <p className={`mt-1 text-sm ${paymentStats.last7DaysChange >= 0 ? 'text-green-600' : 'text-red-600'}`}>
                          {paymentStats.last7DaysChange >= 0 ? '+' : ''}
                          {paymentStats.last7DaysChange.toFixed(1)}
                          % from last week
                        </p>
                      </div>
                      <div className="rounded-lg border border-border bg-card p-6">
                        <h3 className="mb-2 text-sm font-medium text-muted-foreground">Total Revenue (This Month)</h3>
                        <p className="text-3xl font-bold text-foreground">
                          $
                          {paymentStats.thisMonthRevenue.toFixed(2)}
                        </p>
                        <p className={`mt-1 text-sm ${paymentStats.thisMonthChange >= 0 ? 'text-green-600' : 'text-red-600'}`}>
                          {paymentStats.thisMonthChange >= 0 ? '+' : ''}
                          {paymentStats.thisMonthChange.toFixed(1)}
                          % from last month
                        </p>
                      </div>
                      <div className="rounded-lg border border-border bg-card p-6">
                        <h3 className="mb-2 text-sm font-medium text-muted-foreground">Pending Payments</h3>
                        <p className="text-3xl font-bold text-foreground">
                          $
                          {paymentStats.pendingPayments.toFixed(2)}
                        </p>
                        <p className="mt-1 text-sm text-muted-foreground">
                          {paymentStats.pendingPaymentsCount}
                          {' '}
                          pending transactions
                        </p>
                      </div>
                      <div className="rounded-lg border border-border bg-card p-6">
                        <h3 className="mb-2 text-sm font-medium text-muted-foreground">Refunds (Today)</h3>
                        <p className="text-3xl font-bold text-amber-600">
                          $
                          {paymentStats.todayRefunds.toFixed(2)}
                        </p>
                        <p className="mt-1 text-sm text-amber-600">
                          {paymentStats.todayRefundsCount}
                          {' '}
                          refund processed
                        </p>
                      </div>
                      <div className="rounded-lg border border-border bg-card p-6">
                        <h3 className="mb-2 text-sm font-medium text-muted-foreground">Pending Refunds</h3>
                        <p className="text-3xl font-bold text-amber-600">
                          $
                          {paymentStats.pendingRefunds.toFixed(2)}
                        </p>
                        <p className="mt-1 text-sm text-muted-foreground">
                          {paymentStats.pendingRefundsCount}
                          {' '}
                          refunds in progress
                        </p>
                      </div>
                    </div>

                    <div className="mt-6 grid grid-cols-1 gap-6 md:grid-cols-2">
                      <div className="rounded-lg border border-border bg-card p-6">
                        <h3 className="mb-4 text-lg font-semibold text-foreground">Revenue by Service Type</h3>
                        <div className="space-y-3">
                          {paymentStats.revenueByService.length > 0
                            ? (
                                (() => {
                                  const colors = ['bg-blue-500', 'bg-green-500', 'bg-orange-500', 'bg-purple-500', 'bg-pink-500'];
                                  return paymentStats.revenueByService.map((row, index) => (
                                    <div key={row.service} className="space-y-1">
                                      <div className="flex items-center justify-between">
                                        <div className="flex items-center gap-2">
                                          <span className={`inline-block size-2 rounded-full ${colors[index % colors.length]}`} />
                                          <span className="text-sm font-medium">{row.service}</span>
                                        </div>
                                        <div className="text-sm tabular-nums">
                                          $
                                          {row.amount.toFixed(2)}
                                          {' '}
                                          •
                                          {' '}
                                          {row.percentage}
                                          %
                                        </div>
                                      </div>
                                      <div className="h-2 w-full overflow-hidden rounded bg-muted">
                                        <div
                                          className={`h-full ${colors[index % colors.length]}`}
                                          style={{ width: `${row.percentage}%` }}
                                        />
                                      </div>
                                    </div>
                                  ));
                                })()
                              )
                            : (
                                <p className="text-sm text-muted-foreground">No revenue data available</p>
                              )}
                        </div>
                      </div>

                      <div className="rounded-lg border border-border bg-card p-6">
                        <h3 className="mb-4 text-lg font-semibold text-foreground">Revenue by Payment Method</h3>
                        {paymentStats.revenueByMethod.length > 0
                          ? (
                              (() => {
                                const methodColors: Record<string, string> = {
                                  'dialogcart': 'bg-indigo-500',
                                  'cash': 'bg-emerald-500',
                                  'transfer/pos': 'bg-amber-500',
                                  'card': 'bg-blue-500',
                                  'online': 'bg-purple-500',
                                  'unknown': 'bg-gray-500',
                                };
                                const methodLabels: Record<string, string> = {
                                  'dialogcart': 'DialogCart',
                                  'cash': 'Cash',
                                  'transfer/pos': 'Transfer/POS',
                                  'card': 'Card',
                                  'online': 'Online',
                                  'unknown': 'Other',
                                };
                                return (
                                  <div className="space-y-3">
                                    {paymentStats.revenueByMethod.map((method) => {
                                      const color = methodColors[method.method] || 'bg-gray-500';
                                      const label = methodLabels[method.method] || method.method;
                                      return (
                                        <div key={method.method} className="space-y-1">
                                          <div className="flex items-center justify-between">
                                            <div className="flex items-center gap-2">
                                              <span className={`inline-block size-2 rounded-full ${color}`} />
                                              <span className="text-sm font-medium">{label}</span>
                                            </div>
                                            <div className="text-sm tabular-nums">
                                              $
                                              {method.amount.toFixed(2)}
                                              {' '}
                                              •
                                              {' '}
                                              {method.percentage}
                                              %
                                            </div>
                                          </div>
                                          <div className="h-2 w-full overflow-hidden rounded bg-muted">
                                            <div className={`h-full ${color}`} style={{ width: `${method.percentage}%` }} />
                                          </div>
                                        </div>
                                      );
                                    })}
                                  </div>
                                );
                              })()
                            )
                          : (
                              <p className="text-sm text-muted-foreground">No payment method data available</p>
                            )}
                      </div>
                    </div>

                    <div className="mt-6 rounded-lg border border-border bg-card p-6">
                      <h3 className="mb-4 text-lg font-semibold text-foreground">Revenue Trends</h3>
                      <div className="space-y-6">
                        <div className="flex space-x-2">
                          {(['daily', 'weekly', 'monthly'] as Period[]).map((p: Period) => {
                            const isActive = revenuePeriod === p;
                            return (
                              <button
                                key={p}
                                onClick={() => setRevenuePeriod(p)}
                                className={`rounded-md px-3 py-1 text-sm ${
                                  isActive
                                    ? 'bg-primary text-primary-foreground'
                                    : 'bg-muted text-muted-foreground hover:bg-muted/80'
                                }`}
                              >
                                {p.charAt(0).toUpperCase() + p.slice(1)}
                              </button>
                            );
                          })}
                        </div>
                        <div className="rounded-lg bg-muted p-2">
                          <LineChart data={revenueSeries[revenuePeriod] || []} />
                        </div>
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                          <div className="rounded-md bg-muted p-3">
                            <div className="text-xs text-muted-foreground">Min</div>
                            <div className="text-lg font-semibold">
                              $
                              {(revenueSeries[revenuePeriod] || []).length > 0
                                ? Math.min(...(revenueSeries[revenuePeriod] || [])).toLocaleString()
                                : '0'}
                            </div>
                          </div>
                          <div className="rounded-md bg-muted p-3">
                            <div className="text-xs text-muted-foreground">Max</div>
                            <div className="text-lg font-semibold">
                              $
                              {(revenueSeries[revenuePeriod] || []).length > 0
                                ? Math.max(...(revenueSeries[revenuePeriod] || [])).toLocaleString()
                                : '0'}
                            </div>
                          </div>
                          <div className="rounded-md bg-muted p-3">
                            <div className="text-xs text-muted-foreground">Average</div>
                            <div className="text-lg font-semibold">
                              $
                              {(revenueSeries[revenuePeriod] || []).length > 0
                                ? Math.round(
                                  (revenueSeries[revenuePeriod] || []).reduce((a, b) => a + b, 0)
                                  / (revenueSeries[revenuePeriod] || []).length,
                                ).toLocaleString()
                                : '0'}
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className="mt-6 rounded-lg border border-border bg-card p-6">
                      <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
                        <div className="space-y-3">
                          <div>
                            <h3 className="text-lg font-semibold text-foreground">Payment Health</h3>
                            <p className="text-sm text-muted-foreground">
                              Quick check that Stripe payments are landing in your dashboard.
                            </p>
                          </div>
                          <div className="flex flex-wrap items-center gap-3 text-sm">
                            <span
                              className={`inline-flex items-center rounded-full px-3 py-1 font-medium ${
                                paymentHealthIsHealthy ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-700'
                              }`}
                            >
                              {paymentHealthStatusLabel}
                            </span>
                            <span className="text-muted-foreground">
                              Last checked:&nbsp;
                              {paymentHealthLastChecked}
                            </span>
                          </div>
                          {!paymentHealthIsHealthy && !paymentHealthLoading && (
                            <p className="text-sm text-muted-foreground">
                              We spotted a few payments Stripe confirmed that aren’t saved here yet. Tap “View Stripe details”
                              to follow up or pass it to support.
                            </p>
                          )}
                          {paymentHealthLoading && (
                            <p className="text-sm text-muted-foreground">Looking for updates from Stripe…</p>
                          )}
                        </div>
                        <div className="flex flex-col gap-2 sm:flex-row">
                          <button
                            onClick={onRefreshWebhooks}
                            className="rounded-md border border-border px-3 py-2 text-sm text-foreground hover:bg-muted"
                          >
                            Check again
                          </button>
                          <button
                            onClick={onToggleAdvancedReconciliation}
                            className="rounded-md bg-muted px-3 py-2 text-sm text-foreground hover:bg-muted/80"
                          >
                            {showAdvancedReconciliation ? 'Hide Stripe details' : 'View Stripe details'}
                          </button>
                        </div>
                      </div>
                    </div>
                  </>
                )}

            {!loading && showAdvancedReconciliation && (
              <div className="mt-6 space-y-6">
                <div className="overflow-hidden rounded-xl border border-border bg-card">
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4">
                    <div>
                      <h3 className="text-lg font-semibold text-foreground">Stripe Events (Support view)</h3>
                      <p className="text-sm text-muted-foreground">
                        Raw Stripe webhooks we’ve received. Handy if you ever need to double-check what Stripe sent.
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        onClick={onRefreshWebhooks}
                        className="rounded-md border border-border px-3 py-1 text-sm text-foreground hover:bg-muted"
                      >
                        Refresh
                      </button>
                      <button
                        onClick={onLoadMoreWebhooks}
                        disabled={!webhookNextCursor || webhookLoading}
                        className={`rounded-md border border-border px-3 py-1 text-sm transition-colors ${
                          webhookNextCursor && !webhookLoading
                            ? 'text-foreground hover:bg-muted'
                            : 'cursor-not-allowed text-muted-foreground'
                        }`}
                      >
                        Load more
                      </button>
                    </div>
                  </div>
                  <div className="overflow-x-auto">
                    {webhookLoading && webhookEvents.length === 0
                      ? (
                          <div className="py-10 text-center text-sm text-muted-foreground">Loading events...</div>
                        )
                      : webhookEvents.length === 0
                        ? (
                            <div className="py-10 text-center text-sm text-muted-foreground">No Stripe events recorded yet.</div>
                          )
                        : (
                            <table className="w-full min-w-[920px] text-sm">
                              <thead>
                                <tr className="border-b border-border bg-muted/40 text-xs uppercase tracking-wide text-muted-foreground">
                                  <th className="px-4 py-3 text-left font-medium">Received At</th>
                                  <th className="px-4 py-3 text-left font-medium">Type</th>
                                  <th className="px-4 py-3 text-left font-medium">Event ID</th>
                                  <th className="px-4 py-3 text-left font-medium">Booking Code</th>
                                  <th className="px-4 py-3 text-left font-medium">Status</th>
                                  <th className="px-4 py-3 text-left font-medium">Actions</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-border">
                                {webhookEvents.map((event) => {
                                  const matched = event.matched ?? Boolean(event.matchedBookingCode);
                                  const statusClasses = matched
                                    ? 'bg-emerald-100 text-emerald-700'
                                    : 'bg-amber-100 text-amber-700';
                                  return (
                                    <tr key={event.id} className="hover:bg-muted/40">
                                      <td className="px-4 py-3 text-sm text-muted-foreground">{formatDateTime(event.received_at)}</td>
                                      <td className="px-4 py-3 font-medium text-foreground">{event.type}</td>
                                      <td className="px-4 py-3 text-sm text-muted-foreground">{shortId(event.stripe_event_id)}</td>
                                      <td className="px-4 py-3 text-sm text-muted-foreground">
                                        {event.matchedBookingCode || '—'}
                                      </td>
                                      <td className="px-4 py-3">
                                        <span className={`inline-flex rounded-full px-2 py-1 text-xs font-medium ${statusClasses}`}>
                                          {matched ? 'Matched' : 'Needs review'}
                                        </span>
                                      </td>
                                      <td className="px-4 py-3">
                                        <button
                                          onClick={() => setWebhookDetail(event)}
                                          className="rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted"
                                        >
                                          View payload
                                        </button>
                                      </td>
                                    </tr>
                                  );
                                })}
                                {webhookLoading && webhookEvents.length > 0 && (
                                  <tr>
                                    <td colSpan={6} className="px-4 py-3 text-center text-xs text-muted-foreground">
                                      Loading more events...
                                    </td>
                                  </tr>
                                )}
                              </tbody>
                            </table>
                          )}
                  </div>
                </div>

                <div className="rounded-xl border border-border bg-card p-5">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <h3 className="text-lg font-semibold text-foreground">Unmatched events</h3>
                      <p className="text-sm text-muted-foreground">
                        Payments Stripe says succeeded but we haven’t stored yet.
                      </p>
                    </div>
                    <span className="rounded-full bg-muted px-3 py-1 text-xs text-muted-foreground">
                      {mismatchedEvents.length}
                      {' '}
                      outstanding
                    </span>
                  </div>
                  <div className="mt-4 space-y-3">
                    {mismatchedEvents.length === 0
                      ? (
                          <div className="rounded-md border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
                            All caught up — Stripe and your records agree.
                          </div>
                        )
                      : (
                          mismatchedEvents.map(event => (
                            <div key={event.id} className="rounded-md border border-border bg-muted/40 px-4 py-3 text-sm">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="font-medium text-foreground">{event.type}</span>
                                <span className="text-xs text-muted-foreground">{formatDateTime(event.received_at)}</span>
                              </div>
                              <div className="mt-1 text-xs text-muted-foreground">
                                Event
                                {' '}
                                {shortId(event.stripe_event_id)}
                                {' '}
                                still needs a matching payment record.
                              </div>
                            </div>
                          ))
                        )}
                  </div>
                </div>
              </div>
                )}
          </>
        )}

        {activePaymentsTab === 'refunds' && (
          <div className="mt-6 grid gap-6 xl:grid-cols-[2fr,1fr]">
            <div className="overflow-hidden rounded-xl border border-border bg-card">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4">
                <div>
                  <h3 className="text-lg font-semibold text-foreground">Refund Queue</h3>
                  <p className="text-sm text-muted-foreground">
                    Review &amp; action cancellations, keep finance and CRM aligned.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {(['pending', 'processed', 'failed'] as const).map((status) => {
                    const isActive = refundFilter === status;
                    return (
                      <button
                        key={status}
                        onClick={() => setRefundFilter(status)}
                        className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                          isActive
                            ? 'bg-primary text-primary-foreground'
                            : 'bg-muted text-muted-foreground hover:bg-muted/80'
                        }`}
                      >
                        {status === 'pending'
                          ? 'Pending'
                          : status === 'processed'
                            ? 'Processed'
                            : 'Failed'}
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="overflow-x-auto">
                {refundsLoading
                  ? (
                      <div className="py-10 text-center text-sm text-muted-foreground">Loading refunds...</div>
                    )
                  : filteredRefunds.length === 0
                    ? (
                        <div className="py-10 text-center text-sm text-muted-foreground">
                          No refunds to display for this filter.
                        </div>
                      )
                    : (
                        <table className="w-full min-w-[960px] text-sm">
                          <thead>
                            <tr className="border-b border-border bg-muted/40 text-xs uppercase tracking-wide text-muted-foreground">
                              <th className="px-4 py-3 text-left font-medium">Booking</th>
                              <th className="px-4 py-3 text-left font-medium">Customer</th>
                              <th className="px-4 py-3 text-left font-medium">Item</th>
                              <th className="px-4 py-3 text-left font-medium">Cancelled At</th>
                              <th className="px-4 py-3 text-left font-medium">Paid</th>
                              <th className="px-4 py-3 text-left font-medium">Refund Due</th>
                              <th className="px-4 py-3 text-left font-medium">Status</th>
                              <th className="px-4 py-3 text-left font-medium">Actions</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-border">
                            {filteredRefunds.map((item) => {
                              const statusClasses
                          = item.refundStatus === 'processed'
                            ? 'bg-emerald-100 text-emerald-700'
                            : item.refundStatus === 'failed'
                              ? 'bg-red-100 text-red-700'
                              : 'bg-amber-100 text-amber-700';
                              const stripeUrl = item.processorRef
                                ? `https://dashboard.stripe.com/payments/${item.processorRef}`
                                : undefined;
                              return (
                                <tr
                                  key={item.cancellationId}
                                  className="cursor-pointer hover:bg-muted/40"
                                  onClick={() => onOpenRefundDrawer(item)}
                                >
                                  <td className="px-4 py-3 font-semibold text-foreground">
                                    {item.bookingCode}
                                    <div className="text-xs uppercase text-muted-foreground">{item.bookingType}</div>
                                  </td>
                                  <td className="px-4 py-3">{item.customer}</td>
                                  <td className="px-4 py-3">{item.serviceOrRoom}</td>
                                  <td className="px-4 py-3 text-sm text-muted-foreground">{formatDateTime(item.cancelledAt)}</td>
                                  <td className="px-4 py-3">{formatCurrency(item.paidTotal, item.refundCurrency)}</td>
                                  <td className="px-4 py-3 font-semibold text-foreground">
                                    {formatCurrency(item.refundAmount, item.refundCurrency)}
                                  </td>
                                  <td className="px-4 py-3">
                                    <span className={`inline-flex rounded-full px-2 py-1 text-xs font-medium ${statusClasses}`}>
                                      {item.refundStatus}
                                    </span>
                                  </td>
                                  <td className="px-4 py-3">
                                    <div className="flex flex-wrap items-center gap-2">
                                      <button
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          onOpenRefundDrawer(item);
                                        }}
                                        className="rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted"
                                      >
                                        View details
                                      </button>
                                      <button
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          handleMarkProcessedClick(item);
                                        }}
                                        disabled={item.refundStatus !== 'pending'}
                                        className={`rounded-md px-2 py-1 text-xs transition-colors ${
                                          item.refundStatus === 'pending'
                                            ? 'bg-primary text-primary-foreground hover:bg-primary/90'
                                            : 'cursor-not-allowed bg-muted text-muted-foreground'
                                        }`}
                                      >
                                        Mark processed
                                      </button>
                                      <button
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          onCopyRefundMemo(item);
                                        }}
                                        className="rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted"
                                      >
                                        Copy refund memo
                                      </button>
                                      <button
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          if (stripeUrl) {
                                            window.open(stripeUrl, '_blank', 'noopener');
                                          }
                                        }}
                                        disabled={!stripeUrl}
                                        className={`rounded-md border border-border px-2 py-1 text-xs transition-colors ${
                                          stripeUrl
                                            ? 'text-foreground hover:bg-muted'
                                            : 'cursor-not-allowed text-muted-foreground'
                                        }`}
                                      >
                                        {item.processorRef ? 'Open in Stripe' : 'Create refund in Stripe'}
                                      </button>
                                    </div>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      )}
              </div>
            </div>

            <div className="rounded-xl border border-border bg-card p-5">
              <h3 className="text-lg font-semibold text-foreground">Refund Summary</h3>
              <p className="text-sm text-muted-foreground">
                Pending count &amp; amount; Processed last 7d; Failed last 7d.
              </p>
              <div className="mt-4 space-y-4">
                <div className="rounded-lg border border-border p-4">
                  <div className="text-sm text-muted-foreground">Pending</div>
                  <div className="mt-1 text-2xl font-semibold text-foreground">
                    {refundMetrics.pendingCount}
                    {' '}
                    refunds
                  </div>
                  <div className="text-sm text-muted-foreground">
                    {formatCurrency(refundMetrics.pendingAmount, refCurrency)}
                  </div>
                </div>
                <div className="rounded-lg border border-border p-4">
                  <div className="text-sm text-muted-foreground">Processed (last 7 days)</div>
                  <div className="mt-1 text-2xl font-semibold text-foreground">
                    {refundMetrics.processedCount7d}
                    {' '}
                    refunds
                  </div>
                  <div className="text-sm text-muted-foreground">
                    {formatCurrency(refundMetrics.processedAmount7d, refCurrency)}
                  </div>
                </div>
                <div className="rounded-lg border border-border p-4">
                  <div className="text-sm text-muted-foreground">Failed (last 7 days)</div>
                  <div className="mt-1 text-2xl font-semibold text-foreground">{refundMetrics.failedCount7d}</div>
                </div>
                <div>
                  <div className="mb-2 text-sm font-medium text-muted-foreground">Revenue trend (daily)</div>
                  <Sparkline data={sparklineData} />
                </div>
              </div>
            </div>
          </div>
        )}

      </div>
      {refundDrawer.open && drawerItem && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/50">
          <div className="flex size-full max-w-lg flex-col bg-background shadow-2xl">
            <div className="flex items-center justify-between border-b border-border px-6 py-4">
              <div>
                <h3 className="text-lg font-semibold text-foreground">
                  Booking
                  {' '}
                  {drawerItem.bookingCode}
                  {' '}
                  —
                  {' '}
                  {drawerItem.bookingType}
                </h3>
                <p className="text-sm text-muted-foreground">{drawerItem.customer}</p>
              </div>
              <button
                onClick={onCloseRefundDrawer}
                className="rounded-md border border-border px-2 py-1 text-sm text-foreground hover:bg-muted"
              >
                Close
              </button>
            </div>
            <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5">
              <section>
                <h4 className="text-sm font-semibold text-foreground">Policy</h4>
                <p className="mt-1 text-sm text-muted-foreground">
                  {drawerItem.policyExcerpt || 'No refund policy captured for this booking.'}
                </p>
              </section>
              <section className="rounded-lg border border-border bg-muted/30 p-4">
                <h4 className="text-sm font-semibold text-foreground">Money</h4>
                <div className="mt-2 grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
                  <div>
                    <div className="text-muted-foreground">Paid total</div>
                    <div className="font-medium text-foreground">
                      {formatCurrency(drawerItem.paidTotal, drawerItem.refundCurrency)}
                    </div>
                  </div>
                  <div>
                    <div className="text-muted-foreground">Refund due</div>
                    <div className="font-medium text-foreground">
                      {formatCurrency(drawerItem.refundAmount, drawerItem.refundCurrency)}
                    </div>
                  </div>
                  <div>
                    <div className="text-muted-foreground">Currency</div>
                    <div className="font-medium text-foreground">{drawerItem.refundCurrency}</div>
                  </div>
                  <div>
                    <div className="text-muted-foreground">Minor unit</div>
                    <div className="font-medium text-foreground">{drawerItem.refundAmountMinor}</div>
                  </div>
                </div>
              </section>
              <section>
                <h4 className="text-sm font-semibold text-foreground">Audit</h4>
                <dl className="mt-2 grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
                  <div>
                    <dt className="text-muted-foreground">Refund status</dt>
                    <dd className="font-medium text-foreground">{drawerItem.refundStatus}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">Processor ref</dt>
                    <dd className="font-medium text-foreground">{drawerItem.processorRef || '—'}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">Cancelled at</dt>
                    <dd className="font-medium text-foreground">{formatDateTime(drawerItem.cancelledAt)}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">Processed at</dt>
                    <dd className="font-medium text-foreground">
                      {drawerItem.processedAt ? formatDateTime(drawerItem.processedAt) : '—'}
                    </dd>
                  </div>
                </dl>
              </section>
              <section>
                <h4 className="text-sm font-semibold text-foreground">Notes</h4>
                <pre className="mt-2 max-h-48 overflow-auto rounded-lg border border-border bg-muted/30 p-3 text-xs leading-relaxed text-foreground">
                  {drawerItem.notes ? JSON.stringify(drawerItem.notes, null, 2) : '[]'}
                </pre>
              </section>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border px-6 py-4">
              <div className="flex flex-wrap gap-2">
                <button
                  onClick={() => handleCopyRefundDetails(drawerItem)}
                  className="rounded-md border border-border px-3 py-2 text-sm text-foreground hover:bg-muted"
                >
                  Copy details
                </button>
                <button
                  onClick={() => onCopyRefundMemo(drawerItem)}
                  className="rounded-md border border-border px-3 py-2 text-sm text-foreground hover:bg-muted"
                >
                  Copy memo
                </button>
              </div>
              <div className="flex flex-wrap gap-2">
                {drawerItem.refundStatus === 'pending' && (
                  <button
                    onClick={() => handleMarkProcessedClick(drawerItem)}
                    className="rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground hover:bg-primary/90"
                  >
                    Mark processed
                  </button>
                )}
                <button
                  onClick={onCloseRefundDrawer}
                  className="rounded-md border border-border px-3 py-2 text-sm text-foreground hover:bg-muted"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      {webhookDetail && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 px-4"
          onClick={() => setWebhookDetail(null)}
        >
          <div
            className="w-full max-w-3xl overflow-hidden rounded-xl bg-background shadow-2xl"
            onClick={event => event.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-border px-6 py-4">
              <div>
                <h3 className="text-lg font-semibold text-foreground">
                  Stripe Event
                  {' '}
                  {shortId(webhookDetail.stripe_event_id)}
                </h3>
                <p className="text-sm text-muted-foreground">{formatDateTime(webhookDetail.received_at)}</p>
              </div>
              <button
                onClick={() => setWebhookDetail(null)}
                className="rounded-md border border-border px-2 py-1 text-sm text-foreground hover:bg-muted"
              >
                Close
              </button>
            </div>
            <div className="max-h-[70vh] overflow-auto px-6 py-4">
              <pre className="whitespace-pre-wrap rounded-md bg-muted/40 p-4 text-xs leading-relaxed text-foreground">
                {JSON.stringify(webhookDetail.raw, null, 2)}
              </pre>
            </div>
          </div>
        </div>
      )}

      {/* Reports section - Keep mounted at all times */}
      <div className={reportsClasses}>
        <div className="flex items-center justify-between">
          <h2 className="text-xl font-semibold text-foreground">Reports</h2>
          <div className="flex items-center gap-3">
            <select value={reportsFilter} onChange={e => setReportsFilter(e.target.value as ReportsFilter)} className="rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground">
              <option value="all">All Transactions</option>
              <option value="payments">Payments Only</option>
              <option value="refunds">Refunds Only</option>
              <option value="dialogcart">DialogCart Only</option>
              <option value="cash">Cash Only</option>
              <option value="transfer-pos">Transfer/POS Only</option>
            </select>
            <button onClick={() => exportToCSV(reportsPeriod, reportsFilter, customDateRange)} className="rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground hover:bg-primary/90">Export CSV</button>
          </div>
        </div>

        <div className="space-y-4">
          <div className="flex space-x-2">
            {(['today', 'last7days', 'last30days', 'custom'] as ReportsPeriod[]).map(p => (
              <button key={p} onClick={() => setReportsPeriod(p)} className={`rounded-md px-3 py-1 text-sm ${reportsPeriod === p ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground hover:bg-muted/80'}`}>{p === 'last7days' ? 'Last 7 Days' : p === 'last30days' ? 'Last 30 Days' : p === 'today' ? 'Today' : 'Custom Range'}</button>
            ))}
          </div>

          {reportsPeriod === 'custom' && (
            <div className="rounded-lg border border-border bg-muted/50 p-4">
              <h4 className="mb-3 text-sm font-medium text-foreground">Select Date Range</h4>
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <div>
                  <label className="mb-1 block text-sm font-medium text-muted-foreground">Start Date</label>
                  <input type="date" value={customDateRange.startDate} onChange={e => handleCustomDateChange('startDate', e.target.value)} className="w-full rounded-md border border-input bg-background px-3 py-2 text-foreground" max={new Date().toISOString().split('T')[0]} />
                </div>
                <div>
                  <label className="mb-1 block text-sm font-medium text-muted-foreground">End Date</label>
                  <input type="date" value={customDateRange.endDate} onChange={e => handleCustomDateChange('endDate', e.target.value)} className="w-full rounded-md border border-input bg-background px-3 py-2 text-foreground" max={new Date().toISOString().split('T')[0]} min={customDateRange.startDate} />
                </div>
              </div>
              {customDateRange.startDate && customDateRange.endDate && (
                <div className="mt-3 rounded-md border border-primary/20 bg-primary/10 p-2 text-sm text-primary">
                  Showing data from
                  {customDateRange.startDate}
                  {' '}
                  to
                  {customDateRange.endDate}
                </div>
              )}
            </div>
          )}
        </div>

        {reportsLoading
          ? (
              <div className="py-8 text-center">
                <p className="text-muted-foreground">Loading reports data...</p>
              </div>
            )
          : (
              <>
                <div className="grid grid-cols-1 gap-6 md:grid-cols-3">
                  <div className="rounded-lg border border-green-200 bg-gradient-to-br from-green-50 to-green-100 p-6">
                    <h3 className="mb-2 text-sm font-medium text-green-700">Total Revenue</h3>
                    <p className="text-3xl font-bold text-green-800">
                      $
                      {(reportsSummary ? reportsSummary.totalRevenue : getFilteredSummary().totalRevenue).toLocaleString()}
                    </p>
                  </div>
                  <div className="rounded-lg border border-blue-200 bg-gradient-to-br from-blue-50 to-blue-100 p-6">
                    <h3 className="mb-2 text-sm font-medium text-blue-700">Appointments</h3>
                    <p className="text-3xl font-bold text-blue-800">{reportsSummary ? reportsSummary.appointments : getFilteredSummary().appointments}</p>
                  </div>
                  <div className="rounded-lg border border-orange-200 bg-gradient-to-br from-orange-50 to-orange-100 p-6">
                    <h3 className="mb-2 text-sm font-medium text-orange-700">Refunds</h3>
                    <p className="text-3xl font-bold text-orange-800">{reportsSummary ? reportsSummary.refunds : getFilteredSummary().refunds}</p>
                  </div>
                </div>

                <div className="rounded-lg border border-border bg-card p-6">
                  <h3 className="mb-4 text-lg font-semibold text-foreground">Recent Transactions</h3>
                  {getFilteredTransactions().length === 0
                    ? (
                        <div className="py-8 text-center">
                          <p className="text-muted-foreground">No transactions found for the selected period</p>
                        </div>
                      )
                    : (
                        <div className="overflow-x-auto">
                          <table className="w-full text-sm">
                            <thead>
                              <tr className="border-b border-border">
                                <th className="px-2 py-3 text-left">Date</th>
                                <th className="px-2 py-3 text-left">Service</th>
                                <th className="px-2 py-3 text-left">Method</th>
                                <th className="px-2 py-3 text-left">Amount</th>
                                <th className="px-2 py-3 text-left">Type</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-border">
                              {getFilteredTransactions().map((tx, index) => (
                                <tr key={tx.id} className={index % 2 === 0 ? 'bg-blue-50' : 'bg-white'}>
                                  <td className="px-2 py-3">{tx.date}</td>
                                  <td className="px-2 py-3 font-medium">{tx.service}</td>
                                  <td className="px-2 py-3">{tx.method}</td>
                                  <td className={`px-2 py-3 font-semibold ${tx.type === 'Payment' ? 'text-green-700' : 'text-orange-700'}`}>
                                    {tx.type === 'Payment' ? '+' : '-'}
                                    $
                                    {tx.amount.toFixed(2)}
                                  </td>
                                  <td className="px-2 py-3">
                                    <span className={`rounded-full px-2 py-1 text-xs ${tx.type === 'Payment' ? 'bg-green-100 text-green-800' : 'bg-orange-100 text-orange-800'}`}>{tx.type}</span>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                </div>
              </>
            )}
      </div>

      {/* Settings section - Keep mounted at all times to preserve form state */}
      <div className={settingsClasses}>
        <div className="w-64 rounded-lg border border-border bg-card p-4">
          <h3 className="mb-4 text-lg font-semibold text-foreground">Settings</h3>
          <nav className="space-y-2">
            {(['profile', 'services', 'availability', 'payment-methods', 'faqs'] as SettingsTab[]).map(tab => (
              <button key={tab} onClick={() => setActiveSettingsTab(tab)} className={`w-full rounded-md px-3 py-2 text-left text-sm ${activeSettingsTab === tab ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-muted hover:text-foreground'}`}>
                {tab === 'faqs' ? 'FAQ Setup' : tab.replace(/-/g, ' ').replace(/\b\w/g, l => l.toUpperCase())}
              </button>
            ))}
          </nav>
        </div>
        <div className="flex-1 rounded-lg border border-border bg-card p-6">
          {/* Keep all forms mounted to preserve state, but only show the active tab */}
          {isLoadingCategory
            ? (
                <div className="py-8 text-center">
                  <p className="text-muted-foreground">Loading...</p>
                </div>
              )
            : (
                <>
                  <div className={activeSettingsTab === 'profile' ? '' : 'hidden'}>
                    <ProfileForm mode="settings" />
                  </div>
                  <div className={activeSettingsTab === 'services' ? '' : 'hidden'}>
                    {isHospitality
                      ? (
                          <div className="space-y-8">
                            <RoomTypeForm mode="settings" />
                            <RoomExtrasForm mode="settings" />
                          </div>
                        )
                      : (
                          <ServicesForm mode="settings" />
                        )}
                  </div>
                  <div className={activeSettingsTab === 'availability' ? '' : 'hidden'}>
                    {isHospitality
                      ? (
                          <HotelAvailabilityForm mode="settings" />
                        )
                      : (
                          <GeneralAvailabilityForm mode="settings" />
                        )}
                  </div>
                  <div className={activeSettingsTab === 'payment-methods' ? '' : 'hidden'}>
                    <PaymentMethodsForm mode="settings" />
                  </div>
                  <div className={activeSettingsTab === 'faqs' ? '' : 'hidden'}>
                    <FAQsForm mode="settings" />
                  </div>
                </>
              )}
        </div>
      </div>
    </>
  );
}
