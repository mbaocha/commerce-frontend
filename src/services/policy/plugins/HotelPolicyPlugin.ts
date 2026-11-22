/**
 * Hotel Policy Plugin
 * 
 * Hotel-specific cancellation and refund policies.
 * This plugin handles hotel room booking policies.
 */

import type {
  CancellationPolicyResult,
  PolicyContext,
  PolicyPlugin,
  RefundContext,
  RefundPolicyResult,
} from '@/types/policy';

export const hotelPolicyPlugin: PolicyPlugin = {
  businessCategory: 'hotel',
  
  evaluateCancellationPolicy(context: PolicyContext): CancellationPolicyResult {
    const daysUntilCheckIn = (context.scheduledStart.getTime() - context.cancelledAt.getTime()) / (1000 * 60 * 60 * 24);
    
    // Hotel: Free cancellation if more than 48 hours before check-in
    if (daysUntilCheckIn >= 2) {
      return {
        canCancel: true,
        refundType: 'free',
        refundPercentage: 100,
        message: 'Full refund available for cancellations made 48+ hours before check-in.',
      };
    }
    
    // Partial refund if 24-48 hours before check-in
    if (daysUntilCheckIn >= 1) {
      return {
        canCancel: true,
        refundType: 'partial',
        refundPercentage: 50,
        message: '50% refund available for cancellations made 24-48 hours before check-in.',
      };
    }
    
    // No refund if less than 24 hours before check-in
    return {
      canCancel: true,
      refundType: 'none',
      refundPercentage: 0,
      message: 'Cancellation is allowed but no refund is available due to late cancellation (less than 24 hours before check-in).',
    };
  },
  
  evaluateRefundPolicy(context: RefundContext): RefundPolicyResult {
    const totalPaid = context.payments.reduce((sum, p) => sum + p.amount, 0);
    const refundableAmount = Math.min(context.requestedRefundAmount, totalPaid);
    
    return {
      canRefund: refundableAmount > 0,
      refundableAmount,
      refundPercentage: totalPaid > 0 ? (refundableAmount / totalPaid) * 100 : 0,
      message: refundableAmount > 0 
        ? `Refund of ${refundableAmount.toFixed(2)} ${context.payments[0]?.currency || 'USD'} is available.`
        : 'No refundable amount available.',
    };
  },
};

