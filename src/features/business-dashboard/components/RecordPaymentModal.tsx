'use client';

import React, { useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { getDefaultPaymentMethods } from '@/config/defaults';

type PaymentMethodOption = {
  id: string;
  enabled: boolean;
  displayLabel: string;
  fullName: string;
};

type RecordPaymentModalProps = {
  isOpen: boolean;
  onClose: () => void;
  onRecord: (payload: {
    amount: number;
    paymentMethod: string;
    notes?: string | null;
  }) => Promise<void>;
  balanceDue: number;
  totalAmount: number;
  paidAmount: number;
  isProcessing?: boolean;
};

export function RecordPaymentModal({
  isOpen,
  onClose,
  onRecord,
  balanceDue,
  totalAmount,
  paidAmount,
  isProcessing = false,
}: RecordPaymentModalProps) {
  const [amount, setAmount] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<string>('cash'); // Default to 'cash'
  const [notes, setNotes] = useState('');
  const [enabledPaymentMethods, setEnabledPaymentMethods] = useState<PaymentMethodOption[]>([]);
  const [errors, setErrors] = useState<{
    amount?: string;
    paymentMethod?: string;
  }>({});

  // Load payment options when modal opens
  useEffect(() => {
    if (isOpen) {
      const loadPaymentOptions = async () => {
        try {
          const { getPaymentOptionsSettings } = await import('@/app/actions/payment-options');
          const result = await getPaymentOptionsSettings();

          if (result.success && result.data?.config?.paymentMethods) {
            const enabled = result.data.config.paymentMethods.filter((m: PaymentMethodOption) => m.enabled);
            setEnabledPaymentMethods(enabled);

            // Set default payment method to first enabled method
            if (enabled.length > 0 && enabled[0]) {
              setPaymentMethod(enabled[0].id);
            }
          } else {
            // Fallback to default methods if settings not found
            const defaults = getDefaultPaymentMethods().filter(m => m.enabled);
            setEnabledPaymentMethods(defaults);
            if (defaults.length > 0 && defaults[0]) {
              setPaymentMethod(defaults[0].id);
            }
          }
        } catch (error) {
          console.error('[RecordPaymentModal] Error loading payment options:', error);
          // Fallback to defaults on error
          const defaults = getDefaultPaymentMethods().filter(m => m.enabled);
          setEnabledPaymentMethods(defaults);
          if (defaults.length > 0 && defaults[0]) {
            setPaymentMethod(defaults[0].id);
          }
        }
      };

      loadPaymentOptions();
    }
  }, [isOpen]);

  // Reset form when modal opens/closes
  useEffect(() => {
    if (isOpen) {
      // Reset form state when modal opens
      setAmount('');
      setNotes('');
      setErrors({});
      // Payment method will be set by loadPaymentOptions
    } else {
      // Also reset when modal closes to ensure clean state
      setAmount('');
      setPaymentMethod('');
      setNotes('');
      setErrors({});
    }
  }, [isOpen]);

  const formatCurrency = (value: number) => {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(value);
  };

  const validate = (): boolean => {
    const newErrors: typeof errors = {};

    // Validate amount
    const amountNum = Number.parseFloat(amount);
    if (!amount || isNaN(amountNum) || amountNum <= 0) {
      newErrors.amount = 'Amount must be greater than zero';
    } else if (amountNum > balanceDue) {
      newErrors.amount = `Amount cannot exceed balance due of ${formatCurrency(balanceDue)}`;
    }

    // Validate payment method
    if (!paymentMethod || paymentMethod.trim() === '') {
      newErrors.paymentMethod = 'Payment method is required';
    }

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const handleSubmit = async () => {
    if (!validate()) {
      return;
    }

    const amountNum = Number.parseFloat(amount);
    await onRecord({
      amount: amountNum,
      paymentMethod,
      notes: notes.trim() || null,
    });
  };

  const handleAmountChange = (value: string) => {
    // Allow empty string, numbers, and one decimal point
    if (value === '' || /^\d*(?:\.\d*)?$/.test(value)) {
      setAmount(value);
      // Clear amount error when user starts typing
      if (errors.amount) {
        setErrors(prev => ({ ...prev, amount: undefined }));
      }
    }
  };

  // Force inputs to be enabled if not processing
  const shouldDisableInputs = Boolean(isProcessing);

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Record Payment</DialogTitle>
          <DialogDescription>
            Record a payment for this booking. This will update the booking's payment totals.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {/* Payment Summary (Read-Only) */}
          <div className="rounded-lg border border-border bg-muted/30 p-3">
            <h4 className="mb-2 text-xs font-semibold text-foreground">Payment Summary</h4>
            <div className="space-y-1 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">Total Amount:</span>
                <span className="font-medium text-foreground">{formatCurrency(totalAmount)}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">Paid Amount:</span>
                <span className="font-medium text-foreground">{formatCurrency(paidAmount)}</span>
              </div>
              <div className="flex items-center justify-between border-t border-border pt-1">
                <span className="text-muted-foreground">Balance Due:</span>
                {balanceDue > 0
                  ? (
                      <span className="font-semibold text-amber-600 dark:text-amber-500">
                        {formatCurrency(balanceDue)}
                      </span>
                    )
                  : (
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-semibold text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400">
                        ✓ Fully Paid
                      </span>
                    )}
              </div>
            </div>
          </div>

          {/* Amount Received */}
          <div>
            <Label className="mb-1 block text-sm font-medium text-foreground">
              Amount received
              {' '}
              <span className="text-red-500">*</span>
            </Label>
            <input
              type="text"
              inputMode="decimal"
              value={amount || ''}
              onChange={e => handleAmountChange(e.target.value)}
              placeholder={`Max: ${formatCurrency(balanceDue)}`}
              disabled={shouldDisableInputs}
              className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm transition-colors file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
            />
            {errors.amount && (
              <p className="mt-1 text-xs text-red-600 dark:text-red-400">{errors.amount}</p>
            )}
            {balanceDue <= 0 && (
              <p className="mt-1 text-xs text-muted-foreground">
                This booking is fully paid. No payment needed.
              </p>
            )}
          </div>

          {/* Payment Method */}
          <div>
            <Label className="mb-1 block text-sm font-medium text-foreground">
              Payment method
              {' '}
              <span className="text-red-500">*</span>
            </Label>
            {enabledPaymentMethods.length === 0
              ? (
                  <div className="flex h-10 w-full items-center rounded-md border border-input bg-muted px-3 py-2 text-sm text-muted-foreground">
                    Loading payment methods...
                  </div>
                )
              : (
                  <select
                    value={paymentMethod}
                    onChange={(e) => {
                      setPaymentMethod(e.target.value);
                      if (errors.paymentMethod) {
                        setErrors(prev => ({ ...prev, paymentMethod: undefined }));
                      }
                    }}
                    disabled={shouldDisableInputs}
                    className="h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {enabledPaymentMethods.map(method => (
                      <option key={method.id} value={method.id}>
                        {method.fullName}
                      </option>
                    ))}
                  </select>
                )}
            {errors.paymentMethod && (
              <p className="mt-1 text-xs text-red-600 dark:text-red-400">{errors.paymentMethod}</p>
            )}
          </div>

          {/* Notes */}
          <div>
            <Label className="mb-1 block text-sm font-medium text-foreground">
              Notes (optional)
            </Label>
            <textarea
              className="h-20 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-50"
              value={notes}
              onChange={e => setNotes(e.target.value)}
              placeholder="Payment reference, transaction ID, or other notes"
              disabled={shouldDisableInputs}
            />
          </div>
        </div>

        <DialogFooter className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
          <Button
            type="button"
            variant="outline"
            onClick={onClose}
            className="w-full sm:w-auto"
          >
            Cancel
          </Button>
          <Button
            type="button"
            onClick={handleSubmit}
            disabled={
              shouldDisableInputs
              || balanceDue <= 0
              || !amount
              || amount.trim() === ''
              || isNaN(Number.parseFloat(amount))
              || Number.parseFloat(amount) <= 0
              || Number.parseFloat(amount) > balanceDue
              || !paymentMethod
            }
            className="w-full sm:w-auto"
          >
            {isProcessing ? 'Recording…' : 'Record Payment'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
