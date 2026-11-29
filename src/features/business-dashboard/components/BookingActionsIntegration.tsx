/**
 * Booking Actions Integration
 *
 * Example integration showing how to use CancellationModal and RefundModal
 * with toast notifications and state management.
 *
 * This file demonstrates the integration pattern - actual integration
 * should be done in BusinessDashboard2.tsx
 */

'use client';

import React, { useCallback, useState } from 'react';

import { getBookingPayments } from '@/app/actions/dashboard';
import type { UniversalBooking } from '@/types/booking';

import { CancellationModal } from './CancellationModal';
import type { SchedulerBooking } from './EditBookingDrawer';
import { RefundModal } from './RefundModal';

// Toast notification helper (using existing toast system)
function showToast(message: string, tone: 'success' | 'error' = 'success') {
  // This would integrate with your existing toast system
  // For example, if using sonner:
  // import { toast } from 'sonner';
  // toast[tone](message);

  // Or if using custom toast state:
  // setToast({ message, tone });

  console.log(`[Toast ${tone}]:`, message);
}

/**
 * Convert SchedulerBooking to UniversalBooking for modals
 */
function convertToUniversalBooking(booking: SchedulerBooking): UniversalBooking {
  return {
    id: booking.bookingId,
    bookingId: booking.bookingId,
    organizationId: 0, // Will be fetched from context
    customerId: 0, // Not needed for cancellation/refund
    serviceId: 0, // Not needed for cancellation/refund
    bookingType: booking.bookingType,
    status: booking.status === 'upcoming' ? 'confirmed' : booking.status === 'checked_in' ? 'checked_in' : booking.status === 'completed' ? 'completed' : booking.status === 'cancelled' ? 'cancelled' : 'pending',
    scheduledStart: booking.start,
    scheduledEnd: booking.endsAt || booking.start,
    totalAmount: booking.totalAmount,
    paidAmount: booking.paidAmount,
    balanceDue: booking.balanceDue,
    currency: 'USD', // TODO: Get from booking or organization
    metadata: {},
    bookingCode: booking.bookingReference || booking.bookingCode || undefined,
    createdAt: booking.createdAt || new Date(),
    updatedAt: new Date(),
  };
}

/**
 * Hook for managing cancellation and refund modals
 *
 * @param organizationId - Organization ID resolved at request boundary
 * @param onRefresh - Optional callback to refresh data after actions
 */
export function useBookingActions(organizationId: number, onRefresh?: () => void | Promise<void>) {
  const [cancellationModalOpen, setCancellationModalOpen] = useState(false);
  const [refundModalOpen, setRefundModalOpen] = useState(false);
  const [selectedBooking, setSelectedBooking] = useState<SchedulerBooking | null>(null);
  const [selectedCancellationId, setSelectedCancellationId] = useState<number | null>(null);
  const [refundPayments, setRefundPayments] = useState<Array<{
    id: number;
    amount: number;
    currency: string;
    paymentMethod: string;
    stripePaymentIntentId?: string | null;
  }>>([]);

  const handleCancelBooking = useCallback((booking: SchedulerBooking) => {
    setSelectedBooking(booking);
    setCancellationModalOpen(true);
  }, []);

  const handleIssueRefund = useCallback(async (booking: SchedulerBooking) => {
    setSelectedBooking(booking);

    // Fetch payments for refund modal
    try {
      const paymentsResult = await getBookingPayments(booking.bookingId);
      if (paymentsResult.success && paymentsResult.data) {
        const payments = paymentsResult.data.map(p => ({
          id: p.id,
          amount: p.amount,
          currency: 'USD', // TODO: Get from payment
          paymentMethod: p.paymentMethod,
          stripePaymentIntentId: p.stripePaymentIntentId || null,
        }));
        setRefundPayments(payments);

        // TODO: Fetch cancellation ID if booking is cancelled
        // For now, assume we need to create cancellation first
        setSelectedCancellationId(null);
        setRefundModalOpen(true);
      } else {
        showToast('Failed to load payment information', 'error');
      }
    } catch (error) {
      console.error('Failed to fetch payments:', error);
      showToast('Failed to load payment information', 'error');
    }
  }, []);

  const handleCancellationSuccess = useCallback(async () => {
    showToast('Booking cancelled successfully', 'success');
    setCancellationModalOpen(false);
    setSelectedBooking(null);

    if (onRefresh) {
      await onRefresh();
    }
  }, [onRefresh]);

  const handleRefundSuccess = useCallback(async () => {
    showToast('Refund processed successfully', 'success');
    setRefundModalOpen(false);
    setSelectedBooking(null);
    setSelectedCancellationId(null);
    setRefundPayments([]);

    if (onRefresh) {
      await onRefresh();
    }
  }, [onRefresh]);

  const CancellationModalComponent = selectedBooking
    ? (
        <CancellationModal
          isOpen={cancellationModalOpen}
          booking={convertToUniversalBooking(selectedBooking)}
          onClose={() => {
            setCancellationModalOpen(false);
            setSelectedBooking(null);
          }}
          onSuccess={handleCancellationSuccess}
        />
      )
    : null;

  const RefundModalComponent = selectedBooking ? (
    <RefundModal
      isOpen={refundModalOpen}
      cancellationId={selectedCancellationId}
      bookingId={selectedBooking.bookingId}
      bookingType={selectedBooking.bookingType}
      organizationId={organizationId}
      bookingCode={selectedBooking.bookingReference || selectedBooking.bookingCode || undefined}
      payments={refundPayments}
      onClose={() => {
        setRefundModalOpen(false);
        setSelectedBooking(null);
        setSelectedCancellationId(null);
        setRefundPayments([]);
      }}
      onSuccess={handleRefundSuccess}
    />
  ) : null;

  return {
    handleCancelBooking,
    handleIssueRefund,
    CancellationModalComponent,
    RefundModalComponent,
  };
}
