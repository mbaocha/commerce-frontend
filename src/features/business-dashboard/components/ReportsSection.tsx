'use client';

import React, { useCallback, useState } from 'react';

import { exportReportsData, type ReportAnalytics, type ReportTransaction } from '@/app/actions/dashboard';
import { DateInput } from '@/components/ui/date-input';

import type { ReportsFilter, ReportsPeriod } from '../business-dashboard.types';

type ReportsSummary = {
  totalRevenue: number;
  appointments: number;
  refunds: number;
};

type ReportsPagination = {
  page: number;
  pageSize: number;
  totalCount: number;
  totalPages: number;
};

type ReportsSectionProps = {
  historicalHospitality?: boolean;
  loading: boolean;
  error?: string | null;
  waitingForDates?: boolean;
  transactions: ReportTransaction[];
  summary: ReportsSummary | null;
  analytics: ReportAnalytics | null;
  pagination: ReportsPagination | null;
  period: ReportsPeriod;
  filter: ReportsFilter;
  onChangePeriod: (period: ReportsPeriod) => void;
  onChangeFilter: (filter: ReportsFilter) => void;
  customDateRange: { startDate: string; endDate: string };
  onChangeDateRange: (field: 'startDate' | 'endDate', value: string) => void;
  onPageChange: (page: number) => void;
  onPageSizeChange: (pageSize: number) => void;
  onFiltersChange: (filters: {
    paymentMethod?: string | null;
    serviceType?: string | null;
    status?: 'completed' | 'refunded' | 'payments' | null;
  }) => void;
  currentFilters: {
    paymentMethod?: string | null;
    serviceType?: string | null;
    status?: 'completed' | 'refunded' | 'payments' | null;
  };
  availablePaymentMethods: string[];
  availableServices: string[];
};

const formatCurrency = (amount: number, currency = 'USD') => {
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
      minimumFractionDigits: 0,
      maximumFractionDigits: Math.abs(amount - Math.trunc(amount)) > 0.001 ? 2 : 0,
    }).format(amount);
  } catch {
    return `${currency} ${amount.toFixed(2)}`;
  }
};

const periodOptions: ReportsPeriod[] = ['today', 'last7days', 'last30days', 'custom'];

