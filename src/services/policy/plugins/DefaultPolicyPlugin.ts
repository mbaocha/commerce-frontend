/**
 * Default Policy Plugin
 * 
 * Provides default cancellation and refund policies that work
 * for any business type when no specific plugin is registered.
 */

import type {
  CancellationPolicyResult,
  PolicyContext,
  PolicyPlugin,
  RefundContext,
  RefundPolicyResult,
} from '@/types/policy';

export const defaultPolicyPlugin: PolicyPlugin = {
  businessCategory: 'default',
  
  evaluateCancellationPolicy(context: PolicyContext): CancellationPolicyResult {
    const hoursUntilStart = (context.scheduledStart.getTime() - context.cancelledAt.getTime()) / (1000 * 60 * 60);
    
    // Default: Free cancellation if more than 24 hours before start
    if (hoursUntilStart >= 24) {
      return {
        canCancel: true,
        refundType: 'free',
        refundPercentage: 100,
        message: 'Full refund available for cancellations made 24+ hours in advance.',
      };
    }
    
    // Partial refund if 12-24 hours before
    if (hoursUntilStart >= 12) {
      return {
        canCancel: true,
        refundType: 'partial',
        refundPercentage: 50,
        message: '50% refund available for cancellations made 12-24 hours in advance.',
      };
    }
    
    // No refund if less than 12 hours
    return {
      canCancel: true,
      refundType: 'none',
      refundPercentage: 0,
      message: 'Cancellation is allowed but no refund is available due to late cancellation.',
    };
  },
  
  evaluateRefundPolicy(context: RefundContext): RefundPolicyResult {
    const totalPaid = context.payments.reduce((sum, p) => sum + p.amount, 0);
    
    // Default: Can refund up to total paid amount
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

