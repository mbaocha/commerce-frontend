'use client';

import React, { useMemo, useState } from 'react';

import { DateInput } from '@/components/ui/date-input';
import type { ReportsFilter, ReportsPeriod } from '../business-dashboard.types';

type ReportTransaction = {
  id: number;
  date: string;
  service: string;
  method: string;
  amount: number;
  type: 'Payment' | 'Refund';
  category?: ReportsFilter;
  customer?: string;
  customerEmail?: string | null;
  customerPhone?: string | null;
  bookingReference?: string | null;
};

type ReportsSummary = {
  totalRevenue: number;
  appointments: number;
  refunds: number;
};

type ReportsSectionProps = {
  loading: boolean;
  transactions: ReportTransaction[];
  summary: ReportsSummary | null;
  period: ReportsPeriod;
  filter: ReportsFilter;
  onChangePeriod: (period: ReportsPeriod) => void;
  onChangeFilter: (filter: ReportsFilter) => void;
  customDateRange: { startDate: string; endDate: string };
  onChangeDateRange: (field: 'startDate' | 'endDate', value: string) => void;
};

const formatCurrency = (amount: number, currency = 'USD') => {
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
      minimumFractionDigits: 0,
      maximumFractionDigits: Math.abs(amount - Math.trunc(amount)) > 0.001 ? 2 : 0,
    }).format(amount);
  } catch (error) {
    return `${currency} ${amount.toFixed(2)}`;
  }
};

const periodOptions: ReportsPeriod[] = ['today', 'last7days', 'last30days', 'custom'];

