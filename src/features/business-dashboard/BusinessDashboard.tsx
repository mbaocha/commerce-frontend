'use client';

import { useParams, useSearchParams } from 'next/navigation';
import React, { useEffect, useRef, useState } from 'react';

import { getDashboardData, getPaymentStatistics, getReportsData, markAppointmentNoShow, revertNoShow } from '@/app/actions/dashboard';
import { getRefundQueue, listWebhookEvents, markRefundProcessedAction, resendPaymentLinkAction, searchBookingsAction } from '@/app/actions/payments-dashboard';
import { DashboardFooter } from '@/components/DashboardFooter';
import { DashboardNavigationTabs } from '@/components/DashboardNavigationTabs';
import { DashboardHeader } from '@/features/onboarding/DashboardHeader';

import type {
  Appointment,
  BookingRow,
  Period,
  RefundItem,
  ReportsFilter,
  ReportsPeriod,
  SettingsTab,
  Transaction,
  WalkInForm,
  WebhookEvent,
} from './business-dashboard.types';
import { BookingSearchBar } from './components/BookingSearchBar';
import { BusinessDashboardTabs } from './components/BusinessDashboardTabs';

type BookingSearchState = { q: string; type: 'all' | 'service' | 'room' };

export function BusinessDashboard() {
  const [activeSection, setActiveSection] = useState<'dashboard' | 'payments' | 'reports' | 'settings'>('dashboard');
  const [activeSettingsTab, setActiveSettingsTab] = useState<SettingsTab>('profile');
  const searchParams = useSearchParams();
  const params = useParams();
  const locale = params.locale as string;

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
    if (tab && ['profile', 'services', 'availability', 'payment-methods', 'faqs'].includes(tab)) {
      setActiveSettingsTab(tab as SettingsTab);
    }
  }, [searchParams]);

  const [reportsPeriod, setReportsPeriod] = useState<ReportsPeriod>('last7days');
  const [customDateRange, setCustomDateRange] = useState({ startDate: '', endDate: '' });
  const [reportsFilter, setReportsFilter] = useState<ReportsFilter>('all');
  const [loading, setLoading] = useState(true);

  const [completedAppointments, setCompletedAppointments] = useState<Appointment[]>([]);
  const [upcomingAppointments, setUpcomingAppointments] = useState<Appointment[]>([]);
  const [cancelledAppointments, setCancelledAppointments] = useState<Appointment[]>([]);
  const [dashboardStats, setDashboardStats] = useState({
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
  });

  const [paymentStats, setPaymentStats] = useState({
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
    revenueByService: [] as Array<{ service: string; amount: number; percentage: number }>,
    revenueByMethod: [] as Array<{ method: string; amount: number; percentage: number }>,
    revenueTrends: {
      daily: [] as number[],
      weekly: [] as number[],
      monthly: [] as number[],
    },
  });

  const [activePaymentsTab, setActivePaymentsTab] = useState<'overview' | 'refunds'>('overview');
  const [refunds, setRefunds] = useState<{ pending: RefundItem[]; processed: RefundItem[]; failed: RefundItem[] }>({
    pending: [],
    processed: [],
    failed: [],
  });
  const [refundsLoading, setRefundsLoading] = useState(false);
  const [refundFilter, setRefundFilter] = useState<'pending' | 'processed' | 'failed'>('pending');
  const [refundMetrics, setRefundMetrics] = useState({
    pendingCount: 0,
    pendingAmount: 0,
    processedCount7d: 0,
    processedAmount7d: 0,
    failedCount7d: 0,
  });
  const [refundDrawer, setRefundDrawer] = useState<{ open: boolean; item?: RefundItem }>({
    open: false,
  });
  const [refundFocusCode, setRefundFocusCode] = useState<string | null>(null);

  const [webhookEvents, setWebhookEvents] = useState<WebhookEvent[]>([]);
  const [webhookNextCursor, setWebhookNextCursor] = useState<number | undefined>(undefined);
  const [webhookLoading, setWebhookLoading] = useState(false);
  const [showAdvancedReconciliation, setShowAdvancedReconciliation] = useState(false);

  const [bookingSearch, setBookingSearch] = useState<BookingSearchState>({ q: '', type: 'all' });
  const [bookingSearchLoading, setBookingSearchLoading] = useState(false);
  const [bookingResults, setBookingResults] = useState<BookingRow[]>([]);
  const [bookingDetail, setBookingDetail] = useState<{ open: boolean; booking?: BookingRow }>({ open: false });

  const [toast, setToast] = useState<{ text: string; type: 'success' | 'error' } | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const paymentHealthLoadedRef = useRef(false);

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

  const fetchWebhookEvents = async ({
    cursor,
    append = false,
    skipCache = false,
  }: {
    cursor?: number;
    append?: boolean;
    skipCache?: boolean;
  } = {}) => {
    if (!skipCache && !append && cursor === undefined && typeof window !== 'undefined') {
      const cachedData = sessionStorage.getItem(WEBHOOKS_CACHE_KEY);
      const cachedTimestamp = sessionStorage.getItem(WEBHOOKS_CACHE_TIMESTAMP_KEY);
      if (cachedData && cachedTimestamp) {
        const age = Date.now() - Number.parseInt(cachedTimestamp, 10);
        if (age < CACHE_TTL) {
          try {
            const parsed = JSON.parse(cachedData);
            setWebhookEvents(parsed.events || []);
            setWebhookNextCursor(parsed.nextCursor);
            setWebhookLoading(false);
            return;
          } catch (error) {
            console.warn('[BusinessDashboard] Failed to parse cached webhook events', error);
          }
        }
      }
    }

    setWebhookLoading(true);
    try {
      const result = await listWebhookEvents({ limit: 100, cursor });
      if (result.success && result.data) {
        setWebhookEvents((prev) => {
          const combined = append ? [...prev, ...result.data.events] : result.data.events;
          if (typeof window !== 'undefined') {
            sessionStorage.setItem(
              WEBHOOKS_CACHE_KEY,
              JSON.stringify({ events: combined, nextCursor: result.data.nextCursor }),
            );
            sessionStorage.setItem(WEBHOOKS_CACHE_TIMESTAMP_KEY, Date.now().toString());
          }
          return combined;
        });
        setWebhookNextCursor(result.data.nextCursor);
      } else {
        showToast(result.error || 'Couldn’t load Stripe events.', 'error');
      }
    } catch (error) {
      console.error('Error loading webhook events:', error);
      showToast('Couldn’t load Stripe events. Please try again.', 'error');
    } finally {
      setWebhookLoading(false);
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
    const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;

    const pendingAmount = refunds.pending.reduce((sum, refund) => sum + (refund.refundAmount || 0), 0);
    const processedWithin7d = refunds.processed.filter((refund) => {
      const processedAt = refund.processedAt ? new Date(refund.processedAt).getTime() : Number.NaN;
      return !Number.isNaN(processedAt) && processedAt >= sevenDaysAgo;
    });
    const processedAmount7d = processedWithin7d.reduce((sum, refund) => sum + (refund.refundAmount || 0), 0);
    const failedWithin7d = refunds.failed.filter((refund) => {
      const cancelledAt = refund.cancelledAt ? new Date(refund.cancelledAt).getTime() : Number.NaN;
      return !Number.isNaN(cancelledAt) && cancelledAt >= sevenDaysAgo;
    });

    setRefundMetrics({
      pendingCount: refunds.pending.length,
      pendingAmount,
      processedCount7d: processedWithin7d.length,
      processedAmount7d,
      failedCount7d: failedWithin7d.length,
    });
  }, [refunds]);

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

  const [reportsData, setReportsData] = useState<Array<{ id: number; date: string; service: string; method: string; amount: number; type: string }>>([]);
  const [reportsSummary, setReportsSummary] = useState({ totalRevenue: 0, appointments: 0, refunds: 0 });
  const [reportsLoading, setReportsLoading] = useState(false);

  // Cache keys for dashboard data
  const CACHE_KEY = 'business_dashboard_data';
  const CACHE_TIMESTAMP_KEY = 'business_dashboard_timestamp';
  const CACHE_TTL = 30000; // 30 seconds cache
  const REFUNDS_CACHE_KEY = 'BUSINESS_DASHBOARD_REFUNDS_CACHE';
  const REFUNDS_CACHE_TIMESTAMP_KEY = 'BUSINESS_DASHBOARD_REFUNDS_CACHE_TS';
  const WEBHOOKS_CACHE_KEY = 'BUSINESS_DASHBOARD_WEBHOOKS_CACHE';
  const WEBHOOKS_CACHE_TIMESTAMP_KEY = 'BUSINESS_DASHBOARD_WEBHOOKS_CACHE_TS';

  // Fetch dashboard data on mount (with cache check)
  useEffect(() => {
    const loadDashboardData = async () => {
      // Check cache first to avoid refetch on remount
      if (typeof window !== 'undefined') {
        const cachedData = sessionStorage.getItem(CACHE_KEY);
        const cachedTimestamp = sessionStorage.getItem(CACHE_TIMESTAMP_KEY);

        if (cachedData && cachedTimestamp) {
          const age = Date.now() - Number.parseInt(cachedTimestamp, 10);
          if (age < CACHE_TTL) {
            // Use cached data
            try {
              const parsed = JSON.parse(cachedData);
              setCompletedAppointments(parsed.completed || []);
              setUpcomingAppointments(parsed.upcoming || []);
              setCancelledAppointments(parsed.cancelled || []);
              setDashboardStats(parsed.stats || {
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
              });
              setPaymentStats(parsed.paymentStats || {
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
              });
              setLoading(false);
              return; // Skip API call if cache is valid
            } catch (e) {
              console.error('Error parsing cached data:', e);
              // Fall through to fetch fresh data
            }
          }
        }
      }

      setLoading(true);
      try {
        const result = await getDashboardData();
        if (result.success && result.data) {
          // Map database appointments to UI format
          const mapAppointment = (apt: any): Appointment => {
            const totalAmount = Number(apt.totalAmount);
            const paidAmount = Number(apt.paidAmount);
            const balanceDue = Number(apt.balanceDue);
            const timeStr = typeof apt.appointmentTime === 'string'
              ? apt.appointmentTime
              : apt.appointmentTime?.toString() || '';
            const timeFormatted = timeStr.slice(0, 5); // Format HH:mm
            const time12hr = new Date(`2000-01-01T${timeFormatted}`).toLocaleTimeString('en-US', {
              hour: 'numeric',
              minute: '2-digit',
              hour12: true,
            });

            let paymentStatus: 'paid-in-full' | 'partial-payment' | 'no-payment';
            if (balanceDue === 0) {
              paymentStatus = 'paid-in-full';
            } else if (paidAmount > 0) {
              paymentStatus = 'partial-payment';
            } else {
              paymentStatus = 'no-payment';
            }

            return {
              id: apt.id,
              time: time12hr,
              customer: apt.customer?.name || 'Unknown',
              service: apt.service?.name || 'Unknown',
              staff: apt.staff?.name || 'Unknown',
              totalAmount: `$${totalAmount.toFixed(2)}`,
              reservationFee: `$${paidAmount.toFixed(2)}`,
              balance: `$${balanceDue.toFixed(2)}`,
              paymentStatus,
              status: apt.status === 'completed' ? 'completed' : apt.status === 'scheduled' ? 'upcoming' : apt.status as any,
            };
          };

          const completed = (result.data.completedAppointments || []).map(mapAppointment);
          const upcoming = (result.data.upcomingAppointments || []).map(mapAppointment);

          // Map cancellations
          const cancelled = (result.data.cancellations || []).map((canc: any) => {
            const apt = canc.appointment;
            const totalAmount = Number(apt.totalAmount);
            const paidAmount = Number(apt.paidAmount);
            const balanceDue = Number(apt.balanceDue);
            const timeStr = typeof apt.appointmentTime === 'string'
              ? apt.appointmentTime
              : apt.appointmentTime?.toString() || '';
            const timeFormatted = timeStr.slice(0, 5);
            const time12hr = new Date(`2000-01-01T${timeFormatted}`).toLocaleTimeString('en-US', {
              hour: 'numeric',
              minute: '2-digit',
              hour12: true,
            });

            let paymentStatus: 'paid-in-full' | 'partial-payment' | 'no-payment';
            if (balanceDue === 0) {
              paymentStatus = 'paid-in-full';
            } else if (paidAmount > 0) {
              paymentStatus = 'partial-payment';
            } else {
              paymentStatus = 'no-payment';
            }

            return {
              id: apt.id,
              time: time12hr,
              customer: apt.customer?.name || 'Unknown',
              service: apt.service?.name || 'Unknown',
              staff: apt.staff?.name || 'Unknown',
              totalAmount: `$${totalAmount.toFixed(2)}`,
              reservationFee: `$${paidAmount.toFixed(2)}`,
              balance: `$${balanceDue.toFixed(2)}`,
              paymentStatus,
              issue: canc.cancellationType === 'no_show' ? 'No Show' : 'Cancelled',
              reason: canc.reason || 'N/A',
              status: canc.cancellationType === 'no_show' ? 'no-show' : 'cancelled',
            };
          });

          setCompletedAppointments(completed);
          setUpcomingAppointments(upcoming);
          setCancelledAppointments(cancelled);
          setDashboardStats(result.data.stats);

          // Load payment statistics
          const paymentResult = await getPaymentStatistics();
          if (paymentResult.success && paymentResult.data) {
            setPaymentStats(paymentResult.data);

            // Cache the data for faster remount
            if (typeof window !== 'undefined') {
              try {
                sessionStorage.setItem(CACHE_KEY, JSON.stringify({
                  completed,
                  upcoming,
                  cancelled,
                  stats: result.data.stats,
                  paymentStats: paymentResult.data,
                }));
                sessionStorage.setItem(CACHE_TIMESTAMP_KEY, Date.now().toString());
              } catch (e) {
                console.error('Error caching dashboard data:', e);
              }
            }
          }
        }
      } catch (error) {
        console.error('Error loading dashboard data:', error);
      } finally {
        setLoading(false);
      }
    };

    loadDashboardData();
  }, []);

  useEffect(() => {
    if (activeSection !== 'payments' || activePaymentsTab !== 'refunds') {
      return;
    }

    let isCancelled = false;

    const loadRefunds = async () => {
      if (typeof window !== 'undefined') {
        const cachedData = sessionStorage.getItem(REFUNDS_CACHE_KEY);
        const cachedTimestamp = sessionStorage.getItem(REFUNDS_CACHE_TIMESTAMP_KEY);
        if (cachedData && cachedTimestamp) {
          const age = Date.now() - Number.parseInt(cachedTimestamp, 10);
          if (age < CACHE_TTL) {
            try {
              const parsed = JSON.parse(cachedData);
              if (!isCancelled) {
                setRefunds(parsed);
                setRefundsLoading(false);
              }
              return;
            } catch (error) {
              console.warn('[BusinessDashboard] Failed to parse cached refunds', error);
            }
          }
        }
      }

      setRefundsLoading(true);
      try {
        const result = await getRefundQueue();
        if (!isCancelled) {
          if (result.success && result.data) {
            setRefunds(result.data);
            if (typeof window !== 'undefined') {
              sessionStorage.setItem(REFUNDS_CACHE_KEY, JSON.stringify(result.data));
              sessionStorage.setItem(REFUNDS_CACHE_TIMESTAMP_KEY, Date.now().toString());
            }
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

  useEffect(() => {
    if (activeSection !== 'payments') {
      return;
    }
    if (!paymentHealthLoadedRef.current) {
      paymentHealthLoadedRef.current = true;
      fetchWebhookEvents({ skipCache: false });
    }
  }, [activeSection]);

  useEffect(() => {
    if (!showAdvancedReconciliation) {
      return;
    }
    fetchWebhookEvents({ skipCache: false });
  }, [showAdvancedReconciliation]);

  const [transactions, setTransactions] = useState<Transaction[]>([
    { id: 1234, title: 'Payment #1234', customer: 'John Doe - Haircut', amount: 45, status: 'Completed', method: 'dialogcart', type: 'payment' },
    { id: 1235, title: 'Payment #1235', customer: 'Jane Smith - Styling', amount: 65, status: 'Completed', method: 'transfer/pos', type: 'payment' },
    { id: 1236, title: 'Payment #1236', customer: 'Cash Customer - Beard Trim', amount: 20, status: 'Completed', method: 'cash', type: 'payment' },
    { id: 1237, title: 'Refund #1237', customer: 'Mike Chen - Haircut', amount: 45, status: 'Completed', method: 'dialogcart', type: 'refund', reason: 'Cancelled within window', originalTransactionId: 1200 },
    { id: 1238, title: 'Refund #1238', customer: 'Sarah Wilson - Styling', amount: 65, status: 'Pending', method: 'transfer/pos', type: 'refund', reason: 'Cancelled within window', originalTransactionId: 1201 },
    { id: 1239, title: 'Refund #1239', customer: 'Alex Brown - Beard Trim', amount: 25, status: 'Failed', method: 'cash', type: 'refund', reason: 'Cancelled within window', originalTransactionId: 1202 },
  ]);

  const [revenuePeriod, setRevenuePeriod] = useState<Period>('daily');

  const [showWalkInModal, setShowWalkInModal] = useState(false);
  const [walkInForm, setWalkInForm] = useState<WalkInForm>({ customer: '', service: '', staff: '', time: '', totalPrice: '', reservationFee: '', status: 'completed', method: 'cash' });

  const mismatchedEvents = webhookEvents.filter(event => !(event.matched ?? Boolean(event.matchedBookingCode)));
  const paymentHealthSummary = {
    outstandingCount: mismatchedEvents.length,
    lastSyncedAt: webhookEvents[0]?.received_at ?? null,
  };
  const paymentHealthLoading = webhookLoading && webhookEvents.length === 0;

  const appointmentsWithBalance = [...completedAppointments, ...upcomingAppointments].filter(apt => apt.balance !== '$0');
  const totalOutstandingBalances = appointmentsWithBalance.reduce((sum, apt) => sum + Number.parseFloat(apt.balance.replace('$', '')), 0);

  const openWalkInModal = () => {
    setWalkInForm({ customer: '', service: '', staff: '', time: '', totalPrice: '', reservationFee: '', status: 'completed', method: 'cash' });
    setShowWalkInModal(true);
  };
  const onSetWalkIn = (field: keyof WalkInForm, value: string) => setWalkInForm(prev => ({ ...prev, [field]: value }));
  const onCloseWalkInModal = () => setShowWalkInModal(false);
  const onSaveWalkIn = () => {
    const id = Date.now();
    const totalAmountNum = Math.max(0, Number.parseFloat(walkInForm.totalPrice || '0'));
    const reservationFeeNum = Math.max(0, Number.parseFloat(walkInForm.reservationFee || '0'));
    const balanceNum = Math.max(0, totalAmountNum - reservationFeeNum);
    const newAppt: Appointment = {
      id,
      time: walkInForm.time || 'Now',
      customer: walkInForm.customer || 'Walk-in',
      service: walkInForm.service || 'Service',
      staff: walkInForm.staff || '',
      totalAmount: `$${totalAmountNum}`,
      reservationFee: `$${reservationFeeNum}`,
      balance: `$${balanceNum}`,
      paymentStatus: balanceNum === 0 ? 'paid-in-full' : reservationFeeNum > 0 ? 'partial-payment' : 'no-payment',
      status: walkInForm.status,
    };
    if (walkInForm.status === 'completed') {
      setCompletedAppointments(prev => [...prev, newAppt]);
    } else {
      setUpcomingAppointments(prev => [...prev, newAppt]);
    }
    setTransactions(prev => [{ id, title: `Payment #${id.toString().slice(-4)}`, customer: `${newAppt.customer} - ${newAppt.service}`, amount: reservationFeeNum, status: 'Completed', method: walkInForm.method, type: 'payment' }, ...prev]);
    setShowWalkInModal(false);
  };

  const handleMarkAsNoShow = async (appointmentId: number) => {
    const result = await markAppointmentNoShow(appointmentId);
    if (result.success) {
      // Refresh data
      const dashboardResult = await getDashboardData();
      if (dashboardResult.success && dashboardResult.data) {
        // Re-map appointments (same logic as in useEffect)
        const mapAppointment = (apt: any): Appointment => {
          const totalAmount = Number(apt.totalAmount);
          const paidAmount = Number(apt.paidAmount);
          const balanceDue = Number(apt.balanceDue);
          const timeStr = typeof apt.appointmentTime === 'string'
            ? apt.appointmentTime
            : apt.appointmentTime?.toString() || '';
          const timeFormatted = timeStr.slice(0, 5);
          const time12hr = new Date(`2000-01-01T${timeFormatted}`).toLocaleTimeString('en-US', {
            hour: 'numeric',
            minute: '2-digit',
            hour12: true,
          });

          let paymentStatus: 'paid-in-full' | 'partial-payment' | 'no-payment';
          if (balanceDue === 0) {
            paymentStatus = 'paid-in-full';
          } else if (paidAmount > 0) {
            paymentStatus = 'partial-payment';
          } else {
            paymentStatus = 'no-payment';
          }

          return {
            id: apt.id,
            time: time12hr,
            customer: apt.customer?.name || 'Unknown',
            service: apt.service?.name || 'Unknown',
            staff: apt.staff?.name || 'Unknown',
            totalAmount: `$${totalAmount.toFixed(2)}`,
            reservationFee: `$${paidAmount.toFixed(2)}`,
            balance: `$${balanceDue.toFixed(2)}`,
            paymentStatus,
            status: apt.status === 'completed' ? 'completed' : apt.status === 'scheduled' ? 'upcoming' : apt.status as any,
          };
        };

        const completed = (dashboardResult.data.completedAppointments || []).map(mapAppointment);
        const upcoming = (dashboardResult.data.upcomingAppointments || []).map(mapAppointment);

        const cancelled = (dashboardResult.data.cancellations || []).map((canc: any) => {
          const apt = canc.appointment;
          const totalAmount = Number(apt.totalAmount);
          const paidAmount = Number(apt.paidAmount);
          const balanceDue = Number(apt.balanceDue);
          const timeStr = typeof apt.appointmentTime === 'string'
            ? apt.appointmentTime
            : apt.appointmentTime?.toString() || '';
          const timeFormatted = timeStr.slice(0, 5);
          const time12hr = new Date(`2000-01-01T${timeFormatted}`).toLocaleTimeString('en-US', {
            hour: 'numeric',
            minute: '2-digit',
            hour12: true,
          });

          let paymentStatus: 'paid-in-full' | 'partial-payment' | 'no-payment';
          if (balanceDue === 0) {
            paymentStatus = 'paid-in-full';
          } else if (paidAmount > 0) {
            paymentStatus = 'partial-payment';
          } else {
            paymentStatus = 'no-payment';
          }

          return {
            id: apt.id,
            time: time12hr,
            customer: apt.customer?.name || 'Unknown',
            service: apt.service?.name || 'Unknown',
            staff: apt.staff?.name || 'Unknown',
            totalAmount: `$${totalAmount.toFixed(2)}`,
            reservationFee: `$${paidAmount.toFixed(2)}`,
            balance: `$${balanceDue.toFixed(2)}`,
            paymentStatus,
            issue: canc.cancellationType === 'no_show' ? 'No Show' : 'Cancelled',
            reason: canc.reason || 'N/A',
            status: canc.cancellationType === 'no_show' ? 'no-show' : 'cancelled',
          };
        });

        setCompletedAppointments(completed);
        setUpcomingAppointments(upcoming);
        setCancelledAppointments(cancelled);
        setDashboardStats(dashboardResult.data.stats);
      }
    }
  };

  const handleRevertNoShow = async (appointmentId: number) => {
    const result = await revertNoShow(appointmentId);
    if (result.success) {
      // Refresh data (same as above)
      const dashboardResult = await getDashboardData();
      if (dashboardResult.success && dashboardResult.data) {
        // Same mapping logic...
        const mapAppointment = (apt: any): Appointment => {
          const totalAmount = Number(apt.totalAmount);
          const paidAmount = Number(apt.paidAmount);
          const balanceDue = Number(apt.balanceDue);
          const timeStr = typeof apt.appointmentTime === 'string'
            ? apt.appointmentTime
            : apt.appointmentTime?.toString() || '';
          const timeFormatted = timeStr.slice(0, 5);
          const time12hr = new Date(`2000-01-01T${timeFormatted}`).toLocaleTimeString('en-US', {
            hour: 'numeric',
            minute: '2-digit',
            hour12: true,
          });

          let paymentStatus: 'paid-in-full' | 'partial-payment' | 'no-payment';
          if (balanceDue === 0) {
            paymentStatus = 'paid-in-full';
          } else if (paidAmount > 0) {
            paymentStatus = 'partial-payment';
          } else {
            paymentStatus = 'no-payment';
          }

          return {
            id: apt.id,
            time: time12hr,
            customer: apt.customer?.name || 'Unknown',
            service: apt.service?.name || 'Unknown',
            staff: apt.staff?.name || 'Unknown',
            totalAmount: `$${totalAmount.toFixed(2)}`,
            reservationFee: `$${paidAmount.toFixed(2)}`,
            balance: `$${balanceDue.toFixed(2)}`,
            paymentStatus,
            status: apt.status === 'completed' ? 'completed' : apt.status === 'scheduled' ? 'upcoming' : apt.status as any,
          };
        };

        const completed = (dashboardResult.data.completedAppointments || []).map(mapAppointment);
        const upcoming = (dashboardResult.data.upcomingAppointments || []).map(mapAppointment);
        const cancelled = (dashboardResult.data.cancellations || []).map((canc: any) => {
          const apt = canc.appointment;
          const totalAmount = Number(apt.totalAmount);
          const paidAmount = Number(apt.paidAmount);
          const balanceDue = Number(apt.balanceDue);
          const timeStr = typeof apt.appointmentTime === 'string'
            ? apt.appointmentTime
            : apt.appointmentTime?.toString() || '';
          const timeFormatted = timeStr.slice(0, 5);
          const time12hr = new Date(`2000-01-01T${timeFormatted}`).toLocaleTimeString('en-US', {
            hour: 'numeric',
            minute: '2-digit',
            hour12: true,
          });

          let paymentStatus: 'paid-in-full' | 'partial-payment' | 'no-payment';
          if (balanceDue === 0) {
            paymentStatus = 'paid-in-full';
          } else if (paidAmount > 0) {
            paymentStatus = 'partial-payment';
          } else {
            paymentStatus = 'no-payment';
          }

          return {
            id: apt.id,
            time: time12hr,
            customer: apt.customer?.name || 'Unknown',
            service: apt.service?.name || 'Unknown',
            staff: apt.staff?.name || 'Unknown',
            totalAmount: `$${totalAmount.toFixed(2)}`,
            reservationFee: `$${paidAmount.toFixed(2)}`,
            balance: `$${balanceDue.toFixed(2)}`,
            paymentStatus,
            issue: canc.cancellationType === 'no_show' ? 'No Show' : 'Cancelled',
            reason: canc.reason || 'N/A',
            status: canc.cancellationType === 'no_show' ? 'no-show' : 'cancelled',
          };
        });

        setCompletedAppointments(completed);
        setUpcomingAppointments(upcoming);
        setCancelledAppointments(cancelled);
        setDashboardStats(dashboardResult.data.stats);
      }
    }
  };

  const handleCollectBalance = async (appointmentId: number) => {
    // This should open a modal to collect payment
    // For now, just log
    console.log('Collecting balance for appointment:', appointmentId);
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

    if (typeof window !== 'undefined') {
      sessionStorage.removeItem(REFUNDS_CACHE_KEY);
      sessionStorage.removeItem(REFUNDS_CACHE_TIMESTAMP_KEY);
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

  const handleToggleAdvancedReconciliation = () => {
    const next = !showAdvancedReconciliation;
    setShowAdvancedReconciliation(next);
    if (next && webhookEvents.length === 0) {
      fetchWebhookEvents({ skipCache: true });
    }
  };

  const handleRefreshWebhooks = () => {
    paymentHealthLoadedRef.current = true;
    fetchWebhookEvents({ skipCache: true });
  };

  const handleLoadMoreWebhooks = () => {
    if (!webhookNextCursor) {
      return;
    }
    fetchWebhookEvents({ cursor: webhookNextCursor, append: true, skipCache: true });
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

  const handleCustomDateChange = (field: 'startDate' | 'endDate', value: string) => {
    setCustomDateRange(prev => ({ ...prev, [field]: value }));
  };

  // Load reports data when period or custom date range changes (with debouncing for date changes)
  useEffect(() => {
    // Only load if we have both dates for custom period, or if not custom period
    if (reportsPeriod === 'custom' && (!customDateRange.startDate || !customDateRange.endDate)) {
      return; // Don't load until both dates are set
    }

    const loadReportsData = async () => {
      setReportsLoading(true);
      try {
        const result = await getReportsData(
          reportsPeriod,
          customDateRange.startDate || undefined,
          customDateRange.endDate || undefined,
        );

        if (result.success && result.data) {
          setReportsData(result.data.transactions);
          setReportsSummary(result.data.summary);
        }
      } catch (error) {
        console.error('Error loading reports data:', error);
      } finally {
        setReportsLoading(false);
      }
    };

    // Debounce for date changes (but not for period changes)
    const timeoutId = setTimeout(() => {
      loadReportsData();
    }, reportsPeriod === 'custom' ? 500 : 0); // 500ms debounce for custom date changes

    return () => clearTimeout(timeoutId);
  }, [reportsPeriod, customDateRange.startDate, customDateRange.endDate]);

  const handleCustomSearch = () => {
    // Trigger reload by updating state (the useEffect will handle it)
    setReportsPeriod('custom');
  };

  const getFilteredTransactions = () => {
    if (reportsFilter === 'all') {
      return reportsData;
    }
    return reportsData.filter((tx) => {
      switch (reportsFilter) {
        case 'payments': return tx.type === 'Payment';
        case 'refunds': return tx.type === 'Refund';
        case 'dialogcart': return tx.method === 'dialogcart';
        case 'cash': return tx.method === 'cash';
        case 'transfer-pos': return tx.method === 'transfer/pos';
        default: return true;
      }
    });
  };

  const getFilteredSummary = () => {
    const filtered = getFilteredTransactions();
    const payments = filtered.filter(tx => tx.type === 'Payment');
    const refunds = filtered.filter(tx => tx.type === 'Refund');
    return {
      totalRevenue: payments.reduce((s, t) => s + t.amount, 0),
      appointments: payments.length,
      refunds: refunds.length,
    };
  };

  const exportToCSV = (period: ReportsPeriod, filter: ReportsFilter, customRange: { startDate: string; endDate: string }) => {
    const filteredTransactions = getFilteredTransactions();

    const csvContent = [
      ['Date', 'Service', 'Method', 'Amount', 'Type'],
      ...filteredTransactions.map(tx => [tx.date, tx.service, tx.method, String(tx.amount), tx.type]),
    ]
      .map(row => row.join(','))
      .join('\n');

    const blob = new Blob([csvContent], { type: 'text/csv' });
    const url = window.URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    const filterSuffix = filter !== 'all' ? `-${filter}` : '';
    const filename = period === 'custom'
      ? `transactions-custom${filterSuffix}-${customRange.startDate}-to-${customRange.endDate}.csv`
      : `transactions-${period}${filterSuffix}-${new Date().toISOString().split('T')[0]}.csv`;
    link.download = filename;
    link.click();
    window.URL.revokeObjectURL(url);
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
            refundMetrics={refundMetrics}
            refundDrawer={refundDrawer}
            onOpenRefundDrawer={handleOpenRefundDrawer}
            onCloseRefundDrawer={handleCloseRefundDrawer}
            onMarkRefundProcessed={handleMarkRefundProcessed}
            onCopyRefundMemo={handleCopyRefundMemo}
            webhookEvents={webhookEvents}
            webhookLoading={webhookLoading}
            webhookNextCursor={webhookNextCursor}
            onRefreshWebhooks={handleRefreshWebhooks}
            onLoadMoreWebhooks={handleLoadMoreWebhooks}
            completedAppointments={completedAppointments}
            upcomingAppointments={upcomingAppointments}
            cancelledAppointments={cancelledAppointments}
            transactions={transactions}
            onMarkAsNoShow={handleMarkAsNoShow}
            onRevertNoShow={handleRevertNoShow}
            onCollectBalance={handleCollectBalance}
            dashboardStats={dashboardStats}
            paymentStats={paymentStats}
            paymentHealth={paymentHealthSummary}
            paymentHealthLoading={paymentHealthLoading}
            showAdvancedReconciliation={showAdvancedReconciliation}
            onToggleAdvancedReconciliation={handleToggleAdvancedReconciliation}
            loading={loading}
            revenuePeriod={revenuePeriod}
            setRevenuePeriod={setRevenuePeriod}
            reportsPeriod={reportsPeriod}
            setReportsPeriod={setReportsPeriod}
            reportsFilter={reportsFilter}
            setReportsFilter={setReportsFilter}
            customDateRange={customDateRange}
            handleCustomDateChange={handleCustomDateChange}
            handleCustomSearch={handleCustomSearch}
            appointmentsWithBalance={appointmentsWithBalance}
            totalOutstandingBalances={totalOutstandingBalances}
            showWalkInModal={showWalkInModal}
            walkInForm={walkInForm}
            onOpenWalkInModal={openWalkInModal}
            onCloseWalkInModal={onCloseWalkInModal}
            onSaveWalkIn={onSaveWalkIn}
            onSetWalkIn={onSetWalkIn}
            getFilteredTransactions={getFilteredTransactions}
            getFilteredSummary={getFilteredSummary}
            exportToCSV={exportToCSV}
            reportsLoading={reportsLoading}
            reportsSummary={reportsSummary}
          />
        </div>
      </div>

      <DashboardFooter />
    </div>
  );
}
