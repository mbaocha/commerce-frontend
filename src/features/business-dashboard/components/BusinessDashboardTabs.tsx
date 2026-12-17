'use client';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import React from 'react';

import { operatorDialog } from '@/components/ui/operatorDialog';
import { getI18nPath } from '@/utils/Helpers';

import type {
  Appointment,
  RefundItem,
  SettingsTab,
} from '../business-dashboard.types';
import { formatPersistedPaymentAmount } from '../formatPersistedPaymentAmount';
import { formatCollectionMinor } from './formatCollectionMinor';
import SettingsPanel from './SettingsPanel';

const getReasonToneClasses = (reason: string | undefined | null, issue?: string | null) => {
  const source = (reason || issue || '').toLowerCase();
  if (source.includes('no-show') || source.includes('no show')) {
    return 'text-rose-500';
  }
  if (source.includes('refund')) {
    return 'text-blue-500';
  }
  if (source.includes('resched')) {
    return 'text-amber-500';
  }
  if (source.includes('cancel')) {
    return 'text-amber-500';
  }
  return 'text-gray-600 dark:text-gray-300';
};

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

  refundDrawer: { open: boolean; item?: RefundItem };
  onOpenRefundDrawer: (item: RefundItem) => void;
  onCloseRefundDrawer: () => void;
  onMarkRefundProcessed: (cancellationId: number, processorRef?: string, note?: string) => void;
  onCopyRefundMemo: (item: RefundItem) => void;
  completedAppointments: Appointment[];
  upcomingAppointments: Appointment[];
  cancelledAppointments: Appointment[];
  onRevertNoShow: (id: number, expectedRevision?: string) => void;
  dashboardStats: {
    activeStaffCount: number;
    todayAppointmentsCount: number;
    completedCount: number;
    upcomingCount: number;
    cancellationsCount: number;
    noShowCount: number;
    cancelledCount: number;
  };
  loading?: boolean;
}) {
  const {
    activeSection,
    setActiveSection: _setActiveSection,
    activePaymentsTab,
    setActivePaymentsTab,
    activeSettingsTab,
    setActiveSettingsTab,
    refunds,
    refundsLoading = false,
    refundFilter,
    setRefundFilter,
    refundDrawer,
    onOpenRefundDrawer,
    onCloseRefundDrawer,
    onMarkRefundProcessed,
    onCopyRefundMemo,
    completedAppointments,
    upcomingAppointments,
    cancelledAppointments,
    onRevertNoShow,
    dashboardStats,
    loading = false,
  } = props;

  const { locale } = useParams<{ locale: string }>();

  const filteredRefunds = refunds[refundFilter] ?? [];
  const drawerItem = refundDrawer.item;
  const refundAmountLabel = (item: RefundItem) => {
    if (!item.refundAmountMinor) {
      return 'Amount unavailable';
    }
    return item.refundCurrency
      ? formatCollectionMinor(item.refundAmountMinor, item.refundCurrency)
      : formatPersistedPaymentAmount(Number(item.refundAmountMinor) / 100, null);
  };
  const canCopyRefundMemo = (item: RefundItem) => Boolean(item.refundCurrency && item.refundAmountMinor);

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

  const handleMarkProcessedClick = async (item: RefundItem) => {
    if (item.bookingType === 'service' || item.refundStatus !== 'pending') {
      return;
    }
    const fields = await operatorDialog('Mark this refund as processed? This updates your records only.', 'Mark processed', [
      { label: 'Processor reference (optional)', value: item.processorRef ?? '' },
      { label: 'Add note (optional)' },
    ]);
    if (!fields) {
      return;
    }
    const [processorRefInput, noteInput] = fields;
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

  type DashboardAppointmentRow = Appointment & { statusLabel: 'Completed' | 'Upcoming' | 'No-show' };

  const todaysAppointments = React.useMemo<DashboardAppointmentRow[]>(() => {
    const completed = completedAppointments.map(appointment => ({ ...appointment, statusLabel: 'Completed' as const }));
    const upcoming = upcomingAppointments.map(appointment => ({ ...appointment, statusLabel: 'Upcoming' as const }));
    const noShows = cancelledAppointments
      .filter(appointment => appointment.status === 'no-show')
      .map(appointment => ({ ...appointment, statusLabel: 'No-show' as const }));

    return [...completed, ...upcoming, ...noShows];
  }, [cancelledAppointments, completedAppointments, upcomingAppointments]);

  const sectionCardClasses = 'rounded-xl border border-border bg-white/80 p-6 shadow-sm transition-all duration-200 hover:shadow-md dark:bg-zinc-900/60';
  const insightCardClasses = 'rounded-xl border border-border bg-white/80 dark:bg-zinc-900/60 backdrop-blur-lg p-6 shadow-soft transition-colors duration-200';

  const getStatusBadgeClasses = (statusLabel: DashboardAppointmentRow['statusLabel']) => {
    switch (statusLabel) {
      case 'Completed':
        return 'bg-slate-200 text-slate-700 dark:bg-slate-700/60 dark:text-slate-100';
      case 'Upcoming':
        return 'bg-blue-100 text-blue-700 dark:bg-blue-500/20 dark:text-blue-200';
      case 'No-show':
        return 'bg-red-100 text-red-700 dark:bg-red-500/20 dark:text-red-200';
      default:
        return 'bg-muted text-muted-foreground';
    }
  };

  const getPaymentBadgeClasses = (paymentStatus: Appointment['paymentStatus']) => {
    switch (paymentStatus) {
      case 'paid-in-full':
        return 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300';
      case 'partial-payment':
        return 'bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300';
      default:
        return 'bg-rose-100 text-rose-700 dark:bg-rose-500/20 dark:text-rose-300';
    }
  };

  const getPaymentStatusLabel = (paymentStatus: Appointment['paymentStatus']) => {
    switch (paymentStatus) {
      case 'paid-in-full':
        return 'Paid';
      case 'partial-payment':
        return 'Partial';
      default:
        return 'Outstanding';
    }
  };

  // Base classes for sections
  const getSectionClasses = (isActive: boolean, base: string) => {
    return isActive ? base : `${base} hidden`;
  };

  const baseSectionClasses = 'space-y-6 relative z-10 bg-card border border-border rounded-xl p-6 shadow-xl';
  const settingsBaseClasses = 'flex flex-col gap-4 lg:flex-row lg:gap-6 relative z-10 bg-card border border-border rounded-xl p-6 shadow-xl';

  const dashboardClasses = getSectionClasses(activeSection === 'dashboard', baseSectionClasses);
  const paymentsClasses = getSectionClasses(activeSection === 'payments', baseSectionClasses);
  const reportsClasses = getSectionClasses(activeSection === 'reports', baseSectionClasses);
  const settingsClasses = getSectionClasses(activeSection === 'settings', settingsBaseClasses);

  return (
    <>
      {/* Dashboard section - Keep mounted at all times */}
      <div className={dashboardClasses}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-xl font-semibold text-foreground">Dashboard Overview</h2>
          <Link href={getI18nPath('/business-dashboard/v2', locale)} className="text-sm font-medium text-primary underline">
            Open dashboard overview
          </Link>
        </div>

        {loading
          ? (
              <div className="py-8 text-center">
                <p className="text-muted-foreground">Loading dashboard data...</p>
              </div>
            )
          : (
              <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3">
                <div className="rounded-lg border border-blue-200 bg-gradient-to-br from-blue-50 to-blue-100 p-6">
                  <h3 className="mb-2 text-sm font-medium text-blue-700">Active Staff</h3>
                  <p className="text-3xl font-bold text-blue-800">{dashboardStats.activeStaffCount}</p>
                </div>

                <div className="rounded-lg border border-purple-200 bg-gradient-to-br from-purple-50 to-purple-100 p-6">
                  <h3 className="mb-2 text-sm font-medium text-purple-700">Today's Bookings</h3>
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

        <section className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <div className={sectionCardClasses}>
            <div className="flex items-center justify-between gap-3">
              <h3 className="text-lg font-semibold text-foreground">Today's Appointments</h3>
              <span className="text-sm text-muted-foreground">{todaysAppointments.length}</span>
            </div>
            <div className="mt-4 overflow-x-auto">
              <div className="max-h-80 overflow-y-auto rounded-lg border border-border/60">
                <table className="min-w-full table-auto text-sm">
                  <thead className="sticky top-0 bg-white/90 text-xs uppercase tracking-wide text-muted-foreground dark:bg-zinc-900/80">
                    <tr>
                      <th className="px-3 py-2 text-left font-semibold">Time</th>
                      <th className="px-3 py-2 text-left font-semibold">Customer</th>
                      <th className="px-3 py-2 text-left font-semibold">Service</th>
                      <th className="px-3 py-2 text-left font-semibold">Staff</th>
                      <th className="px-3 py-2 text-left font-semibold">Payment</th>
                      <th className="px-3 py-2 text-left font-semibold">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {todaysAppointments.length === 0
                      ? (
                          <tr>
                            <td className="px-3 py-6 text-center text-sm text-muted-foreground" colSpan={6}>
                              No appointments logged for today yet.
                            </td>
                          </tr>
                        )
                      : (
                          todaysAppointments.map(appointment => (
                            <tr
                              key={`${appointment.id}-${appointment.statusLabel}`}
                              className="group border-b border-border/30 transition-all duration-150 last:border-0 odd:bg-indigo-50 even:bg-white hover:bg-indigo-100 hover:shadow-[0_1px_4px_rgba(0,0,0,0.06)] dark:odd:bg-indigo-500/20 dark:even:bg-transparent dark:hover:bg-indigo-500/30"
                            >
                              <td className="px-3 py-2">{appointment.time}</td>
                              <td className="px-3 py-2 font-medium text-foreground">{appointment.customer}</td>
                              <td className="px-3 py-2">{appointment.service}</td>
                              <td className="px-3 py-2">{appointment.staff}</td>
                              <td className="px-3 py-2">
                                <span className={`inline-flex items-center rounded-full px-2 py-1 text-xs font-medium ${getPaymentBadgeClasses(appointment.paymentStatus)}`}>
                                  {getPaymentStatusLabel(appointment.paymentStatus)}
                                </span>
                              </td>
                              <td className="px-3 py-2">
                                <span className={`inline-flex items-center rounded-full px-2 py-1 text-xs font-medium ${getStatusBadgeClasses(appointment.statusLabel)}`}>
                                  {appointment.statusLabel}
                                </span>
                              </td>
                            </tr>
                          ))
                        )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          <div className={sectionCardClasses}>
            <h3 className="text-lg font-semibold text-foreground">Recent Payments</h3>
            <Link
              href={getI18nPath('/business-dashboard/v2', locale)}
              className="mt-4 inline-block text-sm font-medium text-primary underline"
            >
              View recent payments
            </Link>
          </div>
        </section>

        <section>
          <div className={insightCardClasses}>
            <div className="mb-4 flex items-center justify-between gap-3">
              <h3 className="text-lg font-semibold text-foreground">Cancellations & Issues</h3>
              {cancelledAppointments.length > 0 && (
                <span className="text-xs uppercase tracking-wide text-muted-foreground">
                  {cancelledAppointments.length}
                  {' '}
                  logged
                </span>
              )}
            </div>
            <div className="overflow-x-auto">
              <table className="min-w-full table-auto text-sm">
                <thead>
                  <tr className="rounded-lg bg-gray-50 text-sm font-medium text-gray-600 transition-colors duration-200 dark:bg-zinc-800 dark:text-gray-300">
                    <th className="rounded-l-lg px-4 py-3 text-left">Customer</th>
                    <th className="px-4 py-3 text-left">Service</th>
                    <th className="px-4 py-3 text-left">Staff</th>
                    <th className="rounded-r-lg px-4 py-3 text-right">Reason</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-200 dark:divide-zinc-800">
                  {cancelledAppointments.length === 0
                    ? (
                        <tr>
                          <td className="px-4 py-8 text-center text-sm text-muted-foreground" colSpan={4}>
                            No cancellations reported.
                          </td>
                        </tr>
                      )
                    : (
                        cancelledAppointments.map((appointment) => {
                          const tone = getReasonToneClasses(appointment.reason, appointment.issue);
                          return (
                            <tr
                              key={appointment.id}
                              className="group transition-all duration-150 odd:bg-indigo-50 even:bg-white hover:bg-indigo-100 hover:shadow-[0_1px_4px_rgba(0,0,0,0.06)] dark:odd:bg-indigo-500/20 dark:even:bg-transparent dark:hover:bg-indigo-500/30"
                            >
                              <td className="px-4 py-3">
                                <p className="font-medium text-gray-900 dark:text-gray-100">{appointment.customer}</p>
                                <p className="text-xs text-gray-500 dark:text-gray-400">{appointment.time}</p>
                              </td>
                              <td className="px-4 py-3 text-gray-600 dark:text-gray-300">{appointment.service}</td>
                              <td className="px-4 py-3 text-gray-600 dark:text-gray-300">{appointment.staff}</td>
                              <td className="px-4 py-3 text-right">
                                <div className="inline-flex flex-col items-end gap-1 text-right">
                                  <span className={`font-medium ${tone}`}>
                                    {appointment.issue || appointment.status || '—'}
                                  </span>
                                  {appointment.reason && (
                                    <span className="text-xs text-gray-500 dark:text-gray-400">{appointment.reason}</span>
                                  )}
                                  {appointment.status === 'no-show' && appointment.noShowRevision !== null && (
                                    <button
                                      type="button"
                                      onClick={() => onRevertNoShow(appointment.id, appointment.noShowRevision ?? undefined)}
                                      className="text-xs font-medium text-emerald-600 transition-colors duration-200 hover:text-emerald-500"
                                    >
                                      Revert
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        })
                      )}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      </div>

      {/* Financials section - Keep mounted at all times */}
      <div className={paymentsClasses}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-xl font-semibold text-foreground">Financials</h2>
          <Link
            href={getI18nPath('/business-dashboard/v2', locale)}
            className="rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground hover:bg-primary/90"
          >
            Manual bookings
          </Link>
        </div>

        <div className="mt-4 flex flex-wrap gap-2">
          {[
            { key: 'overview', label: 'Overview' },
            { key: 'refunds', label: 'Cancellations & Refunds' },
          ].map((tab) => {
            const isActive = activePaymentsTab === tab.key;
            return (
              <button
                type="button"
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
          <Link
            href={`${getI18nPath('/business-dashboard/v2', locale)}?section=payments`}
            className="inline-block text-sm font-medium text-primary underline"
          >
            Open payment analytics
          </Link>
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
                        type="button"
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
                              <th className="px-4 py-3 text-left font-medium">Stored paid</th>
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
                                  <td className="px-4 py-3">{formatPersistedPaymentAmount(item.paidTotal, item.paidCurrency)}</td>
                                  <td className="px-4 py-3 font-semibold text-foreground">
                                    {refundAmountLabel(item)}
                                  </td>
                                  <td className="px-4 py-3">
                                    <span className={`inline-flex rounded-full px-2 py-1 text-xs font-medium ${statusClasses}`}>
                                      {item.refundStatus}
                                    </span>
                                  </td>
                                  <td className="px-4 py-3">
                                    <div className="flex flex-wrap items-center gap-2">
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          onOpenRefundDrawer(item);
                                        }}
                                        className="rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted"
                                      >
                                        View details
                                      </button>
                                      {item.bookingType !== 'service' && (
                                        <button
                                          type="button"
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
                                      )}
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          onCopyRefundMemo(item);
                                        }}
                                        disabled={!canCopyRefundMemo(item)}
                                        className="rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted"
                                      >
                                        Copy refund memo
                                      </button>
                                      <button
                                        type="button"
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
              <Link
                className="text-sm font-medium text-primary underline"
                href={`${getI18nPath('/business-dashboard/v2', locale)}?section=payments`}
              >
                View refund metrics in Financials
              </Link>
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
                type="button"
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
                      {formatPersistedPaymentAmount(drawerItem.paidTotal, drawerItem.paidCurrency)}
                    </div>
                  </div>
                  <div>
                    <div className="text-muted-foreground">Refund due</div>
                    <div className="font-medium text-foreground">
                      {refundAmountLabel(drawerItem)}
                    </div>
                  </div>
                  <div>
                    <div className="text-muted-foreground">Currency</div>
                    <div className="font-medium text-foreground">{drawerItem.refundCurrency ?? 'Unavailable'}</div>
                  </div>
                  <div>
                    <div className="text-muted-foreground">Minor unit</div>
                    <div className="font-medium text-foreground">{drawerItem.refundAmountMinor ?? 'Unavailable'}</div>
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
                    <dt className="text-muted-foreground">{drawerItem.cancellationId < 0 ? 'Refund submitted at' : 'Cancelled at'}</dt>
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
                  type="button"
                  onClick={() => handleCopyRefundDetails(drawerItem)}
                  className="rounded-md border border-border px-3 py-2 text-sm text-foreground hover:bg-muted"
                >
                  Copy details
                </button>
                <button
                  type="button"
                  onClick={() => onCopyRefundMemo(drawerItem)}
                  disabled={!canCopyRefundMemo(drawerItem)}
                  className="rounded-md border border-border px-3 py-2 text-sm text-foreground hover:bg-muted"
                >
                  Copy memo
                </button>
              </div>
              <div className="flex flex-wrap gap-2">
                {drawerItem.bookingType !== 'service' && drawerItem.refundStatus === 'pending' && (
                  <button
                    type="button"
                    onClick={() => handleMarkProcessedClick(drawerItem)}
                    className="rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground hover:bg-primary/90"
                  >
                    Mark processed
                  </button>
                )}
                <button
                  type="button"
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
      {activeSection === 'reports' && (
        <div className={reportsClasses}>
          <h2 className="text-xl font-semibold text-foreground">Reports</h2>
          <Link href={`${getI18nPath('/business-dashboard/v2', locale)}?section=reports`} className="w-fit text-sm font-medium text-primary underline">
            Open Reports
          </Link>
        </div>
      )}

      {/* Settings section - Keep mounted at all times to preserve form state */}
      <SettingsPanel
        className={settingsClasses}
        visible={activeSection === 'settings'}
        activeTab={activeSettingsTab}
        onSelectTab={setActiveSettingsTab}
      />
    </>
  );
}