export default function ReportsSection({
  historicalHospitality = false,
  loading,
  error,
  waitingForDates,
  transactions,
  analytics,
  pagination,
  period,
  filter,
  onChangePeriod,
  customDateRange,
  onChangeDateRange,
  onPageChange,
  onPageSizeChange,
  onFiltersChange,
  currentFilters,
  availablePaymentMethods,
  availableServices,
}: ReportsSectionProps) {
  const [isExporting, setIsExporting] = useState(false);

  const handleExport = useCallback(async () => {
    // Ensure we're in the browser environment
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return;
    }

    setIsExporting(true);
    try {
      const result = await exportReportsData(
        period,
        period === 'custom' ? customDateRange.startDate : undefined,
        period === 'custom' ? customDateRange.endDate : undefined,
        currentFilters,
      );

      if (result.success && result.data) {
        const csvContent = [
          ['Date', 'Service', 'Customer', 'Method', 'Amount', 'Type', 'Booking Reference', 'Currency', 'Status'],
          ...result.data.map(tx => [
            tx.date,
            tx.service,
            tx.customer ?? '',
            tx.method,
            String(tx.amount),
            tx.type,
            tx.bookingReference ?? '',
            tx.currency ?? 'Unknown',
            tx.status ?? 'Unknown',
          ]),
        ]
          .map(row => row.map(cell => `"${String(cell).replace(/"/g, '""')}"`).join(','))
          .join('\n');

        // Check if we're in the browser before accessing window/document
        if (typeof window === 'undefined' || typeof document === 'undefined') {
          console.error('Export failed: window or document is not available');
          return;
        }
        const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
        const url = window.URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        const filterSuffix = filter !== 'all' ? `-${filter}` : '';
        const filename = period === 'custom'
          ? `transactions-custom${filterSuffix}-${customDateRange.startDate}-to-${customDateRange.endDate}.csv`
          : `transactions-${period}${filterSuffix}-${new Date().toISOString().split('T')[0]}.csv`;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        window.URL.revokeObjectURL(url);
      }
    } catch (error) {
      console.error('Export failed:', error);
    } finally {
      setIsExporting(false);
    }
  }, [period, customDateRange, currentFilters, filter]);

  // Row renderer
  const renderRow = useCallback((transaction: ReportTransaction, index: number) => {
    return (
      <div
        key={`${transaction.type}:${transaction.id}`}
        className={`flex items-center border-b border-gray-200 px-4 py-3 text-sm transition-colors hover:bg-gray-50 dark:border-zinc-700 dark:hover:bg-zinc-800 ${
          index % 2 === 0 ? 'bg-white dark:bg-zinc-900' : 'bg-gray-50/50 dark:bg-zinc-900/40'
        }`}
      >
        <div className="w-24 shrink-0 text-gray-600 dark:text-gray-400">{transaction.date}</div>
        <div className="min-w-0 flex-1 px-4">
          <div className="truncate font-medium text-gray-900 dark:text-gray-100">{transaction.service}</div>
          {transaction.customer && (
            <div className="truncate text-xs text-gray-500 dark:text-gray-400">{transaction.customer}</div>
          )}
        </div>
        <div className="w-32 shrink-0 px-4 text-xs uppercase text-gray-600 dark:text-gray-400">
          {transaction.method}
        </div>
        <div
          className={`w-28 shrink-0 text-right font-semibold ${
            transaction.type === 'Payment' ? 'text-emerald-600 dark:text-emerald-400' : 'text-orange-600 dark:text-orange-400'
          }`}
        >
          {transaction.type === 'Refund' || transaction.amount < 0 ? '-' : '+'}
          {transaction.currency
            ? formatCurrency(Math.abs(transaction.amount), transaction.currency)
            : `${Math.abs(transaction.amount).toFixed(2)} (currency unknown)`}
        </div>
        <div className="w-24 shrink-0 text-right">
          <span
            className={`inline-flex rounded-full px-2 py-1 text-xs font-medium ${
              transaction.type === 'Payment'
                ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300'
                : 'bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-300'
            }`}
          >
            {transaction.type}
          </span>
          <div className="mt-1 text-xs text-gray-600 dark:text-gray-400">{transaction.status ?? 'Unknown status'}</div>
        </div>
      </div>
    );
  }, []);

  return (
    <div className="space-y-6 rounded-xl border border-gray-200 bg-white/90 p-6 shadow-sm backdrop-blur-sm dark:border-zinc-800 dark:bg-zinc-900/80">
      {/* Header */}
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <h2 className="text-xl font-semibold text-gray-900 dark:text-gray-100">Reports</h2>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={handleExport}
              disabled={isExporting || loading || Boolean(error) || transactions.length === 0}
              className="rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white shadow-sm transition-colors hover:bg-indigo-700 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-indigo-500 dark:hover:bg-indigo-600"
            >
              {isExporting ? 'Exporting...' : 'Export CSV'}
            </button>
          </div>
        </div>

        {/* Filters */}
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-4">
          {/* Date Range */}
          <div>
            <span className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">Date Range</span>
            <div className="flex flex-wrap gap-2">
              {periodOptions.map(option => (
                <button
                  key={option}
                  type="button"
                  onClick={() => onChangePeriod(option)}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium transition ${
                    period === option
                      ? 'bg-indigo-600 text-white shadow-sm dark:bg-indigo-500'
                      : 'bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-zinc-800 dark:text-gray-300 dark:hover:bg-zinc-700'
                  }`}
                >
                  {option === 'today'
                    ? 'Today'
                    : option === 'last7days'
                      ? 'Last 7 Days'
                      : option === 'last30days'
                        ? 'Last 30 Days'
                        : 'Custom Range'}
                </button>
              ))}
            </div>
          </div>

          {/* Payment Method Filter */}
          <div>
            <label className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">
              Payment Method
              <select
                value={currentFilters.paymentMethod || ''}
                onChange={e => onFiltersChange({ ...currentFilters, paymentMethod: e.target.value || null })}
                className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500 dark:border-zinc-600 dark:bg-zinc-800 dark:text-gray-100 dark:focus:border-indigo-400"
              >
                <option value="">All Methods</option>
                {availablePaymentMethods.map(method => (
                  <option key={method} value={method}>
                    {method}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {/* Service Type Filter */}
          <div>
            <label className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">
              Service Type
              <select
                value={currentFilters.serviceType || ''}
                onChange={e => onFiltersChange({ ...currentFilters, serviceType: e.target.value || null })}
                className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500 dark:border-zinc-600 dark:bg-zinc-800 dark:text-gray-100 dark:focus:border-indigo-400"
              >
                <option value="">All Services</option>
                {availableServices.map(service => (
                  <option key={service} value={service}>
                    {service}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {/* Status Filter */}
          <div>
            <label className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">
              Status
              <select
                value={currentFilters.status || ''}
                onChange={e => onFiltersChange({ ...currentFilters, status: (e.target.value as 'completed' | 'refunded' | 'payments') || null })}
                className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500 dark:border-zinc-600 dark:bg-zinc-800 dark:text-gray-100 dark:focus:border-indigo-400"
              >
                <option value="">All Statuses</option>
                <option value="payments">Payments</option>
                <option value="completed">Completed</option>
                <option value="refunded">Refunded</option>
              </select>
            </label>
          </div>
        </div>

        {/* Custom Date Range */}
        {period === 'custom' && (
          <div className="rounded-lg border border-gray-200 bg-gray-50/50 p-4 dark:border-zinc-700 dark:bg-zinc-900/40">
            <h4 className="mb-3 text-sm font-medium text-gray-900 dark:text-gray-100">Select Date Range</h4>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div>
                <span className="mb-1 block text-sm font-medium text-gray-600 dark:text-gray-400">Start Date</span>
                <DateInput
                  value={customDateRange.startDate}
                  onChange={event => onChangeDateRange('startDate', event.target.value)}
                  className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500 dark:border-zinc-600 dark:bg-zinc-800 dark:text-gray-100"
                  max={new Date().toISOString().split('T')[0]}
                />
              </div>
              <div>
                <span className="mb-1 block text-sm font-medium text-gray-600 dark:text-gray-400">End Date</span>
                <DateInput
                  value={customDateRange.endDate}
                  onChange={event => onChangeDateRange('endDate', event.target.value)}
                  className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500 dark:border-zinc-600 dark:bg-zinc-800 dark:text-gray-100"
                  max={new Date().toISOString().split('T')[0]}
                  min={customDateRange.startDate}
                />
              </div>
            </div>
          </div>
        )}
      </div>

      {analytics && (
        <section aria-labelledby="report-collections" className="rounded-lg border bg-card p-4">
          <h3 id="report-collections" className="mb-3 text-lg font-semibold">Gross collections</h3>
          {analytics.collections.length === 0 && <p>No resolved collections in this selection.</p>}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {analytics.collections.map((collection) => {
              const total = Number(collection.amountMinor);
              return (
                <section key={collection.currency} aria-label={collection.currency} className="rounded-md border p-3">
                  <h4 className="font-medium">{collection.currency}</h4>
                  <dl className="mt-2 space-y-1 text-sm">
                    <div>
                      <dt>Collected</dt>
                      <dd>{formatCurrency(total / 100, collection.currency)}</dd>
                    </div>
                    <div>
                      <dt>Collections</dt>
                      <dd>{collection.count.toLocaleString()}</dd>
                    </div>
                    <div>
                      <dt>Average collection</dt>
                      <dd>{formatCurrency(total / collection.count / 100, collection.currency)}</dd>
                    </div>
                    {collection.methods.map(method => (
                      <div key={method.method}>
                        <dt>{method.method}</dt>
                        <dd>
                          {Math.round(Number(method.amountMinor) / total * 100)}
                          %
                        </dd>
                      </div>
                    ))}
                  </dl>
                </section>
              );
            })}
          </div>
          {analytics.unresolvedCount > 0 && (
            <p className="mt-3 text-sm">
              Collections with unresolved currency or amount:
              {analytics.unresolvedCount}
            </p>
          )}
        </section>
      )}

      {analytics?.netReceipts && (
        <section aria-labelledby="report-net-receipts" className="rounded-lg border bg-card p-4">
          <h3 id="report-net-receipts" className="text-lg font-semibold">Net receipts</h3>
          <p className="text-sm text-muted-foreground">Collections less recorded reversals and processed refunds.</p>
          {analytics.netReceipts.currencies.length === 0 && <p>No resolved receipts or adjustments in this selection.</p>}
          <dl className="mt-2 space-y-1 text-sm">
            {analytics.netReceipts.currencies.map(({ currency, amountMinor }) => (
              <div key={currency} className="flex gap-3">
                <dt>{currency}</dt>
                <dd>{formatCurrency(Number(amountMinor) / 100, currency)}</dd>
              </div>
            ))}
          </dl>
          {analytics.netReceipts.unresolvedCount > 0 && (
            <p className="mt-2 text-sm">
              Entries with unresolved receipt or adjustment evidence:
              {analytics.netReceipts.unresolvedCount}
            </p>
          )}
        </section>
      )}

      {historicalHospitality && (
        <p className="text-sm text-muted-foreground">
          Historical room refunds are displayed when recorded refund evidence is available.
        </p>
      )}

      {/* Transactions Table */}
      <div className="rounded-lg border border-gray-200 bg-white shadow-sm dark:border-zinc-800 dark:bg-zinc-900/60">
        <div className="flex items-center justify-between border-b border-gray-200 px-6 py-4 dark:border-zinc-700">
          <h3 className="text-lg font-semibold text-gray-900 dark:text-gray-100">Recent Transactions</h3>
          {pagination && (
            <div className="flex items-center gap-4">
              <div className="flex items-center gap-2">
                <label className="text-sm text-gray-600 dark:text-gray-400">
                  Rows per page:
                  <select
                    value={pagination.pageSize}
                    onChange={e => onPageSizeChange(Number(e.target.value))}
                    className="rounded-md border border-gray-300 bg-white px-2 py-1 text-sm text-gray-900 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500 dark:border-zinc-600 dark:bg-zinc-800 dark:text-gray-100"
                  >
                    <option value={25}>25</option>
                    <option value={50}>50</option>
                    <option value={100}>100</option>
                  </select>
                </label>
              </div>
              <div className="text-sm text-gray-600 dark:text-gray-400">
                Showing
                {' '}
                {((pagination.page - 1) * pagination.pageSize) + 1}
                -
                {Math.min(pagination.page * pagination.pageSize, pagination.totalCount)}
                {' '}
                of
                {pagination.totalCount}
              </div>
            </div>
          )}
        </div>

        {loading
          ? (
              <div className="py-12 text-center text-sm text-gray-500 dark:text-gray-400">Loading transactions...</div>
            )
          : error
            ? (
                <div role="alert" className="px-4 py-12 text-center text-sm text-destructive">{error}</div>
              )
            : waitingForDates
              ? (
                  <div className="px-4 py-12 text-center text-sm text-muted-foreground">Choose a start and end date.</div>
                )
              : transactions.length === 0
                ? (
                    <div className="py-12 text-center text-sm text-gray-500 dark:text-gray-400">
                      No transactions found for the selected filters.
                    </div>
                  )
                : (
                    <>
                      {/* Table Header */}
                      <div className="sticky top-0 z-10 flex items-center border-b border-gray-200 bg-gray-50 px-4 py-3 text-xs font-semibold uppercase tracking-wide text-gray-500 dark:border-zinc-700 dark:bg-zinc-800 dark:text-gray-400">
                        <div className="w-24 shrink-0">Date</div>
                        <div className="min-w-0 flex-1 px-4">Service</div>
                        <div className="w-32 shrink-0 px-4">Method</div>
                        <div className="w-28 shrink-0 text-right">Amount</div>
                        <div className="w-24 shrink-0 text-right">Type</div>
                      </div>

                      {/* Scrollable Transaction List */}
                      <div className="max-h-[600px] overflow-y-auto">
                        {transactions.length === 0
                          ? (
                              <div className="flex items-center justify-center px-4 py-12 text-sm text-gray-500 dark:text-gray-400">
                                No transactions found
                              </div>
                            )
                          : (
                              transactions.map((transaction, index) => renderRow(transaction, index))
                            )}
                      </div>

                      {/* Pagination Controls */}
                      {pagination && pagination.totalPages > 1 && (
                        <div className="flex items-center justify-between border-t border-gray-200 px-6 py-4 dark:border-zinc-700">
                          <button
                            type="button"
                            onClick={() => onPageChange(pagination.page - 1)}
                            disabled={pagination.page === 1}
                            className="rounded-md border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 shadow-sm transition-colors hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-600 dark:bg-zinc-800 dark:text-gray-300 dark:hover:bg-zinc-700"
                          >
                            Previous
                          </button>
                          <div className="flex items-center gap-2">
                            {Array.from({ length: Math.min(5, pagination.totalPages) }, (_, i) => {
                              let pageNum: number;
                              if (pagination.totalPages <= 5) {
                                pageNum = i + 1;
                              } else if (pagination.page <= 3) {
                                pageNum = i + 1;
                              } else if (pagination.page >= pagination.totalPages - 2) {
                                pageNum = pagination.totalPages - 4 + i;
                              } else {
                                pageNum = pagination.page - 2 + i;
                              }
                              return (
                                <button
                                  key={pageNum}
                                  type="button"
                                  onClick={() => onPageChange(pageNum)}
                                  className={`rounded-md px-3 py-2 text-sm font-medium transition ${
                                    pagination.page === pageNum
                                      ? 'bg-indigo-600 text-white shadow-sm dark:bg-indigo-500'
                                      : 'bg-white text-gray-700 shadow-sm hover:bg-gray-50 dark:bg-zinc-800 dark:text-gray-300 dark:hover:bg-zinc-700'
                                  }`}
                                >
                                  {pageNum}
                                </button>
                              );
                            })}
                          </div>
                          <button
                            type="button"
                            onClick={() => onPageChange(pagination.page + 1)}
                            disabled={pagination.page >= pagination.totalPages}
                            className="rounded-md border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 shadow-sm transition-colors hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-600 dark:bg-zinc-800 dark:text-gray-300 dark:hover:bg-zinc-700"
                          >
                            Next
                          </button>
                        </div>
                      )}
                    </>
                  )}
      </div>
    </div>
  );
}
