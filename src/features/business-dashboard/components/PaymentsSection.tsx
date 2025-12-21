'use client';

import React, { useMemo } from 'react';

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
  revenueByMethod: Array<{ method: string; amount: number; percentage: number }>;
};

type FinancialTransaction = {
  id: number;
  date: string;
  service: string;
  method: string;
  amount: number;
  type: 'Payment' | 'Refund';
  customer?: string;
};

type PaymentsSectionProps = {
  paymentStats: PaymentStats | null;
  transactions: FinancialTransaction[];
  isLoading?: boolean;
  initialTab?: 'overview' | 'refunds';
  onTabChange?: (tab: 'overview' | 'refunds') => void;
};

const formatCurrency = (amount: number | null | undefined, currency = 'USD') => {
  const value = Number.isFinite(amount ?? Number.NaN) ? Number(amount) : 0;
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
      minimumFractionDigits: Math.abs(value - Math.trunc(value)) > 0.001 ? 2 : 0,
      maximumFractionDigits: Math.abs(value - Math.trunc(value)) > 0.001 ? 2 : 0,
    }).format(value);
  } catch (error) {
    return `${currency} ${value.toFixed(2)}`;
  }
};

const formatChangeLabel = (value: number | null | undefined, context: string) => {
  if (!Number.isFinite(value ?? Number.NaN)) {
    return `No change ${context}`;
  }
  const numeric = Number(value);
  const prefix = numeric > 0 ? '+' : '';
  return `${prefix}${numeric.toFixed(1)}% ${context}`;
};

