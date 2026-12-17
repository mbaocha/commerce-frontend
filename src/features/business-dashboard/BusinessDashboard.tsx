'use client';

import { useSearchParams } from 'next/navigation';
import React, { useCallback, useEffect, useRef, useState } from 'react';

import { getDashboardData, revertNoShow } from '@/app/actions/dashboard';
import { getRefundQueue, markRefundProcessedAction, resendPaymentLinkAction, searchBookingsAction } from '@/app/actions/payments-dashboard';
import { DashboardFooter } from '@/components/DashboardFooter';
import { DashboardNavigationTabs } from '@/components/DashboardNavigationTabs';
import { DashboardHeader } from '@/features/onboarding/DashboardHeader';

import type {
  Appointment,
  AppointmentStatus,
  BookingRow,
  PaymentStatus,
  RefundItem,
  SettingsTab,
} from './business-dashboard.types';
import { BookingSearchBar } from './components/BookingSearchBar';
import { BusinessDashboardTabs } from './components/BusinessDashboardTabs';

type BookingSearchState = { q: string; type: 'all' | 'service' | 'room' };

export function BusinessDashboard() {
  const [activeSection, setActiveSection] = useState<'dashboard' | 'payments' | 'reports' | 'settings'>('dashboard');
  const [activeSettingsTab, setActiveSettingsTab] = useState<SettingsTab>('profile');
  const searchParams = useSearchParams();

  // Initialize from query once
  useEffect(() => {
    const section = searchParams.get('section');
    const tab = searchParams.get('tab');

    // Set active section based on URL parameter
    if (section === 'settings') {
      setActiveSection('settings');
    } else if (section === 'payments') {
      setActiveSection('payments');
    } else if (section === 'reports') {
      setActiveSection('reports');
    } else if (!section || section === 'dashboard') {
      setActiveSection('dashboard');
    }

    // Set active settings tab if on settings section
    if (tab && ['profile', 'services', 'booking-information', 'availability', 'payment-methods', 'faqs'].includes(tab)) {
      setActiveSettingsTab(tab as SettingsTab);
    }
  }, [searchParams]);

  const [loading, setLoading] = useState(true);

  const [completedAppointments, setCompletedAppointments] = useState<Appointment[]>([]);
  const [upcomingAppointments, setUpcomingAppointments] = useState<Appointment[]>([]);
  const [cancelledAppointments, setCancelledAppointments] = useState<Appointment[]>([]);
  const [rejectedNoShowRevisions, setRejectedNoShowRevisions] = useState<Partial<Record<number, number>>>({});
  const reviewedCancelledAppointments = cancelledAppointments.map((appointment) => {
    const rejectedRevision = rejectedNoShowRevisions[appointment.id];
    return appointment.noShowRevision && rejectedRevision !== undefined
      && Date.parse(appointment.noShowRevision) <= rejectedRevision
      ? { ...appointment, noShowRevision: null }
      : appointment;
  });
  const [dashboardStats, setDashboardStats] = useState({
    activeStaffCount: 0,
    todayAppointmentsCount: 0,
    completedCount: 0,
    upcomingCount: 0,
    cancellationsCount: 0,
    noShowCount: 0,
    cancelledCount: 0,
  });

  const [activePaymentsTab, setActivePaymentsTab] = useState<'overview' | 'refunds'>('overview');
  useEffect(() => {
    if (searchParams.get('section') === 'payments' && searchParams.get('tab') === 'refunds') {
      setActivePaymentsTab('refunds');
    }
  }, [searchParams]);
  const [refunds, setRefunds] = useState<{ pending: RefundItem[]; processed: RefundItem[]; failed: RefundItem[] }>({
    pending: [],
    processed: [],
    failed: [],
  });
  const [refundsLoading, setRefundsLoading] = useState(false);
  const [refundFilter, setRefundFilter] = useState<'pending' | 'processed' | 'failed'>('pending');

  const [refundDrawer, setRefundDrawer] = useState<{ open: boolean; item?: RefundItem }>({
    open: false,
  });
  const [refundFocusCode, setRefundFocusCode] = useState<string | null>(null);

  const [bookingSearch, setBookingSearch] = useState<BookingSearchState>({ q: '', type: 'all' });
  const [bookingSearchLoading, setBookingSearchLoading] = useState(false);
  const [bookingResults, setBookingResults] = useState<BookingRow[]>([]);
  const [bookingDetail, setBookingDetail] = useState<{ open: boolean; booking?: BookingRow }>({ open: false });

  const [toast, setToast] = useState<{ text: string; type: 'success' | 'error' } | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const mapAppointmentFromApi = useCallback((apt: any): Appointment => {
    const totalAmount = Number(apt.totalAmount);
    const paidAmount = Number(apt.paidAmount);
    const balanceDue = Number(apt.balanceDue);

    const appointmentDateRaw = apt.appointmentDatetime ?? apt.startsAt ?? apt.starts_at ?? null;
    const appointmentDate = appointmentDateRaw ? new Date(appointmentDateRaw) : null;
    const hasValidDate = appointmentDate && !Number.isNaN(appointmentDate.valueOf());
    const fallbackTime = typeof apt.appointmentTime === 'string' && apt.appointmentTime.trim().length > 0
      ? apt.appointmentTime.trim()
      : '—';
    const timeLabel = hasValidDate
      ? appointmentDate.toLocaleTimeString('en-US', {
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
      })
      : fallbackTime;

    let paymentStatus: PaymentStatus = 'no-payment';
    if (balanceDue === 0) {
      paymentStatus = 'paid-in-full';
    } else if (paidAmount > 0) {
      paymentStatus = 'partial-payment';
    }

    const rawStatus = typeof apt.status === 'string' ? apt.status.toLowerCase() : '';
    let appointmentStatus: AppointmentStatus = 'upcoming';
    if (rawStatus === 'completed') {
      appointmentStatus = 'completed';
    } else if (rawStatus === 'no_show' || rawStatus === 'no-show') {
      appointmentStatus = 'no-show';
    } else if (rawStatus === 'cancelled' || rawStatus === 'canceled') {
      appointmentStatus = 'cancelled';
    } else if (rawStatus === 'checked_in' || rawStatus === 'checked-in') {
      appointmentStatus = 'completed';
    } else if (['pending', 'confirmed', 'scheduled', 'upcoming'].includes(rawStatus)) {
      appointmentStatus = 'upcoming';
    }

    return {
      id: apt.id,
      time: timeLabel,
      customer: apt.customer?.name || 'Unknown',
      service: apt.service?.name || 'Unknown',
      staff: apt.staff?.name || 'Unknown',
      totalAmount: `$${totalAmount.toFixed(2)}`,
      reservationFee: `$${paidAmount.toFixed(2)}`,
      balance: `$${balanceDue.toFixed(2)}`,
      paymentStatus,
      status: appointmentStatus,
    };
  }, []);

  const mapCancellationFromApi = useCallback((canc: any): Appointment => {
    const base = mapAppointmentFromApi(canc.appointment);
    return {
      ...base,
      noShowRevision: canc.appointment.bookingType === 'service'
        ? (canc.appointment.status === 'no_show' && canc.appointment.updatedAt
            ? new Date(canc.appointment.updatedAt).toISOString()
            : null)
        : undefined,
      issue: canc.cancellationType === 'no_show' ? 'No Show' : 'Cancelled',
      reason: canc.reason || 'N/A',
      status: canc.cancellationType === 'no_show' ? 'no-show' : 'cancelled',
    };
  }, [mapAppointmentFromApi]);

  const showToast = (message: string, type: 'success' | 'error' = 'success') => {
    setToast({ text: message, type });
    if (typeof window !== 'undefined') {
      if (toastTimerRef.current) {
        window.clearTimeout(toastTimerRef.current);
      }
      toastTimerRef.current = window.setTimeout(() => {
        setToast(null);
        toastTimerRef.current = null;
      }, 3500);
    }
  };

  useEffect(() => {
    return () => {
      if (typeof window !== 'undefined' && toastTimerRef.current) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!refundFocusCode) {
      return;
    }
    const allRefunds = [...refunds.pending, ...refunds.processed, ...refunds.failed];
    const match = allRefunds.find(item => item.bookingCode === refundFocusCode);
    if (match) {
      const status = match.refundStatus === 'processed' ? 'processed' : match.refundStatus === 'failed' ? 'failed' : 'pending';
      setRefundFilter(status);
      setRefundDrawer({ open: true, item: match });
      setRefundFocusCode(null);
    }
  }, [refundFocusCode, refunds]);

  useEffect(() => {
    const loadDashboardData = async () => {
      setLoading(true);
      try {
        const result = await getDashboardData();
        if (result.success && result.data) {
          const completedRaw = (result.data.completedAppointments || []) as any[];
          const upcomingRaw = (result.data.upcomingAppointments || []) as any[];
          const cancelledRaw = (result.data.cancellations || []) as any[];
          const completed = completedRaw.map(mapAppointmentFromApi);
          const upcoming = upcomingRaw.map(mapAppointmentFromApi);
          const cancelled = cancelledRaw.map(mapCancellationFromApi);

          setCompletedAppointments(completed);
          setUpcomingAppointments(upcoming);
          setCancelledAppointments(cancelled);
          setDashboardStats(result.data.stats);
        }
      } catch (error) {
        console.error('Error loading dashboard data:', error);
      } finally {
        setLoading(false);
      }
    };

    loadDashboardData();
  }, [mapAppointmentFromApi, mapCancellationFromApi]);

  useEffect(() => {
    if (activeSection !== 'payments' || activePaymentsTab !== 'refunds') {
      return;
    }

    let isCancelled = false;

    const loadRefunds = async () => {
      setRefundsLoading(true);
      try {
        const result = await getRefundQueue();
        if (!isCancelled) {
          if (result.success && result.data) {
            setRefunds(result.data);
          } else {
            showToast(result.error || 'Couldn’t load refunds.', 'error');
          }
        }
      } catch (error) {
        console.error('Error loading refunds queue:', error);
        if (!isCancelled) {
          showToast('Couldn’t load refunds. Please try again.', 'error');
        }
      } finally {
        if (!isCancelled) {
          setRefundsLoading(false);
        }
      }
    };

    loadRefunds();

    return () => {
      isCancelled = true;
    };
  }, [activeSection, activePaymentsTab]);

  const handleRevertNoShow = async (appointmentId: number, expectedRevision?: string) => {
    const result = await revertNoShow(appointmentId, expectedRevision);
    if (!result.success) {
      showToast(result.error, 'error');
    }
    const stale = !result.success && result.stale;
    if (stale && expectedRevision) {
      const rejectedRevision = Date.parse(expectedRevision);
      setRejectedNoShowRevisions(previous => ({
        ...previous,
        [appointmentId]: Math.max(previous[appointmentId] ?? -Infinity, rejectedRevision),
      }));
    }
    if (result.success || stale) {
      const dashboardResult = await getDashboardData();
      if (dashboardResult.success && dashboardResult.data) {
        const completedRaw = (dashboardResult.data.completedAppointments || []) as any[];
        const upcomingRaw = (dashboardResult.data.upcomingAppointments || []) as any[];
        const cancelledRaw = (dashboardResult.data.cancellations || []) as any[];
        const completed = completedRaw.map(mapAppointmentFromApi);
        const upcoming = upcomingRaw.map(mapAppointmentFromApi);
        const cancelled = cancelledRaw.map(mapCancellationFromApi);

        setCompletedAppointments(completed);
        setUpcomingAppointments(upcoming);
        setCancelledAppointments(cancelled);
        setDashboardStats(dashboardResult.data.stats);
      }
    }
  };

  const handleMarkRefundProcessed = async (cancellationId: number, processorRef?: string, note?: string) => {
    let originalItem: RefundItem | undefined;
    let optimisticItem: RefundItem | undefined;

    setRefunds((prev) => {
      originalItem = prev.pending.find(item => item.cancellationId === cancellationId);
      if (!originalItem) {
        return prev;
      }
      optimisticItem = {
        ...originalItem,
        refundStatus: 'processed',
        processorRef: processorRef ?? originalItem.processorRef ?? '',
        processedAt: new Date().toISOString(),
      };

      return {
        pending: prev.pending.filter(item => item.cancellationId !== cancellationId),
        processed: optimisticItem ? [optimisticItem, ...prev.processed] : prev.processed,
        failed: prev.failed,
      };
    });

    if (!originalItem || !optimisticItem) {
      showToast('Refund not found in queue.', 'error');
      return;
    }

    const result = await markRefundProcessedAction({ cancellationId, processorRef, note });

    if (!result.success) {
      setRefunds(prev => ({
        pending: [originalItem!, ...prev.pending],
        processed: prev.processed.filter(item => item.cancellationId !== cancellationId),
        failed: prev.failed,
      }));
      showToast(result.error || 'Couldn’t update refund. Please try again.', 'error');
      return;
    }

    setRefunds(prev => ({
      pending: prev.pending,
      processed: prev.processed.map(item =>
        item.cancellationId === cancellationId
          ? {
              ...item,
              notes: result.data?.notes ?? optimisticItem!.notes,
              processorRef: processorRef ?? item.processorRef,
            }
          : item,
      ),
      failed: prev.failed,
    }));

    if (refundDrawer.open && refundDrawer.item?.cancellationId === cancellationId) {
      setRefundDrawer({
        open: true,
        item: {
          ...optimisticItem,
          notes: result.data?.notes ?? optimisticItem.notes,
        },
      });
    }

    showToast('Refund marked as processed.');
  };

  const handleOpenRefundDrawer = (item: RefundItem) => {
    setRefundDrawer({ open: true, item });
  };

  const handleCloseRefundDrawer = () => {
    setRefundDrawer(prev => ({ ...prev, open: false }));
  };

  const handleCopyRefundMemo = async (item: RefundItem) => {
    if (!item.refundCurrency || !item.refundAmountMinor) {
      return;
    }
    const memo = `${item.bookingCode}:${item.refundAmountMinor}:${item.refundCurrency}`;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(memo);
        showToast('Refund memo copied.');
      } else {
        throw new Error('Clipboard not available');
      }
    } catch (error) {
      console.error('Unable to copy refund memo:', error);
      showToast('Unable to copy refund memo. Please copy manually.', 'error');
    }
  };

  const handleBookingSearchChange = <Field extends keyof BookingSearchState>(
    field: Field,
    value: BookingSearchState[Field],
  ) => {
    setBookingSearch(prev => ({
      ...prev,
      [field]: value,
    }));
  };

  const handleSearchBookings = async () => {
    if (!bookingSearch.q.trim()) {
      showToast('Enter a booking code or customer detail to search.', 'error');
      return;
    }

    setBookingSearchLoading(true);
    try {
      const result = await searchBookingsAction(bookingSearch);
      if (result.success && Array.isArray(result.data)) {
        setBookingResults(result.data);
        if (result.data.length === 0) {
          showToast('No bookings found for that search.', 'error');
        }
      } else {
        showToast(result.error || 'Search failed. Please try again.', 'error');
      }
    } catch (error) {
      console.error('Error searching bookings:', error);
      showToast('Search failed. Please try again.', 'error');
    } finally {
      setBookingSearchLoading(false);
    }
  };

  const handleOpenBookingDetail = (booking: BookingRow) => {
    setBookingDetail({ open: true, booking });
  };

  const handleCloseBookingDetail = () => {
    setBookingDetail({ open: false });
  };

  const handleResendPaymentLink = async (bookingCode: string) => {
    try {
      const result = await resendPaymentLinkAction({ bookingCode });
      if (result.success && result.data?.url) {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          try {
            await navigator.clipboard.writeText(result.data.url);
            showToast('Payment link copied to clipboard.');
          } catch (error) {
            console.warn('Clipboard write failed, presenting URL:', error);
            showToast(`Payment link ready: ${result.data.url}`);
          }
        } else {
          showToast(`Payment link ready: ${result.data.url}`);
        }
      } else {
        showToast(result.error || 'Unable to generate payment link.', 'error');
      }
    } catch (error) {
      console.error('Error resending payment link:', error);
      showToast('Unable to generate payment link.', 'error');
    }
  };

  const handleCollectBalanceForBooking = (booking: BookingRow) => {
    showToast(`Collect balance for ${booking.booking_code} coming soon.`);
  };

  const handleGoToCancellation = (bookingCode: string) => {
    setActiveSection('payments');
    setActivePaymentsTab('refunds');
    setRefundFocusCode(bookingCode);
  };

  return (
    <div className="min-h-screen bg-background">
      {toast && (
        <div
          className={`fixed right-4 top-4 z-50 rounded-md px-4 py-3 text-sm font-medium shadow-lg ${
            toast.type === 'success' ? 'bg-emerald-600 text-white' : 'bg-red-600 text-white'
          }`}
        >
          {toast.text}
        </div>
      )}
      {/* Use the same header as Organization Members page for consistency */}
      <div className="shadow-md">
        <div className="mx-auto flex max-w-screen-xl items-center justify-between px-3 py-4">
          <DashboardHeader
            menu={[]} // Empty menu - Business Dashboard tabs handle navigation
          />
        </div>
      </div>

      <div className="min-h-[calc(100vh-72px)] bg-muted">
        <div className="mx-auto max-w-screen-xl px-3 pb-16 pt-6">
          <DashboardNavigationTabs />

          {activeSection === 'payments' && (
            <div className="mt-4">
              <BookingSearchBar
                value={bookingSearch}
                onChange={handleBookingSearchChange}
                onSubmit={handleSearchBookings}
                loading={bookingSearchLoading}
                results={bookingResults}
                onOpenDetails={handleOpenBookingDetail}
                onResendPaymentLink={handleResendPaymentLink}
                onCollectBalance={handleCollectBalanceForBooking}
                onGoToCancellation={handleGoToCancellation}
                detail={bookingDetail}
                onCloseDetail={handleCloseBookingDetail}
              />
            </div>
          )}

          <BusinessDashboardTabs
            activeSection={activeSection}
            setActiveSection={setActiveSection}
            activeSettingsTab={activeSettingsTab}
            setActiveSettingsTab={setActiveSettingsTab}
            activePaymentsTab={activePaymentsTab}
            setActivePaymentsTab={setActivePaymentsTab}
            refunds={refunds}
            refundsLoading={refundsLoading}
            refundFilter={refundFilter}
            setRefundFilter={setRefundFilter}
            refundDrawer={refundDrawer}
            onOpenRefundDrawer={handleOpenRefundDrawer}
            onCloseRefundDrawer={handleCloseRefundDrawer}
            onMarkRefundProcessed={handleMarkRefundProcessed}
            onCopyRefundMemo={handleCopyRefundMemo}
            completedAppointments={completedAppointments}
            upcomingAppointments={upcomingAppointments}
            cancelledAppointments={reviewedCancelledAppointments}
            onRevertNoShow={handleRevertNoShow}
            dashboardStats={dashboardStats}
            loading={loading}
          />
        </div>
      </div>

      <DashboardFooter />
    </div>
  );
}
