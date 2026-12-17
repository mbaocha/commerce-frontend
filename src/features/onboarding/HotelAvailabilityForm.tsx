'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';

type Mode = 'onboarding' | 'settings';
type RefundType = 'free' | 'partial' | 'none';
type RescheduleType = 'always' | 'allowed_until';

export type HotelAvailabilityData = {
  check_in_time: string; // HH:mm
  check_out_time: string; // HH:mm
  booking_limits: {
    earliest_booking_hours: number; // min 1
    latest_booking_days: number; // min 1
  };
  blackout_dates: Array<{ date_from: string; date_to?: string | null; notes?: string }>;
  cancellation_policy: {
    refund_type: RefundType; // 'free' | 'partial' | 'none'
    cancel_before_hours?: number;
    refund_percent?: number;
  };
  rescheduling_policy: {
    type: RescheduleType; // 'always' | 'allowed_until'
    reschedule_before_hours?: number;
  };
};

type HotelAvailabilityFormProps = {
  initial?: Partial<HotelAvailabilityData>;
  mode?: Mode;
  onSubmit?: (data: HotelAvailabilityData) => Promise<void> | void;
  onRegisterSubmit?: (submit: () => void) => void; // allows parent to place Save button outside
};

const defaultData: HotelAvailabilityData = {
  check_in_time: '14:00',
  check_out_time: '11:00',
  booking_limits: { earliest_booking_hours: 24, latest_booking_days: 180 },
  blackout_dates: [],
  cancellation_policy: { refund_type: 'partial', cancel_before_hours: 48, refund_percent: 50 },
  rescheduling_policy: { type: 'allowed_until', reschedule_before_hours: 24 },
};

