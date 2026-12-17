'use client';

import type { FormEvent } from 'react';
import React from 'react';

import type { BookingRow } from '../business-dashboard.types';
import { formatPersistedPaymentAmount } from '../formatPersistedPaymentAmount';

type BookingSearchValue = { q: string; type: 'all' | 'service' | 'room' };

type BookingSearchBarProps = {
  value: BookingSearchValue;
  onChange: <Field extends keyof BookingSearchValue>(field: Field, value: BookingSearchValue[Field]) => void;
  onSubmit: () => void;
  loading: boolean;
  results: BookingRow[];
  onOpenDetails: (booking: BookingRow) => void;
  onResendPaymentLink: (bookingCode: string) => void;
  onCollectBalance: (booking: BookingRow) => void;
  onGoToCancellation: (bookingCode: string) => void;
  detail: { open: boolean; booking?: BookingRow };
  onCloseDetail: () => void;
};

export function BookingSearchBar(props: BookingSearchBarProps) {
  const {
    value,
    onChange,
    onSubmit,
    loading,
    results,
    onOpenDetails,
    onResendPaymentLink,
    onCollectBalance,
    onGoToCancellation,
    detail,
    onCloseDetail,
  } = props;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onSubmit();
  };

  return (
    <div className="rounded-xl border border-border bg-card p-5 shadow-sm">
      <form onSubmit={handleSubmit} className="flex flex-col gap-4 md:flex-row md:items-end">
        <div className="flex-1">
          <label className="text-sm font-medium text-foreground">
            Booking / Customer search
            <input
              value={value.q}
              onChange={event => onChange('q', event.target.value)}
              placeholder="Search by booking code, email, phone, or name"
              className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground shadow-sm focus:border-primary focus:outline-none"
            />
          </label>
        </div>
        <div className="w-full md:w-48">
          <label className="text-sm font-medium text-foreground">
            Type
            <select
              value={value.type}
              onChange={event => onChange('type', event.target.value as BookingSearchValue['type'])}
              className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground shadow-sm focus:border-primary focus:outline-none"
            >
              <option value="all">All</option>
              <option value="service">Service</option>
              <option value="room">Room</option>
            </select>
          </label>
        </div>
        <div className="md:self-end">
          <button
            type="submit"
            className="mt-1 h-[42px] w-full rounded-md bg-primary px-4 text-sm font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-60 md:mt-0 md:w-auto"
            disabled={loading}
          >
            {loading ? 'Searching…' : 'Search'}
          </button>
        </div>
      </form>

      <div className="mt-4">
        {loading && results.length === 0
          ? (
              <div className="rounded-md border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
                Searching bookings…
              </div>
            )
          : results.length === 0
            ? (
                <div className="rounded-md border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
                  Search by booking code or guest details to fetch a record.
                </div>
              )
            : (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[920px] text-sm">
                    <thead>
                      <tr className="border-b border-border bg-muted/40 text-xs uppercase tracking-wide text-muted-foreground">
                        <th className="px-4 py-3 text-left font-medium">Booking</th>
                        <th className="px-4 py-3 text-left font-medium">Customer</th>
                        <th className="px-4 py-3 text-left font-medium">Status</th>
                        <th className="px-4 py-3 text-left font-medium">Window</th>
                        <th className="px-4 py-3 text-left font-medium">Stored paid</th>
                        <th className="px-4 py-3 text-left font-medium">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {results.map(result => (
                        <tr key={`${result.booking_type}-${result.booking_code}`} className="hover:bg-muted/40">
                          <td className="px-4 py-3">
                            <div className="font-semibold text-foreground">{result.booking_code}</div>
                            <div className="text-xs uppercase text-muted-foreground">{result.booking_type}</div>
                          </td>
                          <td className="px-4 py-3 text-sm text-muted-foreground">{result.customer}</td>
                          <td className="px-4 py-3 text-sm text-muted-foreground">{result.status}</td>
                          <td className="px-4 py-3 text-sm text-muted-foreground">
                            {result.booking_type === 'room'
                              ? `${formatDate(result.check_in)} → ${formatDate(result.check_out)}`
                              : `${formatDate(result.start)} → ${formatDate(result.end)}`}
                          </td>
                          <td className="px-4 py-3 font-medium text-foreground">
                            {formatPersistedPaymentAmount(result.paid, result.currency)}
                          </td>
                          <td className="px-4 py-3">
                            <div className="flex flex-wrap gap-2">
                              <button
                                type="button"
                                onClick={() => onOpenDetails(result)}
                                className="rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted"
                              >
                                Open details
                              </button>
                              <button
                                type="button"
                                onClick={() => onResendPaymentLink(result.booking_code)}
                                className="rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted"
                              >
                                Resend payment link
                              </button>
                              <button
                                type="button"
                                onClick={() => onCollectBalance(result)}
                                className="rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted"
                              >
                                Collect balance
                              </button>
                              <button
                                type="button"
                                onClick={() => onGoToCancellation(result.booking_code)}
                                className="rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted"
                              >
                                Go to cancellation
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
      </div>

      {detail.open && detail.booking && (
        <div
          className="fixed inset-0 z-40 flex justify-end bg-black/50"
        >
          <button type="button" className="absolute inset-0" aria-label="Close booking details" onClick={onCloseDetail} />
          <div
            className="relative flex size-full max-w-lg flex-col bg-background shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-border px-6 py-4">
              <div>
                <h3 className="text-lg font-semibold text-foreground">
                  Booking
                  {' '}
                  {detail.booking.booking_code}
                  {' '}
                  —
                  {' '}
                  {detail.booking.booking_type}
                </h3>
                <p className="text-sm text-muted-foreground">{detail.booking.customer}</p>
              </div>
              <button
                type="button"
                onClick={onCloseDetail}
                className="rounded-md border border-border px-2 py-1 text-sm text-foreground hover:bg-muted"
              >
                Close
              </button>
            </div>
            <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5 text-sm">
              <section>
                <h4 className="text-sm font-semibold text-foreground">Status</h4>
                <p className="mt-1 text-muted-foreground">{detail.booking.status}</p>
              </section>
              <section>
                <h4 className="text-sm font-semibold text-foreground">Window</h4>
                <p className="mt-1 text-muted-foreground">
                  {detail.booking.booking_type === 'room'
                    ? `${formatDate(detail.booking.check_in)} → ${formatDate(detail.booking.check_out)}`
                    : `${formatDate(detail.booking.start)} → ${formatDate(detail.booking.end)}`}
                </p>
              </section>
              <section>
                <h4 className="text-sm font-semibold text-foreground">Stored paid</h4>
                <p className="mt-1 text-muted-foreground">
                  {formatPersistedPaymentAmount(detail.booking.paid, detail.booking.currency)}
                </p>
              </section>
              <section>
                <h4 className="text-sm font-semibold text-foreground">Item</h4>
                <p className="mt-1 text-muted-foreground">{detail.booking.item_name}</p>
              </section>
            </div>
            <div className="border-t border-border px-6 py-4">
              <button
                type="button"
                onClick={onCloseDetail}
                className="w-full rounded-md border border-border px-3 py-2 text-sm text-foreground hover:bg-muted"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function formatDate(value?: string) {
  if (!value) {
    return '—';
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return '—';
  }
  return date.toLocaleString();
}
