'use client';

import React, { useEffect, useMemo, useState } from 'react';

type Mode = 'onboarding' | 'settings';

export interface BusinessHourRow {
  dayOfWeek: number; // 0..6
  isOpen: boolean;
  startTime: string;
  endTime: string;
}

interface BusinessHoursFormProps {
  initialHours?: BusinessHourRow[];
  mode?: Mode;
  onChange?: (rows: BusinessHourRow[]) => void;
  onSubmit?: (rows: BusinessHourRow[]) => Promise<void> | void;
}

const defaultWeek: BusinessHourRow[] = Array.from({ length: 7 }, (_, i) => ({
  dayOfWeek: i,
  isOpen: i >= 1 && i <= 5, // Mon-Fri open by default
  startTime: '09:00',
  endTime: '17:00',
}));

export default function BusinessHoursForm(props: BusinessHoursFormProps) {
  const { initialHours, mode = 'settings', onChange, onSubmit } = props;
  const [rows, setRows] = useState<BusinessHourRow[]>(initialHours || defaultWeek);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      if (initialHours) {
        setRows(initialHours);
        return;
      }
      setIsLoading(true);
      try {
        const mod = await import('@/app/actions/business-hours');
        const res = await mod.loadBusinessHours();
        if (!cancelled && res?.success) {
          const normalized = (res.data || []).map((h: any) => ({
            dayOfWeek: h.dayOfWeek,
            isOpen: !!h.isOpen,
            startTime: h.startTime || '09:00',
            endTime: h.endTime || '17:00',
          }));
          // If we have normalized data, use it; otherwise use default week
          // Also ensure we have all 7 days
          if (normalized.length >= 7) {
            // Sort by dayOfWeek to ensure proper order
            const sorted = [...normalized].sort((a, b) => a.dayOfWeek - b.dayOfWeek);
            setRows(sorted);
          } else if (normalized.length > 0) {
            // Merge with defaults for missing days
            const merged = Array.from({ length: 7 }, (_, i) => {
              const existing = normalized.find(n => n.dayOfWeek === i);
              return existing || defaultWeek[i];
            });
            setRows(merged);
          } else {
            // No data, use default week
            setRows(defaultWeek);
          }
        } else if (!cancelled) {
          // No data loaded, use default week
          setRows(defaultWeek);
        }
      } catch (e) {
        if (!cancelled) {
          setError('Failed to load business hours');
          setRows(defaultWeek); // Use defaults on error
        }
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    }
    load();
    return () => {
      cancelled = true;
    };
  }, [initialHours]);

  const title = useMemo(() => (mode === 'onboarding' ? 'Business Hours' : 'Business Hours'), [mode]);

  const setRow = (index: number, patch: Partial<BusinessHourRow>) => {
    const updated = [...rows];
    if (updated[index]) {
      updated[index] = { ...updated[index], ...patch } as BusinessHourRow;
      setRows(updated);
      onChange?.(updated);
    }
  };

  const save = async () => {
    setIsLoading(true);
    setError(null);
    setSuccess(null);
    try {
      if (onSubmit) {
        await onSubmit(rows);
      } else {
        const mod = await import('@/app/actions/business-hours');
        await mod.saveBusinessHours(rows);
      }
      setSuccess('Business hours saved successfully');
    } catch (e: any) {
      setError(e?.message || 'Failed to save business hours');
    } finally {
      setIsLoading(false);
    }
  };

  const dayName = (i: number) => ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'][i];

  return (
    <div>
      <h3 className="text-lg font-semibold text-foreground mb-4">{title}</h3>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-muted text-muted-foreground">
            <tr className="border-b border-border">
              <th className="text-left font-medium px-3 py-2">Day</th>
              <th className="text-left font-medium px-3 py-2">Open</th>
              <th className="text-left font-medium px-3 py-2">Start</th>
              <th className="text-left font-medium px-3 py-2">End</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {isLoading ? (
              <tr><td colSpan={4} className="px-3 py-2 text-center text-muted-foreground">Loading business hours...</td></tr>
            ) : rows.length > 0 ? (
              rows.map((h, i) => (
                <tr key={h.dayOfWeek}>
                  <td className="px-3 py-2">{dayName(h.dayOfWeek)}</td>
                  <td className="px-3 py-2">
                    <input type="checkbox" className="h-4 w-4" checked={h.isOpen} onChange={(e) => setRow(i, { isOpen: e.target.checked })} />
                  </td>
                  <td className="px-3 py-2">
                    <input type="time" value={h.startTime} onChange={(e) => setRow(i, { startTime: e.target.value })} className="rounded-lg border border-slate-300 px-2 py-1 text-sm" />
                  </td>
                  <td className="px-3 py-2">
                    <input type="time" value={h.endTime} onChange={(e) => setRow(i, { endTime: e.target.value })} className="rounded-lg border border-slate-300 px-2 py-1 text-sm" />
                  </td>
                </tr>
              ))
            ) : (
              <tr><td colSpan={4} className="px-3 py-2 text-center text-muted-foreground">No business hours configured</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="mt-4">
        <button onClick={save} disabled={isLoading} className="px-4 py-2 text-sm rounded-md bg-secondary text-secondary-foreground hover:bg-secondary/80 disabled:opacity-50">
          {isLoading ? 'Saving…' : 'Save Business Hours'}
        </button>
      </div>
      {error && <div className="mt-3 text-sm text-red-600">{error}</div>}
      {success && <div className="mt-3 text-sm text-green-600">{success}</div>}
    </div>
  );
}


