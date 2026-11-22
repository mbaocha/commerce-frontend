'use client';

import React, { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { getDefaultPaymentMethods, type PaymentMethodConfig } from '@/config/defaults';

type PaymentOptionsFormProps = {
  onSubmit?: () => Promise<void> | void;
};

export default function PaymentOptionsForm(props: PaymentOptionsFormProps) {
  const [paymentMethods, setPaymentMethods] = useState<PaymentMethodConfig[]>(getDefaultPaymentMethods());
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    const loadPaymentOptions = async () => {
      setIsLoading(true);
      try {
        const { getPaymentOptionsSettings } = await import('@/app/actions/payment-options');
        const result = await getPaymentOptionsSettings();
        
        if (result.success && result.data?.config?.paymentMethods) {
          setPaymentMethods(result.data.config.paymentMethods);
        } else {
          // Use defaults if no settings found
          setPaymentMethods(getDefaultPaymentMethods());
        }
      } catch (error) {
        console.error('[PaymentOptionsForm] Error loading payment options:', error);
        setMessage({ type: 'error', text: 'Failed to load payment options' });
      } finally {
        setIsLoading(false);
      }
    };

    loadPaymentOptions();
  }, []);

  const handleToggle = (id: string) => {
    setPaymentMethods(prev =>
      prev.map(method =>
        method.id === id ? { ...method, enabled: !method.enabled } : method,
      ),
    );
  };

  const handleDisplayLabelChange = (id: string, value: string) => {
    setPaymentMethods(prev =>
      prev.map(method =>
        method.id === id ? { ...method, displayLabel: value.trim() || method.fullName } : method,
      ),
    );
  };

  const handleFullNameChange = (id: string, value: string) => {
    setPaymentMethods(prev =>
      prev.map(method =>
        method.id === id ? { ...method, fullName: value.trim() || method.id } : method,
      ),
    );
  };

  const handleNotesChange = (id: string, value: string) => {
    setPaymentMethods(prev =>
      prev.map(method =>
        method.id === id ? { ...method, notes: value.trim() || undefined } : method,
      ),
    );
  };

  const handleSave = async () => {
    setIsSaving(true);
    setMessage(null);
    
    try {
      const { savePaymentOptionsSettings } = await import('@/app/actions/payment-options');
      const result = await savePaymentOptionsSettings({
        paymentMethods: paymentMethods.map(method => ({
          id: method.id,
          enabled: method.enabled,
          displayLabel: method.displayLabel.trim() || method.fullName,
          fullName: method.fullName.trim() || method.id,
          notes: method.notes?.trim() || undefined,
        })),
      });

      if (result.success) {
        setMessage({ type: 'success', text: 'Payment options saved successfully' });
        if (props.onSubmit) {
          await props.onSubmit();
        }
      } else {
        setMessage({ type: 'error', text: result.error || 'Failed to save payment options' });
      }
    } catch (error) {
      console.error('[PaymentOptionsForm] Error saving payment options:', error);
      setMessage({ type: 'error', text: 'An error occurred while saving payment options' });
    } finally {
      setIsSaving(false);
    }
  };

  if (isLoading) {
    return (
      <div className="py-8 text-center">
        <p className="text-muted-foreground">Loading payment options...</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-lg font-semibold text-foreground">Payment Options</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          Configure which payment methods are available when recording payments at the front desk.
        </p>
      </div>

      {message && (
        <div
          className={`rounded-md p-3 text-sm ${
            message.type === 'success'
              ? 'bg-green-50 text-green-800 dark:bg-green-900/20 dark:text-green-400'
              : 'bg-red-50 text-red-800 dark:bg-red-900/20 dark:text-red-400'
          }`}
        >
          {message.text}
        </div>
      )}

      <div className="space-y-4">
        {paymentMethods.map(method => (
          <div
            key={method.id}
            className="rounded-lg border border-border bg-card p-4 shadow-sm"
          >
            <div className="flex items-start justify-between gap-4">
              <div className="flex-1 space-y-3">
                <div className="flex items-center gap-3">
                  <input
                    type="checkbox"
                    id={`method-${method.id}-enabled`}
                    checked={method.enabled}
                    onChange={() => handleToggle(method.id)}
                    className="h-4 w-4 rounded border-gray-300 text-primary focus:ring-2 focus:ring-primary"
                  />
                  <Label
                    htmlFor={`method-${method.id}-enabled`}
                    className="text-sm font-medium text-foreground cursor-pointer"
                  >
                    {method.fullName}
                  </Label>
                </div>

                {method.enabled && (
                  <div className="ml-7 space-y-3">
                    <div>
                      <Label htmlFor={`method-${method.id}-displayLabel`} className="text-xs text-muted-foreground">
                        Display Label (for chips)
                      </Label>
                      <Input
                        id={`method-${method.id}-displayLabel`}
                        value={method.displayLabel}
                        onChange={e => handleDisplayLabelChange(method.id, e.target.value)}
                        placeholder={method.fullName}
                        className="mt-1 h-8 text-sm"
                      />
                      <p className="mt-1 text-xs text-muted-foreground">
                        Short label shown in payment chips (e.g., &quot;Cash&quot;, &quot;POS&quot;, &quot;Momo&quot;)
                      </p>
                    </div>

                    <div>
                      <Label htmlFor={`method-${method.id}-fullName`} className="text-xs text-muted-foreground">
                        Full Name
                      </Label>
                      <Input
                        id={`method-${method.id}-fullName`}
                        value={method.fullName}
                        onChange={e => handleFullNameChange(method.id, e.target.value)}
                        placeholder={method.id}
                        className="mt-1 h-8 text-sm"
                      />
                      <p className="mt-1 text-xs text-muted-foreground">
                        Full method name shown in dropdowns and detailed views
                      </p>
                    </div>

                    <div>
                      <Label htmlFor={`method-${method.id}-notes`} className="text-xs text-muted-foreground">
                        Notes (optional)
                      </Label>
                      <Input
                        id={`method-${method.id}-notes`}
                        value={method.notes || ''}
                        onChange={e => handleNotesChange(method.id, e.target.value)}
                        placeholder="Additional notes or instructions"
                        className="mt-1 h-8 text-sm"
                      />
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        ))}
      </div>

      <div className="flex justify-end gap-3 pt-4 border-t border-border">
        <Button
          type="button"
          onClick={handleSave}
          disabled={isSaving}
          className="min-w-[120px]"
        >
          {isSaving ? 'Saving...' : 'Save Changes'}
        </Button>
      </div>
    </div>
  );
}

