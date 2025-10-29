'use client';

import React, { useEffect, useState } from 'react';

type Mode = 'onboarding' | 'settings';

export interface CancellationRules {
  policy: 'free' | 'partial' | 'none';
  timeLimit: number;
  refundPercentage: number;
  reschedulingPolicy: 'allowed' | 'timeLimit' | 'notAllowed';
  reschedulingTimeLimit: number;
}

interface CancellationRulesFormProps {
  initialRules?: CancellationRules;
  mode?: Mode;
  onChange?: (rules: CancellationRules) => void;
  onSubmit?: (rules: CancellationRules) => Promise<void> | void;
}

const defaultRules: CancellationRules = {
  policy: 'free',
  timeLimit: 24,
  refundPercentage: 50,
  reschedulingPolicy: 'allowed',
  reschedulingTimeLimit: 4,
};

export default function CancellationRulesForm(props: CancellationRulesFormProps) {
  const { initialRules, mode = 'settings', onChange, onSubmit } = props;
  const [rules, setRules] = useState<CancellationRules>(initialRules || defaultRules);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      if (initialRules) return;
      setIsLoading(true);
      try {
        const mod = await import('@/app/actions/cancellation-rules');
        const res = await mod.getCancellationRules();
        if (!cancelled && res?.success && res.data) {
          setRules(res.data as CancellationRules);
        } else if (!cancelled && res?.success && !res.data) {
          setRules(defaultRules);
        }
      } catch (e) {
        if (!cancelled) setError('Failed to load cancellation rules');
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    }
    load();
    return () => {
      cancelled = true;
    };
  }, [initialRules]);

  const updateRule = <K extends keyof CancellationRules>(key: K, value: CancellationRules[K]) => {
    const updated = { ...rules, [key]: value };
    setRules(updated);
    onChange?.(updated);
  };

  const save = async () => {
    setIsLoading(true);
    setError(null);
    setSuccess(null);
    try {
      if (onSubmit) {
        await onSubmit(rules);
      } else {
        const mod = await import('@/app/actions/cancellation-rules');
        const result = await mod.saveCancellationRules(rules);
        if (!result.success) {
          throw new Error(result.error || 'Failed to save cancellation rules');
        }
      }
      setSuccess('Cancellation rules saved successfully');
    } catch (e: any) {
      setError(e?.message || 'Failed to save cancellation rules');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div>
      <h3 className="text-lg font-semibold text-foreground mb-4">📅 Cancellation Rules</h3>
      <p className="text-sm text-muted-foreground mb-4">Define how and when customers can cancel appointments.</p>
      
      <div className="space-y-6">
        {/* Policy Type */}
        <div>
          <label className="block text-sm font-medium text-card-foreground mb-3">Default Policy</label>
          <div className="space-y-3">
            <label className="flex items-center space-x-3 cursor-pointer">
              <input
                type="radio"
                name="cancellationPolicy"
                value="free"
                checked={rules.policy === 'free'}
                onChange={(e) => updateRule('policy', e.target.value as 'free' | 'partial' | 'none')}
                className="h-4 w-4 text-primary focus:ring-primary border-gray-300"
              />
              <span className="text-sm text-card-foreground">Free cancellation</span>
            </label>
            <label className="flex items-center space-x-3 cursor-pointer">
              <input
                type="radio"
                name="cancellationPolicy"
                value="partial"
                checked={rules.policy === 'partial'}
                onChange={(e) => updateRule('policy', e.target.value as 'free' | 'partial' | 'none')}
                className="h-4 w-4 text-primary focus:ring-primary border-gray-300"
              />
              <span className="text-sm text-card-foreground">Partial refund</span>
            </label>
            <label className="flex items-center space-x-3 cursor-pointer">
              <input
                type="radio"
                name="cancellationPolicy"
                value="none"
                checked={rules.policy === 'none'}
                onChange={(e) => updateRule('policy', e.target.value as 'free' | 'partial' | 'none')}
                className="h-4 w-4 text-primary focus:ring-primary border-gray-300"
              />
              <span className="text-sm text-card-foreground">No refund</span>
            </label>
          </div>
        </div>

        {/* Time Limit */}
        <div>
          <label className="block text-sm font-medium text-card-foreground mb-2">🕒 Time Limits</label>
          <div className="flex items-center gap-2">
            <input
              type="number"
              value={rules.timeLimit}
              min={0}
              max={168}
              onChange={(e) => updateRule('timeLimit', parseInt(e.target.value) || 0)}
              className="w-20 rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            />
            <span className="text-sm text-muted-foreground">hours before appointment</span>
          </div>
        </div>

        {/* Refund Percentage - Only show if partial refund is selected */}
        {rules.policy === 'partial' && (
          <div>
            <label className="block text-sm font-medium text-card-foreground mb-2">💸 Refund Amount</label>
            <div className="flex items-center gap-3">
              <input
                type="range"
                min="0"
                max="100"
                value={rules.refundPercentage}
                onChange={(e) => updateRule('refundPercentage', parseInt(e.target.value))}
                className="flex-1 h-2 bg-gray-200 rounded-lg appearance-none cursor-pointer"
              />
              <span className="text-sm font-medium text-card-foreground min-w-[3rem]">
                {rules.refundPercentage}%
              </span>
            </div>
            <p className="text-xs text-muted-foreground mt-1">
              of reservation fee will be refunded
            </p>
          </div>
        )}

        {/* Rescheduling Rules */}
        <div>
          <label className="block text-sm font-medium text-card-foreground mb-2">🔁 Rescheduling Policy</label>
          <p className="text-sm text-muted-foreground mb-3">Set how close to the appointment customers can change their time.</p>
          <div className="space-y-3">
            <label className="flex items-center space-x-3 cursor-pointer">
              <input
                type="radio"
                name="reschedulingPolicy"
                value="allowed"
                checked={rules.reschedulingPolicy === 'allowed'}
                onChange={(e) => updateRule('reschedulingPolicy', e.target.value as 'allowed' | 'timeLimit' | 'notAllowed')}
                className="h-4 w-4 text-primary focus:ring-primary border-gray-300"
              />
              <span className="text-sm text-card-foreground">Always allowed</span>
            </label>
            <label className="flex items-center space-x-3 cursor-pointer">
              <input
                type="radio"
                name="reschedulingPolicy"
                value="timeLimit"
                checked={rules.reschedulingPolicy === 'timeLimit'}
                onChange={(e) => updateRule('reschedulingPolicy', e.target.value as 'allowed' | 'timeLimit' | 'notAllowed')}
                className="h-4 w-4 text-primary focus:ring-primary border-gray-300"
              />
              <span className="text-sm text-card-foreground">Allowed until X hours before appointment</span>
            </label>
            <label className="flex items-center space-x-3 cursor-pointer">
              <input
                type="radio"
                name="reschedulingPolicy"
                value="notAllowed"
                checked={rules.reschedulingPolicy === 'notAllowed'}
                onChange={(e) => updateRule('reschedulingPolicy', e.target.value as 'allowed' | 'timeLimit' | 'notAllowed')}
                className="h-4 w-4 text-primary focus:ring-primary border-gray-300"
              />
              <span className="text-sm text-card-foreground">Disallowed within X hours of appointment</span>
            </label>
          </div>

          {/* Rescheduling Time Limit - Only show if timeLimit or notAllowed is selected */}
          {(rules.reschedulingPolicy === 'timeLimit' || rules.reschedulingPolicy === 'notAllowed') && (
            <div className="mt-4">
              <label className="block text-sm font-medium text-card-foreground mb-2">🕒 Time Limits</label>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  value={rules.reschedulingTimeLimit}
                  min={1}
                  max={168}
                  onChange={(e) => updateRule('reschedulingTimeLimit', parseInt(e.target.value) || 1)}
                  className="w-20 rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                />
                <span className="text-sm text-muted-foreground">hours before appointment</span>
              </div>
            </div>
          )}
        </div>

        {/* Policy Summary */}
        <div className="bg-muted/50 rounded-lg p-4">
          <h4 className="text-sm font-medium text-card-foreground mb-2">Policy Summary</h4>
          <div className="space-y-2">
            <p className="text-sm text-muted-foreground">
              <strong>Cancellation:</strong> {
                rules.policy === 'free' && `Customers can cancel for free up to ${rules.timeLimit} hours before the appointment.`
              }
              {rules.policy === 'partial' && `Customers will receive ${rules.refundPercentage}% refund of their reservation fee if they cancel within ${rules.timeLimit} hours of the appointment.`}
              {rules.policy === 'none' && `No refunds will be given for cancellations within ${rules.timeLimit} hours of the appointment.`}
            </p>
            <p className="text-sm text-muted-foreground">
              <strong>Rescheduling:</strong> {
                rules.reschedulingPolicy === 'allowed' && 'Customers can change their appointment time anytime.'
              }
              {rules.reschedulingPolicy === 'timeLimit' && `Customers can change their appointment time up to ${rules.reschedulingTimeLimit} hours before it starts.`}
              {rules.reschedulingPolicy === 'notAllowed' && `Customers cannot change their appointment time within ${rules.reschedulingTimeLimit} hours of it starting.`}
            </p>
          </div>
        </div>
      </div>

      <div className="mt-6">
        <button onClick={save} disabled={isLoading} className="px-4 py-2 text-sm rounded-md bg-secondary text-secondary-foreground hover:bg-secondary/80 disabled:opacity-50">
          {isLoading ? 'Saving…' : 'Save Cancellation Rules'}
        </button>
      </div>
      {error && <div className="mt-3 text-sm text-red-600">{error}</div>}
      {success && <div className="mt-3 text-sm text-green-600">{success}</div>}
    </div>
  );
}

