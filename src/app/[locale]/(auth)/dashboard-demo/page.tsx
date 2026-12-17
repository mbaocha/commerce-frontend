'use client';

import { useState } from 'react';

// Demo page showing post-onboarding app structure
const LineChart = ({ data, height = 240 }: { data: number[]; height?: number }) => {
  const width = 800; // logical width for viewBox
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
  // Area under line
  const area = `${path} L ${width - paddingX},${height - paddingY} L ${paddingX},${height - paddingY} Z`;
  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="h-60 w-full">
      <defs>
        <linearGradient id="revGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="hsl(var(--primary))" stopOpacity="0.25" />
          <stop offset="100%" stopColor="hsl(var(--primary))" stopOpacity="0.05" />
        </linearGradient>
      </defs>
      {/* Axes */}
      <line x1={paddingX} y1={height - paddingY} x2={width - paddingX} y2={height - paddingY} stroke="hsl(var(--muted-foreground))" strokeOpacity="0.25" />
      <line x1={paddingX} y1={paddingY} x2={paddingX} y2={height - paddingY} stroke="hsl(var(--muted-foreground))" strokeOpacity="0.25" />
      {/* Area */}
      <path d={area} fill="url(#revGrad)" />
      {/* Line */}
      <path d={path} fill="none" stroke="hsl(var(--primary))" strokeWidth={2} />
    </svg>
  );
};

