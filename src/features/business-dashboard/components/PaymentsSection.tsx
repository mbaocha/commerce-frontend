'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import React, { useMemo } from 'react';

import type { CollectionMethods, CollectionSummary } from '@/app/actions/dashboard';
import { getI18nPath } from '@/utils/Helpers';
import CollectionValues from './CollectionValues';

type PaymentStats = {
  collections?: Record<'today' | 'last7days' | 'last30days', CollectionSummary>;
  pendingPayments: number;
  pendingPaymentsCount: number;
  todayRefunds: number;
  todayRefundsCount: number;
  pendingRefunds: number;
  pendingRefundsCount: number;
  historicalRoomRefunds?: { processedToday: number; pending: number };
  collectionMethodsToday: CollectionMethods;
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

export default function PaymentsSection({
  paymentStats,
  transactions: _transactions,
  isLoading: _isLoading = false,
  initialTab: _initialTab = 'overview',
  onTabChange: _onTabChange,
}: PaymentsSectionProps) {
  // Removed tab state - single consolidated view
  // Removed Recent Financial Activity table - transaction history should only be in Reports → Transactions

  const collectionCards = [
    { period: 'today', label: 'Collections Today', comparison: 'vs yesterday' },
    { period: 'last7days', label: 'Collections — Last 7 Days', comparison: 'vs prior 7 days' },
    { period: 'last30days', label: 'Collections — Last 30 Days', comparison: 'vs prior 30 days' },
  ] as const;

  const pipelineCards = useMemo(() => {
    if (!paymentStats) {
      return [
        {
          title: 'Pending Payments',
          value: '—',
          helper: 'Payments awaiting confirmation',
        },
        {
          title: 'Service Refunds Processed Today',
          value: '—',
          helper: '— refunds completed',
        },
        {
          title: 'Pending Service Refunds',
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
        title: 'Service Refunds Processed Today',
        value: formatCurrency(paymentStats.todayRefunds),
        helper: `${paymentStats.todayRefundsCount} service refunds completed`,
      },
      {
        title: 'Pending Service Refunds',
        value: formatCurrency(paymentStats.pendingRefunds),
        helper: `${paymentStats.pendingRefundsCount} refunds in progress`,
      },
    ];
  }, [paymentStats]);

  const { locale } = useParams<{ locale: string }>();
  const methodGroups = paymentStats?.collectionMethodsToday ?? [];
  const unresolvedToday = paymentStats?.collections?.today.unresolvedCount ?? 0;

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
        {collectionCards.map(card => (
          <div
            key={card.label}
            className="rounded-xl border border-border bg-card p-6 shadow-sm transition hover:shadow-[0_0_0_3px_rgba(37,99,235,0.08)]"
          >
            <p className="text-sm font-medium text-muted-foreground">{card.label}</p>
            <p className="mt-3 text-3xl font-semibold text-foreground">
              <CollectionValues summary={paymentStats?.collections?.[card.period]} comparison={card.comparison} />
            </p>
          </div>
        ))}
      </section>

      {paymentStats?.historicalRoomRefunds
        && (paymentStats.historicalRoomRefunds.processedToday > 0 || paymentStats.historicalRoomRefunds.pending > 0)
        && (
          <p className="text-sm text-muted-foreground">
            Historical room refunds with recorded evidence:
            {' '}
            {paymentStats.historicalRoomRefunds.processedToday}
            {' processed today, '}
            {paymentStats.historicalRoomRefunds.pending}
            {' pending.'}
          </p>
        )}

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
          <h3 className="text-sm font-semibold text-foreground">Collections Today by Payment Method</h3>
          {methodGroups.length === 0 && (
            <p className="mt-3 text-sm text-muted-foreground">No resolved collections today.</p>
          )}
          {methodGroups.map(group => {
            const total = group.methods.reduce((sum, method) => sum + Number(method.amountMinor), 0);
            return (
              <section key={group.currency} aria-label={group.currency} className="mt-4">
                <h4 className="text-sm font-medium">{group.currency}</h4>
                <dl className="mt-1 space-y-2">
                  {group.methods.map(method => (
                    <div key={method.method} className="flex justify-between gap-2 text-sm">
                      <dt>{method.method}</dt>
                      <dd>
                        {formatCurrency(Number(method.amountMinor) / 100, group.currency)}
                        {' • '}
                        {Math.round(Number(method.amountMinor) / total * 100)}%
                      </dd>
                    </div>
                  ))}
                </dl>
              </section>
            );
          })}
          {unresolvedToday > 0 && (
            <p className="mt-3 text-sm text-muted-foreground">
              Collections with unresolved currency or amount:
              {' '}
              {unresolvedToday}
            </p>
          )}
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
                <Link
                  href={`${getI18nPath('/business-dashboard', locale)}?section=payments&tab=refunds`}
                  className="text-sm font-medium text-primary underline"
                >
                  Open refund queue
                </Link>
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

