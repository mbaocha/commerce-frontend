'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';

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
  transactions,
  isLoading = false,
  initialTab = 'overview',
  onTabChange,
}: PaymentsSectionProps) {
  const [activeTab, setActiveTab] = useState<'overview' | 'refunds'>(initialTab);

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);

  const handleSelectTab = useCallback((tab: 'overview' | 'refunds') => {
    setActiveTab(tab);
    onTabChange?.(tab);
  }, [onTabChange]);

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

  const recentTransactions = useMemo(() => {
    if (!transactions.length) {
      return [];
    }

    return [...transactions]
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
      .slice(0, 10);
  }, [transactions]);

  const methodColors = ['bg-indigo-500', 'bg-emerald-500', 'bg-amber-500', 'bg-blue-500', 'bg-rose-500'];

  return (
    <div className="space-y-8">
      <header>
        <h2 className="text-xl font-semibold text-foreground">Payment Analytics</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Monitor the health of your cash flow (today, 7 days, and 30-day horizons) without operational noise.
        </p>
      </header>

      <nav className="flex flex-wrap gap-2">
        {([
          { key: 'overview', label: 'Overview' },
          { key: 'refunds', label: 'Cancellations & Refunds' },
        ] as const).map(tab => {
          const isActive = activeTab === tab.key;
          return (
            <button
              key={tab.key}
              type="button"
              onClick={() => handleSelectTab(tab.key)}
              className={`rounded-md px-3 py-1 text-sm transition ${
                isActive
                  ? 'bg-primary text-primary-foreground'
                  : 'bg-muted text-muted-foreground hover:bg-muted/80'
              }`}
              aria-current={isActive ? 'page' : undefined}
            >
              {tab.label}
            </button>
          );
        })}
      </nav>

      {activeTab === 'overview' ? (
        <>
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

          <section className="rounded-xl border border-border bg-card p-6 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-foreground">Recent Financial Activity</h3>
                <p className="text-sm text-muted-foreground">
                  The 10 most recent payment or refund events across all methods.
                </p>
              </div>
              <span className="text-xs uppercase tracking-wide text-muted-foreground">
                Showing {recentTransactions.length} of {transactions.length}
              </span>
            </div>

            <div className="mt-4 overflow-x-auto">
              <table className="min-w-full divide-y divide-border text-sm">
                <thead className="bg-muted/40 text-xs uppercase tracking-wide text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 text-left font-semibold">Date</th>
                    <th className="px-3 py-2 text-left font-semibold">Customer / Reference</th>
                    <th className="px-3 py-2 text-left font-semibold">Method</th>
                    <th className="px-3 py-2 text-right font-semibold">Amount</th>
                    <th className="px-3 py-2 text-right font-semibold">Type</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {isLoading ? (
                    <tr>
                      <td colSpan={5} className="px-3 py-6 text-center text-sm text-muted-foreground">
                        Loading recent activity…
                      </td>
                    </tr>
                  ) : recentTransactions.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-3 py-6 text-center text-sm text-muted-foreground">
                        No financial activity recorded recently.
                      </td>
                    </tr>
                  ) : (
                    recentTransactions.map(transaction => {
                      const date = new Date(transaction.date);
                      const formattedDate = Number.isNaN(date.getTime())
                        ? transaction.date
                        : date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
                      const amount = transaction.type === 'Refund'
                        ? `- ${formatCurrency(transaction.amount)}`
                        : formatCurrency(transaction.amount);

                      return (
                        <tr key={transaction.id} className="even:bg-muted/20">
                          <td className="px-3 py-2 text-sm text-foreground">{formattedDate}</td>
                          <td className="px-3 py-2">
                            <p className="font-medium text-foreground">
                              {transaction.customer ?? transaction.service}
                            </p>
                            <p className="text-xs uppercase tracking-wide text-muted-foreground">
                              {transaction.service}
                            </p>
                          </td>
                          <td className="px-3 py-2 text-xs uppercase tracking-wide text-muted-foreground">
                            {transaction.method.toUpperCase()}
                          </td>
                          <td className={`px-3 py-2 text-right text-sm font-semibold ${transaction.type === 'Refund' ? 'text-rose-600 dark:text-rose-400' : 'text-foreground'}`}>
                            {amount}
                          </td>
                          <td className="px-3 py-2 text-right text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                            {transaction.type}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </section>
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

