'use client';
import React, { useEffect, useState } from 'react';
import type {
  Appointment,
  ReportsFilter,
  ReportsPeriod,
  Period,
  SettingsTab,
  WalkInForm,
} from '../business-dashboard.types';
import { WalkInModal } from './WalkInModal';
import ServicesForm from '@/features/onboarding/ServicesForm';
import ProfileForm from '@/features/onboarding/ProfileForm';
import GeneralAvailabilityForm from '@/features/onboarding/GeneralAvailabilityForm';
import PaymentMethodsForm from '@/features/onboarding/PaymentMethodsForm';
import FAQsForm from '@/features/onboarding/FAQsForm';
import RoomTypeForm from '@/features/onboarding/RoomTypeForm';
import RoomExtrasForm from '@/features/onboarding/RoomExtrasForm';
import HotelAvailabilityForm from '@/features/onboarding/HotelAvailabilityForm';

export function BusinessDashboardTabs(props: {
  activeSection: 'dashboard' | 'payments' | 'reports' | 'settings';
  setActiveSection: (s: 'dashboard' | 'payments' | 'reports' | 'settings') => void;
  activeSettingsTab: SettingsTab;
  setActiveSettingsTab: (t: SettingsTab) => void;
  completedAppointments: Appointment[];
  upcomingAppointments: Appointment[];
  cancelledAppointments: Appointment[];
  transactions: Array<{ id: number; title: string; customer: string; amount: number; status: 'Completed' | 'Pending' | 'Failed'; method: string; type: 'payment' | 'refund'; reason?: string; }>;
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
    activeSettingsTab,
    setActiveSettingsTab,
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
    ? businessCategory.toLowerCase().includes('hospitality') || 
      businessCategory.toLowerCase().includes('accommodation')
    : false;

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
      <svg viewBox={`0 0 ${width} ${height}`} className="w-full h-60">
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
    return isActive ? base : base + ' hidden';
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

        {loading ? (
          <div className="text-center py-8">
            <p className="text-muted-foreground">Loading dashboard data...</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-6">
            <div className="bg-gradient-to-br from-green-50 to-green-100 border border-green-200 rounded-lg p-6">
              <h3 className="text-sm font-medium text-green-700 mb-2">Today's Revenue</h3>
              <p className="text-3xl font-bold text-green-800">${dashboardStats.todayRevenue.toFixed(2)}</p>
              <p className="text-sm text-green-600 mt-1">
                {dashboardStats.revenueChange > 0 ? '+' : ''}{dashboardStats.revenueChange.toFixed(1)}% from yesterday
              </p>
            </div>

            <div className="bg-gradient-to-br from-blue-50 to-blue-100 border border-blue-200 rounded-lg p-6">
              <h3 className="text-sm font-medium text-blue-700 mb-2">Active Staff</h3>
              <p className="text-3xl font-bold text-blue-800">{dashboardStats.activeStaffCount}</p>
              <p className="text-sm text-blue-600 mt-1">All available</p>
            </div>

            <div className="bg-gradient-to-br from-purple-50 to-purple-100 border border-purple-200 rounded-lg p-6">
              <h3 className="text-sm font-medium text-purple-700 mb-2">Today's Appointments</h3>
              <p className="text-3xl font-bold text-purple-800">{dashboardStats.todayAppointmentsCount}</p>
              <p className="text-sm text-purple-600 mt-1">{dashboardStats.completedCount} completed, {dashboardStats.upcomingCount} upcoming</p>
            </div>

            <div className="bg-gradient-to-br from-orange-50 to-orange-100 border border-orange-200 rounded-lg p-6">
              <h3 className="text-sm font-medium text-orange-700 mb-2">Outstanding Balances</h3>
              <p className="text-3xl font-bold text-orange-800">${dashboardStats.outstandingBalancesAmount.toFixed(2)}</p>
              <p className="text-sm text-orange-600 mt-1">{dashboardStats.outstandingBalancesCount} appointments with balance due</p>
            </div>

            <div className="bg-gradient-to-br from-red-50 to-red-100 border border-red-200 rounded-lg p-6">
              <h3 className="text-sm font-medium text-red-700 mb-2">Cancellations</h3>
              <p className="text-3xl font-bold text-red-800">{dashboardStats.cancellationsCount}</p>
              <p className="text-sm text-red-600 mt-1">{dashboardStats.noShowCount} no-show, {dashboardStats.cancelledCount} cancelled</p>
            </div>
          </div>
        )}

        {appointmentsWithBalance.length > 0 && (
          <div className="bg-card border border-border rounded-lg p-6">
            <h3 className="text-lg font-semibold text-foreground mb-4">Outstanding Balances</h3>
            <div className="space-y-3">
              {appointmentsWithBalance.map(appointment => (
                <div key={appointment.id} className="flex items-center justify-between p-3 bg-orange-50 rounded-lg">
                  <div>
                    <div className="font-medium">{appointment.customer}</div>
                    <div className="text-sm text-muted-foreground">{appointment.service} - {appointment.time} - {appointment.staff}</div>
                  </div>
                  <div className="text-right">
                    <div className="font-semibold text-orange-700">{appointment.balance} due</div>
                    <div className="text-xs text-muted-foreground">Paid {appointment.reservationFee} of {appointment.totalAmount}</div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        <WalkInModal isOpen={showWalkInModal} form={walkInForm} onClose={onCloseWalkInModal} onSave={onSaveWalkIn} onChange={onSetWalkIn} />

        {/* Today's Appointments - Split Tables */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Completed Appointments */}
          <div className="bg-card border border-border rounded-lg p-6">
            <h3 className="text-lg font-semibold text-foreground mb-4">Completed Today</h3>
            <div className="overflow-x-auto">
              <table className="w-full text-sm min-w-[900px] table-fixed">
                <thead>
                  <tr className="border-b border-border">
                    <th className="text-left py-3 px-2">Time</th>
                    <th className="text-left py-3 px-2">Customer</th>
                    <th className="text-left py-3 px-2">Service</th>
                    <th className="text-left py-3 px-2">Staff</th>
                    <th className="text-left py-3 px-2">Payment</th>
                    <th className="text-left py-3 px-2">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {completedAppointments.map((appointment, index) => (
                    <tr key={appointment.id} className={index % 2 === 0 ? 'bg-green-50/30' : 'bg-white'}>
                      <td className="py-3 px-2">{appointment.time}</td>
                      <td className="py-3 px-2 font-medium">{appointment.customer}</td>
                      <td className="py-3 px-2">{appointment.service}</td>
                      <td className="py-3 px-2">{appointment.staff}</td>
                      <td className="py-3 px-2">
                        <div className="flex flex-col gap-1">
                          <div className="text-sm font-medium">Total: {appointment.totalAmount}</div>
                          <div className="text-xs text-muted-foreground">Paid: {appointment.reservationFee}</div>
                          {appointment.balance !== '$0' && (
                            <div className="text-xs text-orange-600 font-medium">Balance: {appointment.balance}</div>
                          )}
                        </div>
                      </td>
                      <td className="py-3 px-2">
                        {appointment.paymentStatus === 'paid-in-full' && (
                          <span className="inline-flex items-center px-2 py-1 rounded-full text-xs font-medium bg-green-100 text-green-800">✓ Paid</span>
                        )}
                        {appointment.paymentStatus === 'partial-payment' && (
                          <span className="inline-flex items-center px-2 py-1 rounded-full text-xs font-medium bg-orange-100 text-orange-800">⚠ Balance Due</span>
                        )}
                        {appointment.paymentStatus === 'no-payment' && (
                          <span className="inline-flex items-center px-2 py-1 rounded-full text-xs font-medium bg-red-100 text-red-800">❌ No Payment</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="mt-4 p-3 bg-green-50 rounded-md">
              <p className="text-sm font-medium text-green-800">
                Total Completed: {'$'}{completedAppointments.reduce((sum, apt) => sum + parseFloat(apt.totalAmount.replace('$', '')), 0).toFixed(2)}
              </p>
            </div>
          </div>

          {/* Upcoming Appointments */}
          <div className="bg-card border border-border rounded-lg p-6">
            <h3 className="text-lg font-semibold text-foreground mb-4">Upcoming Today</h3>
            <div className="overflow-x-auto">
              <table className="w-full text-sm min-w-[900px] table-fixed">
                <thead>
                  <tr className="border-b border-border">
                    <th className="text-left py-3 px-2">Time</th>
                    <th className="text-left py-3 px-2">Customer</th>
                    <th className="text-left py-3 px-2">Service</th>
                    <th className="text-left py-3 px-2">Staff</th>
                    <th className="text-left py-3 px-2">Payment</th>
                    <th className="text-left py-3 px-2">Status</th>
                    <th className="text-left py-3 px-2">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {upcomingAppointments.map((appointment, index) => (
                    <tr key={appointment.id} className={index % 2 === 0 ? 'bg-blue-50/30' : 'bg-white'}>
                      <td className="py-3 px-2">{appointment.time}</td>
                      <td className="py-3 px-2 font-medium">{appointment.customer}</td>
                      <td className="py-3 px-2">{appointment.service}</td>
                      <td className="py-3 px-2">{appointment.staff}</td>
                      <td className="py-3 px-2">
                        <div className="flex flex-col gap-1">
                          <div className="text-sm font-medium">Total: {appointment.totalAmount}</div>
                          <div className="text-xs text-muted-foreground">Paid: {appointment.reservationFee}</div>
                          {appointment.balance !== '$0' && (
                            <div className="text-xs text-orange-600 font-medium">Balance: {appointment.balance}</div>
                          )}
                        </div>
                      </td>
                      <td className="py-3 px-2">
                        {appointment.paymentStatus === 'paid-in-full' && (
                          <span className="inline-flex items-center px-2 py-1 rounded-full text-xs font-medium bg-green-100 text-green-800">✓ Paid</span>
                        )}
                        {appointment.paymentStatus === 'partial-payment' && (
                          <span className="inline-flex items-center px-2 py-1 rounded-full text-xs font-medium bg-orange-100 text-orange-800">⚠ Balance Due</span>
                        )}
                        {appointment.paymentStatus === 'no-payment' && (
                          <span className="inline-flex items-center px-2 py-1 rounded-full text-xs font-medium bg-red-100 text-red-800">❌ No Payment</span>
                        )}
                      </td>
                      <td className="py-3 px-2">
                        <div className="flex gap-2">
                          <button onClick={() => onMarkAsNoShow(appointment.id)} className="px-3 py-1 text-xs bg-red-100 text-red-800 rounded-full hover:bg-red-200 transition-colors">No Show</button>
                          {appointment.balance !== '$0' && (
                            <button onClick={() => onCollectBalance(appointment.id)} className="px-3 py-1 text-xs bg-green-100 text-green-800 rounded-full hover:bg-green-200 transition-colors">Collect</button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="mt-4 p-3 bg-blue-50 rounded-md">
              <p className="text-sm font-medium text-blue-800">
                Total Upcoming: {'$'}{upcomingAppointments.reduce((sum, apt) => sum + parseFloat(apt.totalAmount.replace('$', '')), 0).toFixed(2)}
              </p>
            </div>
          </div>
        </div>

        {/* Cancellations & Issues */}
        <div className="bg-card border border-border rounded-lg p-6">
          <h3 className="text-lg font-semibold text-foreground mb-4">Cancellations & Issues</h3>
          <div className="overflow-x-auto">
            <table className="w-full text-sm min-w-[900px] table-fixed">
              <thead>
                <tr className="border-b border-border">
                  <th className="text-left py-3 px-2">Time</th>
                  <th className="text-left py-3 px-2">Customer</th>
                  <th className="text-left py-3 px-2">Service</th>
                  <th className="text-left py-3 px-2">Staff</th>
                  <th className="text-left py-3 px-2">Payment</th>
                  <th className="text-left py-3 px-2">Issue</th>
                  <th className="text-left py-3 px-2">Reason</th>
                  <th className="text-left py-3 px-2">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {cancelledAppointments.map((appointment, index) => (
                  <tr key={appointment.id} className={index % 2 === 0 ? 'bg-orange-50/30' : 'bg-white'}>
                    <td className="py-3 px-2">{appointment.time}</td>
                    <td className="py-3 px-2 font-medium">{appointment.customer}</td>
                    <td className="py-3 px-2">{appointment.service}</td>
                    <td className="py-3 px-2">{appointment.staff}</td>
                    <td className="py-3 px-2">
                      <div className="flex flex-col gap-1">
                        <div className="text-sm font-medium">Total: {appointment.totalAmount}</div>
                        <div className="text-xs text-muted-foreground">Paid: {appointment.reservationFee}</div>
                        {appointment.balance !== '$0' && (
                          <div className="text-xs text-orange-600 font-medium">Balance: {appointment.balance}</div>
                        )}
                      </div>
                    </td>
                    <td className="py-3 px-2">
                      <span className={`px-2 py-1 text-xs rounded-full ${appointment.status === 'no-show' ? 'bg-red-100 text-red-800' : 'bg-orange-100 text-orange-800'}`}>{appointment.issue}</span>
                    </td>
                    <td className="py-3 px-2 text-muted-foreground">{appointment.reason}</td>
                    <td className="py-3 px-2">
                      {appointment.status === 'no-show' && (
                        <button onClick={() => onRevertNoShow(appointment.id)} className="px-3 py-1 text-xs bg-green-100 text-green-800 rounded-full hover:bg-green-200 transition-colors">Revert</button>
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
        <div className="flex items-center justify-between">
            <h2 className="text-xl font-semibold text-foreground">Payments</h2>
            <button onClick={onOpenWalkInModal} className="px-3 py-2 text-sm rounded-md bg-primary text-primary-foreground hover:bg-primary/90">+ Walk‑in Booking/Payment</button>
          </div>

          {loading ? (
            <div className="text-center py-8">
              <p className="text-muted-foreground">Loading payment data...</p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-6 gap-6">
              <div className="bg-card border border-border rounded-lg p-6">
                <h3 className="text-sm font-medium text-muted-foreground mb-2">Total Revenue (Today)</h3>
                <p className="text-3xl font-bold text-foreground">${paymentStats.todayRevenue.toFixed(2)}</p>
                <p className={`text-sm mt-1 ${paymentStats.todayChange >= 0 ? 'text-green-600' : 'text-red-600'}`}>
                  {paymentStats.todayChange >= 0 ? '+' : ''}{paymentStats.todayChange.toFixed(1)}% from yesterday
                </p>
              </div>
              <div className="bg-card border border-border rounded-lg p-6">
                <h3 className="text-sm font-medium text-muted-foreground mb-2">Past 7 Days</h3>
                <p className="text-3xl font-bold text-foreground">${paymentStats.last7DaysRevenue.toFixed(2)}</p>
                <p className={`text-sm mt-1 ${paymentStats.last7DaysChange >= 0 ? 'text-green-600' : 'text-red-600'}`}>
                  {paymentStats.last7DaysChange >= 0 ? '+' : ''}{paymentStats.last7DaysChange.toFixed(1)}% from last week
                </p>
              </div>
              <div className="bg-card border border-border rounded-lg p-6">
                <h3 className="text-sm font-medium text-muted-foreground mb-2">Total Revenue (This Month)</h3>
                <p className="text-3xl font-bold text-foreground">${paymentStats.thisMonthRevenue.toFixed(2)}</p>
                <p className={`text-sm mt-1 ${paymentStats.thisMonthChange >= 0 ? 'text-green-600' : 'text-red-600'}`}>
                  {paymentStats.thisMonthChange >= 0 ? '+' : ''}{paymentStats.thisMonthChange.toFixed(1)}% from last month
                </p>
              </div>
              <div className="bg-card border border-border rounded-lg p-6">
                <h3 className="text-sm font-medium text-muted-foreground mb-2">Pending Payments</h3>
                <p className="text-3xl font-bold text-foreground">${paymentStats.pendingPayments.toFixed(2)}</p>
                <p className="text-sm text-muted-foreground mt-1">{paymentStats.pendingPaymentsCount} pending transactions</p>
              </div>
              <div className="bg-card border border-border rounded-lg p-6">
                <h3 className="text-sm font-medium text-muted-foreground mb-2">Refunds (Today)</h3>
                <p className="text-3xl font-bold text-foreground text-amber-600">${paymentStats.todayRefunds.toFixed(2)}</p>
                <p className="text-sm text-amber-600 mt-1">{paymentStats.todayRefundsCount} refund processed</p>
              </div>
              <div className="bg-card border border-border rounded-lg p-6">
                <h3 className="text-sm font-medium text-muted-foreground mb-2">Pending Refunds</h3>
                <p className="text-3xl font-bold text-foreground text-amber-600">${paymentStats.pendingRefunds.toFixed(2)}</p>
                <p className="text-sm text-muted-foreground mt-1">{paymentStats.pendingRefundsCount} refunds in progress</p>
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div className="bg-card border border-border rounded-lg p-6">
              <h3 className="text-lg font-semibold text-foreground mb-4">Revenue by Service Type</h3>
              <div className="space-y-3">
                {paymentStats.revenueByService.length > 0 ? (
                  (() => {
                    const colors = ['bg-blue-500', 'bg-green-500', 'bg-orange-500', 'bg-purple-500', 'bg-pink-500'];
                    return paymentStats.revenueByService.map((row, index) => (
                      <div key={row.service} className="space-y-1">
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-2">
                            <span className={`inline-block w-2 h-2 rounded-full ${colors[index % colors.length]}`}></span>
                            <span className="text-sm font-medium">{row.service}</span>
                          </div>
                          <div className="text-sm tabular-nums">${row.amount.toFixed(2)} • {row.percentage}%</div>
                        </div>
                        <div className="h-2 w-full rounded bg-muted overflow-hidden">
                          <div className={`h-full ${colors[index % colors.length]}`} style={{ width: `${row.percentage}%` }} />
                        </div>
                      </div>
                    ));
                  })()
                ) : (
                  <p className="text-sm text-muted-foreground">No revenue data available</p>
                )}
              </div>
            </div>

            <div className="bg-card border border-border rounded-lg p-6">
              <h3 className="text-lg font-semibold text-foreground mb-4">Revenue by Payment Method</h3>
              {paymentStats.revenueByMethod.length > 0 ? (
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
                      {paymentStats.revenueByMethod.map(r => {
                        const color = methodColors[r.method] || 'bg-gray-500';
                        const label = methodLabels[r.method] || r.method;
                        return (
                          <div key={r.method} className="space-y-1">
                            <div className="flex items-center justify-between">
                              <div className="flex items-center gap-2">
                                <span className={`inline-block w-2 h-2 rounded-full ${color}`}></span>
                                <span className="text-sm font-medium">{label}</span>
                              </div>
                              <div className="text-sm tabular-nums">${r.amount.toFixed(2)} • {r.percentage}%</div>
                            </div>
                            <div className="h-2 w-full rounded bg-muted overflow-hidden">
                              <div className={`h-full ${color}`} style={{ width: `${r.percentage}%` }} />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  );
                })()
              ) : (
                <p className="text-sm text-muted-foreground">No payment method data available</p>
              )}
            </div>
          </div>

          {/* Revenue Trends */}
          <div className="bg-card border border-border rounded-lg p-6">
            <h3 className="text-lg font-semibold text-foreground mb-4">Revenue Trends</h3>
            <div className="space-y-6">
              <div className="flex space-x-2">
                {(['daily','weekly','monthly'] as Period[]).map((p: Period) => {
                  const isActive = revenuePeriod === p;
                  return (
                    <button key={p} onClick={() => setRevenuePeriod(p)} className={`px-3 py-1 text-sm rounded-md ${isActive ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground hover:bg-muted/80'}`}>{p[0].toUpperCase()+p.slice(1)}</button>
                  );
                })}
              </div>
              <div className="bg-muted rounded-lg p-2">
                <LineChart data={revenueSeries[revenuePeriod] || []} />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="rounded-md bg-muted p-3">
                  <div className="text-xs text-muted-foreground">Min</div>
                  <div className="text-lg font-semibold">
                    ${(revenueSeries[revenuePeriod] || []).length > 0 
                      ? Math.min(...(revenueSeries[revenuePeriod] || [])).toLocaleString() 
                      : '0'}
                  </div>
                </div>
                <div className="rounded-md bg-muted p-3">
                  <div className="text-xs text-muted-foreground">Max</div>
                  <div className="text-lg font-semibold">
                    ${(revenueSeries[revenuePeriod] || []).length > 0 
                      ? Math.max(...(revenueSeries[revenuePeriod] || [])).toLocaleString() 
                      : '0'}
                  </div>
                </div>
                <div className="rounded-md bg-muted p-3">
                  <div className="text-xs text-muted-foreground">Average</div>
                  <div className="text-lg font-semibold">
                    ${(revenueSeries[revenuePeriod] || []).length > 0
                      ? Math.round((revenueSeries[revenuePeriod] || []).reduce((a,b)=>a+b,0)/(revenueSeries[revenuePeriod] || []).length).toLocaleString()
                      : '0'}
                  </div>
                </div>
              </div>
            </div>
          </div>
      </div>

      {/* Reports section - Keep mounted at all times */}
      <div className={reportsClasses}>
        <div className="flex items-center justify-between">
            <h2 className="text-xl font-semibold text-foreground">Reports</h2>
            <div className="flex items-center gap-3">
              <select value={reportsFilter} onChange={(e) => setReportsFilter(e.target.value as ReportsFilter)} className="px-3 py-2 text-sm border border-input rounded-md bg-background text-foreground">
                <option value="all">All Transactions</option>
                <option value="payments">Payments Only</option>
                <option value="refunds">Refunds Only</option>
                <option value="dialogcart">DialogCart Only</option>
                <option value="cash">Cash Only</option>
                <option value="transfer-pos">Transfer/POS Only</option>
              </select>
              <button onClick={() => exportToCSV(reportsPeriod, reportsFilter, customDateRange)} className="px-4 py-2 text-sm rounded-md bg-primary text-primary-foreground hover:bg-primary/90">Export CSV</button>
            </div>
          </div>

          <div className="space-y-4">
            <div className="flex space-x-2">
              {(['today','last7days','last30days','custom'] as ReportsPeriod[]).map(p => (
                <button key={p} onClick={() => setReportsPeriod(p)} className={`px-3 py-1 text-sm rounded-md ${reportsPeriod === p ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground hover:bg-muted/80'}`}>{p === 'last7days' ? 'Last 7 Days' : p === 'last30days' ? 'Last 30 Days' : p === 'today' ? 'Today' : 'Custom Range'}</button>
              ))}
            </div>

            {reportsPeriod === 'custom' && (
              <div className="bg-muted/50 border border-border rounded-lg p-4">
                <h4 className="text-sm font-medium text-foreground mb-3">Select Date Range</h4>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-sm font-medium text-muted-foreground mb-1">Start Date</label>
                    <input type="date" value={customDateRange.startDate} onChange={(e) => handleCustomDateChange('startDate', e.target.value)} className="w-full px-3 py-2 border border-input rounded-md bg-background text-foreground" max={new Date().toISOString().split('T')[0]} />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-muted-foreground mb-1">End Date</label>
                    <input type="date" value={customDateRange.endDate} onChange={(e) => handleCustomDateChange('endDate', e.target.value)} className="w-full px-3 py-2 border border-input rounded-md bg-background text-foreground" max={new Date().toISOString().split('T')[0]} min={customDateRange.startDate} />
                  </div>
                </div>
                {customDateRange.startDate && customDateRange.endDate && (
                  <div className="mt-3 p-2 bg-primary/10 border border-primary/20 rounded-md text-sm text-primary">Showing data from {customDateRange.startDate} to {customDateRange.endDate}</div>
                )}
              </div>
            )}
          </div>

          {reportsLoading ? (
            <div className="text-center py-8">
              <p className="text-muted-foreground">Loading reports data...</p>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                <div className="bg-gradient-to-br from-green-50 to-green-100 border border-green-200 rounded-lg p-6">
                  <h3 className="text-sm font-medium text-green-700 mb-2">Total Revenue</h3>
                  <p className="text-3xl font-bold text-green-800">${(reportsSummary ? reportsSummary.totalRevenue : getFilteredSummary().totalRevenue).toLocaleString()}</p>
                </div>
                <div className="bg-gradient-to-br from-blue-50 to-blue-100 border border-blue-200 rounded-lg p-6">
                  <h3 className="text-sm font-medium text-blue-700 mb-2">Appointments</h3>
                  <p className="text-3xl font-bold text-blue-800">{reportsSummary ? reportsSummary.appointments : getFilteredSummary().appointments}</p>
                </div>
                <div className="bg-gradient-to-br from-orange-50 to-orange-100 border border-orange-200 rounded-lg p-6">
                  <h3 className="text-sm font-medium text-orange-700 mb-2">Refunds</h3>
                  <p className="text-3xl font-bold text-orange-800">{reportsSummary ? reportsSummary.refunds : getFilteredSummary().refunds}</p>
                </div>
              </div>

              <div className="bg-card border border-border rounded-lg p-6">
                <h3 className="text-lg font-semibold text-foreground mb-4">Recent Transactions</h3>
                {getFilteredTransactions().length === 0 ? (
                  <div className="text-center py-8">
                    <p className="text-muted-foreground">No transactions found for the selected period</p>
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b border-border">
                          <th className="text-left py-3 px-2">Date</th>
                          <th className="text-left py-3 px-2">Service</th>
                          <th className="text-left py-3 px-2">Method</th>
                          <th className="text-left py-3 px-2">Amount</th>
                          <th className="text-left py-3 px-2">Type</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border">
                        {getFilteredTransactions().map((tx, index) => (
                          <tr key={tx.id} className={index % 2 === 0 ? 'bg-blue-50' : 'bg-white'}>
                            <td className="py-3 px-2">{tx.date}</td>
                            <td className="py-3 px-2 font-medium">{tx.service}</td>
                            <td className="py-3 px-2">{tx.method}</td>
                            <td className={`py-3 px-2 font-semibold ${tx.type === 'Payment' ? 'text-green-700' : 'text-orange-700'}`}>{tx.type === 'Payment' ? '+' : '-'}${tx.amount.toFixed(2)}</td>
                            <td className="py-3 px-2">
                              <span className={`px-2 py-1 text-xs rounded-full ${tx.type === 'Payment' ? 'bg-green-100 text-green-800' : 'bg-orange-100 text-orange-800'}`}>{tx.type}</span>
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
        <div className="w-64 bg-card border border-border rounded-lg p-4">
          <h3 className="text-lg font-semibold text-foreground mb-4">Settings</h3>
          <nav className="space-y-2">
            {(['profile','services','availability','payment-methods','faqs'] as SettingsTab[]).map(tab => (
              <button key={tab} onClick={() => setActiveSettingsTab(tab)} className={`w-full text-left px-3 py-2 rounded-md text-sm ${activeSettingsTab === tab ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground hover:bg-muted'}`}>
                {tab === 'faqs' ? 'FAQ Setup' : tab.replace(/-/g, ' ').replace(/\b\w/g, l => l.toUpperCase())}
              </button>
            ))}
          </nav>
        </div>
        <div className="flex-1 bg-card border border-border rounded-lg p-6">
          {/* Keep all forms mounted to preserve state, but only show the active tab */}
          {isLoadingCategory ? (
            <div className="text-center py-8">
              <p className="text-muted-foreground">Loading...</p>
            </div>
          ) : (
            <>
              <div className={activeSettingsTab === 'profile' ? '' : 'hidden'}>
                <ProfileForm mode="settings" />
              </div>
              <div className={activeSettingsTab === 'services' ? '' : 'hidden'}>
                {isHospitality ? (
                  <div className="space-y-8">
                    <RoomTypeForm mode="settings" />
                    <RoomExtrasForm mode="settings" />
                  </div>
                ) : (
                  <ServicesForm mode="settings" />
                )}
              </div>
              <div className={activeSettingsTab === 'availability' ? '' : 'hidden'}>
                {isHospitality ? (
                  <HotelAvailabilityForm mode="settings" />
                ) : (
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