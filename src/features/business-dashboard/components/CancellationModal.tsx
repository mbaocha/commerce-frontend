/**
 * Cancellation Modal
 *
 * Universal cancellation UI that works for all business types.
 * Calls cancellation service, not embedded business rules.
 */

'use client';

import React, { useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/textarea';
import type { UniversalBooking } from '@/types/booking';

import { formatPersistedPaymentAmount } from '../formatPersistedPaymentAmount';

export type CancellationModalProps = {
  isOpen: boolean;
  booking: (Omit<UniversalBooking, 'updatedAt'> & { updatedAt: Date | null }) | null;
  serviceName?: string; // Service/room name to display
  customerName?: string;
  displayCurrency?: string | null; // Customer name to display
  onClose: () => void;
  onRefreshBooking?: () => Promise<void>;
  onSuccess: (cancellationId?: number) => void; // Pass cancellation ID if available
};

type CancellationType = 'cancelled' | 'no_show' | 'rescheduled';

export function CancellationModal({
  isOpen,
  booking,
  serviceName,
  customerName,
  displayCurrency,
  onClose,
  onRefreshBooking,
  onSuccess,
}: CancellationModalProps) {
  const [reason, setReason] = useState('');
  const [notes, setNotes] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [quoteAttempt, setQuoteAttempt] = useState(0);
  const [quote, setQuote] = useState<{
    bookingId: number;
    displayedRevision: string | undefined;
    provider_revision?: string;
    quote_id?: string;
    expires_at?: string;
    financial_evidence?: { automatic_refund_available: boolean; refundable_amount: number; currency: string | null };
    can_cancel: boolean;
    reason?: string;
    refund_policy?: {
      refundType: 'free' | 'partial' | 'none';
      refundPercentage: number;
      message?: string;
    } | null;
  } | null>(null);
  const retryKeys = useRef(new Map<string, string>());
  const refreshBooking = useRef(onRefreshBooking);
  refreshBooking.current = onRefreshBooking;

  const bookingId = booking?.id;
  const isService = booking?.bookingType === 'service';
  const displayedRevision = isService ? booking?.updatedAt?.toISOString() : undefined;
  const reviewedQuote = quote?.bookingId === bookingId && quote?.displayedRevision === displayedRevision
    ? quote
    : null;
  const canSubmit = isService
    ? Boolean(displayedRevision && reviewedQuote?.provider_revision === displayedRevision && reviewedQuote.can_cancel)
    : reviewedQuote?.can_cancel !== false;

  useEffect(() => {
    if (!isOpen) {
      setReason('');
      setNotes('');
      setError(null);
      setQuote(null);
      retryKeys.current.clear();
    }
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || !bookingId) {
      return;
    }
    const controller = new AbortController();
    setQuote(null);

    const loadQuote = async () => {
      try {
        const response = await fetch(`/api/internal/bookings/id/${bookingId}/cancel/quote`, {
          credentials: 'include',
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error('Could not load the cancellation quote.');
        }
        const { data } = await response.json();
        if (controller.signal.aborted) {
          return;
        }
        if (isService && data.provider_revision !== displayedRevision) {
          setError('Booking has changed. Review the refreshed booking and quote before cancelling.');
          await refreshBooking.current?.();
          return;
        }
        setQuote({ ...data, bookingId, displayedRevision });
      } catch {
        if (isService && !controller.signal.aborted) {
          setError('Could not refresh the booking or cancellation quote.');
        }
      }
    };
    void loadQuote();
    return () => controller.abort();
  }, [isOpen, bookingId, displayedRevision, isService, quoteAttempt]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!bookingId || !reason || !canSubmit || isLoading) {
      return;
    }

    const cancellationType: CancellationType = reason === 'no_show' || reason === 'rescheduled'
      ? reason
      : 'cancelled';
    const body = JSON.stringify({
      cancellation_type: cancellationType,
      reason,
      notes: notes || null,
      expected_revision: displayedRevision,
      ...(cancellationType === 'cancelled' && reviewedQuote?.quote_id
        ? {
            approved_terms: reviewedQuote.quote_id,
            quote_expires_at: reviewedQuote.expires_at,
          }
        : {}),
    });

    setIsLoading(true);
    setError(null);

    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (isService) {
        const request = JSON.stringify([bookingId, body]);
        let key = retryKeys.current.get(request);
        if (!key) {
          key = crypto.randomUUID();
          retryKeys.current.set(request, key);
        }
        headers['Idempotency-Key'] = key;
      }

      const response = await fetch(`/api/internal/bookings/id/${bookingId}/cancel`, {
        method: 'POST',
        credentials: 'include',
        headers,
        body,
      });
      const data = await response.json();

      if (response.ok && data.success !== false) {
        onSuccess(data.data?.cancellation?.id || data.data?.cancellation_id || undefined);
        onClose();
      } else if (isService && response.status === 409 && ['stale_revision', 'changed_terms'].includes(data.data?.code)) {
        setQuote(null);
        setError('Booking has changed. Review the refreshed booking and quote before cancelling.');
        await refreshBooking.current?.();
        setQuoteAttempt(attempt => attempt + 1);
      } else {
        setError(data.error || data.message || 'Failed to cancel booking');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to cancel booking. Please try again.');
    } finally {
      setIsLoading(false);
    }
  };

  if (!booking) {
    return null;
  }

  const formatDate = (date: Date) => {
    return new Date(date).toLocaleDateString('en-US', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });
  };

  const formatTime = (date: Date) => {
    return new Date(date).toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit',
    });
  };

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(open) => {
        if (!open && !isLoading) {
          onClose();
        }
      }}
    >
      <DialogContent className="sm:max-w-[500px]">
        <DialogHeader>
          <DialogTitle>Cancel Booking</DialogTitle>
          <DialogDescription>
            Cancel booking for
            {' '}
            {booking.bookingCode || `#${booking.id}`}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {/* Booking Summary */}
          <div className="rounded-lg border bg-muted/50 p-4">
            <h3 className="mb-2 font-semibold">Booking Details</h3>
            <div className="space-y-1 text-sm">
              {customerName && (
                <div>
                  <span className="font-medium">
                    {booking.bookingType === 'service' ? 'Service for' : 'Customer'}
                    :
                  </span>
                  {' '}
                  {customerName}
                </div>
              )}
              <div>
                <span className="font-medium">Service:</span>
                {' '}
                {serviceName || (typeof booking.metadata?.serviceName === 'string' ? booking.metadata.serviceName : null) || `Service #${booking.serviceId}`}
              </div>
              <div>
                <span className="font-medium">Date:</span>
                {' '}
                {formatDate(booking.scheduledStart)}
              </div>
              <div>
                <span className="font-medium">Time:</span>
                {' '}
                {formatTime(booking.scheduledStart)}
              </div>
              <div>
                <span className="font-medium">Total:</span>
                {' '}
                {isService
                  ? formatPersistedPaymentAmount(booking.totalAmount, displayCurrency ?? null)
                  : `${booking.currency} ${booking.totalAmount.toFixed(2)}`}
              </div>
              <div>
                <span className="font-medium">Paid:</span>
                {' '}
                {isService
                  ? formatPersistedPaymentAmount(booking.paidAmount, displayCurrency ?? null)
                  : `${booking.currency} ${booking.paidAmount.toFixed(2)}`}
              </div>
            </div>
          </div>

          {/* Policy Hint Text */}
          {reviewedQuote?.refund_policy && (
            <div className={`rounded-lg border p-3 text-sm ${
              reviewedQuote.refund_policy.refundType === 'free'
                ? 'border-green-200 bg-green-50 text-green-800 dark:border-green-800 dark:bg-green-950 dark:text-green-200'
                : reviewedQuote.refund_policy.refundType === 'partial'
                  ? 'border-yellow-200 bg-yellow-50 text-yellow-800 dark:border-yellow-800 dark:bg-yellow-950 dark:text-yellow-200'
                  : 'border-gray-200 bg-gray-50 text-gray-700 dark:border-gray-800 dark:bg-gray-950 dark:text-gray-300'
            }`}
            >
              {reviewedQuote.refund_policy.message || (
                <>
                  {reviewedQuote.refund_policy.refundType === 'free' && 'Full refund available per cancellation policy.'}
                  {reviewedQuote.refund_policy.refundType === 'partial' && `Partial refund (${reviewedQuote.refund_policy.refundPercentage}%) available per cancellation policy.`}
                  {reviewedQuote.refund_policy.refundType === 'none' && 'No refund available per cancellation policy.'}
                </>
              )}
            </div>
          )}

          {reviewedQuote?.financial_evidence?.automatic_refund_available && reason !== 'no_show' && reason !== 'rescheduled' && (
            <p className="text-sm">
              Confirming cancellation starts the policy refund of
              {' '}
              {reviewedQuote.financial_evidence.currency}
              {' '}
              {reviewedQuote.financial_evidence.refundable_amount.toFixed(2)}
              .
            </p>
          )}

          {/* Reason for Cancellation - Required Dropdown */}
          <div className="space-y-2">
            <label htmlFor="reason" className="text-sm font-medium">
              Reason for Cancellation
              {' '}
              <span className="text-destructive">*</span>
            </label>
            <select
              id="reason"
              value={reason}
              onChange={e => setReason(e.target.value)}
              required
              className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
            >
              <option value="">Select a reason</option>
              <option value="customer_requested">Customer Requested</option>
              <option value="no_show">No Show</option>
              <option value="rescheduled">Rescheduled</option>
              <option value="business_cancelled">Business Cancelled</option>
              <option value="weather">Weather</option>
              <option value="emergency">Emergency</option>
              <option value="other">Other</option>
            </select>
          </div>

          {/* Notes */}
          <div className="space-y-2">
            <label htmlFor="notes" className="text-sm font-medium">
              Notes (Optional)
            </label>
            <Textarea
              id="notes"
              value={notes}
              onChange={e => setNotes(e.target.value)}
              placeholder="Additional notes about this cancellation"
              rows={3}
            />
          </div>

          {reviewedQuote?.can_cancel === false && reviewedQuote.reason && (
            <p className="text-sm">{reviewedQuote.reason}</p>
          )}

          {/* Error Message */}
          {error && (
            <div className="rounded-lg border border-destructive bg-destructive/10 p-3 text-sm text-destructive">
              {error}
            </div>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={isLoading}>
              Close
            </Button>
            <Button
              type="submit"
              variant="destructive"
              disabled={isLoading || !canSubmit || !reason}
            >
              {isLoading ? 'Cancelling...' : 'Cancel Booking'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
