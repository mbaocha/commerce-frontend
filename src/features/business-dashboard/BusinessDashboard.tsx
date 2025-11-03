'use client';

import React, { useEffect, useState } from 'react';
import { useSearchParams, useParams } from 'next/navigation';
import type {
  Appointment,
  WalkInForm,
  Transaction,
  ReportsFilter,
  ReportsPeriod,
  Period,
  SettingsTab,
} from './business-dashboard.types';
import { BusinessDashboardTabs } from './components/BusinessDashboardTabs';
import { getDashboardData, markAppointmentNoShow, collectBalance, revertNoShow, getPaymentStatistics, getReportsData } from '@/app/actions/dashboard';
import { DashboardHeader } from '@/features/onboarding/DashboardHeader';
import { DashboardNavigationTabs } from '@/components/DashboardNavigationTabs';
import { DashboardFooter } from '@/components/DashboardFooter';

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
    if (section === 'settings') setActiveSection('settings');
    else if (section === 'payments') setActiveSection('payments');
    else if (section === 'reports') setActiveSection('reports');
    else if (!section || section === 'dashboard') setActiveSection('dashboard');
    
    // Set active settings tab if on settings section
    if (tab && ['profile','services','availability','payment-methods','faqs'].includes(tab)) {
      setActiveSettingsTab(tab as SettingsTab);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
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

  const [reportsData, setReportsData] = useState<Array<{ id: number; date: string; service: string; method: string; amount: number; type: string }>>([]);
  const [reportsSummary, setReportsSummary] = useState({ totalRevenue: 0, appointments: 0, refunds: 0 });
  const [reportsLoading, setReportsLoading] = useState(false);

  // Cache keys for dashboard data
  const CACHE_KEY = 'business_dashboard_data';
  const CACHE_TIMESTAMP_KEY = 'business_dashboard_timestamp';
  const CACHE_TTL = 30000; // 30 seconds cache

  // Fetch dashboard data on mount (with cache check)
  useEffect(() => {
    const loadDashboardData = async () => {
      // Check cache first to avoid refetch on remount
      if (typeof window !== 'undefined') {
        const cachedData = sessionStorage.getItem(CACHE_KEY);
        const cachedTimestamp = sessionStorage.getItem(CACHE_TIMESTAMP_KEY);
        
        if (cachedData && cachedTimestamp) {
          const age = Date.now() - parseInt(cachedTimestamp, 10);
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
              hour12: true 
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
              hour12: true 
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

  const appointmentsWithBalance = [...completedAppointments, ...upcomingAppointments].filter(apt => apt.balance !== '$0');
  const totalOutstandingBalances = appointmentsWithBalance.reduce((sum, apt) => sum + parseFloat(apt.balance.replace('$', '')), 0);

  const openWalkInModal = () => {
    setWalkInForm({ customer: '', service: '', staff: '', time: '', totalPrice: '', reservationFee: '', status: 'completed', method: 'cash' });
    setShowWalkInModal(true);
  };
  const onSetWalkIn = (field: keyof WalkInForm, value: string) => setWalkInForm(prev => ({ ...prev, [field]: value }));
  const onCloseWalkInModal = () => setShowWalkInModal(false);
  const onSaveWalkIn = () => {
    const id = Date.now();
    const totalAmountNum = Math.max(0, parseFloat(walkInForm.totalPrice || '0'));
    const reservationFeeNum = Math.max(0, parseFloat(walkInForm.reservationFee || '0'));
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
    if (walkInForm.status === 'completed') setCompletedAppointments(prev => [...prev, newAppt]);
    else setUpcomingAppointments(prev => [...prev, newAppt]);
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
            hour12: true 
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
            hour12: true 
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
            hour12: true 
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
            hour12: true 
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
          customDateRange.endDate || undefined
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
    if (reportsFilter === 'all') return reportsData;
    return reportsData.filter(tx => {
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
      refunds: refunds.length 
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
      {/* Use the same header as Organization Members page for consistency */}
      <div className="shadow-md">
        <div className="mx-auto flex max-w-screen-xl items-center justify-between px-3 py-4">
          <DashboardHeader
            menu={[]}  // Empty menu - Business Dashboard tabs handle navigation
          />
        </div>
      </div>

      <div className="min-h-[calc(100vh-72px)] bg-muted">
        <div className="mx-auto max-w-screen-xl px-3 pb-16 pt-6">
          <DashboardNavigationTabs />

        <BusinessDashboardTabs
          activeSection={activeSection}
          setActiveSection={setActiveSection}
          activeSettingsTab={activeSettingsTab}
          setActiveSettingsTab={setActiveSettingsTab}
          completedAppointments={completedAppointments}
          upcomingAppointments={upcomingAppointments}
          cancelledAppointments={cancelledAppointments}
          transactions={transactions}
          onMarkAsNoShow={handleMarkAsNoShow}
          onRevertNoShow={handleRevertNoShow}
          onCollectBalance={handleCollectBalance}
          dashboardStats={dashboardStats}
          paymentStats={paymentStats}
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