export default function PaymentsSection({
  paymentStats,
  transactions: _transactions,
  isLoading: _isLoading = false,
  initialTab: _initialTab = 'overview',
  onTabChange: _onTabChange,
}: PaymentsSectionProps) {
  // Removed tab state - single consolidated view
  // Removed Recent Financial Activity table - transaction history should only be in Reports → Transactions

  const kpiCards = useMemo(() => {
    if (!paymentStats) {
      return [
        {
          label: 'Total Revenue Today',
          value: '—',
          helper: 'Comparing with yesterday',
        },
        {
          label: 'Revenue — Last 7 Days',
          value: '—',
          helper: 'Comparing with prior 7-day window',
        },
        {
          label: 'Revenue — Last 30 Days',
          value: '—',
          helper: 'Comparing with prior 30-day window',
        },
      ];
    }

    return [
      {
        label: 'Total Revenue Today',
        value: formatCurrency(paymentStats.todayRevenue),
        helper: formatChangeLabel(paymentStats.todayChange, 'vs yesterday'),
      },
      {
        label: 'Revenue — Last 7 Days',
        value: formatCurrency(paymentStats.last7DaysRevenue),
        helper: formatChangeLabel(paymentStats.last7DaysChange, 'vs prior 7 days'),
      },
      {
        label: 'Revenue — Last 30 Days',
        value: formatCurrency(paymentStats.thisMonthRevenue),
        helper: formatChangeLabel(paymentStats.thisMonthChange, 'vs prior 30 days'),
      },
    ];
  }, [paymentStats]);

  const pipelineCards = useMemo(() => {
    if (!paymentStats) {
      return [
        {
          title: 'Pending Payments',
          value: '—',
          helper: 'Payments awaiting confirmation',
        },
        {
          title: 'Refunds Processed Today',
          value: '—',
          helper: '— refunds completed',
        },
        {
          title: 'Pending Refunds',
          value: '—',
          helper: '— refunds awaiting action',
        },
      ];
    }

    return [
      {
        title: 'Pending Payments',
        value: formatCurrency(paymentStats.pendingPayments),
        helper: `${paymentStats.pendingPaymentsCount} payments awaiting capture`,
      },
      {
        title: 'Refunds Processed Today',
        value: formatCurrency(paymentStats.todayRefunds),
        helper: `${paymentStats.todayRefundsCount} refunds completed`,
      },
      {
        title: 'Pending Refunds',
        value: formatCurrency(paymentStats.pendingRefunds),
        helper: `${paymentStats.pendingRefundsCount} refunds in progress`,
      },
    ];
  }, [paymentStats]);

  const methodRows = useMemo(() => {
    if (!paymentStats?.revenueByMethod?.length) {
      return [
        { method: 'Online Revenue', amount: 0, percentage: 50, isPlaceholder: true },
        { method: 'Offline Revenue', amount: 0, percentage: 50, isPlaceholder: true },
      ];
    }

    const methodLabels: Record<string, string> = {
      online: 'Online Revenue',
      offline: 'Offline Revenue',
    };

    return paymentStats.revenueByMethod.map(row => ({
      method: methodLabels[row.method] ?? row.method,
      amount: row.amount,
      percentage: row.percentage,
      isPlaceholder: false,
    }));
  }, [paymentStats?.revenueByMethod]);

  // Removed recentTransactions - transaction history should only be in Reports → Transactions

  const methodColors = ['bg-indigo-500', 'bg-emerald-500', 'bg-amber-500', 'bg-blue-500', 'bg-rose-500'];

  return (
    <div className="space-y-7">
      <header>
        <h2 className="text-xl font-semibold text-foreground">Payment Analytics</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Monitor the health of your cash flow (today, 7 days, and 30-day horizons) without operational noise.
        </p>
      </header>

      {/* KPI Cards */}
      <section className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
        {kpiCards.map(card => (
          <div
            key={card.label}
            className="rounded-xl border border-border bg-card p-6 shadow-sm transition hover:shadow-[0_0_0_3px_rgba(37,99,235,0.08)]"
          >
            <p className="text-sm font-medium text-muted-foreground">{card.label}</p>
            <p className="mt-3 text-3xl font-semibold text-foreground">{card.value}</p>
            <p className="mt-3 text-sm text-muted-foreground">{card.helper}</p>
          </div>
        ))}
      </section>

      {/* Pipeline Cards */}
      <section className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {pipelineCards.map(card => (
          <div
            key={card.title}
            className="rounded-xl border border-border bg-card p-6 shadow-sm"
          >
            <p className="text-sm font-medium text-muted-foreground">{card.title}</p>
            <p className="mt-3 text-2xl font-semibold text-foreground">{card.value}</p>
            <p className="mt-2 text-sm text-muted-foreground">{card.helper}</p>
          </div>
        ))}
      </section>

      {/* Revenue by Payment Method and Refunds & Cancellations - Side by Side */}
      <div className="grid gap-6 lg:grid-cols-[0.7fr,1.5fr]">
        {/* Revenue by Payment Method */}
        <section className="rounded-xl border border-border bg-card p-6 shadow-sm">
          <h3 className="text-sm font-semibold text-foreground">Revenue by Payment Method</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            Track which channels are contributing the most to your revenue mix.
          </p>

          <div className="mt-6 space-y-4">
            {methodRows.map((row, index) => (
              <div key={`${row.method}-${index}`} className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-2 text-sm font-medium text-foreground">
                    <span className={`inline-block size-2 rounded-full ${methodColors[index % methodColors.length]}`} />
                    {row.method}
                  </span>
                  <span className="text-sm text-muted-foreground">
                    {row.isPlaceholder ? '—' : formatCurrency(row.amount)}
                    {' '}
                    {row.isPlaceholder ? '' : `• ${row.percentage}%`}
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded bg-muted">
                  <div
                    className={`h-full ${row.isPlaceholder ? 'bg-muted-foreground/30' : methodColors[index % methodColors.length]}`}
                    style={{ width: `${row.isPlaceholder ? 35 : Math.min(100, Math.max(0, row.percentage))}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* Refunds & Cancellations Section */}
        <div>
          <header className="mb-4">
            <h2 className="text-xl font-semibold text-foreground">Refunds & Cancellations</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Manage refund requests and track refund metrics.
            </p>
          </header>

          <div className="grid gap-6 lg:grid-cols-[2fr,1fr]">
            {/* Refund Queue */}
            <div className="flex min-h-[320px] flex-col rounded-lg border border-border bg-card shadow-sm">
              <div className="border-b border-border p-6">
                <h3 className="text-lg font-semibold text-foreground">Refund Queue</h3>
                <p className="mt-1 text-sm text-muted-foreground">
                  Manage pending refunds and cancellations processed via DialogCart.
                </p>
              </div>
              <div className="flex flex-1 items-center justify-center p-6">
                <p className="text-center text-sm text-muted-foreground">
                  Refund integrations are coming soon for the new dashboard experience.
                </p>
              </div>
            </div>

            {/* Refund Metrics */}
            <div className="flex min-h-[320px] flex-col rounded-lg border border-border bg-card p-6 shadow-sm">
              <h3 className="text-lg font-semibold text-foreground">Refund Metrics</h3>
              <p className="mt-1 text-sm text-muted-foreground">
                Keep track of pending, processed, and failed refunds at a glance.
              </p>
              <div className="mt-6 flex flex-1 items-center justify-center">
                <p className="text-center text-sm text-muted-foreground">
                  Metrics will be displayed here.
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Divider */}
      <div className="border-t border-slate-200 dark:border-slate-700" />

      {/* Divider */}
      <div className="border-t border-slate-200 dark:border-slate-700" />

      {/* Stripe Webhooks Section */}
      <div>
        <header className="mb-4">
          <h2 className="text-xl font-semibold text-foreground">Stripe Webhooks</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Monitor Stripe payment reconciliation and webhook events.
          </p>
        </header>

        <section className="rounded-lg border border-border bg-card p-6 shadow-sm">
          <h3 className="text-lg font-semibold text-foreground">Webhook Status</h3>
          <p className="mt-3 text-sm text-muted-foreground">
            Detailed Stripe reconciliation widgets will be restored soon in the v2 experience.
          </p>
        </section>
      </div>
    </div>
  );
}

