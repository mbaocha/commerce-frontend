/**
 * Policy Engine Types
 * 
 * Defines interfaces for cancellation and refund policies
 * that work across all business types.
 */

export type CancellationType = 'cancelled' | 'no_show' | 'rescheduled';

export type RefundType = 'free' | 'partial' | 'none';

export type RefundMethod = 
  | 'stripe_automatic' 
  | 'stripe_manual' 
  | 'cash' 
  | 'pos' 
  | 'transfer' 
  | 'mobile_money' 
  | 'other';

/**
 * Cancellation policy result
 */
export interface CancellationPolicyResult {
  canCancel: boolean;
  reason?: string;
  refundType: RefundType;
  refundPercentage: number; // 0-100
  cancellationFee?: number;
  message?: string;
}

/**
 * Refund policy result
 */
export interface RefundPolicyResult {
  canRefund: boolean;
  reason?: string;
  refundableAmount: number; // Maximum refundable amount
  refundPercentage: number; // 0-100
  processingFee?: number;
  message?: string;
}

/**
 * Policy context - information needed to evaluate policies
 */
export interface PolicyContext {
  organizationId: number;
  businessCategory?: string | null;
  bookingType: 'service' | 'room' | 'reservation';
  scheduledStart: Date;
  cancelledAt: Date;
  totalAmount: number;
  paidAmount: number;
  currency: string;
  cancellationType: CancellationType;
  metadata?: Record<string, unknown>;
}

/**
 * Refund context - information needed to evaluate refund policies
 */
export interface RefundContext {
  organizationId: number;
  businessCategory?: string | null;
  bookingType: 'service' | 'room' | 'reservation';
  payments: Array<{
    id: number;
    amount: number;
    amountMinor: number;
    currency: string;
    paymentMethod: string;
    stripePaymentIntentId?: string | null;
    stripeChargeId?: string | null;
    status: string;
  }>;
  cancellationDate: Date | null;
  requestedRefundAmount: number;
  refundMethod: RefundMethod;
}

/**
 * Policy plugin interface
 * Each business type can implement its own policy logic
 */
export interface PolicyPlugin {
  /**
   * Business category this plugin handles (e.g., 'salon', 'hotel', 'clinic')
   * Use 'default' for fallback behavior
   */
  businessCategory: string | 'default';
  
  /**
   * Evaluate cancellation policy
   */
  evaluateCancellationPolicy(context: PolicyContext): CancellationPolicyResult;
  
  /**
   * Evaluate refund policy
   */
  evaluateRefundPolicy(context: RefundContext): RefundPolicyResult;
}

