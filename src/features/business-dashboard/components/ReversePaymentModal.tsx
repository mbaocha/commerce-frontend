'use client';

import React, { useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';

type Payment = {
  id: number;
  amount: number;
  paymentMethod: string;
  source: string | null;
  notes: string | null;
};

type ReversePaymentModalProps = {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => Promise<void>;
  payment: Payment | null;
  isProcessing?: boolean;
};

export function ReversePaymentModal({
  isOpen,
  onClose,
  onConfirm,
  payment,
  isProcessing = false,
}: ReversePaymentModalProps) {
  const [error, setError] = useState<string | null>(null);

  const handleConfirm = async () => {
    if (!payment) return;
    
    setError(null);
    try {
      await onConfirm();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reverse payment');
    }
  };

  const formatCurrency = (amount: number) => {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
    }).format(amount);
  };

  if (!payment) return null;

  return (
    <Dialog open={isOpen} onOpenChange={onClose}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Reverse Payment</DialogTitle>
          <DialogDescription>
            You are about to reverse this payment. This will create a negative entry in the payment history and recalculate the booking's balance. Are you sure you want to continue?
          </DialogDescription>
        </DialogHeader>

        <div className="py-4">
          <div className="rounded-lg border border-gray-200 bg-gray-50 p-4 dark:border-gray-700 dark:bg-gray-800">
            <div className="space-y-2 text-sm">
              <div className="flex justify-between">
                <span className="text-gray-600 dark:text-gray-400">Amount:</span>
                <span className="font-medium text-gray-900 dark:text-gray-100">
                  {formatCurrency(payment.amount)}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-600 dark:text-gray-400">Method:</span>
                <span className="font-medium text-gray-900 dark:text-gray-100">
                  {payment.paymentMethod || 'Offline'}
                </span>
              </div>
              {payment.notes && (() => {
                // Check if notes is JSON (technical data from Stripe webhooks)
                const isJson = payment.notes.trim().startsWith('{') || payment.notes.trim().startsWith('[');
                
                // Parse JSON notes to extract human-readable information
                if (isJson) {
                  try {
                    const parsed = JSON.parse(payment.notes);
                    const parts: string[] = [];
                    
                    // Extract useful information from JSON
                    if (parsed.status) {
                      parts.push(`Status: ${parsed.status}`);
                    }
                    if (parsed.receipt_url) {
                      parts.push(`Receipt: ${parsed.receipt_url}`);
                    }
                    if (parsed.amount_received) {
                      const amount = typeof parsed.amount_received === 'number' 
                        ? parsed.amount_received / 100 
                        : parsed.amount_received;
                      parts.push(`Amount received: ${formatCurrency(amount)}`);
                    }
                    if (parsed.currency) {
                      parts.push(`Currency: ${parsed.currency.toUpperCase()}`);
                    }
                    
                    const readableNotes = parts.length > 0 ? parts.join(' • ') : 'Stripe payment processed';
                    
                    return (
                      <div className="flex justify-between">
                        <span className="text-gray-600 dark:text-gray-400">Notes:</span>
                        <span className="font-medium text-gray-900 dark:text-gray-100 text-right max-w-[70%]">
                          {readableNotes}
                        </span>
                      </div>
                    );
                  } catch {
                    // If JSON parsing fails, fall back to showing the raw notes
                    return (
                      <div className="flex justify-between">
                        <span className="text-gray-600 dark:text-gray-400">Notes:</span>
                        <span className="font-medium text-gray-900 dark:text-gray-100">
                          {payment.notes}
                        </span>
                      </div>
                    );
                  }
                }
                
                // Show non-JSON notes (user-entered notes) as-is
                return (
                  <div className="flex justify-between">
                    <span className="text-gray-600 dark:text-gray-400">Notes:</span>
                    <span className="font-medium text-gray-900 dark:text-gray-100">
                      {payment.notes}
                    </span>
                  </div>
                );
              })()}
            </div>
          </div>
        </div>

        {error && (
          <div className="rounded-md bg-red-50 p-3 text-sm text-red-800 dark:bg-red-900/20 dark:text-red-300">
            {error}
          </div>
        )}

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={onClose}
            disabled={isProcessing}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="destructive"
            onClick={handleConfirm}
            disabled={isProcessing}
          >
            {isProcessing ? 'Reversing...' : 'Reverse Payment'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