const DashboardDemoPage = () => {
  const [activeSection, setActiveSection] = useState<'dashboard' | 'payments' | 'reports' | 'settings'>('dashboard');
  const [activeSettingsTab, setActiveSettingsTab] = useState<'profile' | 'services' | 'staff' | 'business-hours' | 'holidays' | 'payment-methods' | 'faqs'>('profile');

  // Reports state
  const [reportsPeriod, setReportsPeriod] = useState<'today' | 'last7days' | 'last30days' | 'custom'>('last7days');
  const [customDateRange, setCustomDateRange] = useState({
    startDate: '',
    endDate: '',
  });
  const [reportsFilter, setReportsFilter] = useState<'all' | 'payments' | 'refunds' | 'dialogcart' | 'cash' | 'transfer-pos'>('all');

  // Types for appointments
  type Appointment = {
    id: number;
    time: string;
    customer: string;
    service: string;
    staff: string;
    totalAmount: string; // Total service price
    reservationFee: string; // Amount paid via WhatsApp
    balance: string; // Remaining amount due
    paymentStatus: 'paid-in-full' | 'partial-payment' | 'no-payment';
    status: 'completed' | 'upcoming' | 'no-show' | 'cancelled';
    issue?: string;
    reason?: string;
  };

  // Demo data for appointments
  const [completedAppointments, setCompletedAppointments] = useState<Appointment[]>([
    { id: 1, time: '9:00 AM', customer: 'Sarah Wilson', service: 'Haircut', staff: 'John', totalAmount: '$45', reservationFee: '$45', balance: '$0', paymentStatus: 'paid-in-full', status: 'completed' },
    { id: 2, time: '10:30 AM', customer: 'Mike Chen', service: 'Beard Trim', staff: 'Sarah', totalAmount: '$25', reservationFee: '$25', balance: '$0', paymentStatus: 'paid-in-full', status: 'completed' },
    { id: 3, time: '12:00 PM', customer: 'Emma Davis', service: 'Premium Styling', staff: 'John', totalAmount: '$120', reservationFee: '$30', balance: '$90', paymentStatus: 'partial-payment', status: 'completed' },
  ]);

  // ---- Payments Tab: Mock analytics data ----
  type Period = 'daily' | 'weekly' | 'monthly';
  const [revenuePeriod, setRevenuePeriod] = useState<Period>('daily');

  // Mock revenue series (numbers in USD)
  const revenueSeries: Record<Period, number[]> = {
    daily: [420, 510, 380, 560, 600, 470, 520, 490, 610, 580, 530, 560, 590, 620],
    weekly: [3150, 2980, 3420, 3300, 3600, 3720, 3550, 3900, 4010, 3880, 4200, 4350],
    monthly: [12000, 13250, 12800, 13950, 14500, 15100, 14900, 15750, 16300, 15900, 17100, 17650],
  };

  // ---- Walk-in Booking/Payment (mock) ----
  type WalkInForm = {
    customer: string;
    service: string;
    staff: string;
    time: string;
    totalPrice: string;
    reservationFee: string;
    status: 'completed' | 'upcoming';
    method: 'dialogcart' | 'cash' | 'transfer/pos';
  };

  type Transaction = {
    id: number;
    title: string;
    customer: string;
    amount: number;
    status: 'Completed' | 'Pending' | 'Failed';
    method: 'dialogcart' | 'cash' | 'transfer/pos';
    type: 'payment' | 'refund';
    reason?: string;
    originalTransactionId?: number;
  };

  const [showWalkInModal, setShowWalkInModal] = useState(false);
  const [walkInForm, setWalkInForm] = useState<WalkInForm>({
    customer: '',
    service: '',
    staff: '',
    time: '',
    totalPrice: '',
    reservationFee: '',
    status: 'completed',
    method: 'cash',
  });

  const [transactions, setTransactions] = useState<Transaction[]>([
    { id: 1234, title: 'Payment #1234', customer: 'John Doe - Haircut', amount: 45, status: 'Completed', method: 'dialogcart', type: 'payment' },
    { id: 1235, title: 'Payment #1235', customer: 'Jane Smith - Styling', amount: 65, status: 'Completed', method: 'transfer/pos', type: 'payment' },
    { id: 1236, title: 'Payment #1236', customer: 'Cash Customer - Beard Trim', amount: 20, status: 'Completed', method: 'cash', type: 'payment' },
    { id: 1237, title: 'Refund #1237', customer: 'Mike Chen - Haircut', amount: 45, status: 'Completed', method: 'dialogcart', type: 'refund', reason: 'Cancelled within window', originalTransactionId: 1200 },
    { id: 1238, title: 'Refund #1238', customer: 'Sarah Wilson - Styling', amount: 65, status: 'Pending', method: 'transfer/pos', type: 'refund', reason: 'Cancelled within window', originalTransactionId: 1201 },
    { id: 1239, title: 'Refund #1239', customer: 'Alex Brown - Beard Trim', amount: 25, status: 'Failed', method: 'cash', type: 'refund', reason: 'Cancelled within window', originalTransactionId: 1202 },
  ]);

  // Mock reports data
  const reportsData: Record<'today' | 'last7days' | 'last30days' | 'custom', {
    totalRevenue: number;
    appointments: number;
    refunds: number;
    transactions: Array<{
      date: string;
      service: string;
      method: string;
      amount: number;
      type: string;
    }>;
  }> = {
    today: {
      totalRevenue: 420,
      appointments: 8,
      refunds: 1,
      transactions: [
        { date: '2024-12-15', service: 'Haircut', method: 'dialogcart', amount: 45, type: 'Payment' },
        { date: '2024-12-15', service: 'Styling', method: 'transfer/pos', amount: 65, type: 'Payment' },
        { date: '2024-12-15', service: 'Beard Trim', method: 'cash', amount: 20, type: 'Payment' },
        { date: '2024-12-15', service: 'Haircut', method: 'dialogcart', amount: 45, type: 'Refund' },
      ],
    },
    last7days: {
      totalRevenue: 2850,
      appointments: 45,
      refunds: 3,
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
      totalRevenue: 12450,
      appointments: 180,
      refunds: 12,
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
      totalRevenue: 8500,
      appointments: 120,
      refunds: 8,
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

  const openWalkInModal = () => {
    setWalkInForm({ customer: '', service: '', staff: '', time: '', totalPrice: '', reservationFee: '', status: 'completed', method: 'cash' });
    setShowWalkInModal(true);
  };

  const setWalkIn = (field: keyof WalkInForm, value: string) => {
    setWalkInForm(prev => ({ ...prev, [field]: value }));
  };

  const [upcomingAppointments, setUpcomingAppointments] = useState<Appointment[]>([
    { id: 4, time: '2:00 PM', customer: 'Alex Brown', service: 'Haircut', staff: 'Sarah', totalAmount: '$45', reservationFee: '$45', balance: '$0', paymentStatus: 'paid-in-full', status: 'upcoming' },
    { id: 5, time: '3:30 PM', customer: 'Lisa Garcia', service: 'Color Treatment', staff: 'John', totalAmount: '$150', reservationFee: '$50', balance: '$100', paymentStatus: 'partial-payment', status: 'upcoming' },
    { id: 6, time: '4:30 PM', customer: 'David Park', service: 'Beard Trim', staff: 'Sarah', totalAmount: '$25', reservationFee: '$0', balance: '$25', paymentStatus: 'no-payment', status: 'upcoming' },
  ]);

  const saveWalkIn = () => {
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

    setTransactions(prev => [
      {
        id,
        title: `Payment #${id.toString().slice(-4)}`,
        customer: `${newAppt.customer} - ${newAppt.service}`,
        amount: reservationFeeNum,
        status: 'Completed',
        method: walkInForm.method,
        type: 'payment',
      },
      ...prev,
    ]);

    setShowWalkInModal(false);
  };

  // Handle custom date range changes
  const handleCustomDateChange = (field: 'startDate' | 'endDate', value: string) => {
    setCustomDateRange(prev => ({ ...prev, [field]: value }));
  };

  // Handle custom date range search
  const handleCustomSearch = () => {

  };

  // Filter transactions based on selected filter
  const getFilteredTransactions = () => {
    const currentData = reportsData[reportsPeriod];
    if (reportsFilter === 'all') {
      return currentData.transactions;
    }

    return currentData.transactions.filter((tx) => {
      switch (reportsFilter) {
        case 'payments':
          return tx.type === 'Payment';
        case 'refunds':
          return tx.type === 'Refund';
        case 'dialogcart':
          return tx.method === 'dialogcart';
        case 'cash':
          return tx.method === 'cash';
        case 'transfer-pos':
          return tx.method === 'transfer/pos';
        default:
          return true;
      }
    });
  };

  // Calculate filtered summary data
  const getFilteredSummary = () => {
    const filteredTransactions = getFilteredTransactions();
    const payments = filteredTransactions.filter(tx => tx.type === 'Payment');
    const refunds = filteredTransactions.filter(tx => tx.type === 'Refund');

    return {
      totalRevenue: payments.reduce((sum, tx) => sum + tx.amount, 0),
      appointments: payments.length,
      refunds: refunds.length,
    };
  };

  // CSV Export functionality
  const exportToCSV = () => {
    const filteredTransactions = getFilteredTransactions();
    const csvContent = [
      ['Date', 'Service', 'Method', 'Amount', 'Type'],
      ...filteredTransactions.map(tx => [
        tx.date,
        tx.service,
        tx.method,
        tx.amount,
        tx.type,
      ]),
    ].map(row => row.join(',')).join('\n');

    const blob = new Blob([csvContent], { type: 'text/csv' });
    const url = window.URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    const filterSuffix = reportsFilter !== 'all' ? `-${reportsFilter}` : '';
    const filename = reportsPeriod === 'custom'
      ? `transactions-custom${filterSuffix}-${customDateRange.startDate}-to-${customDateRange.endDate}.csv`
      : `transactions-${reportsPeriod}${filterSuffix}-${new Date().toISOString().split('T')[0]}.csv`;
    link.download = filename;
    link.click();
    window.URL.revokeObjectURL(url);
  };

  // Simple SVG line chart renderer

  const [cancelledAppointments, setCancelledAppointments] = useState<Appointment[]>([
    { id: 7, time: '11:00 AM', customer: 'Tom Wilson', service: 'Haircut', staff: 'Sarah', totalAmount: '$45', reservationFee: '$45', balance: '$0', paymentStatus: 'paid-in-full', issue: 'No Show', reason: 'Customer didn\'t arrive', status: 'no-show' },
    { id: 8, time: '1:00 PM', customer: 'Jenny Lee', service: 'Styling', staff: 'John', totalAmount: '$65', reservationFee: '$20', balance: '$45', paymentStatus: 'partial-payment', issue: 'Cancelled', reason: 'Sick - rescheduled', status: 'cancelled' },
  ]);

  // Function to mark appointment as no-show
  const markAsNoShow = (appointmentId: number) => {
    // Find the appointment in upcoming appointments
    const appointment = upcomingAppointments.find(apt => apt.id === appointmentId);
    if (appointment) {
      // Remove from upcoming
      const updatedUpcoming = upcomingAppointments.filter(apt => apt.id !== appointmentId);
      setUpcomingAppointments(updatedUpcoming);

      // Add to cancelled with no-show status
      const noShowAppointment: Appointment = {
        id: appointment.id,
        time: appointment.time,
        customer: appointment.customer,
        service: appointment.service,
        staff: appointment.staff,
        totalAmount: appointment.totalAmount,
        reservationFee: appointment.reservationFee,
        balance: appointment.balance,
        paymentStatus: appointment.paymentStatus,
        issue: 'No Show',
        reason: 'Customer didn\'t arrive',
        status: 'no-show',
      };
      setCancelledAppointments(prev => [...prev, noShowAppointment]);
    }
  };

  // Function to revert a no-show back to upcoming
  const revertNoShow = (appointmentId: number) => {
    // Find the appointment in cancelled appointments
    const appointment = cancelledAppointments.find(apt => apt.id === appointmentId);
    if (appointment && appointment.status === 'no-show') {
      // Remove from cancelled
      const updatedCancelled = cancelledAppointments.filter(apt => apt.id !== appointmentId);
      setCancelledAppointments(updatedCancelled);

      // Add back to upcoming
      const revertedAppointment: Appointment = {
        id: appointment.id,
        time: appointment.time,
        customer: appointment.customer,
        service: appointment.service,
        staff: appointment.staff,
        totalAmount: appointment.totalAmount,
        reservationFee: appointment.reservationFee,
        balance: appointment.balance,
        paymentStatus: appointment.paymentStatus,
        status: 'upcoming',
      };
      setUpcomingAppointments(prev => [...prev, revertedAppointment]);
    }
  };

  // Helper functions for balance calculations
  const appointmentsWithBalance = [...completedAppointments, ...upcomingAppointments]
    .filter(apt => apt.balance !== '$0');

  const totalOutstandingBalances = appointmentsWithBalance
    .reduce((sum, apt) => sum + Number.parseFloat(apt.balance.replace('$', '')), 0);

  const collectBalance = (_appointmentId: number) => {
    // In a real app, this would update the appointment to mark balance as paid

  };

  return (
    <div className="isolate min-h-screen bg-background">
      {/* Header */}
      <header className="sticky top-0 z-20 border-b border-border bg-card">
        <div className="container mx-auto p-4">
          <div className="flex items-center justify-between">
            <h1 className="text-2xl font-bold text-foreground">Business Dashboard</h1>
            <div className="flex items-center space-x-4">
              <span className="text-sm text-muted-foreground">Welcome back!</span>
              <button type="button" className="rounded-md bg-primary px-3 py-1 text-sm text-primary-foreground">
                Logout
              </button>
            </div>
          </div>
        </div>
      </header>

      <div className="container mx-auto px-4 py-6">
        {/* Main Navigation */}
        <nav className="mb-8">
          <div className="flex w-fit space-x-1 rounded-lg bg-muted p-1">
            <button
              type="button"
              onClick={() => setActiveSection('dashboard')}
              className={`rounded-md px-4 py-2 text-sm font-medium transition-colors ${
                activeSection === 'dashboard'
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              Dashboard
            </button>
            <button
              type="button"
              onClick={() => setActiveSection('payments')}
              className={`rounded-md px-4 py-2 text-sm font-medium transition-colors ${
                activeSection === 'payments'
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              Payments
            </button>
            <button
              type="button"
              onClick={() => setActiveSection('reports')}
              className={`rounded-md px-4 py-2 text-sm font-medium transition-colors ${
                activeSection === 'reports'
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              Reports
            </button>
            <button
              type="button"
              onClick={() => setActiveSection('settings')}
              className={`rounded-md px-4 py-2 text-sm font-medium transition-colors ${
                activeSection === 'settings'
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              Settings
            </button>
          </div>
        </nav>

        {/* Dashboard Section */}
        {activeSection === 'dashboard' && (
          <div className="relative z-10 space-y-6 rounded-xl border border-border bg-card p-6 shadow-xl">
            <h2 className="text-xl font-semibold text-foreground">Dashboard Overview</h2>

            {/* Stats Cards */}
            <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-5">
              <div className="rounded-lg border border-green-200 bg-gradient-to-br from-green-50 to-green-100 p-6">
                <h3 className="mb-2 text-sm font-medium text-green-700">Today's Revenue</h3>
                <p className="text-3xl font-bold text-green-800">
                  $
                  {completedAppointments.reduce((sum, apt) => sum + Number.parseInt(apt.totalAmount.replace('$', '')), 0)}
                </p>
                <p className="mt-1 text-sm text-green-600">+15% from yesterday</p>
              </div>
              <div className="rounded-lg border border-blue-200 bg-gradient-to-br from-blue-50 to-blue-100 p-6">
                <h3 className="mb-2 text-sm font-medium text-blue-700">Active Staff</h3>
                <p className="text-3xl font-bold text-blue-800">4</p>
                <p className="mt-1 text-sm text-blue-600">All available</p>
              </div>
              <div className="rounded-lg border border-purple-200 bg-gradient-to-br from-purple-50 to-purple-100 p-6">
                <h3 className="mb-2 text-sm font-medium text-purple-700">Today's Bookings</h3>
                <p className="text-3xl font-bold text-purple-800">
                  {completedAppointments.length + upcomingAppointments.length + cancelledAppointments.length}
                </p>
                <p className="mt-1 text-sm text-purple-600">
                  {completedAppointments.length}
                  {' '}
                  completed,
                  {upcomingAppointments.length}
                  {' '}
                  upcoming
                </p>
              </div>
              <div className="rounded-lg border border-orange-200 bg-gradient-to-br from-orange-50 to-orange-100 p-6">
                <h3 className="mb-2 text-sm font-medium text-orange-700">Outstanding Balances</h3>
                <p className="text-3xl font-bold text-orange-800">
                  $
                  {totalOutstandingBalances}
                </p>
                <p className="mt-1 text-sm text-orange-600">
                  {appointmentsWithBalance.length}
                  {' '}
                  appointments with balance due
                </p>
              </div>
              <div className="rounded-lg border border-red-200 bg-gradient-to-br from-red-50 to-red-100 p-6">
                <h3 className="mb-2 text-sm font-medium text-red-700">Cancellations</h3>
                <p className="text-3xl font-bold text-red-800">{cancelledAppointments.length}</p>
                <p className="mt-1 text-sm text-red-600">
                  {cancelledAppointments.filter(apt => apt.status === 'no-show').length}
                  {' '}
                  no-show,
                  {cancelledAppointments.filter(apt => apt.status === 'cancelled').length}
                  {' '}
                  cancelled
                </p>
              </div>
            </div>

            {/* Outstanding Balances Section */}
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
                          {appointment.time}
                          {' '}
                          -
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
                          {' '}
                          {appointment.reservationFee}
                          {' '}
                          of
                          {' '}
                          {appointment.totalAmount}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Walk-in Booking/Payment Modal (mock) */}
            {showWalkInModal && (
              <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
                <div className="mx-4 max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-lg border border-border bg-background p-6">
                  <h3 className="mb-4 text-lg font-semibold">Add Walk‑in Booking/Payment</h3>

                  <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                    <div>
                      <label className="mb-1 block text-sm font-medium">
                        Customer
                        <input type="text" value={walkInForm.customer} onChange={e => setWalkIn('customer', e.target.value)} placeholder="Customer name" className="w-full rounded-md border border-input bg-background px-3 py-2" />
                      </label>
                    </div>
                    <div>
                      <label className="mb-1 block text-sm font-medium">
                        Service
                        <input type="text" value={walkInForm.service} onChange={e => setWalkIn('service', e.target.value)} placeholder="Service name" className="w-full rounded-md border border-input bg-background px-3 py-2" />
                      </label>
                    </div>
                    <div>
                      <label className="mb-1 block text-sm font-medium">
                        Staff
                        <input type="text" value={walkInForm.staff} onChange={e => setWalkIn('staff', e.target.value)} placeholder="Staff member" className="w-full rounded-md border border-input bg-background px-3 py-2" />
                      </label>
                    </div>
                    <div>
                      <label className="mb-1 block text-sm font-medium">
                        Time
                        <input type="time" value={walkInForm.time} onChange={e => setWalkIn('time', e.target.value)} className="w-full rounded-md border border-input bg-background px-3 py-2" />
                      </label>
                    </div>
                    <div>
                      <label className="mb-1 block text-sm font-medium">
                        Total Price
                        <input type="number" min="0" value={walkInForm.totalPrice} onChange={e => setWalkIn('totalPrice', e.target.value)} placeholder="0.00" className="w-full rounded-md border border-input bg-background px-3 py-2" />
                      </label>
                    </div>
                    <div>
                      <label className="mb-1 block text-sm font-medium">
                        Reservation Fee
                        <input type="number" min="0" value={walkInForm.reservationFee} onChange={e => setWalkIn('reservationFee', e.target.value)} placeholder="0.00" className="w-full rounded-md border border-input bg-background px-3 py-2" />
                      </label>
                    </div>
                    <div>
                      <label className="mb-1 block text-sm font-medium">
                        Payment Method
                        <select value={walkInForm.method} onChange={e => setWalkIn('method', e.target.value)} className="w-full rounded-md border border-input bg-background px-3 py-2">
                          <option value="dialogcart">DialogCart</option>
                          <option value="cash">Cash</option>
                          <option value="transfer/pos">Transfer/POS</option>
                        </select>
                      </label>
                    </div>
                    <div>
                      <label className="mb-1 block text-sm font-medium">
                        Status
                        <select value={walkInForm.status} onChange={e => setWalkIn('status', e.target.value)} className="w-full rounded-md border border-input bg-background px-3 py-2">
                          <option value="completed">Completed (walk‑out)</option>
                          <option value="upcoming">Upcoming (scheduled)</option>
                        </select>
                      </label>
                    </div>
                  </div>

                  <div className="mt-6 flex gap-3">
                    <button type="button" onClick={saveWalkIn} className="flex-1 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90">Save</button>
                    <button type="button" onClick={() => setShowWalkInModal(false)} className="flex-1 rounded-md bg-secondary px-4 py-2 text-sm font-medium text-secondary-foreground hover:bg-secondary/80">Cancel</button>
                  </div>
                </div>
              </div>
            )}

            {/* Today's Bookings - Split Tables */}
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
              {/* Completed Appointments */}
              <div className="rounded-lg border border-border bg-card p-6">
                <h3 className="mb-4 text-lg font-semibold text-foreground">Completed Today</h3>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[900px] table-fixed text-sm">
                    <thead>
                      <tr className="border-b border-border">
                        <th className="px-2 py-3 text-left font-medium text-muted-foreground">Time</th>
                        <th className="px-2 py-3 text-left font-medium text-muted-foreground">Customer</th>
                        <th className="px-2 py-3 text-left font-medium text-muted-foreground">Service</th>
                        <th className="px-2 py-3 text-left font-medium text-muted-foreground">Staff</th>
                        <th className="px-2 py-3 text-left font-medium text-muted-foreground">Payment</th>
                        <th className="px-2 py-3 text-left font-medium text-muted-foreground">Status</th>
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
                                {' '}
                                {appointment.totalAmount}
                              </div>
                              <div className="text-xs text-muted-foreground">
                                Paid:
                                {' '}
                                {appointment.reservationFee}
                              </div>
                              {appointment.balance !== '$0' && (
                                <div className="text-xs font-medium text-orange-600">
                                  Balance:
                                  {' '}
                                  {appointment.balance}
                                </div>
                              )}
                            </div>
                          </td>
                          <td className="px-2 py-3">
                            {appointment.paymentStatus === 'paid-in-full' && (
                              <span className="inline-flex items-center rounded-full bg-green-100 px-2 py-1 text-xs font-medium text-green-800">
                                ✓ Paid
                              </span>
                            )}
                            {appointment.paymentStatus === 'partial-payment' && (
                              <span className="inline-flex items-center rounded-full bg-orange-100 px-2 py-1 text-xs font-medium text-orange-800">
                                ⚠ Balance Due
                              </span>
                            )}
                            {appointment.paymentStatus === 'no-payment' && (
                              <span className="inline-flex items-center rounded-full bg-red-100 px-2 py-1 text-xs font-medium text-red-800">
                                ❌ No Payment
                              </span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="mt-4 rounded-md bg-green-50 p-3">
                  <p className="text-sm font-medium text-green-800">
                    Total Completed: $
                    {completedAppointments.reduce((sum, apt) => sum + Number.parseInt(apt.totalAmount.replace('$', '')), 0)}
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
                        <th className="px-2 py-3 text-left font-medium text-muted-foreground">Time</th>
                        <th className="px-2 py-3 text-left font-medium text-muted-foreground">Customer</th>
                        <th className="px-2 py-3 text-left font-medium text-muted-foreground">Service</th>
                        <th className="px-2 py-3 text-left font-medium text-muted-foreground">Staff</th>
                        <th className="px-2 py-3 text-left font-medium text-muted-foreground">Payment</th>
                        <th className="px-2 py-3 text-left font-medium text-muted-foreground">Status</th>
                        <th className="px-2 py-3 text-left font-medium text-muted-foreground">Actions</th>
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
                                {' '}
                                {appointment.totalAmount}
                              </div>
                              <div className="text-xs text-muted-foreground">
                                Paid:
                                {' '}
                                {appointment.reservationFee}
                              </div>
                              {appointment.balance !== '$0' && (
                                <div className="text-xs font-medium text-orange-600">
                                  Balance:
                                  {' '}
                                  {appointment.balance}
                                </div>
                              )}
                            </div>
                          </td>
                          <td className="px-2 py-3">
                            {appointment.paymentStatus === 'paid-in-full' && (
                              <span className="inline-flex items-center rounded-full bg-green-100 px-2 py-1 text-xs font-medium text-green-800">
                                ✓ Paid
                              </span>
                            )}
                            {appointment.paymentStatus === 'partial-payment' && (
                              <span className="inline-flex items-center rounded-full bg-orange-100 px-2 py-1 text-xs font-medium text-orange-800">
                                ⚠ Balance Due
                              </span>
                            )}
                            {appointment.paymentStatus === 'no-payment' && (
                              <span className="inline-flex items-center rounded-full bg-red-100 px-2 py-1 text-xs font-medium text-red-800">
                                ❌ No Payment
                              </span>
                            )}
                          </td>
                          <td className="px-2 py-3">
                            <div className="flex gap-2">
                              <button
                                type="button"
                                onClick={() => markAsNoShow(appointment.id)}
                                className="rounded-full bg-red-100 px-3 py-1 text-xs text-red-800 transition-colors hover:bg-red-200"
                              >
                                No Show
                              </button>
                              {appointment.balance !== '$0' && (
                                <button
                                  type="button"
                                  onClick={() => collectBalance(appointment.id)}
                                  className="rounded-full bg-green-100 px-3 py-1 text-xs text-green-800 transition-colors hover:bg-green-200"
                                >
                                  Collect
                                </button>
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
                    Total Upcoming: $
                    {upcomingAppointments.reduce((sum, apt) => sum + Number.parseInt(apt.totalAmount.replace('$', '')), 0)}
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
                      <th className="px-2 py-3 text-left font-medium text-muted-foreground">Time</th>
                      <th className="px-2 py-3 text-left font-medium text-muted-foreground">Customer</th>
                      <th className="px-2 py-3 text-left font-medium text-muted-foreground">Service</th>
                      <th className="px-2 py-3 text-left font-medium text-muted-foreground">Staff</th>
                      <th className="px-2 py-3 text-left font-medium text-muted-foreground">Payment</th>
                      <th className="px-2 py-3 text-left font-medium text-muted-foreground">Issue</th>
                      <th className="px-2 py-3 text-left font-medium text-muted-foreground">Reason</th>
                      <th className="px-2 py-3 text-left font-medium text-muted-foreground">Actions</th>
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
                              {' '}
                              {appointment.totalAmount}
                            </div>
                            <div className="text-xs text-muted-foreground">
                              Paid:
                              {' '}
                              {appointment.reservationFee}
                            </div>
                            {appointment.balance !== '$0' && (
                              <div className="text-xs font-medium text-orange-600">
                                Balance:
                                {' '}
                                {appointment.balance}
                              </div>
                            )}
                          </div>
                        </td>
                        <td className="px-2 py-3">
                          <span className={`rounded-full px-2 py-1 text-xs ${
                            appointment.status === 'no-show'
                              ? 'bg-red-100 text-red-800'
                              : 'bg-orange-100 text-orange-800'
                          }`}
                          >
                            {appointment.issue}
                          </span>
                        </td>
                        <td className="px-2 py-3 text-muted-foreground">{appointment.reason}</td>
                        <td className="px-2 py-3">
                          {appointment.status === 'no-show' && (
                            <button
                              type="button"
                              onClick={() => revertNoShow(appointment.id)}
                              className="rounded-full bg-green-100 px-3 py-1 text-xs text-green-800 transition-colors hover:bg-green-200"
                            >
                              Revert
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* Payments Section */}
        {activeSection === 'payments' && (
          <div className="relative z-10 space-y-6 rounded-xl border border-border bg-card p-6 shadow-xl">
            <div className="flex items-center justify-between">
              <h2 className="text-xl font-semibold text-foreground">Payments</h2>
              <button type="button" onClick={openWalkInModal} className="rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground hover:bg-primary/90">+ Walk‑in Booking/Payment</button>
            </div>

            {/* Payment Stats */}
            <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-6">
              <div className="rounded-lg border border-border bg-card p-6">
                <h3 className="mb-2 text-sm font-medium text-muted-foreground">Total Revenue (Today)</h3>
                <p className="text-3xl font-bold text-foreground">$420</p>
                <p className="mt-1 text-sm text-green-600">+15% from yesterday</p>
              </div>
              <div className="rounded-lg border border-border bg-card p-6">
                <h3 className="mb-2 text-sm font-medium text-muted-foreground">Past 7 Days</h3>
                <p className="text-3xl font-bold text-foreground">$2,850</p>
                <p className="mt-1 text-sm text-green-600">+8% from last week</p>
              </div>
              <div className="rounded-lg border border-border bg-card p-6">
                <h3 className="mb-2 text-sm font-medium text-muted-foreground">Total Revenue (This Month)</h3>
                <p className="text-3xl font-bold text-foreground">$8,450</p>
                <p className="mt-1 text-sm text-green-600">+12% from last month</p>
              </div>
              <div className="rounded-lg border border-border bg-card p-6">
                <h3 className="mb-2 text-sm font-medium text-muted-foreground">Pending Payments</h3>
                <p className="text-3xl font-bold text-foreground">$320</p>
                <p className="mt-1 text-sm text-muted-foreground">3 pending transactions</p>
              </div>
              <div className="rounded-lg border border-border bg-card p-6">
                <h3 className="mb-2 text-sm font-medium text-muted-foreground">Refunds (Today)</h3>
                <p className="text-3xl font-bold text-amber-600">$45</p>
                <p className="mt-1 text-sm text-amber-600">1 refund processed</p>
              </div>
              <div className="rounded-lg border border-border bg-card p-6">
                <h3 className="mb-2 text-sm font-medium text-muted-foreground">Pending Refunds</h3>
                <p className="text-3xl font-bold text-amber-600">$90</p>
                <p className="mt-1 text-sm text-muted-foreground">2 refunds in progress</p>
              </div>
            </div>

            {/* Revenue by Service Type + Payment Method (side-by-side) */}
            <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
              {/* Revenue by Service Type */}
              <div className="rounded-lg border border-border bg-card p-6">
                <h3 className="mb-4 text-lg font-semibold text-foreground">Revenue by Service Type</h3>
                <div className="space-y-3">
                  {[
                    { label: 'Haircut', color: 'bg-blue-500', amount: 2250, pct: 45 },
                    { label: 'Styling', color: 'bg-green-500', amount: 1950, pct: 39 },
                    { label: 'Beard Trim', color: 'bg-orange-500', amount: 800, pct: 16 },
                  ].map(row => (
                    <div key={row.label} className="space-y-1">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <span className={`inline-block size-2 rounded-full ${row.color}`}></span>
                          <span className="text-sm font-medium">{row.label}</span>
                        </div>
                        <div className="text-sm tabular-nums">
                          $
                          {row.amount.toLocaleString()}
                          {' '}
                          •
                          {row.pct}
                          %
                        </div>
                      </div>
                      <div className="h-2 w-full overflow-hidden rounded bg-muted">
                        <div className={`h-full ${row.color}`} style={{ width: `${row.pct}%` }} />
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Revenue by Payment Method */}
              <div className="rounded-lg border border-border bg-card p-6">
                <h3 className="mb-4 text-lg font-semibold text-foreground">Revenue by Payment Method</h3>
                {(() => {
                  const totals = transactions.reduce((acc: Record<string, number>, t) => {
                    acc[t.method] = (acc[t.method] || 0) + t.amount;
                    return acc;
                  }, {});
                  const rows = [
                    { key: 'dialogcart', label: 'DialogCart', color: 'bg-indigo-500' },
                    { key: 'cash', label: 'Cash', color: 'bg-emerald-500' },
                    { key: 'transfer/pos', label: 'Transfer/POS', color: 'bg-amber-500' },
                  ];
                  const total = rows.reduce((s, r) => s + (totals[r.key] || 0), 0);
                  return (
                    <div className="space-y-3">
                      {rows.map((r) => {
                        const val = totals[r.key] || 0;
                        const pct = total > 0 ? Math.round((val / total) * 100) : 0;
                        return (
                          <div key={r.key} className="space-y-1">
                            <div className="flex items-center justify-between">
                              <div className="flex items-center gap-2">
                                <span className={`inline-block size-2 rounded-full ${r.color}`}></span>
                                <span className="text-sm font-medium">{r.label}</span>
                              </div>
                              <div className="text-sm tabular-nums">
                                $
                                {val.toFixed(2)}
                                {' '}
                                •
                                {pct}
                                %
                              </div>
                            </div>
                            <div className="h-2 w-full overflow-hidden rounded bg-muted">
                              <div className={`h-full ${r.color}`} style={{ width: `${pct}%` }} />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  );
                })()}
              </div>
            </div>

            {/* Recent Transactions - Split View */}
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
              {/* Recent Payments */}
              <div className="rounded-lg border border-border bg-card p-6">
                <div className="mb-4 flex items-center justify-between">
                  <h3 className="text-lg font-semibold text-foreground">Recent Payments</h3>
                  <div className="text-sm font-medium text-green-600">
                    {transactions.filter(tx => tx.type === 'payment').length}
                    {' '}
                    transactions
                  </div>
                </div>
                <div className="space-y-3">
                  {transactions.filter(tx => tx.type === 'payment').map(tx => (
                    <div key={tx.id} className="flex items-center justify-between rounded-md bg-muted p-3">
                      <div className="flex items-center gap-3">
                        <div>
                          <p className="font-medium">{tx.title}</p>
                          <p className="text-sm text-muted-foreground">{tx.customer}</p>
                        </div>
                      </div>
                      <div className="text-right">
                        <p className="font-medium text-green-600">
                          +$
                          {tx.amount.toFixed(2)}
                        </p>
                        <div className="flex items-center gap-2">
                          <span className={`text-sm ${
                            tx.status === 'Completed'
                              ? 'text-green-600'
                              : tx.status === 'Pending'
                                ? 'text-amber-600'
                                : 'text-red-600'
                          }`}
                          >
                            {tx.status}
                          </span>
                          <span className="text-sm text-muted-foreground">•</span>
                          <span className="text-sm text-muted-foreground">{tx.method}</span>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Recent Refunds */}
              <div className="rounded-lg border border-border bg-card p-6">
                <div className="mb-4 flex items-center justify-between">
                  <h3 className="text-lg font-semibold text-foreground">Recent Refunds</h3>
                  <div className="text-sm font-medium text-amber-600">
                    {transactions.filter(tx => tx.type === 'refund').length}
                    {' '}
                    transactions
                  </div>
                </div>
                <div className="space-y-3">
                  {transactions.filter(tx => tx.type === 'refund').map(tx => (
                    <div key={tx.id} className="flex items-center justify-between rounded-md bg-muted p-3">
                      <div className="flex items-center gap-3">
                        <div>
                          <div className="flex items-center gap-2">
                            <p className="font-medium">{tx.title}</p>
                            <span className="rounded-full bg-amber-100 px-2 py-1 text-xs text-amber-800">
                              Refund
                            </span>
                          </div>
                          <p className="text-sm text-muted-foreground">{tx.customer}</p>
                          {tx.reason && (
                            <p className="text-xs text-muted-foreground">{tx.reason}</p>
                          )}
                        </div>
                      </div>
                      <div className="text-right">
                        <p className="font-medium text-amber-600">
                          -$
                          {tx.amount.toFixed(2)}
                        </p>
                        <div className="flex items-center gap-2">
                          <span className={`text-sm ${
                            tx.status === 'Completed'
                              ? 'text-green-600'
                              : tx.status === 'Pending'
                                ? 'text-amber-600'
                                : 'text-red-600'
                          }`}
                          >
                            {tx.status}
                          </span>
                          <span className="text-sm text-muted-foreground">•</span>
                          <span className="text-sm text-muted-foreground">{tx.method}</span>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* Revenue Trends (moved to bottom) */}
            <div className="rounded-lg border border-border bg-card p-6">
              <h3 className="mb-4 text-lg font-semibold text-foreground">Revenue Trends</h3>
              <div className="space-y-6">
                {/* Time Period Selector */}
                <div className="flex space-x-2">
                  <button type="button" onClick={() => setRevenuePeriod('daily')} className={`rounded-md px-3 py-1 text-sm ${revenuePeriod === 'daily' ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground hover:bg-muted/80'}`}>Daily</button>
                  <button type="button" onClick={() => setRevenuePeriod('weekly')} className={`rounded-md px-3 py-1 text-sm ${revenuePeriod === 'weekly' ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground hover:bg-muted/80'}`}>Weekly</button>
                  <button type="button" onClick={() => setRevenuePeriod('monthly')} className={`rounded-md px-3 py-1 text-sm ${revenuePeriod === 'monthly' ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground hover:bg-muted/80'}`}>Monthly</button>
                </div>

                {/* Chart */}
                <div className="rounded-lg bg-muted p-2">
                  <LineChart data={revenueSeries[revenuePeriod]} />
                </div>

                {/* Summary */}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div className="rounded-md bg-muted p-3">
                    <div className="text-xs text-muted-foreground">Min</div>
                    <div className="text-lg font-semibold">
                      $
                      {Math.min(...revenueSeries[revenuePeriod]).toLocaleString()}
                    </div>
                  </div>
                  <div className="rounded-md bg-muted p-3">
                    <div className="text-xs text-muted-foreground">Max</div>
                    <div className="text-lg font-semibold">
                      $
                      {Math.max(...revenueSeries[revenuePeriod]).toLocaleString()}
                    </div>
                  </div>
                  <div className="rounded-md bg-muted p-3">
                    <div className="text-xs text-muted-foreground">Average</div>
                    <div className="text-lg font-semibold">
                      $
                      {Math.round(revenueSeries[revenuePeriod].reduce((a, b) => a + b, 0) / revenueSeries[revenuePeriod].length).toLocaleString()}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Reports Section */}
        {activeSection === 'reports' && (
          <div className="relative z-10 space-y-6 rounded-xl border border-border bg-card p-6 shadow-xl">
            <div className="flex items-center justify-between">
              <h2 className="text-xl font-semibold text-foreground">Reports</h2>
              <div className="flex items-center gap-3">
                <select
                  value={reportsFilter}
                  onChange={e => setReportsFilter(e.target.value as any)}
                  className="rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground"
                >
                  <option value="all">All Transactions</option>
                  <option value="payments">Payments Only</option>
                  <option value="refunds">Refunds Only</option>
                  <option value="dialogcart">DialogCart Only</option>
                  <option value="cash">Cash Only</option>
                  <option value="transfer-pos">Transfer/POS Only</option>
                </select>
                <button
                  type="button"
                  onClick={exportToCSV}
                  className="rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground hover:bg-primary/90"
                >
                  Export CSV
                </button>
              </div>
            </div>

            {/* Period Selector */}
            <div className="space-y-4">
              <div className="flex space-x-2">
                <button
                  type="button"
                  onClick={() => setReportsPeriod('today')}
                  className={`rounded-md px-3 py-1 text-sm ${
                    reportsPeriod === 'today'
                      ? 'bg-primary text-primary-foreground'
                      : 'bg-muted text-muted-foreground hover:bg-muted/80'
                  }`}
                >
                  Today
                </button>
                <button
                  type="button"
                  onClick={() => setReportsPeriod('last7days')}
                  className={`rounded-md px-3 py-1 text-sm ${
                    reportsPeriod === 'last7days'
                      ? 'bg-primary text-primary-foreground'
                      : 'bg-muted text-muted-foreground hover:bg-muted/80'
                  }`}
                >
                  Last 7 Days
                </button>
                <button
                  type="button"
                  onClick={() => setReportsPeriod('last30days')}
                  className={`rounded-md px-3 py-1 text-sm ${
                    reportsPeriod === 'last30days'
                      ? 'bg-primary text-primary-foreground'
                      : 'bg-muted text-muted-foreground hover:bg-muted/80'
                  }`}
                >
                  Last 30 Days
                </button>
                <button
                  type="button"
                  onClick={() => setReportsPeriod('custom')}
                  className={`rounded-md px-3 py-1 text-sm ${
                    reportsPeriod === 'custom'
                      ? 'bg-primary text-primary-foreground'
                      : 'bg-muted text-muted-foreground hover:bg-muted/80'
                  }`}
                >
                  Custom Range
                </button>
              </div>

              {/* Custom Date Range Picker */}
              {reportsPeriod === 'custom' && (
                <div className="rounded-lg border border-border bg-muted/50 p-4">
                  <h4 className="mb-3 text-sm font-medium text-foreground">Select Date Range</h4>
                  <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                    <div>
                      <label className="mb-1 block text-sm font-medium text-muted-foreground">
                        Start Date

                        <input
                          type="date"
                          value={customDateRange.startDate}
                          onChange={e => handleCustomDateChange('startDate', e.target.value)}
                          className="w-full rounded-md border border-input bg-background px-3 py-2 text-foreground"
                          max={new Date().toISOString().split('T')[0]}
                        />
                      </label>
                    </div>
                    <div>
                      <label className="mb-1 block text-sm font-medium text-muted-foreground">
                        End Date

                        <input
                          type="date"
                          value={customDateRange.endDate}
                          onChange={e => handleCustomDateChange('endDate', e.target.value)}
                          className="w-full rounded-md border border-input bg-background px-3 py-2 text-foreground"
                          max={new Date().toISOString().split('T')[0]}
                          min={customDateRange.startDate}
                        />
                      </label>
                    </div>
                  </div>
                  <div className="mt-4 flex items-center justify-between">
                    <div className="flex-1">
                      {customDateRange.startDate && customDateRange.endDate && (
                        <div className="rounded-md border border-primary/20 bg-primary/10 p-2">
                          <p className="text-sm text-primary">
                            Showing data from
                            {' '}
                            {customDateRange.startDate}
                            {' '}
                            to
                            {' '}
                            {customDateRange.endDate}
                          </p>
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={handleCustomSearch}
                      disabled={!customDateRange.startDate || !customDateRange.endDate}
                      className={`ml-4 rounded-md px-4 py-2 text-sm font-medium transition-colors ${
                        customDateRange.startDate && customDateRange.endDate
                          ? 'bg-primary text-primary-foreground hover:bg-primary/90'
                          : 'cursor-not-allowed bg-muted text-muted-foreground'
                      }`}
                    >
                      Search
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Summary Cards */}
            <div className="grid grid-cols-1 gap-6 md:grid-cols-3">
              <div className="rounded-lg border border-green-200 bg-gradient-to-br from-green-50 to-green-100 p-6">
                <h3 className="mb-2 text-sm font-medium text-green-700">Total Revenue</h3>
                <p className="text-3xl font-bold text-green-800">
                  $
                  {getFilteredSummary().totalRevenue.toLocaleString()}
                </p>
                <p className="mt-1 text-sm text-green-600">
                  {reportsPeriod === 'today'
                    ? 'Today'
                    : reportsPeriod === 'last7days'
                      ? 'Last 7 days'
                      : reportsPeriod === 'last30days'
                        ? 'Last 30 days'
                        : reportsPeriod === 'custom' && customDateRange.startDate && customDateRange.endDate
                          ? `${customDateRange.startDate} - ${customDateRange.endDate}`
                          : 'Custom period'}
                  {reportsFilter !== 'all' && ` • ${reportsFilter.replace('-', ' ').replace(/\b\w/g, l => l.toUpperCase())}`}
                </p>
              </div>
              <div className="rounded-lg border border-blue-200 bg-gradient-to-br from-blue-50 to-blue-100 p-6">
                <h3 className="mb-2 text-sm font-medium text-blue-700">Appointments</h3>
                <p className="text-3xl font-bold text-blue-800">
                  {getFilteredSummary().appointments}
                </p>
                <p className="mt-1 text-sm text-blue-600">
                  {reportsPeriod === 'today'
                    ? 'Today'
                    : reportsPeriod === 'last7days'
                      ? 'Last 7 days'
                      : reportsPeriod === 'last30days'
                        ? 'Last 30 days'
                        : reportsPeriod === 'custom' && customDateRange.startDate && customDateRange.endDate
                          ? `${customDateRange.startDate} - ${customDateRange.endDate}`
                          : 'Custom period'}
                  {reportsFilter !== 'all' && ` • ${reportsFilter.replace('-', ' ').replace(/\b\w/g, l => l.toUpperCase())}`}
                </p>
              </div>
              <div className="rounded-lg border border-orange-200 bg-gradient-to-br from-orange-50 to-orange-100 p-6">
                <h3 className="mb-2 text-sm font-medium text-orange-700">Refunds</h3>
                <p className="text-3xl font-bold text-orange-800">
                  {getFilteredSummary().refunds}
                </p>
                <p className="mt-1 text-sm text-orange-600">
                  {reportsPeriod === 'today'
                    ? 'Today'
                    : reportsPeriod === 'last7days'
                      ? 'Last 7 days'
                      : reportsPeriod === 'last30days'
                        ? 'Last 30 days'
                        : reportsPeriod === 'custom' && customDateRange.startDate && customDateRange.endDate
                          ? `${customDateRange.startDate} - ${customDateRange.endDate}`
                          : 'Custom period'}
                  {reportsFilter !== 'all' && ` • ${reportsFilter.replace('-', ' ').replace(/\b\w/g, l => l.toUpperCase())}`}
                </p>
              </div>
            </div>

            {/* Recent Transactions Table */}
            <div className="rounded-lg border border-border bg-card p-6">
              <h3 className="mb-4 text-lg font-semibold text-foreground">Recent Transactions</h3>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border">
                      <th className="px-2 py-3 text-left font-medium text-muted-foreground">Date</th>
                      <th className="px-2 py-3 text-left font-medium text-muted-foreground">Service</th>
                      <th className="px-2 py-3 text-left font-medium text-muted-foreground">Method</th>
                      <th className="px-2 py-3 text-left font-medium text-muted-foreground">Amount</th>
                      <th className="px-2 py-3 text-left font-medium text-muted-foreground">Type</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {getFilteredTransactions().map((tx, index) => (
                      <tr key={JSON.stringify(tx)} className={index % 2 === 0 ? 'bg-blue-50' : 'bg-white'}>
                        <td className="px-2 py-3">{tx.date}</td>
                        <td className="px-2 py-3 font-medium">{tx.service}</td>
                        <td className="px-2 py-3">{tx.method}</td>
                        <td className={`px-2 py-3 font-semibold ${
                          tx.type === 'Payment' ? 'text-green-700' : 'text-orange-700'
                        }`}
                        >
                          {tx.type === 'Payment' ? '+' : '-'}
                          $
                          {tx.amount}
                        </td>
                        <td className="px-2 py-3">
                          <span className={`rounded-full px-2 py-1 text-xs ${
                            tx.type === 'Payment'
                              ? 'bg-green-100 text-green-800'
                              : 'bg-orange-100 text-orange-800'
                          }`}
                          >
                            {tx.type}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* Settings Section */}
        {activeSection === 'settings' && (
          <div className="relative z-10 flex space-x-6 rounded-xl border border-border bg-card p-6 shadow-xl">
            {/* Settings Sidebar */}
            <div className="w-64 rounded-lg border border-border bg-card p-4">
              <h3 className="mb-4 text-lg font-semibold text-foreground">Settings</h3>
              <nav className="space-y-2">
                <button
                  type="button"
                  onClick={() => setActiveSettingsTab('profile')}
                  className={`w-full rounded-md px-3 py-2 text-left text-sm transition-colors ${
                    activeSettingsTab === 'profile'
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                  }`}
                >
                  Profile
                </button>
                <button
                  type="button"
                  onClick={() => setActiveSettingsTab('services')}
                  className={`w-full rounded-md px-3 py-2 text-left text-sm transition-colors ${
                    activeSettingsTab === 'services'
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                  }`}
                >
                  Services
                </button>
                <button
                  type="button"
                  onClick={() => setActiveSettingsTab('staff')}
                  className={`w-full rounded-md px-3 py-2 text-left text-sm transition-colors ${
                    activeSettingsTab === 'staff'
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                  }`}
                >
                  Staff
                </button>
                <button
                  type="button"
                  onClick={() => setActiveSettingsTab('business-hours')}
                  className={`w-full rounded-md px-3 py-2 text-left text-sm transition-colors ${
                    activeSettingsTab === 'business-hours'
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                  }`}
                >
                  Business Hours
                </button>
                <button
                  type="button"
                  onClick={() => setActiveSettingsTab('holidays')}
                  className={`w-full rounded-md px-3 py-2 text-left text-sm transition-colors ${
                    activeSettingsTab === 'holidays'
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                  }`}
                >
                  Holidays
                </button>
                <button
                  type="button"
                  onClick={() => setActiveSettingsTab('payment-methods')}
                  className={`w-full rounded-md px-3 py-2 text-left text-sm transition-colors ${
                    activeSettingsTab === 'payment-methods'
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                  }`}
                >
                  Payment Methods
                </button>
                <button
                  type="button"
                  onClick={() => setActiveSettingsTab('faqs')}
                  className={`w-full rounded-md px-3 py-2 text-left text-sm transition-colors ${
                    activeSettingsTab === 'faqs'
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                  }`}
                >
                  Knowledge Base
                </button>
              </nav>
            </div>

            {/* Settings Content */}
            <div className="flex-1 rounded-lg border border-border bg-card p-6">
              {activeSettingsTab === 'profile' && (
                <div>
                  <h3 className="mb-4 text-lg font-semibold text-foreground">Profile Settings</h3>
                  <p className="text-muted-foreground">Manage your business profile information, contact details, and business description.</p>
                  <div className="mt-4 rounded-md bg-muted p-4">
                    <p className="text-sm text-muted-foreground">This would contain the same form as the Profile step in onboarding.</p>
                  </div>
                </div>
              )}

              {activeSettingsTab === 'services' && (
                <div>
                  <h3 className="mb-4 text-lg font-semibold text-foreground">Services Settings</h3>
                  <p className="text-muted-foreground">Add, edit, or remove services you offer to customers.</p>
                  <div className="mt-4 rounded-md bg-muted p-4">
                    <p className="text-sm text-muted-foreground">This would contain the same form as the Services step in onboarding.</p>
                  </div>
                </div>
              )}

              {activeSettingsTab === 'staff' && (
                <div>
                  <h3 className="mb-4 text-lg font-semibold text-foreground">Staff Settings</h3>
                  <p className="text-muted-foreground">Manage your staff members, their roles, and working hours.</p>
                  <div className="mt-4 rounded-md bg-muted p-4">
                    <p className="text-sm text-muted-foreground">This would contain the same form as the Staff section in onboarding.</p>
                  </div>
                </div>
              )}

              {activeSettingsTab === 'business-hours' && (
                <div>
                  <h3 className="mb-4 text-lg font-semibold text-foreground">Business Hours Settings</h3>
                  <p className="text-muted-foreground">Set your business operating hours for each day of the week.</p>
                  <div className="mt-4 rounded-md bg-muted p-4">
                    <p className="text-sm text-muted-foreground">This would contain the same form as the Business Hours section in onboarding.</p>
                  </div>
                </div>
              )}

              {activeSettingsTab === 'holidays' && (
                <div>
                  <h3 className="mb-4 text-lg font-semibold text-foreground">Holidays Settings</h3>
                  <p className="text-muted-foreground">Manage special closures and holiday schedules.</p>
                  <div className="mt-4 rounded-md bg-muted p-4">
                    <p className="text-sm text-muted-foreground">This would contain the same form as the Holidays section in onboarding.</p>
                  </div>
                </div>
              )}

              {activeSettingsTab === 'payment-methods' && (
                <div>
                  <h3 className="mb-4 text-lg font-semibold text-foreground">Payment Methods Settings</h3>
                  <p className="text-muted-foreground">Configure payment methods and processing options.</p>
                  <div className="mt-4 rounded-md bg-muted p-4">
                    <p className="text-sm text-muted-foreground">This would contain the same form as the Payments step in onboarding.</p>
                  </div>
                </div>
              )}

              {activeSettingsTab === 'faqs' && (
                <div>
                  <h3 className="mb-4 text-lg font-semibold text-foreground">Knowledge Base</h3>
                  <p className="text-muted-foreground">Manage frequently asked questions and answers.</p>
                  <div className="mt-4 rounded-md bg-muted p-4">
                    <p className="text-sm text-muted-foreground">Upload supplementary business documents in Knowledge Base settings.</p>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Footer */}
      <footer className="mt-12 border-t border-border bg-card">
        <div className="container mx-auto px-4 py-8">
          <div className="grid grid-cols-1 gap-8 md:grid-cols-3">
            {/* Company Info */}
            <div>
              <h4 className="mb-3 font-semibold text-foreground">Business Dashboard</h4>
              <p className="mb-2 text-sm text-muted-foreground">
                Manage your appointments, payments, and business operations in one place.
              </p>
              <p className="text-xs text-muted-foreground">
                © 2024 Your Business Name. All rights reserved.
              </p>
            </div>

            {/* Support & Help */}
            <div>
              <h4 className="mb-3 font-semibold text-foreground">Support</h4>
              <div className="space-y-2">
                <a href="mailto:support@dialogcart.com" className="block text-sm text-muted-foreground transition-colors hover:text-foreground">
                  support@dialogcart.com
                </a>
                <span className="block text-sm text-muted-foreground transition-colors hover:text-foreground">
                  Help Center
                </span>
                <span className="block text-sm text-muted-foreground transition-colors hover:text-foreground">
                  Documentation
                </span>
                <span className="block text-sm text-muted-foreground transition-colors hover:text-foreground">
                  FAQ
                </span>
              </div>
            </div>

            {/* Legal & System */}
            <div>
              <h4 className="mb-3 font-semibold text-foreground">Legal & System</h4>
              <div className="space-y-2">
                <span className="block text-sm text-muted-foreground transition-colors hover:text-foreground">
                  Privacy Policy
                </span>
                <span className="block text-sm text-muted-foreground transition-colors hover:text-foreground">
                  Terms of Service
                </span>
                <span className="block text-sm text-muted-foreground transition-colors hover:text-foreground">
                  Cookie Policy
                </span>
                <div className="mt-3 text-xs text-muted-foreground">
                  <p>Version 1.2.3</p>
                  <p>
                    Last updated:
                    {new Date().toISOString().split('T')[0]}
                  </p>
                </div>
              </div>
            </div>
          </div>
        </div>
      </footer>
    </div>
  );
};

export default DashboardDemoPage;
