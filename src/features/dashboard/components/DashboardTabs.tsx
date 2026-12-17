'use client';

import React, { useState } from 'react';

import type { Appointment, CustomDateRange, Period, ReportsFilter, ReportsPeriod, SettingsTab, Transaction, WalkInForm } from '../dashboard.types';
import { LineChart, WalkInBookingModal } from './WalkInBookingModal';

type DashboardTabsProps = {
  activeSection: 'dashboard' | 'payments' | 'reports' | 'settings';
  completedAppointments: Appointment[];
  upcomingAppointments: Appointment[];
  cancelledAppointments: Appointment[];
  transactions: Transaction[];
  onMarkAsNoShow: (id: number) => void;
  onRevertNoShow: (id: number) => void;
  onCollectBalance: (id: number) => void;
  onOpenWalkInModal: () => void;
  showWalkInModal: boolean;
  walkInForm: WalkInForm;
  onCloseWalkInModal: () => void;
  onSaveWalkIn: () => void;
  onSetWalkIn: (field: keyof WalkInForm, value: string) => void;
};

export function DashboardTabs(props: DashboardTabsProps) {
  const {
    activeSection,
    completedAppointments,
    upcomingAppointments,
    cancelledAppointments,
    transactions,
    // onMarkAsNoShow,
    // onRevertNoShow,
    // onCollectBalance,
    onOpenWalkInModal,
    showWalkInModal,
    walkInForm,
    onCloseWalkInModal,
    onSaveWalkIn,
    onSetWalkIn,
  } = props;

  // Payments and Reports local state
  const [revenuePeriod, setRevenuePeriod] = useState<Period>('daily');
  const [reportsPeriod, setReportsPeriod] = useState<ReportsPeriod>('last7days');
  const [reportsFilter, setReportsFilter] = useState<ReportsFilter>('all');
  const [customDateRange, setCustomDateRange] = useState<CustomDateRange>({ startDate: '', endDate: '' });
  const [activeSettingsTab, setActiveSettingsTab] = useState<SettingsTab>('profile');

  // Mock revenue series (for the simple line chart)
  const revenueSeries: Record<Period, number[]> = {
    daily: [420, 510, 380, 560, 600, 470, 520, 490, 610, 580, 530, 560, 590, 620],
    weekly: [3150, 2980, 3420, 3300, 3600, 3720, 3550, 3900, 4010, 3880, 4200, 4350],
    monthly: [12000, 13250, 12800, 13950, 14500, 15100, 14900, 15750, 16300, 15900, 17100, 17650],
  };

  // Minimal reports mock data
  const reportsData: Record<'today' | 'last7days' | 'last30days' | 'custom', {
    transactions: Array<{ date: string; service: string; method: string; amount: number; type: string }>;
  }> = {
    today: { transactions: transactions.slice(0, 4).map(t => ({ date: '2025-10-29', service: t.customer, method: t.method, amount: t.amount, type: t.type === 'payment' ? 'Payment' : 'Refund' })) },
    last7days: { transactions: transactions.map(t => ({ date: '2025-10-28', service: t.customer, method: t.method, amount: t.amount, type: t.type === 'payment' ? 'Payment' : 'Refund' })) },
    last30days: { transactions: transactions.map(t => ({ date: '2025-10-15', service: t.customer, method: t.method, amount: t.amount, type: t.type === 'payment' ? 'Payment' : 'Refund' })) },
    custom: { transactions: [] },
  };

  const appointmentsWithBalance = [...completedAppointments, ...upcomingAppointments].filter(a => a.balance !== '$0');
  const totalOutstandingBalances = appointmentsWithBalance.reduce((s, a) => s + Number.parseFloat(a.balance.replace('$', '')), 0);

  const handleCustomDateChange = (field: 'startDate' | 'endDate', value: string) => {
    setCustomDateRange(prev => ({ ...prev, [field]: value }));
  };

  // no-op placeholder kept for potential future use

  const getFilteredTransactions = () => {
    const current = reportsData[reportsPeriod];
    if (reportsFilter === 'all') {
      return current.transactions;
    }
    return current.transactions.filter((tx) => {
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

  const filtered = getFilteredTransactions();
  const paymentsCount = filtered.filter(f => f.type === 'Payment').length;
  const refundsCount = filtered.filter(f => f.type === 'Refund').length;
  const totalRevenue = filtered.filter(f => f.type === 'Payment').reduce((s, f) => s + f.amount, 0);

  return (
    <>
      {activeSection === 'dashboard' && (
        <div className="space-y-6 rounded-xl border border-border bg-card p-6 shadow-xl">
          <h2 className="text-xl font-semibold text-foreground">Dashboard Overview</h2>

          <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-lg border border-green-200 bg-green-50 p-5">
              <div className="text-sm font-medium text-green-700">Today's Revenue</div>
              <div className="text-3xl font-bold text-green-800">
                $
                {completedAppointments.reduce((s, a) => s + Number.parseInt(a.totalAmount.replace('$', '')), 0)}
              </div>
            </div>
            <div className="rounded-lg border border-blue-200 bg-blue-50 p-5">
              <div className="text-sm font-medium text-blue-700">Today's Bookings</div>
              <div className="text-3xl font-bold text-blue-800">{completedAppointments.length + upcomingAppointments.length + cancelledAppointments.length}</div>
            </div>
            <div className="rounded-lg border border-orange-200 bg-orange-50 p-5">
              <div className="text-sm font-medium text-orange-700">Outstanding Balances</div>
              <div className="text-3xl font-bold text-orange-800">
                $
                {totalOutstandingBalances}
              </div>
            </div>
            <div className="rounded-lg border border-purple-200 bg-purple-50 p-5">
              <div className="text-sm font-medium text-purple-700">Cancellations</div>
              <div className="text-3xl font-bold text-purple-800">{cancelledAppointments.length}</div>
            </div>
          </div>

          <div className="rounded-lg bg-muted p-2">
            <div className="mb-2 flex gap-2">
              <button type="button" onClick={() => setRevenuePeriod('daily')} className={`rounded-md px-3 py-1 text-sm ${revenuePeriod === 'daily' ? 'bg-primary text-primary-foreground' : 'bg-card'}`}>Daily</button>
              <button type="button" onClick={() => setRevenuePeriod('weekly')} className={`rounded-md px-3 py-1 text-sm ${revenuePeriod === 'weekly' ? 'bg-primary text-primary-foreground' : 'bg-card'}`}>Weekly</button>
              <button type="button" onClick={() => setRevenuePeriod('monthly')} className={`rounded-md px-3 py-1 text-sm ${revenuePeriod === 'monthly' ? 'bg-primary text-primary-foreground' : 'bg-card'}`}>Monthly</button>
            </div>
            <LineChart data={revenueSeries[revenuePeriod]} />
          </div>
        </div>
      )}

      {activeSection === 'payments' && (
        <div className="space-y-6 rounded-xl border border-border bg-card p-6 shadow-xl">
          <div className="flex items-center justify-between">
            <h2 className="text-xl font-semibold text-foreground">Payments</h2>
            <button type="button" onClick={onOpenWalkInModal} className="rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground">+ Walk‑in Booking/Payment</button>
          </div>

          <div className="space-y-3">
            {transactions.map(tx => (
              <div key={tx.id} className="flex items-center justify-between rounded-md bg-muted p-3">
                <div>
                  <div className="font-medium">{tx.title}</div>
                  <div className="text-sm text-muted-foreground">{tx.customer}</div>
                </div>
                <div className="text-right">
                  <div className={`font-medium ${tx.type === 'payment' ? 'text-green-600' : 'text-amber-600'}`}>
                    {tx.type === 'payment' ? '+' : '-'}
                    $
                    {tx.amount.toFixed(2)}
                  </div>
                  <div className="text-sm text-muted-foreground">
                    {tx.status}
                    {' '}
                    •
                    {' '}
                    {tx.method}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {activeSection === 'reports' && (
        <div className="space-y-6 rounded-xl border border-border bg-card p-6 shadow-xl">
          <div className="flex items-center justify-between">
            <h2 className="text-xl font-semibold text-foreground">Reports</h2>
            <div className="flex items-center gap-2">
              <select value={reportsFilter} onChange={e => setReportsFilter(e.target.value as ReportsFilter)} className="rounded-md border border-input bg-background px-3 py-2 text-sm">
                <option value="all">All</option>
                <option value="payments">Payments</option>
                <option value="refunds">Refunds</option>
                <option value="dialogcart">DialogCart</option>
                <option value="cash">Cash</option>
                <option value="transfer-pos">Transfer/POS</option>
              </select>
            </div>
          </div>

          <div className="flex gap-2">
            <button type="button" onClick={() => setReportsPeriod('today')} className={`rounded-md px-3 py-1 text-sm ${reportsPeriod === 'today' ? 'bg-primary text-primary-foreground' : 'bg-muted'}`}>Today</button>
            <button type="button" onClick={() => setReportsPeriod('last7days')} className={`rounded-md px-3 py-1 text-sm ${reportsPeriod === 'last7days' ? 'bg-primary text-primary-foreground' : 'bg-muted'}`}>Last 7 Days</button>
            <button type="button" onClick={() => setReportsPeriod('last30days')} className={`rounded-md px-3 py-1 text-sm ${reportsPeriod === 'last30days' ? 'bg-primary text-primary-foreground' : 'bg-muted'}`}>Last 30 Days</button>
            <button type="button" onClick={() => setReportsPeriod('custom')} className={`rounded-md px-3 py-1 text-sm ${reportsPeriod === 'custom' ? 'bg-primary text-primary-foreground' : 'bg-muted'}`}>Custom</button>
          </div>

          {reportsPeriod === 'custom' && (
            <div className="rounded-lg border border-border bg-muted/50 p-4">
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <input type="date" value={customDateRange.startDate} onChange={e => handleCustomDateChange('startDate', e.target.value)} className="rounded-md border border-input bg-background px-3 py-2" />
                <input type="date" value={customDateRange.endDate} onChange={e => handleCustomDateChange('endDate', e.target.value)} className="rounded-md border border-input bg-background px-3 py-2" />
              </div>
              <div className="mt-3 text-sm text-muted-foreground">{customDateRange.startDate && customDateRange.endDate ? `Showing ${customDateRange.startDate} to ${customDateRange.endDate}` : 'Select range'}</div>
            </div>
          )}

          <div className="grid grid-cols-1 gap-6 md:grid-cols-3">
            <div className="rounded-lg border border-green-200 bg-green-50 p-5">
              <div className="text-sm font-medium text-green-700">Total Revenue</div>
              <div className="text-3xl font-bold text-green-800">
                $
                {totalRevenue.toLocaleString()}
              </div>
            </div>
            <div className="rounded-lg border border-blue-200 bg-blue-50 p-5">
              <div className="text-sm font-medium text-blue-700">Appointments</div>
              <div className="text-3xl font-bold text-blue-800">{paymentsCount}</div>
            </div>
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-5">
              <div className="text-sm font-medium text-amber-700">Refunds</div>
              <div className="text-3xl font-bold text-amber-800">{refundsCount}</div>
            </div>
          </div>

          <div className="rounded-lg border border-border bg-card p-4">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border">
                    <th className="p-2 text-left">Date</th>
                    <th className="p-2 text-left">Service</th>
                    <th className="p-2 text-left">Method</th>
                    <th className="p-2 text-left">Amount</th>
                    <th className="p-2 text-left">Type</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {filtered.map((tx, i) => (
                    <tr key={JSON.stringify(tx)} className={i % 2 === 0 ? 'bg-muted/40' : 'bg-card'}>
                      <td className="p-2">{tx.date}</td>
                      <td className="p-2">{tx.service}</td>
                      <td className="p-2">{tx.method}</td>
                      <td className={`p-2 font-semibold ${tx.type === 'Payment' ? 'text-green-700' : 'text-amber-700'}`}>
                        {tx.type === 'Payment' ? '+' : '-'}
                        $
                        {tx.amount}
                      </td>
                      <td className="p-2">
                        <span className={`rounded-full px-2 py-1 text-xs ${tx.type === 'Payment' ? 'bg-green-100 text-green-800' : 'bg-amber-100 text-amber-800'}`}>{tx.type}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {activeSection === 'settings' && (
        <div className="flex gap-6 rounded-xl border border-border bg-card p-6 shadow-xl">
          <div className="w-64 rounded-lg border border-border bg-card p-4">
            <h3 className="mb-4 text-lg font-semibold text-foreground">Settings</h3>
            <nav className="space-y-2">
              {(['profile', 'services', 'staff', 'business-hours', 'holidays', 'payment-methods', 'faqs'] as SettingsTab[]).map(tab => (
                <button type="button" key={tab} onClick={() => setActiveSettingsTab(tab)} className={`w-full rounded-md px-3 py-2 text-left text-sm ${activeSettingsTab === tab ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-muted hover:text-foreground'}`}>{tab.replace('-', ' ').replace(/\b\w/g, l => l.toUpperCase())}</button>
              ))}
            </nav>
          </div>
          <div className="flex-1 rounded-lg border border-border bg-card p-6">
            <h3 className="mb-4 text-lg font-semibold text-foreground">
              {activeSettingsTab.replace('-', ' ').replace(/\b\w/g, l => l.toUpperCase())}
              {' '}
              Settings
            </h3>
            <p className="text-muted-foreground">This area mirrors the onboarding forms for the selected section.</p>
          </div>
        </div>
      )}

      <WalkInBookingModal
        isOpen={showWalkInModal}
        form={walkInForm}
        onClose={onCloseWalkInModal}
        onSave={onSaveWalkIn}
        onChange={onSetWalkIn}
      />
    </>
  );
}
