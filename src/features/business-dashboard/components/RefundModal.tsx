/**
 * Refund Modal
 * 
 * Universal refund UI that works for all business types.
 * Calls refund service, not embedded business rules.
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
import { Label } from '@/components/ui/label';
import type { RefundMethod } from '@/types/policy';
import { getDefaultPaymentMethods } from '@/config/defaults';

type PaymentMethodOption = {
  id: string;
  enabled: boolean;
  displayLabel: string;
  fullName: string;
};

export interface RefundModalProps {
  isOpen: boolean;
  cancellationId: number | null;
  bookingId?: number; // Required when cancellationId is null
  bookingCode?: string;
  payments: Array<{
    id: number;
    amount: number;
    currency: string;
    paymentMethod: string;
    stripePaymentIntentId?: string | null;
  }>;
  onClose: () => void;
  onSuccess: () => void;
}

export function RefundModal({
  isOpen,
  cancellationId,
  bookingId,
  bookingCode,
  payments,
  onClose,
  onSuccess,
}: RefundModalProps) {
  const [refundAmount, setRefundAmount] = useState('');
  const [refundCurrency, setRefundCurrency] = useState('USD');
  const [refundMethod, setRefundMethod] = useState<RefundMethod>('cash');
  const [notes, setNotes] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [enabledRefundMethods, setEnabledRefundMethods] = useState<Array<{
    refundMethod: RefundMethod;
    label: string;
  }>>([]);
  const [quote, setQuote] = useState<{
    canRefund: boolean;
    reason?: string;
    refundableAmount: number;
    maxRefundable: number;
    policyResult?: {
      refundableAmount: number;
      refundPercentage: number;
      message?: string;
    };
  } | null>(null);

  // Map payment method IDs to refund methods
  const mapPaymentMethodToRefundMethod = (paymentMethodId: string, hasStripePayments: boolean): RefundMethod | null => {
    // Stripe methods are special - only show if there are Stripe payments
    if (paymentMethodId === 'stripe' && hasStripePayments) {
      return 'stripe_automatic'; // Default to automatic for Stripe
    }
    
    // Map other payment methods directly
    const mapping: Record<string, RefundMethod> = {
      'cash': 'cash',
      'pos': 'pos',
      'transfer': 'transfer',
      'mobile_money': 'mobile_money',
    };
    
    return mapping[paymentMethodId] || null;
  };

  // Load enabled payment methods and convert to refund methods
  useEffect(() => {
    if (isOpen) {
      const loadRefundMethods = async () => {
        try {
          const { getPaymentOptionsSettings } = await import('@/app/actions/payment-options');
          const result = await getPaymentOptionsSettings();
          
          const hasStripePayments = payments.some(p => p.stripePaymentIntentId);
          const methods: Array<{ refundMethod: RefundMethod; label: string }> = [];
          
          if (result.success && result.data?.config?.paymentMethods) {
            const enabled = result.data.config.paymentMethods.filter((m: PaymentMethodOption) => m.enabled);
            
            for (const method of enabled) {
              const refundMethod = mapPaymentMethodToRefundMethod(method.id, hasStripePayments);
              if (refundMethod) {
                // Special handling for Stripe - show both automatic and manual if Stripe payments exist
                if (method.id === 'stripe' && hasStripePayments) {
                  methods.push(
                    { refundMethod: 'stripe_automatic', label: `${method.fullName} (Automatic)` },
                    { refundMethod: 'stripe_manual', label: `${method.fullName} (Manual)` }
                  );
                } else {
                  methods.push({ refundMethod, label: method.fullName });
                }
              }
            }
          } else {
            // Fallback to default methods
            const defaults = getDefaultPaymentMethods().filter(m => m.enabled);
            for (const method of defaults) {
              const refundMethod = mapPaymentMethodToRefundMethod(method.id, hasStripePayments);
              if (refundMethod) {
                if (method.id === 'stripe' && hasStripePayments) {
                  methods.push(
                    { refundMethod: 'stripe_automatic', label: `${method.fullName} (Automatic)` },
                    { refundMethod: 'stripe_manual', label: `${method.fullName} (Manual)` }
                  );
                } else {
                  methods.push({ refundMethod, label: method.fullName });
                }
              }
            }
          }
          
          setEnabledRefundMethods(methods);
          
          // Set default refund method to first enabled method
          if (methods.length > 0 && methods[0]) {
            setRefundMethod(methods[0].refundMethod);
          }
        } catch (error) {
          console.error('[RefundModal] Error loading payment options:', error);
          // Fallback to defaults on error
          const defaults = getDefaultPaymentMethods().filter(m => m.enabled);
          const hasStripePayments = payments.some(p => p.stripePaymentIntentId);
          const methods: Array<{ refundMethod: RefundMethod; label: string }> = [];
          
          for (const method of defaults) {
            const refundMethod = mapPaymentMethodToRefundMethod(method.id, hasStripePayments);
            if (refundMethod) {
              if (method.id === 'stripe' && hasStripePayments) {
                methods.push(
                  { refundMethod: 'stripe_automatic', label: `${method.fullName} (Automatic)` },
                  { refundMethod: 'stripe_manual', label: `${method.fullName} (Manual)` }
                );
              } else {
                methods.push({ refundMethod, label: method.fullName });
              }
            }
          }
          
          setEnabledRefundMethods(methods);
          if (methods.length > 0 && methods[0]) {
            setRefundMethod(methods[0].refundMethod);
          }
        }
      };
      
      loadRefundMethods();
    }
  }, [isOpen, payments]);

  // Calculate total paid and set default currency
  useEffect(() => {
    if (payments.length > 0) {
      const totalPaid = payments.reduce((sum, p) => sum + p.amount, 0);
      setRefundAmount(totalPaid.toFixed(2));
      setRefundCurrency(payments[0].currency || 'USD');
    }
  }, [payments]);

  // Fetch refund quote when amount or method changes
  useEffect(() => {
    if (isOpen && refundAmount) {
      const amount = parseFloat(refundAmount);
      if (!isNaN(amount) && amount > 0) {
        if (cancellationId) {
          fetchRefundQuote(amount, refundMethod);
        } else if (bookingId) {
          fetchRefundQuoteByBooking(amount, refundMethod);
        }
      }
    }
  }, [isOpen, cancellationId, bookingId, refundAmount, refundMethod]);

  const fetchRefundQuote = async (amount: number, method: RefundMethod) => {
    if (!cancellationId) return;

    try {
      const response = await fetch(
        `/api/internal/cancellations/${cancellationId}/refund/quote?amount=${amount}&method=${method}`,
        {
          credentials: 'include',
        }
      );
      const data = await response.json();
      
      if (response.ok && data.data) {
        // Map snake_case API response to camelCase
        setQuote({
          canRefund: data.data.can_refund ?? false,
          reason: data.data.reason,
          refundableAmount: data.data.refundable_amount ?? 0,
          maxRefundable: data.data.max_refundable ?? 0,
          policyResult: data.data.policy,
        });
      } else {
        setError(data.error || 'Failed to fetch refund quote');
      }
    } catch (err) {
      console.error('Failed to fetch refund quote:', err);
    }
  };

  const fetchRefundQuoteByBooking = async (amount: number, method: RefundMethod) => {
    if (!bookingId) return;

    try {
      // Use bookingCode route (it handles numeric IDs)
      const response = await fetch(
        `/api/internal/bookings/${bookingId}/refund/quote?amount=${amount}&method=${method}`,
        {
          credentials: 'include',
        }
      );
      const data = await response.json();
      
      if (response.ok && data.data) {
        // Map snake_case API response to camelCase
        setQuote({
          canRefund: data.data.can_refund ?? false,
          reason: data.data.reason,
          refundableAmount: data.data.refundable_amount ?? 0,
          maxRefundable: data.data.max_refundable ?? 0,
          policyResult: data.data.policy,
        });
      } else {
        setError(data.error || 'Failed to fetch refund quote');
      }
    } catch (err) {
      console.error('Failed to fetch refund quote:', err);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    
    if (!cancellationId && !bookingId) {
      setError('Cannot process refund: Booking information is missing.');
      return;
    }

    const amount = parseFloat(refundAmount);
    if (isNaN(amount) || amount <= 0) {
      setError('Refund amount must be greater than zero');
      return;
    }

    setIsLoading(true);
    setError(null);

    try {
      // Use cancellation-based route if cancellationId exists, otherwise use booking-based route
      const apiUrl = cancellationId
        ? `/api/internal/cancellations/${cancellationId}/refund`
        : `/api/internal/bookings/${bookingId}/refund`;

      const response = await fetch(apiUrl, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          refund_amount: amount,
          refund_currency: refundCurrency,
          refund_method: refundMethod,
          notes: notes || null,
        }),
      });

      const data = await response.json();

      if (response.ok) {
        onSuccess();
        onClose();
        // Reset form
        setRefundAmount('');
        setNotes('');
        // Reset to first enabled method
        if (enabledRefundMethods.length > 0 && enabledRefundMethods[0]) {
          setRefundMethod(enabledRefundMethods[0].refundMethod);
        }
      } else {
        setError(data.error || 'Failed to process refund');
      }
    } catch (err) {
      console.error('Failed to process refund:', err);
      setError('Failed to process refund. Please try again.');
    } finally {
      setIsLoading(false);
    }
  };

  const totalPaid = payments.reduce((sum, p) => sum + p.amount, 0);
  const hasStripePayments = payments.some(p => p.stripePaymentIntentId);

  return (
    <Dialog open={isOpen} onOpenChange={onClose}>
      <DialogContent className="sm:max-w-[500px]">
        <DialogHeader>
          <DialogTitle>Process Refund</DialogTitle>
          <DialogDescription>
            Process refund for cancellation {bookingCode ? `(${bookingCode})` : `#${cancellationId}`}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {/* Payment Summary */}
          <div className="rounded-lg border p-4 bg-muted/50">
            <h3 className="font-semibold mb-2">Payment Summary</h3>
            <div className="space-y-1 text-sm">
              {payments.map((payment, index) => (
                <div key={payment.id} className="flex justify-between">
                  <span>
                    Payment {index + 1} ({payment.paymentMethod})
                  </span>
                  <span className="font-medium">
                    {payment.currency} {payment.amount.toFixed(2)}
                  </span>
                </div>
              ))}
              <div className="flex justify-between pt-2 border-t font-semibold">
                <span>Total Paid</span>
                <span>{refundCurrency} {totalPaid.toFixed(2)}</span>
              </div>
            </div>
          </div>

          {/* Warning if cancellation ID is missing */}
          {!cancellationId && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 dark:border-amber-800 dark:bg-amber-950/20">
              <h3 className="font-semibold mb-2 text-amber-800 dark:text-amber-200">Notice</h3>
              <div className="text-sm text-amber-700 dark:text-amber-300">
                This refund is not linked to a cancellation record.
              </div>
            </div>
          )}

          {/* Refund Policy Info */}
          {quote && (
            <div className={`rounded-lg border p-4 ${
              quote.canRefund 
                ? 'bg-green-50 border-green-200 dark:bg-green-950 dark:border-green-800'
                : 'bg-red-50 border-red-200 dark:bg-red-950 dark:border-red-800'
            }`}>
              <h3 className="font-semibold mb-2">Refund Policy</h3>
              {quote.canRefund ? (
                <div className="text-sm space-y-1">
                  <div>
                    <span className="font-medium">Maximum Refundable:</span>{' '}
                    {refundCurrency} {quote.maxRefundable.toFixed(2)}
                  </div>
                  {quote.policyResult && (
                    <>
                      <div>
                        <span className="font-medium">Refundable Amount:</span>{' '}
                        {refundCurrency} {quote.policyResult.refundableAmount.toFixed(2)}
                        {' '}({quote.policyResult.refundPercentage.toFixed(0)}%)
                      </div>
                      {quote.policyResult.message && (
                        <div className="text-muted-foreground">{quote.policyResult.message}</div>
                      )}
                    </>
                  )}
                </div>
              ) : (
                <div className="text-sm text-destructive">{quote.reason || 'Refund is not allowed'}</div>
              )}
            </div>
          )}

          {/* Refund Amount */}
          <div className="space-y-2">
            <label htmlFor="refundAmount" className="text-sm font-medium">
              Refund Amount
            </label>
            <div className="flex gap-2">
              <Input
                id="refundAmount"
                type="number"
                step="0.01"
                min="0"
                max={totalPaid}
                value={refundAmount}
                onChange={(e) => setRefundAmount(e.target.value)}
                placeholder="0.00"
                required
                className="flex-1"
              />
              <Input
                type="text"
                value={refundCurrency}
                onChange={(e) => setRefundCurrency(e.target.value.toUpperCase())}
                className="w-20"
                required
              />
            </div>
            <div className="flex gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setRefundAmount(totalPaid.toFixed(2))}
              >
                Full Refund
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setRefundAmount((totalPaid * 0.5).toFixed(2))}
              >
                50%
              </Button>
            </div>
          </div>

          {/* Refund Method */}
          <div className="space-y-2">
            <Label className="text-sm font-medium">
              Refund Method
              {' '}
              <span className="text-red-500">*</span>
            </Label>
            {enabledRefundMethods.length === 0 ? (
              <div className="flex h-10 w-full items-center rounded-md border border-input bg-muted px-3 py-2 text-sm text-muted-foreground">
                Loading payment methods...
              </div>
            ) : (
              <select
                value={refundMethod}
                onChange={(e) => setRefundMethod(e.target.value as RefundMethod)}
                disabled={isLoading}
                className="h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-50"
                required
              >
                {enabledRefundMethods.map(method => (
                  <option key={method.refundMethod} value={method.refundMethod}>
                    {method.label}
                  </option>
                ))}
              </select>
            )}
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
              placeholder="Additional notes about this refund"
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
              variant="default"
              disabled={isLoading || (!cancellationId && !bookingId) || (quote !== null && !quote.canRefund)}
            >
              {isLoading ? 'Processing...' : 'Issue Refund'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

