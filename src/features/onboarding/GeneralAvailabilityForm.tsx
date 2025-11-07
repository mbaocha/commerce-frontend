'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Switch } from '@/components/ui/switch';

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
  onRegisterSubmit?: (submit: () => void) => void;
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

// Utility functions
const normalizeBusinessHours = (hours: any[] | null): BusinessHourRow[] => {
  if (!hours || hours.length === 0) return defaultWeek;
  
  const normalized = hours.map((h: any) => ({
    dayOfWeek: h.dayOfWeek,
    isOpen: !!h.isOpen,
    startTime: h.startTime || '09:00',
    endTime: h.endTime || '17:00',
  }));
  
  if (normalized.length >= 7) {
    return [...normalized].sort((a, b) => a.dayOfWeek - b.dayOfWeek);
  } else if (normalized.length > 0) {
    return Array.from({ length: 7 }, (_, i) => {
      const existing = normalized.find((n: any) => n.dayOfWeek === i);
      return existing || defaultWeek[i];
    }) as BusinessHourRow[];
  }
  
  return defaultWeek;
};

const normalizeStaff = (staff: any[] | null): StaffMember[] => {
  if (!staff || staff.length === 0) return [];
  return staff.map((s: any) => ({
    name: s.name,
    role: s.role,
    workStart: s.workStart || '',
    workEnd: s.workEnd || '',
    breakStart: s.breakStart || '',
    breakEnd: s.breakEnd || '',
    available: s.available ?? true,
  }));
};

