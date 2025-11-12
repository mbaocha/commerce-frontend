'use client';

import React, { useMemo, useState } from 'react';

import type { Appointment } from '../business-dashboard.types';
import { ManualBookingButton } from './ManualBookingButton';

type PaymentStats = {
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
};

type LatestPayment = {
  id: number;
  customer: string;
  method: string;
  amount: number;
};

type MetricCard = {
  label: string;
  value: string;
  change: string | null;
  tone?: string;
};

const formatCurrency = (amount: number, currency = 'USD') => {
  const value = Number.isFinite(amount) ? amount : 0;
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
      minimumFractionDigits: 0,
      maximumFractionDigits: Math.abs(value - Math.trunc(value)) > 0.001 ? 2 : 0,
    }).format(value);
  } catch (error) {
    return `${currency} ${value.toFixed(2)}`;
  }
};

type PaymentsSectionProps = {
  paymentStats: PaymentStats | null;
  cancellations: Appointment[];
  latestPayments: LatestPayment[];
  onOpenManualBooking: () => void;
};

export default function PaymentsSection({
  paymentStats,
  cancellations,
  latestPayments,
  onOpenManualBooking,
}: PaymentsSectionProps) {
  const [activeTab, setActiveTab] = useState<'overview' | 'refunds'>('overview');
  const revenueByService = paymentStats?.revenueByService ?? [];
  const revenueByMethod = paymentStats?.revenueByMethod ?? [];

  const metricCards = useMemo<MetricCard[]>(() => {
    if (!paymentStats) {
      return [
        { label: 'Total Revenue (Today)', value: '—', change: '—' },
        { label: 'Past 7 Days', value: '—', change: '—' },
        { label: 'Total Revenue (This Month)', value: '—', change: '—' },
        { label: 'Pending Payments', value: '—', change: null },
        { label: 'Refunds (Today)', value: '—', change: null },
        { label: 'Pending Refunds', value: '—', change: null },
      ];
    }

    return [
      {
        label: 'Total Revenue (Today)',
        value: formatCurrency(paymentStats.todayRevenue),
        change: `${paymentStats.todayChange >= 0 ? '+' : ''}${paymentStats.todayChange.toFixed(1)}% vs yesterday`,
        tone: paymentStats.todayChange >= 0 ? 'text-emerald-600' : 'text-rose-600',
      },
      {
        label: 'Past 7 Days',
        value: formatCurrency(paymentStats.last7DaysRevenue),
        change: `${paymentStats.last7DaysChange >= 0 ? '+' : ''}${paymentStats.last7DaysChange.toFixed(1)}% vs last week`,
        tone: paymentStats.last7DaysChange >= 0 ? 'text-emerald-600' : 'text-rose-600',
      },
      {
        label: 'Total Revenue (This Month)',
        value: formatCurrency(paymentStats.thisMonthRevenue),
        change: `${paymentStats.thisMonthChange >= 0 ? '+' : ''}${paymentStats.thisMonthChange.toFixed(1)}% vs last month`,
        tone: paymentStats.thisMonthChange >= 0 ? 'text-emerald-600' : 'text-rose-600',
      },
      {
        label: 'Pending Payments',
        value: formatCurrency(paymentStats.pendingPayments),
        change: `${paymentStats.pendingPaymentsCount} pending transactions`,
        tone: 'text-muted-foreground',
      },
      {
        label: 'Refunds (Today)',
        value: formatCurrency(paymentStats.todayRefunds),
        change: `${paymentStats.todayRefundsCount} refund processed`,
        tone: 'text-amber-600',
      },
      {
        label: 'Pending Refunds',
        value: formatCurrency(paymentStats.pendingRefunds),
        change: `${paymentStats.pendingRefundsCount} refunds in progress`,
        tone: 'text-amber-600',
      },
    ];
  }, [paymentStats]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-xl font-semibold text-foreground">Payments</h2>
        <ManualBookingButton onClick={onOpenManualBooking} />
      </div>

      <div className="flex flex-wrap gap-2">
        {[
          { key: 'overview', label: 'Overview' },
          { key: 'refunds', label: 'Cancellations & Refunds' },
        ].map(tab => {
          const isActive = activeTab === tab.key;
          return (
            <button
              key={tab.key}
              type="button"
              onClick={() => setActiveTab(tab.key as 'overview' | 'refunds')}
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

      {activeTab === 'overview' ? (
        <>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {metricCards.map(card => (
              <div key={card.label} className="rounded-lg border border-border bg-card p-6 shadow-sm">
                <p className="text-sm font-medium text-muted-foreground">{card.label}</p>
                <p className="mt-2 text-3xl font-bold text-foreground">{card.value}</p>
                {card.change ? (
                  <p className={`mt-2 text-sm ${card.tone ?? 'text-muted-foreground'}`}>{card.change}</p>
                ) : null}
              </div>
            ))}
          </div>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <div className="rounded-lg border border-border bg-card p-6 shadow-sm">
              <h3 className="mb-4 text-lg font-semibold text-foreground">Revenue by Service Type</h3>
              {revenueByService.length === 0 ? (
                <p className="text-sm text-muted-foreground">No revenue data available</p>
              ) : (
                <div className="space-y-3">
                  {revenueByService.map(({ service, amount, percentage }, index) => {
                    const colors = ['bg-blue-500', 'bg-emerald-500', 'bg-amber-500', 'bg-purple-500', 'bg-pink-500'];
                    const color = colors[index % colors.length];
                    return (
                      <div key={service} className="space-y-1">
                        <div className="flex items-center justify-between">
                          <span className="text-sm font-medium">{service}</span>
                          <span className="text-sm tabular-nums">
                            {formatCurrency(amount)}
                            {' • '}
                            {percentage}
                            %
                          </span>
                        </div>
                        <div className="h-2 w-full overflow-hidden rounded bg-muted">
                          <div className={`h-full ${color}`} style={{ width: `${percentage}%` }} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="rounded-lg border border-border bg-card p-6 shadow-sm">
              <h3 className="mb-4 text-lg font-semibold text-foreground">Revenue by Payment Method</h3>
              {revenueByMethod.length === 0 ? (
                <p className="text-sm text-muted-foreground">No revenue data available</p>
              ) : (
                <div className="space-y-3">
                  {revenueByMethod.map(({ method, amount, percentage }) => {
                    const methodColors: Record<string, string> = {
                      dialogcart: 'bg-indigo-500',
                      cash: 'bg-emerald-500',
                      'transfer/pos': 'bg-amber-500',
                      card: 'bg-blue-500',
                      online: 'bg-purple-500',
                    };
                    const color = methodColors[method] ?? 'bg-gray-500';
                    return (
                      <div key={method} className="space-y-1">
                        <div className="flex items-center justify-between">
                          <span className="flex items-center gap-2 text-sm font-medium">
                            <span className={`inline-block size-2 rounded-full ${color}`} />
                            {method.toUpperCase()}
                          </span>
                          <span className="text-sm tabular-nums">
                            {formatCurrency(amount)}
                            {' • '}
                            {percentage}
                            %
                          </span>
                        </div>
                        <div className="h-2 w-full overflow-hidden rounded bg-muted">
                          <div className={`h-full ${color}`} style={{ width: `${percentage}%` }} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          <div className="rounded-lg border border-border bg-card p-6 shadow-sm">
            <div className="mb-4 flex items-center justify-between">
              <h3 className="text-lg font-semibold text-foreground">Recent Payments</h3>
              <span className="text-xs uppercase tracking-wide text-muted-foreground">
                Last&nbsp;
                {latestPayments.length}
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-border text-sm">
                <thead className="bg-muted/50 text-xs uppercase tracking-wide text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 text-left font-semibold">Customer</th>
                    <th className="px-3 py-2 text-left font-semibold">Method</th>
                    <th className="px-3 py-2 text-right font-semibold">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {latestPayments.length === 0 ? (
                    <tr>
                      <td className="px-3 py-6 text-center text-sm text-muted-foreground" colSpan={3}>
                        No payments recorded yet.
                      </td>
                    </tr>
                  ) : (
                    latestPayments.map(payment => (
                      <tr key={payment.id} className="even:bg-muted/20">
                        <td className="px-3 py-2 font-medium text-foreground">{payment.customer}</td>
                        <td className="px-3 py-2 text-xs uppercase tracking-wide text-muted-foreground">
                          {payment.method}
                        </td>
                        <td className="px-3 py-2 text-right font-semibold text-foreground">
                          {formatCurrency(payment.amount)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className="rounded-lg border border-border bg-card p-6 shadow-sm">
            <div className="mb-4 flex items-center justify-between">
              <h3 className="text-lg font-semibold text-foreground">Cancellations & Issues</h3>
              {cancellations.length > 0 ? (
                <span className="text-xs uppercase tracking-wide text-muted-foreground">
                  {cancellations.length}
                  {' '}
                  logged
                </span>
              ) : null}
            </div>
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-border text-sm">
                <thead className="bg-muted/50 text-xs uppercase tracking-wide text-muted-foreground">
                  <tr>
                    <th className="px-4 py-3 text-left font-semibold">Customer</th>
                    <th className="px-4 py-3 text-left font-semibold">Service</th>
                    <th className="px-4 py-3 text-left font-semibold">Staff</th>
                    <th className="px-4 py-3 text-right font-semibold">Reason</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {cancellations.length === 0 ? (
                    <tr>
                      <td className="px-4 py-8 text-center text-sm text-muted-foreground" colSpan={4}>
                        No cancellations reported.
                      </td>
                    </tr>
                  ) : (
                    cancellations.map(item => (
                      <tr key={item.id} className="even:bg-muted/20">
                        <td className="px-4 py-3">
                          <p className="font-medium text-foreground">{item.customer}</p>
                          <p className="text-xs text-muted-foreground">{item.time}</p>
                        </td>
                        <td className="px-4 py-3 text-muted-foreground">{item.service}</td>
                        <td className="px-4 py-3 text-muted-foreground">{item.staff}</td>
                        <td className="px-4 py-3 text-right">
                          <span className="text-sm font-medium text-foreground">
                            {item.issue ?? item.status ?? '—'}
                          </span>
                          {item.reason ? (
                            <p className="text-xs text-muted-foreground">{item.reason}</p>
                          ) : null}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      ) : (
        <div className="grid gap-6 lg:grid-cols-[2fr,1fr]">
          <div className="rounded-lg border border-border bg-card shadow-sm">
            <div className="border-b border-border px-5 py-4">
              <h3 className="text-lg font-semibold text-foreground">Refund Queue</h3>
              <p className="mt-1 text-sm text-muted-foreground">
                Manage pending refunds and cancellations processed via DialogCart.
              </p>
            </div>
            <div className="px-5 py-12 text-center text-sm text-muted-foreground">
              Refund integrations are coming soon for the new dashboard experience.
            </div>
          </div>

          <div className="space-y-4">
            <div className="rounded-lg border border-border bg-card p-4 shadow-sm">
              <h4 className="text-sm font-semibold text-foreground">Refund Metrics</h4>
              <p className="mt-3 text-sm text-muted-foreground">
                Keep track of pending, processed, and failed refunds at a glance.
              </p>
            </div>
            <div className="rounded-lg border border-border bg-card p-4 shadow-sm">
              <h4 className="text-sm font-semibold text-foreground">Stripe Webhooks</h4>
              <p className="mt-3 text-sm text-muted-foreground">
                Detailed Stripe reconciliation widgets will be restored soon in the v2 experience.
              </p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

