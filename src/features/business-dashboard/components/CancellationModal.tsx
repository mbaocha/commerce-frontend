/**
 * Cancellation Modal
 * 
 * Universal cancellation UI that works for all business types.
 * Calls cancellation service, not embedded business rules.
 */

'use client';

import React, { useState, useEffect } from 'react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import type { UniversalBooking } from '@/types/booking';

export interface CancellationModalProps {
  isOpen: boolean;
  booking: UniversalBooking | null;
  serviceName?: string; // Service/room name to display
  customerName?: string; // Customer name to display
  onClose: () => void;
  onSuccess: (cancellationId?: number) => void; // Pass cancellation ID if available
}

type CancellationType = 'cancelled' | 'no_show' | 'rescheduled';

export function CancellationModal({
  isOpen,
  booking,
  serviceName,
  customerName,
  onClose,
  onSuccess,
}: CancellationModalProps) {
  const [cancellationType, setCancellationType] = useState<CancellationType>('cancelled');
  const [reason, setReason] = useState('');
  const [notes, setNotes] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [quote, setQuote] = useState<{
    canCancel: boolean;
    reason?: string;
    policyResult?: {
      refundType: 'free' | 'partial' | 'none';
      refundPercentage: number;
      message?: string;
    };
  } | null>(null);

  // Reset form when modal closes
  useEffect(() => {
    if (!isOpen) {
      setReason('');
      setNotes('');
      setCancellationType('cancelled');
      setError(null);
      setQuote(null);
    }
  }, [isOpen]);

  // Fetch cancellation quote when modal opens
  useEffect(() => {
    if (isOpen && booking) {
      fetchCancellationQuote();
    }
  }, [isOpen, booking?.id]); // Only depend on booking.id to avoid unnecessary refetches

  const fetchCancellationQuote = async () => {
    if (!booking) return;

    try {
      // Ensure we're using bookingId (number), not bookingCode (string)
      let bookingId: number;
      if (typeof booking.id === 'number') {
        bookingId = booking.id;
      } else if (typeof booking.bookingId === 'number') {
        bookingId = booking.bookingId;
      } else if (typeof booking.id === 'string') {
        // Try to parse if it's a string number
        const parsed = parseInt(booking.id, 10);
        if (isNaN(parsed)) {
          console.warn('Invalid booking ID for quote:', booking);
          return;
        }
        bookingId = parsed;
      } else {
        console.warn('Invalid booking ID for quote:', booking);
        return;
      }
      
      if (!bookingId || bookingId <= 0) {
        console.warn('Invalid booking ID for quote:', booking);
        return;
      }

      // Use the explicit numeric-ID dashboard route (not booking-code Core routes)
      const response = await fetch(`/api/internal/bookings/id/${bookingId}/cancel/quote`, {
        credentials: 'include', // Include cookies for authentication
      });
      
      if (!response.ok) {
        // Don't show error for quote failure - modal can still work without it
        console.warn('Failed to fetch cancellation quote:', response.status, response.statusText);
        return;
      }
      
      const data = await response.json();
      
      if (data.data) {
        setQuote(data.data);
        setError(null); // Clear any previous errors
      }
    } catch (err) {
      // Don't show error for quote failure - modal can still work without it
      console.warn('Failed to fetch cancellation quote:', err);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!booking || !reason) return;

    // Map reason dropdown value to cancellation type
    let mappedCancellationType: CancellationType = 'cancelled';
    if (reason === 'no_show') {
      mappedCancellationType = 'no_show';
    } else if (reason === 'rescheduled') {
      mappedCancellationType = 'rescheduled';
    }

    setIsLoading(true);
    setError(null);

    try {
      // Ensure we're using bookingId (number), not bookingCode (string)
      let bookingId: number;
      if (typeof booking.id === 'number') {
        bookingId = booking.id;
      } else if (typeof booking.bookingId === 'number') {
        bookingId = booking.bookingId;
      } else if (typeof booking.id === 'string') {
        // Try to parse if it's a string number
        const parsed = parseInt(booking.id, 10);
        if (isNaN(parsed)) {
          setError('Invalid booking ID format');
          setIsLoading(false);
          return;
        }
        bookingId = parsed;
      } else {
        setError('Invalid booking ID');
        setIsLoading(false);
        return;
      }
      
      if (!bookingId || bookingId <= 0) {
        setError('Invalid booking ID');
        setIsLoading(false);
        return;
      }

      console.log('[CancellationModal] Cancelling booking', {
        bookingId,
        bookingIdType: typeof bookingId,
        booking: { id: booking.id, bookingId: booking.bookingId },
      });

      const response = await fetch(`/api/internal/bookings/id/${bookingId}/cancel`, {
        method: 'POST',
        credentials: 'include', // Include cookies for authentication
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          cancellation_type: mappedCancellationType,
          reason: reason,
          notes: notes || null,
        }),
      });

      const data = await response.json();

      console.log('[CancellationModal] Cancel response', {
        ok: response.ok,
        status: response.status,
        statusText: response.statusText,
        data,
      });

      if (response.ok && data.success !== false) {
        // Extract cancellation ID from response if available
        const cancellationId = data.data?.cancellation?.id || data.data?.cancellation_id || undefined;
        onSuccess(cancellationId);
        onClose();
      } else {
        // Show specific error message from API
        const errorMessage = data.error || data.message || 'Failed to cancel booking';
        setError(errorMessage);
        console.error('Cancellation failed:', {
          status: response.status,
          statusText: response.statusText,
          error: data.error,
          message: data.message,
          data,
        });
      }
    } catch (err) {
      console.error('Failed to cancel booking:', err);
      const errorMessage = err instanceof Error ? err.message : 'Failed to cancel booking. Please try again.';
      setError(errorMessage);
    } finally {
      setIsLoading(false);
    }
  };

  if (!booking) return null;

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
    <Dialog open={isOpen} onOpenChange={onClose}>
      <DialogContent className="sm:max-w-[500px]">
        <DialogHeader>
          <DialogTitle>Cancel Booking</DialogTitle>
          <DialogDescription>
            Cancel booking for {booking.bookingCode || `#${booking.id}`}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {/* Booking Summary */}
          <div className="rounded-lg border p-4 bg-muted/50">
            <h3 className="font-semibold mb-2">Booking Details</h3>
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
                <span className="font-medium">Service:</span> {serviceName || booking.metadata?.serviceName || `Service #${booking.serviceId}`}
              </div>
              <div>
                <span className="font-medium">Date:</span> {formatDate(booking.scheduledStart)}
              </div>
              <div>
                <span className="font-medium">Time:</span> {formatTime(booking.scheduledStart)}
              </div>
              <div>
                <span className="font-medium">Total:</span> {booking.currency} {booking.totalAmount.toFixed(2)}
              </div>
              <div>
                <span className="font-medium">Paid:</span> {booking.currency} {booking.paidAmount.toFixed(2)}
              </div>
            </div>
          </div>

          {/* Policy Hint Text */}
          {quote && quote.policyResult && (
            <div className={`rounded-lg border p-3 text-sm ${
              quote.policyResult.refundType === 'free' 
                ? 'bg-green-50 border-green-200 dark:bg-green-950 dark:border-green-800 text-green-800 dark:text-green-200'
                : quote.policyResult.refundType === 'partial'
                ? 'bg-yellow-50 border-yellow-200 dark:bg-yellow-950 dark:border-yellow-800 text-yellow-800 dark:text-yellow-200'
                : 'bg-gray-50 border-gray-200 dark:bg-gray-950 dark:border-gray-800 text-gray-700 dark:text-gray-300'
            }`}>
              {quote.policyResult.message || (
                <>
                  {quote.policyResult.refundType === 'free' && 'Full refund available per cancellation policy.'}
                  {quote.policyResult.refundType === 'partial' && `Partial refund (${quote.policyResult.refundPercentage}%) available per cancellation policy.`}
                  {quote.policyResult.refundType === 'none' && 'No refund available per cancellation policy.'}
                </>
              )}
            </div>
          )}

          {/* Reason for Cancellation - Required Dropdown */}
          <div className="space-y-2">
            <label htmlFor="reason" className="text-sm font-medium">
              Reason for Cancellation <span className="text-destructive">*</span>
            </label>
            <select
              id="reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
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
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Additional notes about this cancellation"
              rows={3}
            />
          </div>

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
              disabled={isLoading || (quote !== null && quote.canCancel === false) || !reason}
            >
              {isLoading ? 'Cancelling...' : 'Cancel Booking'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

