'use client';

import { Check } from 'lucide-react';
import React, { useEffect, useState } from 'react';

import { getBookingRefundTotals } from '@/app/actions/dashboard';

type PaymentSummaryDisplayProps = {
  bookingId: number;
  paidAmount: number;
  totalAmount: number;
  balanceDue: number;
  status: string;
  formatCurrency: (amount: number) => string;
  /** Optional refund totals from batch fetch (prevents individual API calls) */
  initialRefundTotals?: {
    totalRefunded: number;
    currency: string;
  } | null;
};

/**
 * Payment Summary Display Component
 * Shows payment information with refund totals inline
 *
 * Rules:
 * - No refund yet: "Payment • Paid $X / $Y • Balance $Z"
 * - Partially refunded: "Payment • Paid $X • Refunded $Y • Balance $Z"
 * - Fully refunded: "Payment • Fully Refunded ($X)"
 */
export function PaymentSummaryDisplay({
  bookingId,
  paidAmount,
  totalAmount,
  balanceDue,
  status,
  formatCurrency,
  initialRefundTotals,
}: PaymentSummaryDisplayProps) {
  const [refundTotals, setRefundTotals] = useState<{ totalRefunded: number; currency: string } | null>(
    initialRefundTotals || null,
  );
  const [isLoading, setIsLoading] = useState(false);

  useEffect(() => {
    // If initialRefundTotals is provided, use it and skip fetching
    if (initialRefundTotals !== undefined) {
      setRefundTotals(initialRefundTotals);
      return;
    }

    // Only fetch refund totals if booking has payments and is cancelled/no-show
    // AND initialRefundTotals was not provided (fallback for backwards compatibility)
    if (paidAmount > 0 && (status === 'cancelled' || status === 'no-show')) {
      setIsLoading(true);
      getBookingRefundTotals(bookingId)
        .then((result) => {
          if (result.success && result.data) {
            setRefundTotals({
              totalRefunded: result.data.totalRefunded,
              currency: result.data.currency,
            });
          }
        })
        .catch((error) => {
          console.error('[PaymentSummaryDisplay] Error fetching refund totals:', error);
        })
        .finally(() => {
          setIsLoading(false);
        });
    } else {
      setRefundTotals(null);
    }
  }, [bookingId, paidAmount, status, initialRefundTotals]);

  // Calculate net paid amount
  const totalRefunded = refundTotals?.totalRefunded || 0;

  // Determine display format based on refund state
  // Only show loading if we're actually fetching (not if initialRefundTotals was provided)
  if (isLoading && initialRefundTotals === undefined) {
    return (
      <p className="mt-3 text-xs text-gray-600 dark:text-gray-300">
        Payment • Loading...
      </p>
    );
  }

  // Fully refunded - add checkmark icon and green color
  if (paidAmount > 0 && totalRefunded >= paidAmount) {
    return (
      <p className="mt-3 text-xs text-emerald-600 dark:text-emerald-400">
        Payment •
        {' '}
        <span className="inline-flex items-center gap-1">
          <Check className="size-3" />
          Fully Refunded
        </span>
        {' '}
        (
        {formatCurrency(paidAmount)}
        )
      </p>
    );
  }

  // Partially refunded
  if (totalRefunded > 0 && totalRefunded < paidAmount) {
    return (
      <p className="mt-3 text-xs text-gray-600 dark:text-gray-300">
        Payment • Paid
        {' '}
        {formatCurrency(paidAmount)}
        {' '}
        • Refunded
        {' '}
        {formatCurrency(totalRefunded)}
        {' '}
        • Balance
        {' '}
        {formatCurrency(balanceDue + totalRefunded)}
      </p>
    );
  }

  // No refund yet
  return (
    <p className="mt-3 text-xs text-gray-600 dark:text-gray-300">
      Payment • Paid
      {' '}
      {formatCurrency(paidAmount)}
      {' '}
      /
      {' '}
      {formatCurrency(totalAmount)}
      {balanceDue > 0 ? ` • Balance ${formatCurrency(balanceDue)}` : ''}
    </p>
  );
}