const normalizeHolidays = (holidays: any[] | null): HolidayRow[] => {
  if (!holidays || holidays.length === 0) return [];
  // Deduplicate holidays by date and notes
  const seen = new Set<string>();
  return holidays
    .map((h: any) => ({ date: h.date, notes: h.notes || '' }))
    .filter((h: HolidayRow) => {
      const key = `${h.date}-${h.notes || ''}`;
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
};

const validateAvailabilityData = (data: GeneralAvailabilityData): string | null => {
  // Validate business hours - at least one day should be open
  const hasOpenDay = data.businessHours.some(h => h.isOpen);
  if (!hasOpenDay) return 'At least one day must be open for business hours';
  
  // Validate booking rules
  if (data.bookingRules.earliestBookingValue < 0) {
    return 'Earliest booking value must be at least 0';
  }
  if (!data.bookingRules.latestBookingValue || data.bookingRules.latestBookingValue < 1) {
    return 'Latest booking value must be at least 1';
  }
  
  // Validate cancellation rules
  if (data.cancellationRules.timeLimit < 0) {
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

const dayName = (i: number) => ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][i];
const dayAbbrev = (i: number) => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][i];

// Skeleton loader component
const TableSkeleton = ({ colSpan }: { colSpan: number }) => (
  <tr>
    <td colSpan={colSpan} className="px-3 py-4">
      <div className="flex items-center gap-2">
        <div className="h-4 bg-muted rounded animate-pulse flex-1" />
        <div className="h-4 bg-muted rounded animate-pulse w-16" />
        <div className="h-4 bg-muted rounded animate-pulse w-16" />
      </div>
    </td>
  </tr>
);

// Custom hook for data loading
const useGeneralAvailabilityData = (initial?: Partial<GeneralAvailabilityData>) => {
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
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    // Skip loading if initial data is already provided
    if (initial && Object.keys(initial).length > 0) {
      return;
    }

    let cancelled = false;

    async function loadAll() {
      setIsLoading(true);
      setError(null);
      try {
        // Load from consolidated availability_settings table
        const [availabilityMod, holidaysMod, staffMod] = await Promise.all([
          import('@/app/actions/availability-settings'),
          import('@/app/actions/holidays'),
          import('@/app/actions/staff'),
        ]);

        const [availabilityRes, holidaysRes, staffRes] = await Promise.all([
          availabilityMod.loadAvailabilitySettingsAction(),
          holidaysMod.loadHolidays(),
          staffMod.loadStaff(),
        ]);

        if (cancelled) return;

        // Transform availability settings data to form format
        const availabilityData = availabilityRes?.success && availabilityRes.data ? availabilityRes.data : null;
        
        const businessHours = availabilityData?.businessHours 
          ? normalizeBusinessHours(availabilityData.businessHours)
          : normalizeBusinessHours(null);
        
        const bookingRules: BookingRules = availabilityData?.bookingRules
          ? {
              earliestBookingValue: availabilityData.bookingRules.earliestBookingValue ?? 2,
              earliestBookingUnit: (availabilityData.bookingRules.earliestBookingUnit || 'hours') as 'hours' | 'days',
              latestBookingValue: availabilityData.bookingRules.latestBookingValue ?? 30,
              latestBookingUnit: (availabilityData.bookingRules.latestBookingUnit || 'days') as 'days' | 'weeks' | 'months',
            }
          : defaultData.bookingRules;
        
        const holidays = normalizeHolidays(holidaysRes?.success ? (holidaysRes.data || null) : null);
        const staff = normalizeStaff(staffRes?.success ? (staffRes.data || null) : null);
        
        const cancellationRules = availabilityData?.cancellationRules
          ? (availabilityData.cancellationRules as CancellationRules)
          : defaultData.cancellationRules;

        setData(prev => ({
          ...prev,
          businessHours,
          bookingRules,
          holidays,
          staff,
          cancellationRules,
        }));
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

  // Sync when parent-provided initial changes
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

  return { data, setData, isLoading, error };
};

export default function GeneralAvailabilityForm(props: GeneralAvailabilityFormProps) {
  const { mode = 'settings', initial, onSubmit, onRegisterSubmit } = props;
  const { data, setData, isLoading, error: loadError } = useGeneralAvailabilityData(initial);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  // Modal states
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

  const title = useMemo(
    () => (mode === 'onboarding' ? 'Step 3: Configure Availability & Booking Rules' : 'Availability & Booking Rules'),
    [mode]
  );

  const validate = () => {
    const errors: Record<string, string> = {};
    const validationError = validateAvailabilityData(data);
    
    // Validate business hours
    const hasOpenDay = data.businessHours.some(h => h.isOpen);
    if (!hasOpenDay) {
      errors.businessHours = 'At least one day must be open';
    }
    
    // Validate booking rules
    if (data.bookingRules.earliestBookingValue < 0) {
      errors.earliestBooking = 'Earliest booking value must be at least 0';
    }
    if (!data.bookingRules.latestBookingValue || data.bookingRules.latestBookingValue < 1) {
      errors.latestBooking = 'Latest booking value must be at least 1';
    }
    
    // Validate cancellation rules
    if (data.cancellationRules.timeLimit < 0) {
      errors.cancellationTimeLimit = 'Cancellation time limit must be at least 0';
    }
    if (data.cancellationRules.policy === 'partial') {
      if (data.cancellationRules.refundPercentage < 0 || data.cancellationRules.refundPercentage > 100) {
        errors.refundPercentage = 'Refund percentage must be between 0 and 100';
      }
    }
    if (data.cancellationRules.reschedulingPolicy !== 'allowed' && 
        (!data.cancellationRules.reschedulingTimeLimit || data.cancellationRules.reschedulingTimeLimit < 1)) {
      errors.reschedulingTimeLimit = 'Rescheduling time limit must be at least 1 hour';
    }
    
    setFieldErrors(errors);
    return validationError;
  };

  const save = async () => {
    setError(null);
    setSuccess(null);
    setFieldErrors({});
    
    const validationError = validate();
    if (validationError) {
      setError(validationError);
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
      const availabilitySettingsMod = await import('@/app/actions/availability-settings');
      
      const result = await availabilitySettingsMod.saveAvailabilitySettingsAction({
        businessHours: data.businessHours,
        bookingRules: data.bookingRules,
        cancellationRules: data.cancellationRules,
      });

      if (!result.success) {
        throw new Error(result.error || 'Failed to save availability settings');
      }

      // Still save holidays and staff to their separate tables (not part of availability_settings)
      const [holidaysMod, staffMod] = await Promise.all([
        import('@/app/actions/holidays'),
        import('@/app/actions/staff'),
      ]);

      await Promise.all([
        holidaysMod.saveHolidays(data.holidays),
        staffMod.saveStaff(data.staff),
      ]);

      setSuccess('All settings saved successfully');
    } catch (e: any) {
      setError(e?.message || 'Failed to save settings');
    } finally {
      setIsSaving(false);
    }
  };

  // Expose save to parent
  const saveInvokerRef = useRef<() => void>(() => {});
  saveInvokerRef.current = () => { void save(); };
  React.useEffect(() => {
    if (onRegisterSubmit) {
      const stableInvoker = () => saveInvokerRef.current();
      onRegisterSubmit(stableInvoker);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onRegisterSubmit]);

  // Handlers
  const setBusinessHourRow = (index: number, patch: Partial<BusinessHourRow>) => {
    const updated = [...data.businessHours];
    if (updated[index]) {
      updated[index] = { ...updated[index], ...patch } as BusinessHourRow;
      setData(prev => ({ ...prev, businessHours: updated }));
      // Clear business hours error if any day is now open
      if (patch.isOpen && fieldErrors.businessHours) {
        setFieldErrors(prev => {
          const next = { ...prev };
          delete next.businessHours;
          return next;
        });
      }
    }
  };

  const updateBookingRule = <K extends keyof BookingRules>(key: K, value: BookingRules[K]) => {
    setData(prev => ({ ...prev, bookingRules: { ...prev.bookingRules, [key]: value } }));
    // Clear related field error
    const errorKey = key === 'earliestBookingValue' ? 'earliestBooking' : key === 'latestBookingValue' ? 'latestBooking' : null;
    if (errorKey && fieldErrors[errorKey]) {
      setFieldErrors(prev => {
        const next = { ...prev };
        delete next[errorKey];
        return next;
      });
    }
  };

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
    if (!holidayForm.date) {
      setError('Date is required');
      return;
    }
    if (editingHolidayIndex !== null) {
      // Update existing holiday
      const updated = data.holidays.map((r, i) => (i === editingHolidayIndex ? holidayForm : r));
      setData(prev => ({ ...prev, holidays: updated }));
    } else {
      // Add new holiday (check for duplicates first)
      const holidayKey = `${holidayForm.date}-${holidayForm.notes || ''}`;
      const isDuplicate = data.holidays.some(h => `${h.date}-${h.notes || ''}` === holidayKey);
      if (isDuplicate) {
        setError('This holiday already exists');
        return; // Don't add duplicate
      }
      setData(prev => ({ ...prev, holidays: [...prev.holidays, holidayForm] }));
    }
    setShowHolidayModal(false);
    setEditingHolidayIndex(null);
    setHolidayForm({ date: '', notes: '' });
    setError(null);
  };

  const deleteHoliday = (i: number) => {
    setData(prev => ({ ...prev, holidays: prev.holidays.filter((_, idx) => idx !== i) }));
  };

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
    if (!staffForm.name.trim()) {
      setError('Staff name is required');
      return;
    }
    const updated = editingStaffIndex !== null
      ? data.staff.map((r, i) => (i === editingStaffIndex ? staffForm : r))
      : [...data.staff, staffForm];
    setData(prev => ({ ...prev, staff: updated }));
    setShowStaffModal(false);
    setEditingStaffIndex(null);
    setError(null);
  };

  const deleteStaff = (i: number) => {
    setData(prev => ({ ...prev, staff: prev.staff.filter((_, idx) => idx !== i) }));
  };

  const updateCancellationRule = <K extends keyof CancellationRules>(key: K, value: CancellationRules[K]) => {
    setData(prev => ({ ...prev, cancellationRules: { ...prev.cancellationRules, [key]: value } }));
    // Clear related field error
    const errorKey = key === 'timeLimit' ? 'cancellationTimeLimit' : 
                     key === 'refundPercentage' ? 'refundPercentage' :
                     key === 'reschedulingTimeLimit' ? 'reschedulingTimeLimit' : null;
    if (errorKey && fieldErrors[errorKey]) {
      setFieldErrors(prev => {
        const next = { ...prev };
        delete next[errorKey];
        return next;
      });
    }
  };

  // Summary component
  const Summary = () => {
    const openDays = data.businessHours.filter(h => h.isOpen).map(h => dayName(h.dayOfWeek));
    const bookingWindow = `${data.bookingRules.earliestBookingValue} ${data.bookingRules.earliestBookingUnit} – ${data.bookingRules.latestBookingValue} ${data.bookingRules.latestBookingUnit}`;
    const cancelSummary = data.cancellationRules.policy === 'none' 
      ? 'No refund' 
      : data.cancellationRules.policy === 'free' 
        ? `Free cancellation if canceled ${data.cancellationRules.timeLimit} hrs before appointment`
        : `${data.cancellationRules.refundPercentage}% refund if canceled ${data.cancellationRules.timeLimit} hrs before appointment`;
    const reschedSummary = data.cancellationRules.reschedulingPolicy === 'allowed' 
      ? 'Rescheduling allowed anytime'
      : data.cancellationRules.reschedulingPolicy === 'timeLimit'
        ? `Rescheduling allowed up to ${data.cancellationRules.reschedulingTimeLimit} hrs before appointment`
        : `Rescheduling not allowed within ${data.cancellationRules.reschedulingTimeLimit} hrs of appointment`;
    
    return (
      <div className="bg-muted/40 border border-border rounded-md p-4 text-sm">
        <div>Business Hours: {openDays.length > 0 ? openDays.join(', ') : 'None configured'}</div>
        <div>Booking Window: {bookingWindow}</div>
        <div>Holidays: {data.holidays.length} configured</div>
        <div>Staff: {data.staff.length} member{data.staff.length !== 1 ? 's' : ''}</div>
        <div>Cancellation: {cancelSummary}</div>
        <div>Rescheduling: {reschedSummary}</div>
      </div>
    );
  };

  return (
    <div className="bg-card border border-border rounded-lg p-6">
      {mode === 'onboarding' ? (
        <header className="mb-6">
          <h1 className="text-xl font-semibold text-foreground">{title}</h1>
          <p className="text-muted-foreground mt-1">Set business hours, booking limits, holidays, staff schedules, and cancellation policies.</p>
        </header>
      ) : (
        <h3 className="text-lg font-semibold text-foreground mb-4">{title}</h3>
      )}

      {/* 1. Business Hours */}
      <section className="mb-6">
        <h4 className="text-sm font-medium mb-3 text-card-foreground">🕓 Business Hours</h4>
        {fieldErrors.businessHours && (
          <p className="text-xs text-red-600 mb-2" role="alert">{fieldErrors.businessHours}</p>
        )}
        
        {isLoading ? (
          <div className="flex flex-wrap gap-2">
            {Array.from({ length: 7 }).map((_, i) => (
              <div key={i} className="h-9 w-24 bg-muted rounded-md animate-pulse" />
            ))}
          </div>
        ) : (
          <>
            <div className="mb-3">
              <button
                type="button"
                onClick={() => {
                  const defaultStart = '09:00';
                  const defaultEnd = '17:00';
                  data.businessHours.forEach((h, i) => {
                    if (h.isOpen) {
                      setBusinessHourRow(i, { startTime: defaultStart, endTime: defaultEnd });
                    }
                  });
                }}
                className="text-xs text-muted-foreground hover:text-foreground underline transition-colors"
              >
                Apply default hours (09:00–17:00) to all open days
              </button>
            </div>
            
            <div className="flex flex-wrap gap-2">
              {data.businessHours.map((h, i) => {
                const DayChip = () => {
                  const [open, setOpen] = useState(h.isOpen);
                  const [startTime, setStartTime] = useState(h.startTime);
                  const [endTime, setEndTime] = useState(h.endTime);
                  const [popoverOpen, setPopoverOpen] = useState(false);

                  // Sync state when parent data changes
                  useEffect(() => {
                    setOpen(h.isOpen);
                    setStartTime(h.startTime);
                    setEndTime(h.endTime);
                  }, [h.isOpen, h.startTime, h.endTime]);

                  const handleSave = () => {
                    setBusinessHourRow(i, { isOpen: open, startTime, endTime });
                    setPopoverOpen(false);
                  };

                  const handleCancel = () => {
                    setOpen(h.isOpen);
                    setStartTime(h.startTime);
                    setEndTime(h.endTime);
                    setPopoverOpen(false);
                  };

                  return (
                    <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
                      <PopoverTrigger asChild>
                        <button
                          type="button"
                          className={`
                            inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium
                            transition-all duration-200 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2
                            ${h.isOpen 
                              ? 'bg-green-100 text-green-800 hover:bg-green-200' 
                              : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                            }
                          `}
                          aria-label={`Edit ${dayName(h.dayOfWeek)} hours`}
                        >
                          <span className="font-semibold">{dayAbbrev(h.dayOfWeek)}</span>
                          <span className="text-xs">
                            {h.isOpen ? `${h.startTime}–${h.endTime}` : 'Closed'}
                          </span>
                        </button>
                      </PopoverTrigger>
                      <PopoverContent className="w-80" align="start">
                        <div className="space-y-4">
                          <div>
                            <h4 className="text-sm font-semibold mb-3">{dayName(h.dayOfWeek)}</h4>
                          </div>
                          
                          <div className="flex items-center justify-between">
                            <label htmlFor={`open-${i}`} className="text-sm font-medium">
                              Open
                            </label>
                            <Switch
                              id={`open-${i}`}
                              checked={open}
                              onCheckedChange={setOpen}
                              aria-label={`${dayName(h.dayOfWeek)} open/closed`}
                            />
                          </div>

                          {open && (
                            <div className="space-y-3 pt-2">
                              <div className="grid grid-cols-2 gap-3">
                                <div>
                                  <label htmlFor={`start-${i}`} className="block text-xs font-medium mb-1.5 text-muted-foreground">
                                    Start Time
                                  </label>
                                  <Input
                                    id={`start-${i}`}
                                    type="time"
                                    value={startTime}
                                    onChange={(e) => setStartTime(e.target.value)}
                                    className="w-full"
                                    aria-label={`${dayName(h.dayOfWeek)} start time`}
                                  />
                                </div>
                                <div>
                                  <label htmlFor={`end-${i}`} className="block text-xs font-medium mb-1.5 text-muted-foreground">
                                    End Time
                                  </label>
                                  <Input
                                    id={`end-${i}`}
                                    type="time"
                                    value={endTime}
                                    onChange={(e) => setEndTime(e.target.value)}
                                    className="w-full"
                                    aria-label={`${dayName(h.dayOfWeek)} end time`}
                                  />
                                </div>
                              </div>
                            </div>
                          )}

                          <div className="flex justify-end gap-2 pt-2 border-t">
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              onClick={handleCancel}
                              aria-label="Cancel"
                            >
                              Cancel
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              onClick={handleSave}
                              aria-label="Save"
                            >
                              Save
                            </Button>
                          </div>
                        </div>
                      </PopoverContent>
                    </Popover>
                  );
                };

                return <DayChip key={h.dayOfWeek} />;
              })}
            </div>
          </>
        )}
        
        <p className="text-xs text-muted-foreground mt-2">Set your weekly operating schedule. Customers can only book during open hours.</p>
      </section>

      {/* 2. Booking Limits */}
      <section className="mb-6 border-t pt-4">
        <h4 className="text-sm font-medium mb-3 text-card-foreground">📆 Booking Limits</h4>
        <div className="grid md:grid-cols-2 gap-4">
          <div>
            <label className="block text-sm font-medium mb-1">Earliest Booking Allowed</label>
            {fieldErrors.earliestBooking && (
              <p className="text-xs text-red-600 mb-1" role="alert">{fieldErrors.earliestBooking}</p>
            )}
            <div className="flex items-center gap-2">
              <input
                type="number"
                min={0}
                value={data.bookingRules.earliestBookingValue}
                onChange={(e) => updateBookingRule('earliestBookingValue', parseInt(e.target.value || '0', 10) || 0)}
                className="w-32 px-3 py-2 border border-input rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
                aria-label="Earliest booking value"
                aria-invalid={!!fieldErrors.earliestBooking}
              />
              <select
                value={data.bookingRules.earliestBookingUnit}
                onChange={(e) => updateBookingRule('earliestBookingUnit', e.target.value as 'hours' | 'days')}
                className="px-3 py-2 border border-input rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
                aria-label="Earliest booking unit"
              >
                <option value="hours">hours</option>
                <option value="days">days</option>
              </select>
              <span className="text-sm text-muted-foreground">before appointment</span>
            </div>
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">Latest Booking Allowed</label>
            {fieldErrors.latestBooking && (
              <p className="text-xs text-red-600 mb-1" role="alert">{fieldErrors.latestBooking}</p>
            )}
            <div className="flex items-center gap-2">
              <input
                type="number"
                min={1}
                value={data.bookingRules.latestBookingValue}
                onChange={(e) => updateBookingRule('latestBookingValue', parseInt(e.target.value || '0', 10) || 0)}
                className="w-32 px-3 py-2 border border-input rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
                aria-label="Latest booking value"
                aria-invalid={!!fieldErrors.latestBooking}
              />
              <select
                value={data.bookingRules.latestBookingUnit}
                onChange={(e) => updateBookingRule('latestBookingUnit', e.target.value as 'days' | 'weeks' | 'months')}
                className="px-3 py-2 border border-input rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
                aria-label="Latest booking unit"
              >
                <option value="days">days</option>
                <option value="weeks">weeks</option>
                <option value="months">months</option>
              </select>
              <span className="text-sm text-muted-foreground">in advance</span>
            </div>
          </div>
        </div>
        <p className="text-xs text-muted-foreground mt-2">Control how far in advance or how close to the appointment customers can book.</p>
      </section>

      {/* 3. Special Closures & Holidays */}
      <section className="mb-6 border-t pt-4">
        <h4 className="text-sm font-medium mb-3 text-card-foreground">🚫 Special Closures & Holidays</h4>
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
                <TableSkeleton colSpan={3} />
              ) : (() => {
                // Get next 5 upcoming holidays
                const today = new Date();
                today.setHours(0, 0, 0, 0);
                const upcomingHolidays = data.holidays
                  .filter(h => {
                    const holidayDate = new Date(h.date);
                    holidayDate.setHours(0, 0, 0, 0);
                    return holidayDate >= today;
                  })
                  .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime())
                  .slice(0, 5);
                
                return upcomingHolidays.length > 0 ? (
                  upcomingHolidays.map((r, i) => {
                    // Find original index for edit/delete operations
                    // Use a unique key based on date and notes to avoid issues with duplicates
                    const uniqueKey = `${r.date}-${r.notes || ''}`;
                    const originalIndex = data.holidays.findIndex(h => `${h.date}-${h.notes || ''}` === uniqueKey);
                    return (
                      <tr key={`${uniqueKey}-${i}`}>
                        <td className="px-3 py-2 text-card-foreground">{r.date}</td>
                        <td className="px-3 py-2 text-card-foreground">{r.notes}</td>
                        <td className="px-3 py-2">
                          <div className="flex gap-2">
                            <button
                              onClick={() => editHoliday(originalIndex)}
                              className="text-blue-600 hover:text-blue-800 text-sm px-2 py-1 rounded hover:bg-blue-50 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-1"
                              aria-label={`Edit holiday on ${r.date}`}
                            >
                              Edit
                            </button>
                            <button
                              onClick={() => deleteHoliday(originalIndex)}
                              className="text-red-600 hover:text-red-800 text-sm px-2 py-1 rounded hover:bg-red-50 focus:outline-none focus:ring-2 focus:ring-red-500 focus:ring-offset-1"
                              aria-label={`Delete holiday on ${r.date}`}
                            >
                              Delete
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                ) : (
                  <tr><td colSpan={3} className="px-3 py-4 text-center text-muted-foreground">No upcoming holidays</td></tr>
                );
              })()}
            </tbody>
          </table>
          {data.holidays.length > 5 && (
            <p className="text-xs text-muted-foreground mt-2 px-3">
              Showing next 5 holidays. Total: {data.holidays.length} holidays configured.
            </p>
          )}
        </div>
        <div className="mt-3">
          <button
            onClick={openHolidayModal}
            className="inline-flex items-center justify-center whitespace-nowrap rounded-md text-sm font-medium bg-primary text-primary-foreground hover:bg-primary/90 h-9 px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2"
            aria-label="Add new holiday"
          >
            + Add Date
          </button>
        </div>
        <p className="text-xs text-muted-foreground mt-2">Block dates when your business isn't accepting bookings (e.g., holidays, renovations).</p>
      </section>

      {/* 4. Staff Availability */}
      <section className="mb-6 border-t pt-4">
        <h4 className="text-sm font-medium mb-3 text-card-foreground">👥 Staff</h4>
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
                <TableSkeleton colSpan={6} />
              ) : data.staff.length > 0 ? (
                data.staff.map((m, i) => (
                  <tr key={`${m.name}-${i}`}>
                    <td className="px-3 py-2 text-card-foreground">{m.name}</td>
                    <td className="px-3 py-2 text-card-foreground">{m.role}</td>
                    <td className="px-3 py-2 text-card-foreground">{m.workStart && m.workEnd ? `${m.workStart}–${m.workEnd}` : '—'}</td>
                    <td className="px-3 py-2 text-card-foreground">{m.breakStart && m.breakEnd ? `${m.breakStart}–${m.breakEnd}` : '—'}</td>
                    <td className="px-3 py-2">
                      <span className={`inline-flex items-center px-2 py-1 rounded-full text-xs font-medium ${m.available ? 'bg-green-100 text-green-800' : 'bg-red-100 text-red-800'}`}>
                        {m.available ? 'Available' : 'Unavailable'}
                      </span>
                    </td>
                    <td className="px-3 py-2">
                      <div className="flex gap-2">
                        <button
                          onClick={() => editStaff(i)}
                          className="text-blue-600 hover:text-blue-800 text-sm px-2 py-1 rounded hover:bg-blue-50 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-1"
                          aria-label={`Edit staff member ${m.name}`}
                        >
                          Edit
                        </button>
                        <button
                          onClick={() => deleteStaff(i)}
                          className="text-red-600 hover:text-red-800 text-sm px-2 py-1 rounded hover:bg-red-50 focus:outline-none focus:ring-2 focus:ring-red-500 focus:ring-offset-1"
                          aria-label={`Delete staff member ${m.name}`}
                        >
                          Delete
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              ) : (
                <tr><td colSpan={6} className="px-3 py-4 text-center text-muted-foreground">No staff members configured</td></tr>
              )}
            </tbody>
          </table>
        </div>
        <div className="mt-3">
          <button
            onClick={openStaffModal}
            className="inline-flex items-center justify-center whitespace-nowrap rounded-md text-sm font-medium bg-primary text-primary-foreground hover:bg-primary/90 h-9 px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2"
            aria-label="Add new staff member"
          >
            + Add Staff
          </button>
        </div>
        <p className="text-xs text-muted-foreground mt-2">Manage staff schedules, working hours, and availability for bookings.</p>
      </section>

      {/* 5. Cancellation Rules */}
      <section className="mb-6 border-t pt-4">
        <h4 className="text-sm font-medium mb-3 text-card-foreground">💸 Cancellation Rules</h4>
        <div className="grid md:grid-cols-3 gap-4">
          <div>
            <label className="block text-sm font-medium mb-1">Policy Type</label>
            <div className="flex flex-col gap-2 text-sm">
              <label className="inline-flex items-center gap-2">
                <input
                  type="radio"
                  name="cancellationPolicy"
                  checked={data.cancellationRules.policy === 'free'}
                  onChange={() => updateCancellationRule('policy', 'free')}
                  className="h-4 w-4 text-primary focus:ring-primary border-gray-300 focus:ring-2 focus:ring-offset-1"
                  aria-label="Free cancellation policy"
                />
                Free cancellation
              </label>
              <label className="inline-flex items-center gap-2">
                <input
                  type="radio"
                  name="cancellationPolicy"
                  checked={data.cancellationRules.policy === 'partial'}
                  onChange={() => updateCancellationRule('policy', 'partial')}
                  className="h-4 w-4 text-primary focus:ring-primary border-gray-300 focus:ring-2 focus:ring-offset-1"
                  aria-label="Partial refund policy"
                />
                Partial refund
              </label>
              <label className="inline-flex items-center gap-2">
                <input
                  type="radio"
                  name="cancellationPolicy"
                  checked={data.cancellationRules.policy === 'none'}
                  onChange={() => updateCancellationRule('policy', 'none')}
                  className="h-4 w-4 text-primary focus:ring-primary border-gray-300 focus:ring-2 focus:ring-offset-1"
                  aria-label="No refund policy"
                />
                No refund
              </label>
            </div>
          </div>

          {(data.cancellationRules.policy === 'free' || data.cancellationRules.policy === 'partial') && (
            <div>
              <label className="block text-sm font-medium mb-1">Cancel Before</label>
              {fieldErrors.cancellationTimeLimit && (
                <p className="text-xs text-red-600 mb-1" role="alert">{fieldErrors.cancellationTimeLimit}</p>
              )}
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={0}
                  max={168}
                  value={data.cancellationRules.timeLimit}
                  onChange={(e) => updateCancellationRule('timeLimit', parseInt(e.target.value || '0', 10) || 0)}
                  className="w-32 px-3 py-2 border border-input rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
                  aria-label="Cancellation time limit in hours"
                  aria-invalid={!!fieldErrors.cancellationTimeLimit}
                />
                <span className="text-sm text-muted-foreground">hours before appointment</span>
              </div>
            </div>
          )}

          {data.cancellationRules.policy === 'partial' && (
            <div>
              <label className="block text-sm font-medium mb-1">Refund Amount</label>
              {fieldErrors.refundPercentage && (
                <p className="text-xs text-red-600 mb-1" role="alert">{fieldErrors.refundPercentage}</p>
              )}
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={0}
                  max={100}
                  value={data.cancellationRules.refundPercentage}
                  onChange={(e) => updateCancellationRule('refundPercentage', parseInt(e.target.value || '0', 10) || 0)}
                  className="w-24 px-3 py-2 border border-input rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
                  aria-label="Refund percentage"
                  aria-invalid={!!fieldErrors.refundPercentage}
                />
                <span className="text-sm text-muted-foreground">% of reservation fee</span>
              </div>
            </div>
          )}
        </div>
        <p className="text-xs text-muted-foreground mt-2">Define how and when customers can cancel appointments and how much is refunded.</p>
      </section>

      {/* 6. Rescheduling Rules */}
      <section className="mb-6 border-t pt-4">
        <h4 className="text-sm font-medium mb-3 text-card-foreground">🔁 Rescheduling Policy</h4>
        <div className="grid md:grid-cols-2 gap-4">
          <div>
            <label className="block text-sm font-medium mb-1">Rescheduling Policy</label>
            <div className="flex flex-col gap-2 text-sm">
              <label className="inline-flex items-center gap-2">
                <input
                  type="radio"
                  name="reschedulingPolicy"
                  checked={data.cancellationRules.reschedulingPolicy === 'allowed'}
                  onChange={() => updateCancellationRule('reschedulingPolicy', 'allowed')}
                  className="h-4 w-4 text-primary focus:ring-primary border-gray-300 focus:ring-2 focus:ring-offset-1"
                  aria-label="Rescheduling always allowed"
                />
                Always allowed
              </label>
              <label className="inline-flex items-center gap-2">
                <input
                  type="radio"
                  name="reschedulingPolicy"
                  checked={data.cancellationRules.reschedulingPolicy === 'timeLimit'}
                  onChange={() => updateCancellationRule('reschedulingPolicy', 'timeLimit')}
                  className="h-4 w-4 text-primary focus:ring-primary border-gray-300 focus:ring-2 focus:ring-offset-1"
                  aria-label="Rescheduling allowed until time limit"
                />
                Allowed until X hours before appointment
              </label>
              <label className="inline-flex items-center gap-2">
                <input
                  type="radio"
                  name="reschedulingPolicy"
                  checked={data.cancellationRules.reschedulingPolicy === 'notAllowed'}
                  onChange={() => updateCancellationRule('reschedulingPolicy', 'notAllowed')}
                  className="h-4 w-4 text-primary focus:ring-primary border-gray-300 focus:ring-2 focus:ring-offset-1"
                  aria-label="Rescheduling not allowed within time limit"
                />
                Disallowed within X hours of appointment
              </label>
            </div>
          </div>

          {(data.cancellationRules.reschedulingPolicy === 'timeLimit' || data.cancellationRules.reschedulingPolicy === 'notAllowed') && (
            <div>
              <label className="block text-sm font-medium mb-1">Reschedule Limit (hours)</label>
              {fieldErrors.reschedulingTimeLimit && (
                <p className="text-xs text-red-600 mb-1" role="alert">{fieldErrors.reschedulingTimeLimit}</p>
              )}
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={1}
                  max={168}
                  value={data.cancellationRules.reschedulingTimeLimit}
                  onChange={(e) => updateCancellationRule('reschedulingTimeLimit', parseInt(e.target.value || '0', 10) || 1)}
                  className="w-32 px-3 py-2 border border-input rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
                  aria-label="Rescheduling time limit in hours"
                  aria-invalid={!!fieldErrors.reschedulingTimeLimit}
                />
                <span className="text-sm text-muted-foreground">hours before appointment</span>
              </div>
            </div>
          )}
        </div>
        <p className="text-xs text-muted-foreground mt-2">Set how close to the appointment customers can change their booking time.</p>
      </section>

      {/* 7. Summary */}
      <section className="mb-6 border-t pt-4">
        <h4 className="text-sm font-medium mb-3 text-card-foreground">📋 Summary</h4>
        <Summary />
      </section>

      {mode === 'settings' && (
        <div className="mt-6 flex items-center gap-3">
          <button
            onClick={save}
            disabled={isSaving || isLoading}
            className="inline-flex items-center justify-center whitespace-nowrap rounded-md text-sm font-medium bg-secondary text-secondary-foreground hover:bg-secondary/80 h-10 px-4 py-2 disabled:opacity-50 disabled:cursor-not-allowed focus:outline-none focus:ring-2 focus:ring-secondary focus:ring-offset-2"
            aria-label="Save all changes"
          >
            {isSaving ? 'Saving…' : 'Save Changes'}
          </button>
        </div>
      )}

      {(error || loadError) && <div className="mt-3 text-sm text-red-600" role="alert">{error || loadError}</div>}
      {success && <div className="mt-3 text-sm text-green-600" role="status">{success}</div>}

      {/* Holiday Modal */}
      {showHolidayModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50" onClick={() => setShowHolidayModal(false)}>
          <div className="bg-background rounded-lg border border-border p-6 w-full max-w-md mx-4" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-lg font-semibold mb-4">{editingHolidayIndex !== null ? 'Edit Holiday' : 'Add Holiday'}</h3>
            <div className="space-y-4">
              <div>
                <label className="block text-sm font-medium mb-1">Date</label>
                <input
                  type="date"
                  value={holidayForm.date}
                  onChange={(e) => setHolidayForm(prev => ({ ...prev, date: e.target.value }))}
                  className="w-full px-3 py-2 border border-input rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
                  aria-label="Holiday date"
                  required
                />
              </div>
              <div>
                <label className="block text-sm font-medium mb-1">Notes (optional)</label>
                <textarea
                  value={holidayForm.notes}
                  onChange={(e) => setHolidayForm(prev => ({ ...prev, notes: e.target.value }))}
                  className="w-full px-3 py-2 border border-input rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
                  placeholder="Enter holiday description"
                  rows={3}
                  aria-label="Holiday notes"
                />
              </div>
            </div>
            <div className="flex gap-3 mt-6">
              <button
                onClick={saveHolidayRow}
                className="flex-1 bg-primary text-primary-foreground hover:bg-primary/90 px-4 py-2 rounded-md text-sm font-medium focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2"
                aria-label={editingHolidayIndex !== null ? 'Update holiday' : 'Add holiday'}
              >
                {editingHolidayIndex !== null ? 'Update' : 'Add'}
              </button>
              <button
                onClick={() => setShowHolidayModal(false)}
                className="flex-1 bg-secondary text-secondary-foreground hover:bg-secondary/80 px-4 py-2 rounded-md text-sm font-medium focus:outline-none focus:ring-2 focus:ring-secondary focus:ring-offset-2"
                aria-label="Cancel"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Staff Modal */}
      {showStaffModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50" onClick={() => setShowStaffModal(false)}>
          <div className="bg-background rounded-lg border border-border p-6 w-full max-w-md mx-4 max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-lg font-semibold mb-4">{editingStaffIndex !== null ? 'Edit Staff Member' : 'Add Staff Member'}</h3>
            <div className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium mb-1">Name</label>
                  <input
                    type="text"
                    value={staffForm.name}
                    onChange={(e) => setStaffField('name', e.target.value)}
                    className="w-full px-3 py-2 border border-input rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
                    placeholder="Enter staff name"
                    aria-label="Staff name"
                    required
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium mb-1">Role</label>
                  <input
                    type="text"
                    value={staffForm.role}
                    onChange={(e) => setStaffField('role', e.target.value)}
                    className="w-full px-3 py-2 border border-input rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
                    placeholder="Stylist"
                    aria-label="Staff role"
                  />
                </div>
              </div>
              <div>
                <label className="block text-sm font-medium mb-1">Working Hours</label>
                <div className="flex items-center gap-2">
                  <input
                    type="time"
                    value={staffForm.workStart}
                    onChange={(e) => setStaffField('workStart', e.target.value)}
                    className="flex-1 px-3 py-2 border border-input rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
                    aria-label="Work start time"
                  />
                  <span className="text-muted-foreground">to</span>
                  <input
                    type="time"
                    value={staffForm.workEnd}
                    onChange={(e) => setStaffField('workEnd', e.target.value)}
                    className="flex-1 px-3 py-2 border border-input rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
                    aria-label="Work end time"
                  />
                </div>
              </div>
              <div>
                <label className="block text-sm font-medium mb-1">Break Hours (optional)</label>
                <div className="flex items-center gap-2">
                  <input
                    type="time"
                    value={staffForm.breakStart}
                    onChange={(e) => setStaffField('breakStart', e.target.value)}
                    className="flex-1 px-3 py-2 border border-input rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
                    aria-label="Break start time"
                  />
                  <span className="text-muted-foreground">to</span>
                  <input
                    type="time"
                    value={staffForm.breakEnd}
                    onChange={(e) => setStaffField('breakEnd', e.target.value)}
                    className="flex-1 px-3 py-2 border border-input rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
                    aria-label="Break end time"
                  />
                </div>
              </div>
              <div>
                <label className="flex items-center gap-2 text-sm font-medium">
                  <input
                    type="checkbox"
                    checked={staffForm.available}
                    onChange={(e) => setStaffField('available', e.target.checked)}
                    className="h-4 w-4 rounded border-input focus:ring-2 focus:ring-primary focus:ring-offset-1"
                    aria-label="Available for bookings"
                  />
                  Available for bookings
                </label>
              </div>
            </div>
            <div className="flex gap-3 mt-6">
              <button
                onClick={saveStaffRow}
                className="flex-1 bg-primary text-primary-foreground hover:bg-primary/90 px-4 py-2 rounded-md text-sm font-medium focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2"
                aria-label={editingStaffIndex !== null ? 'Update staff member' : 'Add staff member'}
              >
                {editingStaffIndex !== null ? 'Update' : 'Add'}
              </button>
              <button
                onClick={() => setShowStaffModal(false)}
                className="flex-1 bg-secondary text-secondary-foreground hover:bg-secondary/80 px-4 py-2 rounded-md text-sm font-medium focus:outline-none focus:ring-2 focus:ring-secondary focus:ring-offset-2"
                aria-label="Cancel"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