export default function ReportsSection({
  loading,
  transactions,
  summary,
  period,
  filter,
  onChangePeriod,
  onChangeFilter,
  customDateRange,
  onChangeDateRange,
}: ReportsSectionProps) {
  const [searchTerm, setSearchTerm] = useState('');
  const resolveCategory = React.useCallback(
    (transaction: ReportTransaction): ReportsFilter => {
      if (transaction.category) {
        return transaction.category;
      }
      const normalizedType = transaction.type.toLowerCase();
      if (normalizedType === 'payment') {
        return 'payments';
      }
      if (normalizedType === 'refund') {
        return 'refunds';
      }
      return 'other';
    },
    [],
  );

  const filteredTransactions = useMemo(() => {
    const rawSearch = searchTerm.trim();
    const normalizedSearch = rawSearch.toLowerCase();
    const numericSearch = rawSearch.replace(/[^\d.]/g, '');

    const filtered = transactions.filter((transaction) => {
      const category = resolveCategory(transaction);
      if (filter === 'all') {
        return true;
      }
      if (filter === 'payments') {
        return category === 'payments';
      }
      if (filter === 'refunds') {
        return category === 'refunds';
      }
      if (filter === 'cancellations') {
        return category === 'cancellations';
      }
      if (filter === 'outstandings') {
        return category === 'outstandings';
      }
      if (filter === 'other') {
        return category === 'other';
      }
      return true;
    });

    const searchFiltered = filtered.filter((transaction) => {
      if (!normalizedSearch) {
        return true;
      }

      const idMatch = rawSearch && transaction.id.toString() === rawSearch;
      const referenceMatch = transaction.bookingReference
        ? transaction.bookingReference.toLowerCase().includes(normalizedSearch)
        : false;
      const customerMatch = (transaction.customer ?? '').toLowerCase().includes(normalizedSearch);
      const customerEmailMatch = transaction.customerEmail
        ? transaction.customerEmail.toLowerCase().includes(normalizedSearch)
        : false;
      const customerPhoneDigits = transaction.customerPhone
        ? transaction.customerPhone.replace(/\D/g, '')
        : '';
      const phoneMatch = numericSearch ? customerPhoneDigits.includes(numericSearch.replace(/\D/g, '')) : false;
      const methodMatch = transaction.method.toLowerCase().includes(normalizedSearch);
      const serviceMatch = transaction.service.toLowerCase().includes(normalizedSearch);
      const typeMatch = transaction.type.toLowerCase().includes(normalizedSearch);
      const amountMatch = numericSearch
        ? transaction.amount.toString().includes(numericSearch)
        : transaction.amount.toString().includes(rawSearch);

      return idMatch
        || referenceMatch
        || customerMatch
        || customerEmailMatch
        || phoneMatch
        || methodMatch
        || serviceMatch
        || typeMatch
        || amountMatch;
    });

    if (period !== 'custom' || !customDateRange.startDate || !customDateRange.endDate) {
      return searchFiltered;
    }

    const startDate = new Date(customDateRange.startDate);
    const endDate = new Date(customDateRange.endDate);

    return searchFiltered.filter((transaction) => {
      const transactionDate = new Date(transaction.date);
      return transactionDate >= startDate && transactionDate <= endDate;
    });
  }, [transactions, filter, resolveCategory, period, customDateRange, searchTerm]);

  const filteredSummary = useMemo(() => {
    if (filteredTransactions.length === transactions.length && summary) {
      return summary;
    }

    const payments = filteredTransactions.filter(tx => resolveCategory(tx) === 'payments');
    const refunds = filteredTransactions.filter(tx => resolveCategory(tx) === 'refunds');

    return {
      totalRevenue: payments.reduce((total, tx) => total + tx.amount, 0),
      appointments: payments.length,
      refunds: refunds.length,
    };
  }, [filteredTransactions, transactions.length, summary]);

  const exportToCSV = () => {
    if (filteredTransactions.length === 0) {
      return;
    }

    const csvContent = [
      ['Date', 'Service', 'Method', 'Amount', 'Type'],
      ...filteredTransactions.map(tx => [
        tx.date,
        tx.service,
        tx.method,
        String(tx.amount),
        tx.type,
      ]),
    ]
      .map(row => row.join(','))
      .join('\n');

    const blob = new Blob([csvContent], { type: 'text/csv' });
    const url = window.URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    const filterSuffix = filter !== 'all' ? `-${filter}` : '';
    const filename = period === 'custom'
      ? `transactions-custom${filterSuffix}-${customDateRange.startDate}-to-${customDateRange.endDate}.csv`
      : `transactions-${period}${filterSuffix}-${new Date().toISOString().split('T')[0]}.csv`;
    link.download = filename;
    link.click();
    window.URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-6 rounded-xl border border-border bg-card p-6 shadow-sm">
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <h2 className="text-xl font-semibold text-foreground">Reports</h2>
          <input
            value={searchTerm}
            onChange={event => setSearchTerm(event.target.value)}
            placeholder="Search by payment ID, refund ID, customer, method, or amount…"
            className="w-full min-w-[220px] shrink-0 grow rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40 sm:max-w-xl"
            type="text"
            aria-label="Search financial transactions"
          />
        </div>

        <div className="flex flex-wrap items-center gap-3 sm:justify-end">
          <select
            value={filter}
            onChange={event => onChangeFilter(event.target.value as ReportsFilter)}
            className="rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground"
          >
            <option value="all">All Transactions</option>
            <option value="payments">Payments</option>
            <option value="refunds">Refunds</option>
            <option value="cancellations">Cancellations</option>
            <option value="outstandings">Outstandings</option>
            <option value="other">Other</option>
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

      <div className="flex flex-wrap gap-2">
        {periodOptions.map(option => (
          <button
            key={option}
            type="button"
            onClick={() => onChangePeriod(option)}
            className={`rounded-md px-3 py-1 text-sm ${
              period === option
                ? 'bg-primary text-primary-foreground'
                : 'bg-muted text-muted-foreground hover:bg-muted/80'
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

      {period === 'custom'
        ? (
            <div className="rounded-lg border border-border bg-muted/40 p-4">
              <h4 className="mb-3 text-sm font-medium text-foreground">Select Date Range</h4>
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <div>
                  <label className="mb-1 block text-sm font-medium text-muted-foreground">Start Date</label>
                  <DateInput
                    value={customDateRange.startDate}
                    onChange={event => onChangeDateRange('startDate', event.target.value)}
                    className="w-full rounded-md border border-input bg-background px-3 py-2 text-foreground"
                    max={new Date().toISOString().split('T')[0]}
                  />
                </div>
                <div>
                  <label className="mb-1 block text-sm font-medium text-muted-foreground">End Date</label>
                  <DateInput
                    value={customDateRange.endDate}
                    onChange={event => onChangeDateRange('endDate', event.target.value)}
                    className="w-full rounded-md border border-input bg-background px-3 py-2 text-foreground"
                    max={new Date().toISOString().split('T')[0]}
                    min={customDateRange.startDate}
                  />
                </div>
              </div>
            </div>
          )
        : null}

      {loading
        ? (
            <div className="py-12 text-center text-sm text-muted-foreground">Loading reports data…</div>
          )
        : (
            <>
              <div className="grid grid-cols-1 gap-6 md:grid-cols-3">
                <div className="rounded-lg border border-emerald-200 bg-gradient-to-br from-emerald-50 to-emerald-100 p-6">
                  <h3 className="mb-2 text-sm font-medium text-emerald-700">Total Revenue</h3>
                  <p className="text-3xl font-bold text-emerald-800">
                    {formatCurrency(filteredSummary.totalRevenue)}
                  </p>
                </div>
                <div className="rounded-lg border border-blue-200 bg-gradient-to-br from-blue-50 to-blue-100 p-6">
                  <h3 className="mb-2 text-sm font-medium text-blue-700">Appointments</h3>
                  <p className="text-3xl font-bold text-blue-800">{filteredSummary.appointments}</p>
                </div>
                <div className="rounded-lg border border-orange-200 bg-gradient-to-br from-orange-50 to-orange-100 p-6">
                  <h3 className="mb-2 text-sm font-medium text-orange-700">Refunds</h3>
                  <p className="text-3xl font-bold text-orange-800">{filteredSummary.refunds}</p>
                </div>
              </div>

              <div className="rounded-lg border border-border bg-card p-6 shadow-sm">
                <h3 className="mb-4 text-lg font-semibold text-foreground">Recent Transactions</h3>
                <div className="overflow-x-auto">
                  <table className="min-w-full divide-y divide-border text-sm">
                    <thead className="bg-muted/50 text-xs uppercase tracking-wide text-muted-foreground">
                      <tr>
                        <th className="px-2 py-3 text-left">Date</th>
                        <th className="px-2 py-3 text-left">Service</th>
                        <th className="px-2 py-3 text-left">Method</th>
                        <th className="px-2 py-3 text-right">Amount</th>
                        <th className="px-2 py-3 text-right">Type</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {filteredTransactions.length === 0
                        ? (
                            <tr>
                              <td className="px-2 py-8 text-center text-sm text-muted-foreground" colSpan={5}>
                                No transactions found for the selected filters.
                              </td>
                            </tr>
                          )
                        : (
                            filteredTransactions.map((transaction, index) => (
                              <tr key={transaction.id} className={index % 2 === 0 ? 'bg-muted/20' : undefined}>
                                <td className="px-2 py-3">{transaction.date}</td>
                                <td className="px-2 py-3 font-medium text-foreground">
                                  {transaction.service}
                                  {transaction.customer
                                    ? (
                                        <span className="block text-xs text-muted-foreground">{transaction.customer}</span>
                                      )
                                    : null}
                                </td>
                                <td className="px-2 py-3 text-muted-foreground">{transaction.method.toUpperCase()}</td>
                                <td
                                  className={`px-2 py-3 text-right font-semibold ${
                                    transaction.type === 'Payment' ? 'text-emerald-600' : 'text-orange-600'
                                  }`}
                                >
                                  {transaction.type === 'Payment' ? '+' : '-'}
                                  {formatCurrency(transaction.amount)}
                                </td>
                                <td className="px-2 py-3 text-right">
                                  <span
                                    className={`rounded-full px-2 py-1 text-xs ${
                                      transaction.type === 'Payment'
                                        ? 'bg-emerald-100 text-emerald-700'
                                        : 'bg-orange-100 text-orange-700'
                                    }`}
                                  >
                                    {transaction.type}
                                  </span>
                                </td>
                              </tr>
                            ))
                          )}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}
    </div>
  );
}
