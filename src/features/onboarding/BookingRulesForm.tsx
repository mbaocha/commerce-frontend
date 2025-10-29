'use client';

import React, { useEffect, useState } from 'react';

type Mode = 'onboarding' | 'settings';

export interface BookingRules {
  earliestBookingValue: number;
  earliestBookingUnit: 'hours' | 'days';
  latestBookingValue: number;
  latestBookingUnit: 'days' | 'weeks' | 'months';
}

interface BookingRulesFormProps {
  initialRules?: BookingRules;
  mode?: Mode;
  onChange?: (rules: BookingRules) => void;
  onSubmit?: (rules: BookingRules) => Promise<void> | void;
}

const defaultRules: BookingRules = {
  earliestBookingValue: 2,
  earliestBookingUnit: 'hours',
  latestBookingValue: 30,
  latestBookingUnit: 'days',
};

export default function BookingRulesForm(props: BookingRulesFormProps) {
  const { initialRules, mode = 'settings', onChange, onSubmit } = props;
  const [rules, setRules] = useState<BookingRules>(initialRules || defaultRules);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      if (initialRules) return;
      setIsLoading(true);
      try {
        const mod = await import('@/app/actions/booking-rules');
        const res = await mod.loadBookingRules();
        if (!cancelled && res?.success && res.data) {
          setRules({
            earliestBookingValue: res.data.earliestBookingValue ?? 2,
            earliestBookingUnit: res.data.earliestBookingUnit || 'hours',
            latestBookingValue: res.data.latestBookingValue ?? 30,
            latestBookingUnit: res.data.latestBookingUnit || 'days',
          });
        } else if (!cancelled && res?.success && !res.data) {
          setRules(defaultRules);
        }
      } catch (e) {
        if (!cancelled) setError('Failed to load booking rules');
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    }
    load();
    return () => {
      cancelled = true;
    };
  }, [initialRules]);

  const updateRule = <K extends keyof BookingRules>(key: K, value: BookingRules[K]) => {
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
        const mod = await import('@/app/actions/booking-rules');
        const result = await mod.saveBookingRules(rules);
        if (!result.success) {
          throw new Error(result.error || 'Failed to save booking rules');
        }
      }
      setSuccess('Booking rules saved successfully');
    } catch (e: any) {
      setError(e?.message || 'Failed to save booking rules');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div>
      <h3 className="text-lg font-semibold text-foreground mb-4">Booking Limits</h3>
      <div className="grid md:grid-cols-2 gap-5">
        <div>
          <label className="block text-sm font-medium text-card-foreground">Earliest booking allowed</label>
          <div className="mt-2 flex items-center gap-2">
            <input
              type="number"
              value={rules.earliestBookingValue}
              min={0}
              onChange={(e) => updateRule('earliestBookingValue', parseInt(e.target.value) || 0)}
              className="w-24 rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            />
            <select
              value={rules.earliestBookingUnit}
              onChange={(e) => updateRule('earliestBookingUnit', e.target.value as 'hours' | 'days')}
              className="rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            >
              <option value="hours">hours</option>
              <option value="days">days</option>
            </select>
            <span className="text-sm text-muted-foreground">before appointment</span>
          </div>
        </div>
        <div>
          <label className="block text-sm font-medium text-card-foreground">Latest booking allowed</label>
          <div className="mt-2 flex items-center gap-2">
            <input
              type="number"
              value={rules.latestBookingValue}
              min={1}
              onChange={(e) => updateRule('latestBookingValue', parseInt(e.target.value) || 0)}
              className="w-24 rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            />
            <select
              value={rules.latestBookingUnit}
              onChange={(e) => updateRule('latestBookingUnit', e.target.value as 'days' | 'weeks' | 'months')}
              className="rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            >
              <option value="days">days</option>
              <option value="weeks">weeks</option>
              <option value="months">months</option>
            </select>
            <span className="text-sm text-muted-foreground">in advance</span>
          </div>
        </div>
      </div>

      <div className="mt-4">
        <button onClick={save} disabled={isLoading} className="px-4 py-2 text-sm rounded-md bg-secondary text-secondary-foreground hover:bg-secondary/80 disabled:opacity-50">
          {isLoading ? 'Saving…' : 'Save Booking Rules'}
        </button>
      </div>
      {error && <div className="mt-3 text-sm text-red-600">{error}</div>}
      {success && <div className="mt-3 text-sm text-green-600">{success}</div>}
    </div>
  );
}

