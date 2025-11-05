'use client';

import React, { useEffect, useRef, useState } from 'react';

type Mode = 'onboarding' | 'settings';

// Data interfaces
export interface BusinessHourRow {
  dayOfWeek: number; // 0..6
  isOpen: boolean;
  startTime: string;
  endTime: string;
}

export interface BookingRules {
  earliestBookingValue: number;
  earliestBookingUnit: 'hours' | 'days';
  latestBookingValue: number;
  latestBookingUnit: 'days' | 'weeks' | 'months';
}

export interface HolidayRow {
  date: string;
  notes: string;
}

export interface StaffMember {
  name: string;
  role: string;
  workStart: string;
  workEnd: string;
  breakStart: string;
  breakEnd: string;
  available: boolean;
}

export interface CancellationRules {
  policy: 'free' | 'partial' | 'none';
  timeLimit: number;
  refundPercentage: number;
  reschedulingPolicy: 'allowed' | 'timeLimit' | 'notAllowed';
  reschedulingTimeLimit: number;
}

export interface GeneralAvailabilityData {
  businessHours: BusinessHourRow[];
  bookingRules: BookingRules;
  holidays: HolidayRow[];
  staff: StaffMember[];
  cancellationRules: CancellationRules;
}

interface GeneralAvailabilityFormProps {
  mode?: Mode;
  initial?: Partial<GeneralAvailabilityData>;
  onSubmit?: (data: GeneralAvailabilityData) => Promise<void> | void;
  onRegisterSubmit?: (submit: () => void) => void; // allows parent to place Save button outside
}

// Default values
const defaultWeek: BusinessHourRow[] = Array.from({ length: 7 }, (_, i) => ({
  dayOfWeek: i,
  isOpen: i >= 1 && i <= 5, // Mon-Fri open by default
  startTime: '09:00',
  endTime: '17:00',
}));

const defaultData: GeneralAvailabilityData = {
  businessHours: defaultWeek,
  bookingRules: {
    earliestBookingValue: 2,
    earliestBookingUnit: 'hours',
    latestBookingValue: 30,
    latestBookingUnit: 'days',
  },
  holidays: [],
  staff: [],
  cancellationRules: {
    policy: 'free',
    timeLimit: 24,
    refundPercentage: 50,
    reschedulingPolicy: 'allowed',
    reschedulingTimeLimit: 4,
  },
};