export default function HotelAvailabilityForm(props: HotelAvailabilityFormProps) {
  const { initial, mode = 'settings', onSubmit, onRegisterSubmit } = props;
  const [data, setData] = useState<HotelAvailabilityData>(() => ({
    ...defaultData,
    ...initial,
    booking_limits: { ...defaultData.booking_limits, ...(initial?.booking_limits || {}) },
    blackout_dates: initial?.blackout_dates || [],
    cancellation_policy: { ...defaultData.cancellation_policy, ...(initial?.cancellation_policy || {}) },
    rescheduling_policy: { ...defaultData.rescheduling_policy, ...(initial?.rescheduling_policy || {}) },
  }));
  const [isLoading, setIsLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const [showBlkModal, setShowBlkModal] = useState(false);
  const [blkIndex, setBlkIndex] = useState<number | null>(null);
  const [blkForm, setBlkForm] = useState<{ date_from: string; date_to?: string | null; notes?: string }>({ date_from: '', date_to: '', notes: '' });

  const title = useMemo(
    () => (mode === 'onboarding' ? 'Step 3: Configure Availability & Booking Rules' : 'Availability & Booking Rules'),
    [mode],
  );

  const validate = () => {
    if (!data.check_in_time) {
      return 'Check-in time is required';
    }
    if (!data.check_out_time) {
      return 'Check-out time is required';
    }
    if (!data.booking_limits.earliest_booking_hours || data.booking_limits.earliest_booking_hours < 1) {
      return 'Earliest booking must be at least 1 hour';
    }
    if (!data.booking_limits.latest_booking_days || data.booking_limits.latest_booking_days < 1) {
      return 'Latest booking must be at least 1 day';
    }
    const cp = data.cancellation_policy;
    if (cp.refund_type !== 'none' && (!cp.cancel_before_hours || cp.cancel_before_hours < 1)) {
      return 'Cancel-before hours must be at least 1';
    }
    if (cp.refund_type === 'partial') {
      if (cp.refund_percent == null || cp.refund_percent < 0 || cp.refund_percent > 100) {
        return 'Refund percent must be 0-100';
      }
    }
    const rp = data.rescheduling_policy;
    if (rp.type === 'allowed_until' && (!rp.reschedule_before_hours || rp.reschedule_before_hours < 1)) {
      return 'Reschedule limit must be at least 1 hour';
    }
    return null;
  };

  const save = async () => {
    setError(null);
    setSuccess(null);
    const err = validate();
    if (err) {
      setError(err);
      return;
    }
    setIsSaving(true);
    try {
      if (onSubmit) {
        await onSubmit(data);
        setSuccess('Saved successfully');
        return;
      }

      // Save directly (settings mode) - using new consolidated availability_settings table
      const { saveHotelAvailabilityAction } = await import('@/app/actions/availability-settings');

      const result = await saveHotelAvailabilityAction({
        checkInTime: data.check_in_time,
        checkOutTime: data.check_out_time,
        bookingLimits: {
          earliestBookingHours: data.booking_limits.earliest_booking_hours,
          latestBookingDays: data.booking_limits.latest_booking_days,
        },
        blackoutDates: data.blackout_dates.map(bd => ({
          dateFrom: bd.date_from,
          dateTo: bd.date_to || null,
          notes: bd.notes,
        })),
        cancellationPolicy: {
          refundType: data.cancellation_policy.refund_type,
          cancelBeforeHours: data.cancellation_policy.cancel_before_hours,
          refundPercent: data.cancellation_policy.refund_percent,
        },
        reschedulingPolicy: {
          type: data.rescheduling_policy.type,
          rescheduleBeforeHours: data.rescheduling_policy.reschedule_before_hours,
        },
      });

      if (!result.success) {
        throw new Error(result.error || 'Failed to save hotel availability settings');
      }

      setSuccess('Hotel availability settings saved successfully');
    } catch (e: any) {
      setError(e?.message || 'Failed to save');
    } finally {
      setIsSaving(false);
    }
  };

  // Expose save to parent with a stable wrapper to avoid render loops
  const saveInvokerRef = useRef<() => void>(() => {});
  saveInvokerRef.current = () => {
    void save();
  };
  React.useEffect(() => {
    if (onRegisterSubmit) {
      const stableInvoker = () => saveInvokerRef.current();
      onRegisterSubmit(stableInvoker);
    }
    // Only register once
  }, [onRegisterSubmit]);

  // Load data on mount if initial is not provided
  const hasInitial = Boolean(initial && Object.keys(initial).length);
  useEffect(() => {
    // Skip loading if initial data is already provided
    if (hasInitial) {
      return;
    }

    let cancelled = false;

    async function loadData() {
      setIsLoading(true);
      try {
        const { loadHotelAvailabilityAction } = await import('@/app/actions/availability-settings');
        const result = await loadHotelAvailabilityAction();

        if (cancelled) {
          return;
        }

        if (result?.success && result.data) {
          // Transform from standardized format to form format
          setData(prev => ({
            ...prev,
            check_in_time: result.data?.checkInTime || prev.check_in_time,
            check_out_time: result.data?.checkOutTime || prev.check_out_time,
            booking_limits: {
              earliest_booking_hours: result.data?.bookingLimits?.earliestBookingHours || prev.booking_limits.earliest_booking_hours,
              latest_booking_days: result.data?.bookingLimits?.latestBookingDays || prev.booking_limits.latest_booking_days,
            },
            blackout_dates: result.data?.blackoutDates?.map(bd => ({
              date_from: bd.dateFrom,
              date_to: bd.dateTo || null,
              notes: bd.notes,
            })) ?? prev.blackout_dates,
            cancellation_policy: {
              refund_type: result.data?.cancellationPolicy?.refundType || prev.cancellation_policy.refund_type,
              cancel_before_hours: result.data?.cancellationPolicy?.cancelBeforeHours || prev.cancellation_policy.cancel_before_hours,
              refund_percent: result.data?.cancellationPolicy?.refundPercent || prev.cancellation_policy.refund_percent,
            },
            rescheduling_policy: {
              type: (result.data?.reschedulingPolicy?.type || prev.rescheduling_policy.type) as 'always' | 'allowed_until',
              reschedule_before_hours: result.data?.reschedulingPolicy?.rescheduleBeforeHours || prev.rescheduling_policy.reschedule_before_hours,
            },
          }));
        }
      } catch (e: any) {
        if (!cancelled) {
          setError(e?.message || 'Failed to load hotel availability settings');
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    }

    loadData();
    return () => {
      cancelled = true;
    };
  }, [hasInitial]); // Only run on mount

  // Sync when parent-provided initial changes (e.g., async DB load)
  useEffect(() => {
    if (initial && Object.keys(initial).length > 0) {
      setData(prev => ({
        ...prev,
        ...initial,
        booking_limits: { ...prev.booking_limits, ...(initial.booking_limits || {}) },
        blackout_dates: initial.blackout_dates ?? prev.blackout_dates,
        cancellation_policy: { ...prev.cancellation_policy, ...(initial.cancellation_policy || {}) },
        rescheduling_policy: { ...prev.rescheduling_policy, ...(initial.rescheduling_policy || {}) },
      }));
    }
  }, [initial]);

  const openBlkModal = (index?: number) => {
    if (typeof index === 'number') {
      const blackout = data.blackout_dates[index];
      if (blackout) {
        setBlkIndex(index);
        setBlkForm(blackout);
      }
    } else {
      setBlkIndex(null);
      setBlkForm({ date_from: '', date_to: '', notes: '' });
    }
    setShowBlkModal(true);
  };

  const saveBlkRow = () => {
    if (!blkForm.date_from) {
      setError('Blackout date “from” is required');
      return;
    }
    const next = [...data.blackout_dates];
    const normalized = { date_from: blkForm.date_from, date_to: blkForm.date_to || null, notes: blkForm.notes?.trim() || '' };
    if (blkIndex != null) {
      next[blkIndex] = normalized;
    } else {
      next.push(normalized);
    }
    setData(prev => ({ ...prev, blackout_dates: next }));
    setShowBlkModal(false);
    setBlkIndex(null);
    setBlkForm({ date_from: '', date_to: '', notes: '' });
  };

  const deleteBlkAt = (i: number) => {
    const next = data.blackout_dates.filter((_, idx) => idx !== i);
    setData(prev => ({ ...prev, blackout_dates: next }));
  };

  const renderSummary = () => {
    const cp = data.cancellation_policy;
    const rp = data.rescheduling_policy;
    const bookingWindow = `${data.booking_limits.earliest_booking_hours} hrs – ${data.booking_limits.latest_booking_days} days`;
    const cancelSummary = cp.refund_type === 'none' ? 'No refund' : cp.refund_type === 'free' ? `Free cancellation if canceled ${cp.cancel_before_hours} hrs before check-in` : `${cp.refund_percent}% refund if canceled ${cp.cancel_before_hours} hrs before check-in`;
    const reschedSummary = rp.type === 'always' ? 'Rescheduling allowed anytime' : `Rescheduling allowed up to ${rp.reschedule_before_hours} hrs before check-in`;
    return (
      <div className="rounded-md border border-border bg-muted/40 p-4 text-sm">
        <div>
          Check-in: After
          {data.check_in_time}
        </div>
        <div>
          Check-out: Before
          {data.check_out_time}
        </div>
        <div>
          Booking Window:
          {bookingWindow}
        </div>
        <div>
          Cancellation:
          {cancelSummary}
        </div>
        <div>
          Rescheduling:
          {reschedSummary}
        </div>
      </div>
    );
  };

  return (
    <div className="rounded-lg border border-border bg-card p-6">
      {mode === 'onboarding'
        ? (
            <header className="mb-6">
              <h1 className="text-xl font-semibold text-foreground">{title}</h1>
              <p className="mt-1 text-muted-foreground">Set general rules for bookings and stays. Applies to all room types.</p>
            </header>
          )
        : (
            <h3 className="mb-4 text-lg font-semibold text-foreground">{title}</h3>
          )}

      {/* 1. Check-in / Check-out */}
      <section className="mb-6">
        <h4 className="mb-3 text-sm font-medium text-card-foreground">🕓 Check-in / Check-out</h4>
        <div className="grid gap-4 md:grid-cols-2">
          <div>
            <label className="mb-1 block text-sm font-medium">
              Check-in Time
              <input type="time" value={data.check_in_time} onChange={e => setData(p => ({ ...p, check_in_time: e.target.value }))} className="w-full rounded-md border border-input bg-background px-3 py-2" />
            </label>
          </div>
          <div>
            <label className="mb-1 block text-sm font-medium">
              Check-out Time
              <input type="time" value={data.check_out_time} onChange={e => setData(p => ({ ...p, check_out_time: e.target.value }))} className="w-full rounded-md border border-input bg-background px-3 py-2" />
            </label>
          </div>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">Applies to all room types. Used to determine stay duration and cancellation timeframes.</p>
      </section>

      {/* 2. Booking Limits */}
      <section className="mb-6 border-t pt-4">
        <h4 className="mb-3 text-sm font-medium text-card-foreground">📆 Booking Limits</h4>
        <div className="grid gap-4 md:grid-cols-2">
          <div>
            <span className="mb-1 block text-sm font-medium">Earliest Booking Allowed</span>
            <div className="flex items-center gap-2">
              <input type="number" min={1} value={data.booking_limits.earliest_booking_hours} onChange={e => setData(p => ({ ...p, booking_limits: { ...p.booking_limits, earliest_booking_hours: Number.parseInt(e.target.value || '0', 10) || 0 } }))} className="w-32 rounded-md border border-input bg-background px-3 py-2" />
              <span className="text-sm text-muted-foreground">hours before check-in</span>
            </div>
          </div>
          <div>
            <span className="mb-1 block text-sm font-medium">Latest Booking Allowed</span>
            <div className="flex items-center gap-2">
              <input type="number" min={1} value={data.booking_limits.latest_booking_days} onChange={e => setData(p => ({ ...p, booking_limits: { ...p.booking_limits, latest_booking_days: Number.parseInt(e.target.value || '0', 10) || 0 } }))} className="w-32 rounded-md border border-input bg-background px-3 py-2" />
              <span className="text-sm text-muted-foreground">days in advance</span>
            </div>
          </div>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">Control how far in advance or how close to arrival guests can book.</p>
      </section>

      {/* 3. Blackout Dates & Closures */}
      <section className="mb-6 border-t pt-4">
        <h4 className="mb-3 text-sm font-medium text-card-foreground">🚫 Blackout Dates & Closures</h4>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-muted text-muted-foreground">
              <tr className="border-b border-border">
                <th className="px-3 py-2 text-left font-medium">Date From</th>
                <th className="px-3 py-2 text-left font-medium">Date To</th>
                <th className="px-3 py-2 text-left font-medium">Notes</th>
                <th className="px-3 py-2 text-left font-medium">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {isLoading
                ? (
                    <tr><td colSpan={4} className="px-3 py-4 text-center text-muted-foreground">Loading blackout dates...</td></tr>
                  )
                : data.blackout_dates.length > 0
                  ? data.blackout_dates.map((b, i) => (
                    <tr key={JSON.stringify(b)}>
                      <td className="px-3 py-2 text-card-foreground">{b.date_from}</td>
                      <td className="px-3 py-2 text-card-foreground">{b.date_to || ''}</td>
                      <td className="px-3 py-2 text-card-foreground">{b.notes || ''}</td>
                      <td className="px-3 py-2">
                        <div className="flex gap-2">
                          <button type="button" onClick={() => openBlkModal(i)} className="rounded px-2 py-1 text-sm text-blue-600 hover:bg-blue-50 hover:text-blue-800">Edit</button>
                          <button type="button" onClick={() => deleteBlkAt(i)} className="rounded px-2 py-1 text-sm text-red-600 hover:bg-red-50 hover:text-red-800">Delete</button>
                        </div>
                      </td>
                    </tr>
                  ))
                  : (
                      <tr><td colSpan={4} className="px-3 py-4 text-center text-muted-foreground">No blackout dates</td></tr>
                    )}
            </tbody>
          </table>
        </div>
        <div className="mt-3">
          <button type="button" onClick={() => openBlkModal()} className="inline-flex h-9 items-center justify-center whitespace-nowrap rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90">+ Add Date/Range</button>
        </div>

        {showBlkModal && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
            <div className="mx-4 w-full max-w-md rounded-lg border border-border bg-background p-6">
              <h3 className="mb-4 text-lg font-semibold">{blkIndex != null ? 'Edit Blackout' : 'Add Blackout'}</h3>
              <div className="space-y-4">
                <div>
                  <label className="mb-1 block text-sm font-medium">
                    Date From
                    <input type="date" value={blkForm.date_from} onChange={e => setBlkForm(prev => ({ ...prev, date_from: e.target.value }))} className="w-full rounded-md border border-input bg-background px-3 py-2" />
                  </label>
                </div>
                <div>
                  <label className="mb-1 block text-sm font-medium">
                    Date To (optional)
                    <input type="date" value={blkForm.date_to || ''} onChange={e => setBlkForm(prev => ({ ...prev, date_to: e.target.value || '' }))} className="w-full rounded-md border border-input bg-background px-3 py-2" />
                  </label>
                </div>
                <div>
                  <label className="mb-1 block text-sm font-medium">
                    Notes (optional)
                    <textarea value={blkForm.notes || ''} onChange={e => setBlkForm(prev => ({ ...prev, notes: e.target.value }))} className="w-full rounded-md border border-input bg-background px-3 py-2" rows={3} />
                  </label>
                </div>
              </div>
              <div className="mt-6 flex gap-3">
                <button type="button" onClick={saveBlkRow} className="flex-1 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90">{blkIndex != null ? 'Update' : 'Add'}</button>
                <button type="button" onClick={() => setShowBlkModal(false)} className="flex-1 rounded-md bg-secondary px-4 py-2 text-sm font-medium text-secondary-foreground hover:bg-secondary/80">Cancel</button>
              </div>
            </div>
          </div>
        )}

        <p className="mt-2 text-xs text-muted-foreground">Block dates when your property isn’t accepting bookings (e.g., renovations, full property buyouts).</p>
      </section>

      {/* 4. Cancellation Rules */}
      <section className="mb-6 border-t pt-4">
        <h4 className="mb-3 text-sm font-medium text-card-foreground">💸 Cancellation Rules</h4>
        <div className="grid gap-4 md:grid-cols-3">
          <div>
            <span className="mb-1 block text-sm font-medium">Policy Type</span>
            <div className="flex flex-col gap-2 text-sm">
              <label className="inline-flex items-center gap-2">
                <input type="radio" name="refundType" checked={data.cancellation_policy.refund_type === 'free'} onChange={() => setData(p => ({ ...p, cancellation_policy: { ...p.cancellation_policy, refund_type: 'free' } }))} />
                Free cancellation
              </label>
              <label className="inline-flex items-center gap-2">
                <input type="radio" name="refundType" checked={data.cancellation_policy.refund_type === 'partial'} onChange={() => setData(p => ({ ...p, cancellation_policy: { ...p.cancellation_policy, refund_type: 'partial' } }))} />
                Partial refund
              </label>
              <label className="inline-flex items-center gap-2">
                <input type="radio" name="refundType" checked={data.cancellation_policy.refund_type === 'none'} onChange={() => setData(p => ({ ...p, cancellation_policy: { ...p.cancellation_policy, refund_type: 'none' } }))} />
                No refund
              </label>
            </div>
          </div>

          {(data.cancellation_policy.refund_type === 'free' || data.cancellation_policy.refund_type === 'partial') && (
            <div>
              <span className="mb-1 block text-sm font-medium">Cancel Before</span>
              <div className="flex items-center gap-2">
                <input type="number" min={1} value={data.cancellation_policy.cancel_before_hours ?? 1} onChange={e => setData(p => ({ ...p, cancellation_policy: { ...p.cancellation_policy, cancel_before_hours: Number.parseInt(e.target.value || '0', 10) || 0 } }))} className="w-32 rounded-md border border-input bg-background px-3 py-2" />
                <span className="text-sm text-muted-foreground">hours before check-in</span>
              </div>
            </div>
          )}

          {data.cancellation_policy.refund_type === 'partial' && (
            <div>
              <span className="mb-1 block text-sm font-medium">Refund Amount</span>
              <div className="flex items-center gap-2">
                <input type="number" min={0} max={100} value={data.cancellation_policy.refund_percent ?? 0} onChange={e => setData(p => ({ ...p, cancellation_policy: { ...p.cancellation_policy, refund_percent: Number.parseInt(e.target.value || '0', 10) || 0 } }))} className="w-24 rounded-md border border-input bg-background px-3 py-2" />
                <span className="text-sm text-muted-foreground">% of reservation fee</span>
              </div>
            </div>
          )}
        </div>
        <p className="mt-2 text-xs text-muted-foreground">Define how and when guests can cancel bookings and how much is refunded.</p>
      </section>

      {/* 5. Rescheduling Rules */}
      <section className="mb-6 border-t pt-4">
        <h4 className="mb-3 text-sm font-medium text-card-foreground">🔁 Rescheduling Policy</h4>
        <div className="grid gap-4 md:grid-cols-2">
          <div>
            <span className="mb-1 block text-sm font-medium">Rescheduling Policy</span>
            <div className="flex flex-col gap-2 text-sm">
              <label className="inline-flex items-center gap-2">
                <input type="radio" name="resType" checked={data.rescheduling_policy.type === 'always'} onChange={() => setData(p => ({ ...p, rescheduling_policy: { type: 'always' } }))} />
                Always allowed
              </label>
              <label className="inline-flex items-center gap-2">
                <input type="radio" name="resType" checked={data.rescheduling_policy.type === 'allowed_until'} onChange={() => setData(p => ({ ...p, rescheduling_policy: { type: 'allowed_until', reschedule_before_hours: p.rescheduling_policy.reschedule_before_hours ?? 24 } }))} />
                Allowed until X hours before check-in
              </label>
            </div>
          </div>

          {data.rescheduling_policy.type === 'allowed_until' && (
            <div>
              <span className="mb-1 block text-sm font-medium">Reschedule Limit (hours)</span>
              <div className="flex items-center gap-2">
                <input type="number" min={1} value={data.rescheduling_policy.reschedule_before_hours ?? 24} onChange={e => setData(p => ({ ...p, rescheduling_policy: { ...p.rescheduling_policy, reschedule_before_hours: Number.parseInt(e.target.value || '0', 10) || 0 } }))} className="w-32 rounded-md border border-input bg-background px-3 py-2" />
                <span className="text-sm text-muted-foreground">hours before check-in</span>
              </div>
            </div>
          )}
        </div>
        <p className="mt-2 text-xs text-muted-foreground">Set how close to check-in guests can change their booking dates.</p>
      </section>

      {/* 6. Policy Summary */}
      <section className="mb-6 border-t pt-4">
        <h4 className="mb-3 text-sm font-medium text-card-foreground">📋 Policy Summary</h4>
        {renderSummary()}
      </section>

      {mode === 'settings' && (
        <div className="mt-6 flex items-center gap-3">
          <button type="button" onClick={save} disabled={isSaving || isLoading} className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-secondary px-4 py-2 text-sm font-medium text-secondary-foreground hover:bg-secondary/80 disabled:cursor-not-allowed disabled:opacity-50">
            {isSaving ? 'Saving…' : 'Save Changes'}
          </button>
        </div>
      )}

      {error && <div className="mt-3 text-sm text-red-600">{error}</div>}
      {success && <div className="mt-3 text-sm text-green-600">{success}</div>}
    </div>
  );
}
