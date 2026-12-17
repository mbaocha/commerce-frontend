'use client';

import React, { useEffect, useState } from 'react';

import { getBookingRefundTotals } from '@/app/actions/dashboard';

type RefundPaymentButtonProps = {
  bookingId: number;
  paidAmount: number;
  onIssueRefund: () => void;
  /** Optional refund totals from batch fetch (prevents individual API calls) */
  refundTotals?: {
    totalRefunded: number;
    currency: string;
  } | null;
};

/**
 * Refund Payment Button Component
 * Only shows button if netPaid > 0 (i.e., refund is still possible)
 *
 * Performance: Uses batch-fetched refundTotals if provided to avoid individual API calls
 */
export function RefundPaymentButton({
  bookingId,
  paidAmount,
  onIssueRefund,
  refundTotals: initialRefundTotals,
}: RefundPaymentButtonProps) {
  const [refundTotals, setRefundTotals] = useState<{ totalRefunded: number } | null>(
    initialRefundTotals ? { totalRefunded: initialRefundTotals.totalRefunded } : null,
  );
  const [isLoading, setIsLoading] = useState(false);

  useEffect(() => {
    // If initialRefundTotals is provided, use it and skip fetching
    if (initialRefundTotals !== undefined) {
      setRefundTotals(initialRefundTotals ? { totalRefunded: initialRefundTotals.totalRefunded } : null);
      return;
    }

    // Fallback: fetch individually if not provided (backwards compatibility)
    if (paidAmount > 0) {
      setIsLoading(true);
      getBookingRefundTotals(bookingId)
        .then((result) => {
          if (result.success && result.data) {
            setRefundTotals({
              totalRefunded: result.data.totalRefunded,
            });
          }
        })
        .catch((error) => {
          console.error('[RefundPaymentButton] Error fetching refund totals:', error);
        })
        .finally(() => {
          setIsLoading(false);
        });
    }
  }, [bookingId, paidAmount, initialRefundTotals]);

  // Calculate net paid amount
  const totalRefunded = refundTotals?.totalRefunded || 0;
  const netPaid = paidAmount - totalRefunded;

  // Show button immediately if we have refund totals, or if paidAmount > 0 (optimistic)
  // Only hide if we're loading AND don't have initial data, or if netPaid <= 0
  if (isLoading && initialRefundTotals === undefined) {
    return null; // Still loading and no initial data
  }

  if (netPaid <= 0) {
    return null; // No refundable amount
  }

  return (
    <button
      type="button"
      onClick={onIssueRefund}
      className="flex items-center gap-2 rounded-md border border-input bg-background px-3 py-1.5 text-xs font-semibold text-foreground shadow hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      Refund Payment
    </button>
  );
}
