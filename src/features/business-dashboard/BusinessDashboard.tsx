'use client';

import React, { useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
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

export function BusinessDashboard() {
  const [activeSection, setActiveSection] = useState<'dashboard' | 'payments' | 'reports' | 'settings'>('dashboard');
  const [activeSettingsTab, setActiveSettingsTab] = useState<SettingsTab>('profile');
  const searchParams = useSearchParams();

  // Initialize from query once
  useEffect(() => {
    const section = searchParams.get('section');
    const tab = searchParams.get('tab');
    if (section === 'settings') setActiveSection('settings');
    if (tab && ['profile','services','availability','payment-methods','faqs'].includes(tab)) {
      setActiveSettingsTab(tab as SettingsTab);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [reportsPeriod, setReportsPeriod] = useState<ReportsPeriod>('last7days');
  const [customDateRange, setCustomDateRange] = useState({ startDate: '', endDate: '' });
  const [reportsFilter, setReportsFilter] = useState<ReportsFilter>('all');

  const [completedAppointments, setCompletedAppointments] = useState<Appointment[]>([
    { id: 1, time: '9:00 AM', customer: 'Sarah Wilson', service: 'Haircut', staff: 'John', totalAmount: '$45', reservationFee: '$45', balance: '$0', paymentStatus: 'paid-in-full', status: 'completed' },
    { id: 2, time: '10:30 AM', customer: 'Mike Chen', service: 'Beard Trim', staff: 'Sarah', totalAmount: '$25', reservationFee: '$25', balance: '$0', paymentStatus: 'paid-in-full', status: 'completed' },
    { id: 3, time: '12:00 PM', customer: 'Emma Davis', service: 'Premium Styling', staff: 'John', totalAmount: '$120', reservationFee: '$30', balance: '$90', paymentStatus: 'partial-payment', status: 'completed' },
  ]);

  const [upcomingAppointments, setUpcomingAppointments] = useState<Appointment[]>([
    { id: 4, time: '2:00 PM', customer: 'Alex Brown', service: 'Haircut', staff: 'Sarah', totalAmount: '$45', reservationFee: '$45', balance: '$0', paymentStatus: 'paid-in-full', status: 'upcoming' },
    { id: 5, time: '3:30 PM', customer: 'Lisa Garcia', service: 'Color Treatment', staff: 'John', totalAmount: '$150', reservationFee: '$50', balance: '$100', paymentStatus: 'partial-payment', status: 'upcoming' },
    { id: 6, time: '4:30 PM', customer: 'David Park', service: 'Beard Trim', staff: 'Sarah', totalAmount: '$25', reservationFee: '$0', balance: '$25', paymentStatus: 'no-payment', status: 'upcoming' },
  ]);

  const [cancelledAppointments, setCancelledAppointments] = useState<Appointment[]>([
    { id: 7, time: '11:00 AM', customer: 'Tom Wilson', service: 'Haircut', staff: 'Sarah', totalAmount: '$45', reservationFee: '$45', balance: '$0', paymentStatus: 'paid-in-full', issue: 'No Show', reason: 'Customer didn\'t arrive', status: 'no-show' },
    { id: 8, time: '1:00 PM', customer: 'Jenny Lee', service: 'Styling', staff: 'John', totalAmount: '$65', reservationFee: '$20', balance: '$45', paymentStatus: 'partial-payment', issue: 'Cancelled', reason: 'Sick - rescheduled', status: 'cancelled' },
  ]);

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

  const markAsNoShow = (appointmentId: number) => {
    const appointment = upcomingAppointments.find(apt => apt.id === appointmentId);
    if (!appointment) return;
    setUpcomingAppointments(prev => prev.filter(apt => apt.id !== appointmentId));
    const noShowAppointment: Appointment = { id: appointment.id, time: appointment.time, customer: appointment.customer, service: appointment.service, staff: appointment.staff, totalAmount: appointment.totalAmount, reservationFee: appointment.reservationFee, balance: appointment.balance, paymentStatus: appointment.paymentStatus, issue: 'No Show', reason: 'Customer didn\'t arrive', status: 'no-show' };
    setCancelledAppointments(prev => [...prev, noShowAppointment]);
  };
  const revertNoShow = (appointmentId: number) => {
    const appointment = cancelledAppointments.find(apt => apt.id === appointmentId);
    if (!appointment || appointment.status !== 'no-show') return;
    setCancelledAppointments(prev => prev.filter(apt => apt.id !== appointmentId));
    const reverted: Appointment = { id: appointment.id, time: appointment.time, customer: appointment.customer, service: appointment.service, staff: appointment.staff, totalAmount: appointment.totalAmount, reservationFee: appointment.reservationFee, balance: appointment.balance, paymentStatus: appointment.paymentStatus, status: 'upcoming' };
    setUpcomingAppointments(prev => [...prev, reverted]);
  };
  const collectBalance = (appointmentId: number) => { console.log('Collecting balance for appointment:', appointmentId); };

  const handleCustomDateChange = (field: 'startDate' | 'endDate', value: string) => setCustomDateRange(prev => ({ ...prev, [field]: value }));
  const handleCustomSearch = () => {};

  const reportsData: Record<'today' | 'last7days' | 'last30days' | 'custom', { transactions: Array<{ date: string; service: string; method: string; amount: number; type: string }> }> = {
    today: {
      transactions: [
        { date: '2024-12-15', service: 'Haircut', method: 'dialogcart', amount: 45, type: 'Payment' },
        { date: '2024-12-15', service: 'Styling', method: 'transfer/pos', amount: 65, type: 'Payment' },
        { date: '2024-12-15', service: 'Beard Trim', method: 'cash', amount: 20, type: 'Payment' },
        { date: '2024-12-15', service: 'Haircut', method: 'dialogcart', amount: 45, type: 'Refund' },
      ],
    },
    last7days: {
      transactions: [
        { date: '2024-12-15', service: 'Haircut', method: 'dialogcart', amount: 45, type: 'Payment' },
        { date: '2024-12-14', service: 'Styling', method: 'transfer/pos', amount: 65, type: 'Payment' },
        { date: '2024-12-14', service: 'Beard Trim', method: 'cash', amount: 20, type: 'Payment' },
        { date: '2024-12-13', service: 'Haircut', method: 'dialogcart', amount: 45, type: 'Refund' },
        { date: '2024-12-13', service: 'Color Treatment', method: 'transfer/pos', amount: 120, type: 'Payment' },
        { date: '2024-12-12', service: 'Styling', method: 'cash', amount: 65, type: 'Payment' },
        { date: '2024-12-12', service: 'Haircut', method: 'dialogcart', amount: 45, type: 'Payment' },
        { date: '2024-12-11', service: 'Beard Trim', method: 'transfer/pos', amount: 25, type: 'Refund' },
      ],
    },
    last30days: {
      transactions: [
        { date: '2024-12-15', service: 'Haircut', method: 'dialogcart', amount: 45, type: 'Payment' },
        { date: '2024-12-14', service: 'Styling', method: 'transfer/pos', amount: 65, type: 'Payment' },
        { date: '2024-12-13', service: 'Haircut', method: 'dialogcart', amount: 45, type: 'Refund' },
        { date: '2024-12-12', service: 'Color Treatment', method: 'transfer/pos', amount: 120, type: 'Payment' },
        { date: '2024-12-11', service: 'Beard Trim', method: 'transfer/pos', amount: 25, type: 'Refund' },
        { date: '2024-12-10', service: 'Styling', method: 'cash', amount: 65, type: 'Payment' },
        { date: '2024-12-09', service: 'Haircut', method: 'dialogcart', amount: 45, type: 'Payment' },
        { date: '2024-12-08', service: 'Beard Trim', method: 'cash', amount: 20, type: 'Payment' },
      ],
    },
    custom: {
      transactions: [
        { date: '2024-12-15', service: 'Haircut', method: 'dialogcart', amount: 45, type: 'Payment' },
        { date: '2024-12-14', service: 'Styling', method: 'transfer/pos', amount: 65, type: 'Payment' },
        { date: '2024-12-13', service: 'Haircut', method: 'dialogcart', amount: 45, type: 'Refund' },
        { date: '2024-12-12', service: 'Color Treatment', method: 'transfer/pos', amount: 120, type: 'Payment' },
        { date: '2024-12-11', service: 'Beard Trim', method: 'transfer/pos', amount: 25, type: 'Refund' },
        { date: '2024-12-10', service: 'Styling', method: 'cash', amount: 65, type: 'Payment' },
        { date: '2024-12-09', service: 'Haircut', method: 'dialogcart', amount: 45, type: 'Payment' },
        { date: '2024-12-08', service: 'Beard Trim', method: 'cash', amount: 20, type: 'Payment' },
      ],
    },
  };
  const getFilteredTransactions = () => {
    const currentData = reportsData[reportsPeriod];
    if (reportsFilter === 'all') return currentData.transactions;
    return currentData.transactions.filter(tx => {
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
    return { totalRevenue: payments.reduce((s, t) => s + t.amount, 0), appointments: payments.length, refunds: refunds.length };
  };

  const exportToCSV = (period: ReportsPeriod, filter: ReportsFilter, customRange: { startDate: string; endDate: string }) => {
    const filteredTransactions = ((): Array<{ date: string; service: string; method: string; amount: number; type: string }> => {
      const current = reportsData[period];
      if (filter === 'all') return current.transactions;
      return current.transactions.filter((tx) => {
        switch (filter) {
          case 'payments': return tx.type === 'Payment';
          case 'refunds': return tx.type === 'Refund';
          case 'dialogcart': return tx.method === 'dialogcart';
          case 'cash': return tx.method === 'cash';
          case 'transfer-pos': return tx.method === 'transfer/pos';
          default: return true;
        }
      });
    })();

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
    <div className="min-h-screen bg-background isolate">
      <header className="border-b border-border bg-card sticky top-0 z-20">
        <div className="container mx-auto px-4 py-4">
          <div className="flex items-center justify-between">
            <h1 className="text-2xl font-bold text-foreground">Business Dashboard</h1>
            <div className="flex items-center space-x-4">
              <span className="text-sm text-muted-foreground">Welcome back!</span>
              <button className="px-3 py-1 text-sm bg-primary text-primary-foreground rounded-md">Logout</button>
            </div>
          </div>
        </div>
      </header>

      <div className="container mx-auto px-4 py-6">
        <nav className="mb-8">
          <div className="flex space-x-1 bg-muted p-1 rounded-lg w-fit">
            {(['dashboard','payments','reports','settings'] as const).map(s => (
              <button key={s} onClick={() => setActiveSection(s)} className={`px-4 py-2 rounded-md text-sm font-medium transition-colors ${activeSection === s ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}>{s[0].toUpperCase()+s.slice(1)}</button>
            ))}
          </div>
        </nav>

        <BusinessDashboardTabs
          activeSection={activeSection}
          setActiveSection={setActiveSection}
          activeSettingsTab={activeSettingsTab}
          setActiveSettingsTab={setActiveSettingsTab}
          completedAppointments={completedAppointments}
          upcomingAppointments={upcomingAppointments}
          cancelledAppointments={cancelledAppointments}
          transactions={transactions}
          onMarkAsNoShow={markAsNoShow}
          onRevertNoShow={revertNoShow}
          onCollectBalance={collectBalance}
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
        />
      </div>

      <footer className="border-t border-border bg-card mt-12">
        <div className="container mx-auto px-4 py-8">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-8">
            <div>
              <h4 className="font-semibold text-foreground mb-3">Business Dashboard</h4>
              <p className="text-sm text-muted-foreground mb-2">Manage your appointments, payments, and business operations in one place.</p>
              <p className="text-xs text-muted-foreground">© 2024 Your Business Name. All rights reserved.</p>
            </div>
            <div>
              <h4 className="font-semibold text-foreground mb-3">Support</h4>
              <div className="space-y-2">
                <a href="mailto:support@dialogcart.com" className="block text-sm text-muted-foreground hover:text-foreground transition-colors">support@dialogcart.com</a>
                <a href="#" className="block text-sm text-muted-foreground hover:text-foreground transition-colors">Help Center</a>
                <a href="#" className="block text-sm text-muted-foreground hover:text-foreground transition-colors">Documentation</a>
                <a href="#" className="block text-sm text-muted-foreground hover:text-foreground transition-colors">FAQ</a>
              </div>
            </div>
            <div>
              <h4 className="font-semibold text-foreground mb-3">Legal & System</h4>
              <div className="space-y-2">
                <a href="#" className="block text-sm text-muted-foreground hover:text-foreground transition-colors">Privacy Policy</a>
                <a href="#" className="block text-sm text-muted-foreground hover:text-foreground transition-colors">Terms of Service</a>
                <a href="#" className="block text-sm text-muted-foreground hover:text-foreground transition-colors">Cookie Policy</a>
                <div className="text-xs text-muted-foreground mt-3">
                  <p>Version 1.2.3</p>
                  <p>Last updated: {new Date().toISOString().split('T')[0]}</p>
                </div>
              </div>
            </div>
          </div>
        </div>
      </footer>
    </div>
  );
}