export default function GeneralAvailabilityForm(props: GeneralAvailabilityFormProps) {
  const { mode = 'settings', initial, onSubmit, onRegisterSubmit } = props;

  // Unified state
  const [data, setData] = useState<GeneralAvailabilityData>(() => ({
    ...defaultData,
    ...initial,
    businessHours: initial?.businessHours || defaultData.businessHours,
    bookingRules: { ...defaultData.bookingRules, ...(initial?.bookingRules || {}) },
    holidays: initial?.holidays || defaultData.holidays,
    staff: initial?.staff || defaultData.staff,
    cancellationRules: { ...defaultData.cancellationRules, ...(initial?.cancellationRules || {}) },
  }));
  const [isLoading, setIsLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  // Modal states for Holidays and Staff
  const [showHolidayModal, setShowHolidayModal] = useState(false);
  const [editingHolidayIndex, setEditingHolidayIndex] = useState<number | null>(null);
  const [holidayForm, setHolidayForm] = useState<HolidayRow>({ date: '', notes: '' });

  const [showStaffModal, setShowStaffModal] = useState(false);
  const [editingStaffIndex, setEditingStaffIndex] = useState<number | null>(null);
  const [staffForm, setStaffForm] = useState<StaffMember>({
    name: '',
    role: '',
    workStart: '',
    workEnd: '',
    breakStart: '',
    breakEnd: '',
    available: true,
  });

  // Load all data on mount
  useEffect(() => {
    let cancelled = false;

    async function loadAll() {
      setIsLoading(true);
      try {
        // Load all in parallel
        const [businessHoursMod, bookingRulesMod, holidaysMod, staffMod, cancellationMod] = await Promise.all([
          import('@/app/actions/business-hours'),
          import('@/app/actions/booking-rules'),
          import('@/app/actions/holidays'),
          import('@/app/actions/staff'),
          import('@/app/actions/cancellation-rules'),
        ]);

        const [businessHoursRes, bookingRulesRes, holidaysRes, staffRes, cancellationRes] = await Promise.all([
          businessHoursMod.loadBusinessHours(),
          bookingRulesMod.loadBookingRules(),
          holidaysMod.loadHolidays(),
          staffMod.loadStaff(),
          cancellationMod.getCancellationRules(),
        ]);

        if (cancelled) return;

        // Business Hours
        let businessHours = defaultWeek;
        if (businessHoursRes?.success && businessHoursRes.data) {
          const normalized = (businessHoursRes.data || []).map((h: any) => ({
            dayOfWeek: h.dayOfWeek,
            isOpen: !!h.isOpen,
            startTime: h.startTime || '09:00',
            endTime: h.endTime || '17:00',
          }));
          if (normalized.length >= 7) {
            businessHours = [...normalized].sort((a, b) => a.dayOfWeek - b.dayOfWeek);
          } else if (normalized.length > 0) {
            businessHours = Array.from({ length: 7 }, (_, i) => {
              const existing = normalized.find((n: any) => n.dayOfWeek === i);
              return existing || defaultWeek[i];
            }) as BusinessHourRow[];
          }
        }

        // Booking Rules
        const bookingRules: BookingRules = bookingRulesRes?.success && bookingRulesRes.data
          ? {
              earliestBookingValue: bookingRulesRes.data.earliestBookingValue ?? 2,
              earliestBookingUnit: (bookingRulesRes.data.earliestBookingUnit || 'hours') as 'hours' | 'days',
              latestBookingValue: bookingRulesRes.data.latestBookingValue ?? 30,
              latestBookingUnit: (bookingRulesRes.data.latestBookingUnit || 'days') as 'days' | 'weeks' | 'months',
            }
          : defaultData.bookingRules;

        // Holidays - normalize notes from null to empty string
        const holidays: HolidayRow[] = holidaysRes?.success
          ? (holidaysRes.data || []).map((h: any) => ({ date: h.date, notes: h.notes || '' }))
          : [];

        // Staff - normalize nullable fields
        const staff: StaffMember[] = staffRes?.success
          ? (staffRes.data || []).map((s: any) => ({
              name: s.name,
              role: s.role,
              workStart: s.workStart || '',
              workEnd: s.workEnd || '',
              breakStart: s.breakStart || '',
              breakEnd: s.breakEnd || '',
              available: s.available ?? true,
            }))
          : [];

        // Cancellation Rules
        const cancellationRules = cancellationRes?.success && cancellationRes.data
          ? (cancellationRes.data as CancellationRules)
          : defaultData.cancellationRules;

        setData({
          businessHours,
          bookingRules,
          holidays,
          staff,
          cancellationRules,
        });
      } catch (e: any) {
        if (!cancelled) setError(e?.message || 'Failed to load availability settings');
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    }

    loadAll();
    return () => {
      cancelled = true;
    };
  }, []);

  // Validation function
  const validate = () => {
    // Validate business hours - at least one day should be open
    const hasOpenDay = data.businessHours.some(h => h.isOpen);
    if (!hasOpenDay) return 'At least one day must be open for business hours';
    
    // Validate booking rules
    if (!data.bookingRules.earliestBookingValue || data.bookingRules.earliestBookingValue < 0) {
      return 'Earliest booking value must be at least 0';
    }
    if (!data.bookingRules.latestBookingValue || data.bookingRules.latestBookingValue < 1) {
      return 'Latest booking value must be at least 1';
    }
    
    // Validate cancellation rules
    if (!data.cancellationRules.timeLimit || data.cancellationRules.timeLimit < 0) {
      return 'Cancellation time limit must be at least 0';
    }
    if (data.cancellationRules.policy === 'partial') {
      if (data.cancellationRules.refundPercentage < 0 || data.cancellationRules.refundPercentage > 100) {
        return 'Refund percentage must be between 0 and 100';
      }
    }
    if (data.cancellationRules.reschedulingPolicy !== 'allowed' && 
        (!data.cancellationRules.reschedulingTimeLimit || data.cancellationRules.reschedulingTimeLimit < 1)) {
      return 'Rescheduling time limit must be at least 1 hour';
    }
    
    return null;
  };

  // Unified save function
  const save = async () => {
    setError(null);
    setSuccess(null);
    
    // Validate before saving
    const validationError = validate();
    if (validationError) {
      setError(validationError);
      return;
    }
    
    setIsSaving(true);
    try {
      // If onSubmit is provided (onboarding mode), use it
      if (onSubmit) {
        await onSubmit(data);
        setSuccess('Saved successfully');
        return;
      }
      
      // Otherwise, save directly (settings mode)
      // Save all in parallel
      const [businessHoursMod, bookingRulesMod, holidaysMod, staffMod, cancellationMod] = await Promise.all([
        import('@/app/actions/business-hours'),
        import('@/app/actions/booking-rules'),
        import('@/app/actions/holidays'),
        import('@/app/actions/staff'),
        import('@/app/actions/cancellation-rules'),
      ]);

      await Promise.all([
        businessHoursMod.saveBusinessHours(data.businessHours),
        bookingRulesMod.saveBookingRules(data.bookingRules).then(r => {
          if (!r.success) throw new Error(r.error || 'Failed to save booking rules');
        }),
        holidaysMod.saveHolidays(data.holidays),
        staffMod.saveStaff(data.staff),
        cancellationMod.saveCancellationRules(data.cancellationRules).then(r => {
          if (!r.success) throw new Error(r.error || 'Failed to save cancellation rules');
        }),
      ]);

      setSuccess('All settings saved successfully');
    } catch (e: any) {
      setError(e?.message || 'Failed to save settings');
    } finally {
      setIsSaving(false);
    }
  };

  // Expose save to parent with a stable wrapper to avoid render loops
  const saveInvokerRef = useRef<() => void>(() => {});
  saveInvokerRef.current = () => { void save(); };
  React.useEffect(() => {
    if (onRegisterSubmit) {
      const stableInvoker = () => saveInvokerRef.current();
      onRegisterSubmit(stableInvoker);
    }
    // Only register once
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onRegisterSubmit]);

  // Sync when parent-provided initial changes (e.g., async DB load)
  useEffect(() => {
    if (initial && Object.keys(initial).length > 0) {
      setData(prev => ({
        ...prev,
        ...initial,
        businessHours: initial.businessHours ?? prev.businessHours,
        bookingRules: { ...prev.bookingRules, ...(initial.bookingRules || {}) },
        holidays: initial.holidays ?? prev.holidays,
        staff: initial.staff ?? prev.staff,
        cancellationRules: { ...prev.cancellationRules, ...(initial.cancellationRules || {}) },
      }));
    }
  }, [initial]);

  // Business Hours handlers
  const setBusinessHourRow = (index: number, patch: Partial<BusinessHourRow>) => {
    const updated = [...data.businessHours];
    if (updated[index]) {
      updated[index] = { ...updated[index], ...patch } as BusinessHourRow;
      setData(prev => ({ ...prev, businessHours: updated }));
    }
  };

  // Booking Rules handlers
  const updateBookingRule = <K extends keyof BookingRules>(key: K, value: BookingRules[K]) => {
    setData(prev => ({ ...prev, bookingRules: { ...prev.bookingRules, [key]: value } }));
  };

  // Holidays handlers
  const openHolidayModal = () => {
    setHolidayForm({ date: '', notes: '' });
    setEditingHolidayIndex(null);
    setShowHolidayModal(true);
  };

  const editHoliday = (i: number) => {
    const holiday = data.holidays[i];
    if (!holiday) return;
    setEditingHolidayIndex(i);
    setHolidayForm(holiday);
    setShowHolidayModal(true);
  };

  const saveHolidayRow = () => {
    const updated = editingHolidayIndex !== null
      ? data.holidays.map((r, i) => (i === editingHolidayIndex ? holidayForm : r))
      : [...data.holidays, holidayForm];
    setData(prev => ({ ...prev, holidays: updated }));
    setShowHolidayModal(false);
    setEditingHolidayIndex(null);
    setHolidayForm({ date: '', notes: '' });
  };

  const deleteHoliday = (i: number) => {
    setData(prev => ({ ...prev, holidays: prev.holidays.filter((_, idx) => idx !== i) }));
  };

  // Staff handlers
  const setStaffField = (k: keyof StaffMember, v: any) => {
    setStaffForm(prev => ({ ...prev, [k]: v }));
  };

  const openStaffModal = () => {
    setStaffForm({ name: '', role: '', workStart: '', workEnd: '', breakStart: '', breakEnd: '', available: true });
    setEditingStaffIndex(null);
    setShowStaffModal(true);
  };

  const editStaff = (i: number) => {
    const staffMember = data.staff[i];
    if (!staffMember) return;
    setEditingStaffIndex(i);
    setStaffForm(staffMember);
    setShowStaffModal(true);
  };

  const saveStaffRow = () => {
    const updated = editingStaffIndex !== null
      ? data.staff.map((r, i) => (i === editingStaffIndex ? staffForm : r))
      : [...data.staff, staffForm];
    setData(prev => ({ ...prev, staff: updated }));
    setShowStaffModal(false);
    setEditingStaffIndex(null);
  };

  const deleteStaff = (i: number) => {
    setData(prev => ({ ...prev, staff: prev.staff.filter((_, idx) => idx !== i) }));
  };

  // Cancellation Rules handlers
  const updateCancellationRule = <K extends keyof CancellationRules>(key: K, value: CancellationRules[K]) => {
    setData(prev => ({ ...prev, cancellationRules: { ...prev.cancellationRules, [key]: value } }));
  };

  const dayName = (i: number) => ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][i];

  return (
    <div className="space-y-6">
      {mode === 'onboarding' && (
        <header className="mb-6">
          <h1 className="text-xl font-semibold">Step 3: Configure Availability & Booking Rules</h1>
          <p className="text-muted-foreground mt-1">Set business hours, booking limits, holidays, staff schedules, and leaves.</p>
        </header>
      )}

      {/* Business Hours */}
      <div className="bg-card rounded-lg border border-border p-6 md:p-8">
        <h3 className="text-lg font-semibold text-foreground mb-4">Business Hours</h3>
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
              ) : data.businessHours.length > 0 ? (
                data.businessHours.map((h, i) => (
                  <tr key={h.dayOfWeek}>
                    <td className="px-3 py-2">{dayName(h.dayOfWeek)}</td>
                    <td className="px-3 py-2">
                      <input type="checkbox" className="h-4 w-4" checked={h.isOpen} onChange={(e) => setBusinessHourRow(i, { isOpen: e.target.checked })} />
                    </td>
                    <td className="px-3 py-2">
                      <input type="time" value={h.startTime} onChange={(e) => setBusinessHourRow(i, { startTime: e.target.value })} className="rounded-lg border border-slate-300 px-2 py-1 text-sm" />
                    </td>
                    <td className="px-3 py-2">
                      <input type="time" value={h.endTime} onChange={(e) => setBusinessHourRow(i, { endTime: e.target.value })} className="rounded-lg border border-slate-300 px-2 py-1 text-sm" />
                    </td>
                  </tr>
                ))
              ) : (
                <tr><td colSpan={4} className="px-3 py-2 text-center text-muted-foreground">No business hours configured</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Booking Limits */}
      <div className="bg-card rounded-lg border border-border p-6 md:p-8">
        <h3 className="text-lg font-semibold text-foreground mb-4">Booking Limits</h3>
        <div className="grid md:grid-cols-2 gap-5">
          <div>
            <label className="block text-sm font-medium text-card-foreground">Earliest booking allowed</label>
            <div className="mt-2 flex items-center gap-2">
              <input
                type="number"
                value={data.bookingRules.earliestBookingValue}
                min={0}
                onChange={(e) => updateBookingRule('earliestBookingValue', parseInt(e.target.value) || 0)}
                className="w-24 rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              />
              <select
                value={data.bookingRules.earliestBookingUnit}
                onChange={(e) => updateBookingRule('earliestBookingUnit', e.target.value as 'hours' | 'days')}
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
                value={data.bookingRules.latestBookingValue}
                min={1}
                onChange={(e) => updateBookingRule('latestBookingValue', parseInt(e.target.value) || 0)}
                className="w-24 rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              />
              <select
                value={data.bookingRules.latestBookingUnit}
                onChange={(e) => updateBookingRule('latestBookingUnit', e.target.value as 'days' | 'weeks' | 'months')}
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
      </div>

      {/* Special Closures & Holidays */}
      <div className="bg-card rounded-lg border border-border p-6 md:p-8">
        <h3 className="text-lg font-semibold text-foreground mb-4">Special Closures & Holidays</h3>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-muted text-muted-foreground">
              <tr className="border-b border-border">
                <th className="text-left font-medium px-3 py-2">Date</th>
                <th className="text-left font-medium px-3 py-2">Notes</th>
                <th className="text-left font-medium px-3 py-2">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {isLoading ? (
                <tr><td colSpan={3} className="px-3 py-2 text-center text-muted-foreground">Loading holidays...</td></tr>
              ) : data.holidays.length > 0 ? (
                data.holidays.map((r, i) => (
                  <tr key={`${r.date}-${i}`}>
                    <td className="px-3 py-2 text-card-foreground">{r.date}</td>
                    <td className="px-3 py-2 text-card-foreground">{r.notes}</td>
                    <td className="px-3 py-2">
                      <div className="flex gap-2">
                        <button onClick={() => editHoliday(i)} className="text-blue-600 hover:text-blue-800 text-sm px-2 py-1 rounded hover:bg-blue-50">Edit</button>
                        <button onClick={() => deleteHoliday(i)} className="text-red-600 hover:text-red-800 text-sm px-2 py-1 rounded hover:bg-red-50">Delete</button>
                      </div>
                    </td>
                  </tr>
                ))
              ) : (
                <tr><td colSpan={3} className="px-3 py-2 text-center text-muted-foreground">No holidays configured</td></tr>
              )}
            </tbody>
          </table>
        </div>
        <div className="mt-6">
          <button onClick={openHolidayModal} className="inline-flex items-center justify-center whitespace-nowrap rounded-md text-sm font-medium ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 bg-primary text-primary-foreground hover:bg-primary/90 h-10 px-4 py-2">+ Add Holiday</button>
        </div>
      </div>

      {/* Staff Availability */}
      <div className="bg-card rounded-lg border border-border p-6 md:p-8">
        <h3 className="text-lg font-semibold text-foreground mb-4">Staff</h3>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-muted text-muted-foreground">
              <tr className="border-b border-border">
                <th className="text-left font-medium px-3 py-2">Name</th>
                <th className="text-left font-medium px-3 py-2">Role</th>
                <th className="text-left font-medium px-3 py-2">Working Hours</th>
                <th className="text-left font-medium px-3 py-2">Breaks</th>
                <th className="text-left font-medium px-3 py-2">Available</th>
                <th className="text-left font-medium px-3 py-2">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {isLoading ? (
                <tr><td colSpan={6} className="px-3 py-2 text-center text-muted-foreground">Loading staff...</td></tr>
              ) : data.staff.length > 0 ? (
                data.staff.map((m, i) => (
                  <tr key={`${m.name}-${i}`}>
                    <td className="px-3 py-2 text-card-foreground">{m.name}</td>
                    <td className="px-3 py-2 text-card-foreground">{m.role}</td>
                    <td className="px-3 py-2 text-card-foreground">{m.workStart}–{m.workEnd}</td>
                    <td className="px-3 py-2 text-card-foreground">{m.breakStart && m.breakEnd ? `${m.breakStart}–${m.breakEnd}` : ''}</td>
                    <td className="px-3 py-2">
                      <span className={`inline-flex items-center px-2 py-1 rounded-full text-xs font-medium ${m.available ? 'bg-green-100 text-green-800' : 'bg-red-100 text-red-800'}`}>{m.available ? 'Available' : 'Unavailable'}</span>
                    </td>
                    <td className="px-3 py-2">
                      <div className="flex gap-2">
                        <button onClick={() => editStaff(i)} className="text-blue-600 hover:text-blue-800 text-sm px-2 py-1 rounded hover:bg-blue-50">Edit</button>
                        <button onClick={() => deleteStaff(i)} className="text-red-600 hover:text-red-800 text-sm px-2 py-1 rounded hover:bg-red-50">Delete</button>
                      </div>
                    </td>
                  </tr>
                ))
              ) : (
                <tr><td colSpan={6} className="px-3 py-2 text-center text-muted-foreground">No staff members configured</td></tr>
              )}
            </tbody>
          </table>
        </div>
        <div className="mt-6">
          <button onClick={openStaffModal} className="inline-flex items-center justify-center whitespace-nowrap rounded-md text-sm font-medium ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 bg-primary text-primary-foreground hover:bg-primary/90 h-10 px-4 py-2">+ Add Staff</button>
        </div>
      </div>

      {/* Cancellation Rules */}
      <div className="bg-card rounded-lg border border-border p-6 md:p-8">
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
                  checked={data.cancellationRules.policy === 'free'}
                  onChange={(e) => updateCancellationRule('policy', e.target.value as 'free' | 'partial' | 'none')}
                  className="h-4 w-4 text-primary focus:ring-primary border-gray-300"
                />
                <span className="text-sm text-card-foreground">Free cancellation</span>
              </label>
              <label className="flex items-center space-x-3 cursor-pointer">
                <input
                  type="radio"
                  name="cancellationPolicy"
                  value="partial"
                  checked={data.cancellationRules.policy === 'partial'}
                  onChange={(e) => updateCancellationRule('policy', e.target.value as 'free' | 'partial' | 'none')}
                  className="h-4 w-4 text-primary focus:ring-primary border-gray-300"
                />
                <span className="text-sm text-card-foreground">Partial refund</span>
              </label>
              <label className="flex items-center space-x-3 cursor-pointer">
                <input
                  type="radio"
                  name="cancellationPolicy"
                  value="none"
                  checked={data.cancellationRules.policy === 'none'}
                  onChange={(e) => updateCancellationRule('policy', e.target.value as 'free' | 'partial' | 'none')}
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
                value={data.cancellationRules.timeLimit}
                min={0}
                max={168}
                onChange={(e) => updateCancellationRule('timeLimit', parseInt(e.target.value) || 0)}
                className="w-20 rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              />
              <span className="text-sm text-muted-foreground">hours before appointment</span>
            </div>
          </div>

          {/* Refund Percentage - Only show if partial refund is selected */}
          {data.cancellationRules.policy === 'partial' && (
            <div>
              <label className="block text-sm font-medium text-card-foreground mb-2">💸 Refund Amount</label>
              <div className="flex items-center gap-3">
                <input
                  type="range"
                  min="0"
                  max="100"
                  value={data.cancellationRules.refundPercentage}
                  onChange={(e) => updateCancellationRule('refundPercentage', parseInt(e.target.value))}
                  className="flex-1 h-2 bg-gray-200 rounded-lg appearance-none cursor-pointer"
                />
                <span className="text-sm font-medium text-card-foreground min-w-[3rem]">
                  {data.cancellationRules.refundPercentage}%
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
                  checked={data.cancellationRules.reschedulingPolicy === 'allowed'}
                  onChange={(e) => updateCancellationRule('reschedulingPolicy', e.target.value as 'allowed' | 'timeLimit' | 'notAllowed')}
                  className="h-4 w-4 text-primary focus:ring-primary border-gray-300"
                />
                <span className="text-sm text-card-foreground">Always allowed</span>
              </label>
              <label className="flex items-center space-x-3 cursor-pointer">
                <input
                  type="radio"
                  name="reschedulingPolicy"
                  value="timeLimit"
                  checked={data.cancellationRules.reschedulingPolicy === 'timeLimit'}
                  onChange={(e) => updateCancellationRule('reschedulingPolicy', e.target.value as 'allowed' | 'timeLimit' | 'notAllowed')}
                  className="h-4 w-4 text-primary focus:ring-primary border-gray-300"
                />
                <span className="text-sm text-card-foreground">Allowed until X hours before appointment</span>
              </label>
              <label className="flex items-center space-x-3 cursor-pointer">
                <input
                  type="radio"
                  name="reschedulingPolicy"
                  value="notAllowed"
                  checked={data.cancellationRules.reschedulingPolicy === 'notAllowed'}
                  onChange={(e) => updateCancellationRule('reschedulingPolicy', e.target.value as 'allowed' | 'timeLimit' | 'notAllowed')}
                  className="h-4 w-4 text-primary focus:ring-primary border-gray-300"
                />
                <span className="text-sm text-card-foreground">Disallowed within X hours of appointment</span>
              </label>
            </div>

            {/* Rescheduling Time Limit - Only show if timeLimit or notAllowed is selected */}
            {(data.cancellationRules.reschedulingPolicy === 'timeLimit' || data.cancellationRules.reschedulingPolicy === 'notAllowed') && (
              <div className="mt-4">
                <label className="block text-sm font-medium text-card-foreground mb-2">🕒 Time Limits</label>
                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    value={data.cancellationRules.reschedulingTimeLimit}
                    min={1}
                    max={168}
                    onChange={(e) => updateCancellationRule('reschedulingTimeLimit', parseInt(e.target.value) || 1)}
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
                  data.cancellationRules.policy === 'free' && `Customers can cancel for free up to ${data.cancellationRules.timeLimit} hours before the appointment.`
                }
                {data.cancellationRules.policy === 'partial' && `Customers will receive ${data.cancellationRules.refundPercentage}% refund of their reservation fee if they cancel within ${data.cancellationRules.timeLimit} hours of the appointment.`}
                {data.cancellationRules.policy === 'none' && `No refunds will be given for cancellations within ${data.cancellationRules.timeLimit} hours of the appointment.`}
              </p>
              <p className="text-sm text-muted-foreground">
                <strong>Rescheduling:</strong> {
                  data.cancellationRules.reschedulingPolicy === 'allowed' && 'Customers can change their appointment time anytime.'
                }
                {data.cancellationRules.reschedulingPolicy === 'timeLimit' && `Customers can change their appointment time up to ${data.cancellationRules.reschedulingTimeLimit} hours before it starts.`}
                {data.cancellationRules.reschedulingPolicy === 'notAllowed' && `Customers cannot change their appointment time within ${data.cancellationRules.reschedulingTimeLimit} hours of it starting.`}
              </p>
            </div>
          </div>
        </div>
      </div>

      {/* Unified Save Button */}
      {mode === 'settings' && (
        <div className="mt-6 flex items-center gap-3">
          <button onClick={save} disabled={isSaving || isLoading} className="inline-flex items-center justify-center whitespace-nowrap rounded-md text-sm font-medium bg-secondary text-secondary-foreground hover:bg-secondary/80 h-10 px-4 py-2 disabled:opacity-50 disabled:cursor-not-allowed">
            {isSaving ? 'Saving…' : 'Save All Changes'}
          </button>
        </div>
      )}

      {error && <div className="mt-3 text-sm text-red-600">{error}</div>}
      {success && <div className="mt-3 text-sm text-green-600">{success}</div>}

      {/* Holiday Modal */}
      {showHolidayModal && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-background rounded-lg border border-border p-6 w-full max-w-md mx-4">
            <h3 className="text-lg font-semibold mb-4">{editingHolidayIndex !== null ? 'Edit Holiday' : 'Add New Holiday'}</h3>
            <div className="space-y-4">
              <div>
                <label className="block text-sm font-medium mb-1">Date</label>
                <input type="date" value={holidayForm.date} onChange={(e) => setHolidayForm(prev => ({ ...prev, date: e.target.value }))} className="w-full px-3 py-2 border border-input rounded-md bg-background" />
              </div>
              <div>
                <label className="block text-sm font-medium mb-1">Notes</label>
                <textarea value={holidayForm.notes} onChange={(e) => setHolidayForm(prev => ({ ...prev, notes: e.target.value }))} className="w-full px-3 py-2 border border-input rounded-md bg-background" placeholder="Enter holiday description" rows={3} />
              </div>
            </div>
            <div className="flex gap-3 mt-6">
              <button onClick={saveHolidayRow} className="flex-1 bg-primary text-primary-foreground hover:bg-primary/90 px-4 py-2 rounded-md text-sm font-medium">{editingHolidayIndex !== null ? 'Update Holiday' : 'Add Holiday'}</button>
              <button onClick={() => setShowHolidayModal(false)} className="flex-1 bg-secondary text-secondary-foreground hover:bg-secondary/80 px-4 py-2 rounded-md text-sm font-medium">Cancel</button>
            </div>
          </div>
        </div>
      )}

      {/* Staff Modal */}
      {showStaffModal && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-background rounded-lg border border-border p-6 w-full max-w-lg mx-4 max-h-[90vh] overflow-y-auto">
            <h3 className="text-lg font-semibold mb-4">{editingStaffIndex !== null ? 'Edit Staff Member' : 'Add New Staff Member'}</h3>
            <div className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium mb-1">Name</label>
                  <input type="text" value={staffForm.name} onChange={(e) => setStaffField('name', e.target.value)} className="w-full px-3 py-2 border border-input rounded-md bg-background" placeholder="Enter staff name" />
                </div>
                <div>
                  <label className="block text-sm font-medium mb-1">Role</label>
                  <input type="text" value={staffForm.role} onChange={(e) => setStaffField('role', e.target.value)} className="w-full px-3 py-2 border border-input rounded-md bg-background" placeholder="Stylist" />
                </div>
              </div>
              <div>
                <label className="block text-sm font-medium mb-1">Working Hours</label>
                <div className="flex items-center gap-2">
                  <input type="time" value={staffForm.workStart} onChange={(e) => setStaffField('workStart', e.target.value)} className="flex-1 px-3 py-2 border border-input rounded-md bg-background" />
                  <span className="text-muted-foreground">to</span>
                  <input type="time" value={staffForm.workEnd} onChange={(e) => setStaffField('workEnd', e.target.value)} className="flex-1 px-3 py-2 border border-input rounded-md bg-background" />
                </div>
              </div>
              <div>
                <label className="block text-sm font-medium mb-1">Break Hours</label>
                <div className="flex items-center gap-2">
                  <input type="time" value={staffForm.breakStart} onChange={(e) => setStaffField('breakStart', e.target.value)} className="flex-1 px-3 py-2 border border-input rounded-md bg-background" />
                  <span className="text-muted-foreground">to</span>
                  <input type="time" value={staffForm.breakEnd} onChange={(e) => setStaffField('breakEnd', e.target.value)} className="flex-1 px-3 py-2 border border-input rounded-md bg-background" />
                </div>
              </div>
              <div>
                <label className="flex items-center gap-2 text-sm font-medium">
                  <input type="checkbox" checked={staffForm.available} onChange={(e) => setStaffField('available', e.target.checked)} className="h-4 w-4 rounded border-input" />
                  Available for bookings
                </label>
              </div>
            </div>
            <div className="flex gap-3 mt-6">
              <button onClick={saveStaffRow} className="flex-1 bg-primary text-primary-foreground hover:bg-primary/90 px-4 py-2 rounded-md text-sm font-medium">{editingStaffIndex !== null ? 'Update Staff' : 'Add Staff'}</button>
              <button onClick={() => setShowStaffModal(false)} className="flex-1 bg-secondary text-secondary-foreground hover:bg-secondary/80 px-4 py-2 rounded-md text-sm font-medium">Cancel</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
