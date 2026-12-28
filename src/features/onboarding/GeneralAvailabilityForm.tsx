'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Switch } from '@/components/ui/switch';
import { isAppointmentService } from '@/services/serviceScheduling';

type Mode = 'onboarding' | 'settings';

// Data interfaces
export type BusinessHourRow = {
  dayOfWeek: number; // 0..6
  isOpen: boolean;
  startTime: string;
  endTime: string;
};

export type BookingRules = {
  earliestBookingValue: number;
  earliestBookingUnit: 'hours' | 'days';
  latestBookingValue: number;
  latestBookingUnit: 'days' | 'weeks' | 'months';
};

export type HolidayRow = {
  date: string;
  notes: string;
};

export type StaffMember = {
  id?: number; // Staff ID for existing staff members
  name: string;
  serviceIds: number[]; // Array of service IDs this staff member can perform
  workStart: string;
  workEnd: string;
  breakStart: string;
  breakEnd: string;
  available: boolean;
};

export type CancellationRules = {
  policy: 'free' | 'partial' | 'none';
  timeLimit: number;
  refundPercentage: number;
  reschedulingPolicy: 'allowed' | 'timeLimit' | 'notAllowed';
  reschedulingTimeLimit: number;
};

export type ServicePaymentSettingsForm = {
  serviceBookingHoldMinutes: number;
};

export type GeneralAvailabilityData = {
  businessHours: BusinessHourRow[];
  bookingRules: BookingRules;
  holidays: HolidayRow[];
  staff: StaffMember[];
  cancellationRules: CancellationRules;
  servicePaymentSettings: ServicePaymentSettingsForm;
};

type GeneralAvailabilityFormProps = {
  mode?: Mode;
  initial?: Partial<GeneralAvailabilityData>;
  onSubmit?: (data: GeneralAvailabilityData) => Promise<void> | void;
  onRegisterSubmit?: (submit: () => void) => void;
};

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
  servicePaymentSettings: {
    serviceBookingHoldMinutes: 15,
  },
};

// Utility functions
const normalizeBusinessHours = (hours: any[] | null): BusinessHourRow[] => {
  if (!hours || hours.length === 0) {
    return defaultWeek;
  }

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
  if (!staff || staff.length === 0) {
    return [];
  }
  return staff.map((s: any) => ({
    id: s.id,
    name: s.name,
    serviceIds: s.serviceIds || [],
    workStart: s.workStart || '',
    workEnd: s.workEnd || '',
    breakStart: s.breakStart || '',
    breakEnd: s.breakEnd || '',
    available: s.available ?? true,
  }));
};

const normalizeHolidays = (holidays: any[] | null): HolidayRow[] => {
  if (!holidays || holidays.length === 0) {
    return [];
  }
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
  if (!hasOpenDay) {
    return 'At least one day must be open for business hours';
  }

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
  if (data.cancellationRules.reschedulingPolicy === 'timeLimit'
    && (!data.cancellationRules.reschedulingTimeLimit || data.cancellationRules.reschedulingTimeLimit < 1)) {
    return 'Rescheduling time limit must be at least 1 hour';
  }

  const holdMinutes = data.servicePaymentSettings.serviceBookingHoldMinutes;
  if (!Number.isInteger(holdMinutes) || holdMinutes <= 0) {
    return 'Unpaid booking hold duration must be a whole number of minutes greater than zero';
  }
  if (holdMinutes < 5 || holdMinutes > 120) {
    return 'Unpaid booking hold duration must be between 5 and 120 minutes';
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
        <div className="h-4 flex-1 animate-pulse rounded bg-muted" />
        <div className="h-4 w-16 animate-pulse rounded bg-muted" />
        <div className="h-4 w-16 animate-pulse rounded bg-muted" />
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
    servicePaymentSettings: {
      ...defaultData.servicePaymentSettings,
      ...(initial?.servicePaymentSettings || {}),
    },
  }));
  const hasInitial = Boolean(initial && Object.keys(initial).length);
  const [isLoading, setIsLoading] = useState(!hasInitial);
  const [verified, setVerified] = useState(hasInitial);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    // Skip loading if initial data is already provided
    if (hasInitial) {
      setVerified(true);
      setIsLoading(false);
      return;
    }

    let cancelled = false;

    async function loadAll() {
      setVerified(false);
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

        if (cancelled) {
          return;
        }

        if (!availabilityRes.success || !holidaysRes.success || !staffRes.success) {
          throw new Error('Availability and staff could not be verified. Reload before saving.');
        }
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

        const servicePaymentSettings = availabilityData?.servicePaymentSettings
          ? {
              serviceBookingHoldMinutes:
                availabilityData.servicePaymentSettings.serviceBookingHoldMinutes ?? 15,
            }
          : defaultData.servicePaymentSettings;

        setData(prev => ({
          ...prev,
          businessHours,
          bookingRules,
          holidays,
          staff,
          cancellationRules,
          servicePaymentSettings,
        }));
        setVerified(true);
      } catch (e: any) {
        if (!cancelled) {
          setError(e?.message || 'Failed to load availability settings');
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    }

    loadAll();
    return () => {
      cancelled = true;
    };
  }, [hasInitial, loadAttempt]);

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
        servicePaymentSettings: {
          ...prev.servicePaymentSettings,
          ...(initial.servicePaymentSettings || {}),
        },
      }));
    }
  }, [initial]);

  return { data, setData, isLoading, error, verified, retryLoad: () => setLoadAttempt(previous => previous + 1) };
};

const DayChip = ({ h, i, setBusinessHourRow }: { h: BusinessHourRow; i: number; setBusinessHourRow: (index: number, patch: Partial<BusinessHourRow>) => void }) => {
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
            <h4 className="mb-3 text-sm font-semibold">{dayName(h.dayOfWeek)}</h4>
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
                  <label htmlFor={`start-${i}`} className="mb-1.5 block text-xs font-medium text-muted-foreground">
                    Start Time
                  </label>
                  <Input
                    id={`start-${i}`}
                    type="time"
                    value={startTime}
                    onChange={e => setStartTime(e.target.value)}
                    className="w-full"
                    aria-label={`${dayName(h.dayOfWeek)} start time`}
                  />
                </div>
                <div>
                  <label htmlFor={`end-${i}`} className="mb-1.5 block text-xs font-medium text-muted-foreground">
                    End Time
                  </label>
                  <Input
                    id={`end-${i}`}
                    type="time"
                    value={endTime}
                    onChange={e => setEndTime(e.target.value)}
                    className="w-full"
                    aria-label={`${dayName(h.dayOfWeek)} end time`}
                  />
                </div>
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2 border-t pt-2">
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

export default function GeneralAvailabilityForm(props: GeneralAvailabilityFormProps) {
  const { mode = 'settings', initial, onSubmit, onRegisterSubmit } = props;
  const { data, setData, isLoading, error: loadError, verified, retryLoad } = useGeneralAvailabilityData(initial);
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
  const [isSavingStaff, setIsSavingStaff] = useState(false);
  const [staffReadbackNeeded, setStaffReadbackNeeded] = useState(false);
  const staffWritesBlocked = !verified || staffReadbackNeeded || isSavingStaff;
  const [staffForm, setStaffForm] = useState<StaffMember>({
    name: '',
    serviceIds: [],
    workStart: '',
    workEnd: '',
    breakStart: '',
    breakEnd: '',
    available: true,
  });
  const [availableServices, setAvailableServices] = useState<Array<{ id: number; name: string; category?: string | null }>>([]);

  const title = useMemo(
    () => (mode === 'onboarding' ? 'Step 3: Configure Availability & Booking Rules' : 'Availability & Booking Rules'),
    [mode],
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
    if (data.cancellationRules.reschedulingPolicy === 'timeLimit'
      && (!data.cancellationRules.reschedulingTimeLimit || data.cancellationRules.reschedulingTimeLimit < 1)) {
      errors.reschedulingTimeLimit = 'Rescheduling time limit must be at least 1 hour';
    }

    const holdMinutes = data.servicePaymentSettings.serviceBookingHoldMinutes;
    if (!Number.isInteger(holdMinutes) || holdMinutes <= 0) {
      errors.serviceBookingHoldMinutes = 'Must be a whole number of minutes greater than zero';
    } else if (holdMinutes < 5 || holdMinutes > 120) {
      errors.serviceBookingHoldMinutes = 'Must be between 5 and 120 minutes';
    }

    setFieldErrors(errors);
    return validationError;
  };

  const save = async () => {
    if (staffWritesBlocked) {
      setError('Refresh availability and staff before saving.');
      return;
    }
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
        servicePaymentSettings: data.servicePaymentSettings,
      });

      if (!result.success) {
        throw new Error(result.error || 'Failed to save availability settings');
      }

      // Still save holidays and staff to their separate tables (not part of availability_settings)
      const [holidaysMod, staffMod] = await Promise.all([
        import('@/app/actions/holidays'),
        import('@/app/actions/staff'),
      ]);

      const [holidays, staff] = await Promise.all([
        holidaysMod.saveHolidays(data.holidays),
        staffMod.saveStaff(data.staff),
      ]);
      if (!staff.success) {
        throw new Error(staff.error);
      }
      if (!holidays.success) {
        throw new Error(holidays.error);
      }

      setSuccess('All settings saved successfully');
    } catch (e: any) {
      setError(e?.message || 'Failed to save settings');
    } finally {
      setIsSaving(false);
    }
  };

  // Expose save to parent
  const saveInvokerRef = useRef<() => void>(() => {});
  saveInvokerRef.current = () => {
    void save();
  };
  React.useEffect(() => {
    if (onRegisterSubmit) {
      const stableInvoker = () => saveInvokerRef.current();
      onRegisterSubmit(stableInvoker);
    }
  }, [onRegisterSubmit]);

  // Handlers
  const setBusinessHourRow = (index: number, patch: Partial<BusinessHourRow>) => {
    const updated = [...data.businessHours];
    if (updated[index]) {
      updated[index] = { ...updated[index], ...patch } as BusinessHourRow;
      setData(prev => ({ ...prev, businessHours: updated }));
      // Clear business hours error if any day is now open
      if (patch.isOpen && fieldErrors.businessHours) {
        setFieldErrors((prev) => {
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
      setFieldErrors((prev) => {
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
    if (!holiday) {
      return;
    }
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

  const openStaffModal = async () => {
    if (staffWritesBlocked) {
      return;
    }
    setAvailableServices([]);
    // Load services when opening modal
    try {
      const { loadServices } = await import('@/app/actions/services');
      const servicesRes = await loadServices();
      if (servicesRes?.success && Array.isArray(servicesRes.data)) {
        setAvailableServices(servicesRes.data.filter(isAppointmentService).map(s => ({
          id: s.id,
          name: s.name,
          category: s.category,
        })));
      }
    } catch (error) {
      console.error('Failed to load services:', error);
    }
    setStaffForm({ name: '', serviceIds: [], workStart: '', workEnd: '', breakStart: '', breakEnd: '', available: true });
    setEditingStaffIndex(null);
    setShowStaffModal(true);
  };

  const editStaff = async (i: number) => {
    if (staffWritesBlocked) {
      return;
    }
    const staffMember = data.staff[i];
    if (!staffMember) {
      return;
    }
    setAvailableServices([]);
    // Load services when opening modal
    try {
      const { loadServices } = await import('@/app/actions/services');
      const servicesRes = await loadServices();
      if (servicesRes?.success && Array.isArray(servicesRes.data)) {
        setAvailableServices(servicesRes.data.filter(isAppointmentService).map(s => ({
          id: s.id,
          name: s.name,
          category: s.category,
        })));
      }
    } catch (error) {
      console.error('Failed to load services:', error);
    }
    setEditingStaffIndex(i);
    setStaffForm(staffMember);
    setShowStaffModal(true);
  };

  const refreshSavedStaff = async () => {
    setIsSavingStaff(true);
    try {
      const { loadStaff } = await import('@/app/actions/staff');
      const result = await loadStaff();
      if (!result.success || !result.data) {
        throw new Error('Readback failed');
      }
      setData(prev => ({ ...prev, staff: normalizeStaff(result.data) }));
      setStaffReadbackNeeded(false);
      setShowStaffModal(false);
      setEditingStaffIndex(null);
      setError(null);
    } catch {
      setError('The staff list could not be verified. Refresh staff before making further changes.');
    } finally {
      setIsSavingStaff(false);
    }
  };

  const saveStaffRow = async () => {
    if (staffWritesBlocked) {
      return;
    }
    if (!staffForm.name.trim()) {
      setError('Staff name is required');
      return;
    }

    setIsSavingStaff(true);
    setError(null);
    setSuccess(null);

    const updated = editingStaffIndex !== null
      ? data.staff.map((r, i) => (i === editingStaffIndex ? staffForm : r))
      : [...data.staff, staffForm];
    // A retry after an uncertain write must start from authoritative staff IDs.
    try {
      const { saveStaff } = await import('@/app/actions/staff');
      setStaffReadbackNeeded(true);
      const result = await saveStaff(updated);
      if (!result.success) {
        setStaffReadbackNeeded(false);
        throw new Error(result.error || 'Failed to save staff');
      }
      await refreshSavedStaff();
    } catch (e: any) {
      setError(e?.message || 'Failed to save staff member');
    } finally {
      setIsSavingStaff(false);
    }
  };

  const deleteStaff = (i: number) => {
    if (staffWritesBlocked) {
      return;
    }
    setData(prev => ({ ...prev, staff: prev.staff.filter((_, idx) => idx !== i) }));
  };

  const updateCancellationRule = <K extends keyof CancellationRules>(key: K, value: CancellationRules[K]) => {
    setData(prev => ({ ...prev, cancellationRules: { ...prev.cancellationRules, [key]: value } }));
    // Clear related field error
    const errorKey = key === 'timeLimit'
      ? 'cancellationTimeLimit'
      : key === 'refundPercentage'
        ? 'refundPercentage'
        : key === 'reschedulingTimeLimit' ? 'reschedulingTimeLimit' : null;
    if (errorKey && fieldErrors[errorKey]) {
      setFieldErrors((prev) => {
        const next = { ...prev };
        delete next[errorKey];
        return next;
      });
    }
  };

  // Summary component
  const renderSummary = () => {
    const openDays = data.businessHours.filter(h => h.isOpen).map(h => dayName(h.dayOfWeek));
    const bookingWindow = `${data.bookingRules.earliestBookingValue} ${data.bookingRules.earliestBookingUnit} – ${data.bookingRules.latestBookingValue} ${data.bookingRules.latestBookingUnit}`;
    const cancelSummary = data.cancellationRules.policy === 'none'
      ? 'No refund'
      : data.cancellationRules.policy === 'free'
        ? `Full refund eligibility when canceled at least ${data.cancellationRules.timeLimit} hours before the appointment`
        : `${data.cancellationRules.refundPercentage}% refund eligibility when canceled at least ${data.cancellationRules.timeLimit} hours before the appointment`;
    const reschedSummary = data.cancellationRules.reschedulingPolicy === 'allowed'
      ? 'Rescheduling allowed anytime'
      : data.cancellationRules.reschedulingPolicy === 'timeLimit'
        ? `Customer rescheduling requires at least ${data.cancellationRules.reschedulingTimeLimit} hours of notice`
        : 'Customers cannot reschedule their appointment';

    return (
      <div className="rounded-md border border-border bg-muted/40 p-4 text-sm">
        <div>
          Business Hours:
          {openDays.length > 0 ? openDays.join(', ') : 'None configured'}
        </div>
        <div>
          Booking Window:
          {bookingWindow}
        </div>
        <div>
          Holidays:
          {data.holidays.length}
          {' '}
          configured
        </div>
        <div>
          Staff:
          {data.staff.length}
          {' '}
          member
          {data.staff.length !== 1 ? 's' : ''}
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
              <p className="mt-1 text-muted-foreground">Set business hours, booking limits, holidays, staff schedules, and cancellation policies.</p>
            </header>
          )
        : (
            <h3 className="mb-4 text-lg font-semibold text-foreground">{title}</h3>
          )}

      {/* 1. Business Hours */}
      <section className="mb-6">
        <h4 className="mb-3 text-sm font-medium text-card-foreground">🕓 Business Hours</h4>
        {fieldErrors.businessHours && (
          <p className="mb-2 text-xs text-red-600" role="alert">{fieldErrors.businessHours}</p>
        )}

        {isLoading
          ? (
              <div className="flex flex-wrap gap-2">
                {Array.from({ length: 7 }, (_, i) => dayName(i)).map(day => (
                  <div key={day} className="h-9 w-24 animate-pulse rounded-md bg-muted" />
                ))}
              </div>
            )
          : (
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
                    className="text-xs text-muted-foreground underline transition-colors hover:text-foreground"
                  >
                    Apply default hours (09:00–17:00) to all open days
                  </button>
                </div>

                <div className="flex flex-wrap gap-2">
                  {data.businessHours.map((h, i) => {
                    return <DayChip key={h.dayOfWeek} h={h} i={i} setBusinessHourRow={setBusinessHourRow} />;
                  })}
                </div>
              </>
            )}

        <p className="mt-2 text-xs text-muted-foreground">Set your weekly operating schedule. Customers can only book during open hours.</p>
      </section>

      {/* 2. Booking Limits */}
      <section className="mb-6 border-t pt-4">
        <h4 className="mb-3 text-sm font-medium text-card-foreground">📆 Booking Limits</h4>
        <div className="grid gap-4 md:grid-cols-2">
          <div>
            <span className="mb-1 block text-sm font-medium">Earliest Booking Allowed</span>
            {fieldErrors.earliestBooking && (
              <p className="mb-1 text-xs text-red-600" role="alert">{fieldErrors.earliestBooking}</p>
            )}
            <div className="flex items-center gap-2">
              <input
                type="number"
                min={0}
                value={data.bookingRules.earliestBookingValue}
                onChange={e => updateBookingRule('earliestBookingValue', Number.parseInt(e.target.value || '0', 10) || 0)}
                className="w-32 rounded-md border border-input bg-background px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
                aria-label="Earliest booking value"
                aria-invalid={!!fieldErrors.earliestBooking}
              />
              <select
                value={data.bookingRules.earliestBookingUnit}
                onChange={e => updateBookingRule('earliestBookingUnit', e.target.value as 'hours' | 'days')}
                className="rounded-md border border-input bg-background px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
                aria-label="Earliest booking unit"
              >
                <option value="hours">hours</option>
                <option value="days">days</option>
              </select>
              <span className="text-sm text-muted-foreground">before appointment</span>
            </div>
          </div>
          <div>
            <span className="mb-1 block text-sm font-medium">Latest Booking Allowed</span>
            {fieldErrors.latestBooking && (
              <p className="mb-1 text-xs text-red-600" role="alert">{fieldErrors.latestBooking}</p>
            )}
            <div className="flex items-center gap-2">
              <input
                type="number"
                min={1}
                value={data.bookingRules.latestBookingValue}
                onChange={e => updateBookingRule('latestBookingValue', Number.parseInt(e.target.value || '0', 10) || 0)}
                className="w-32 rounded-md border border-input bg-background px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
                aria-label="Latest booking value"
                aria-invalid={!!fieldErrors.latestBooking}
              />
              <select
                value={data.bookingRules.latestBookingUnit}
                onChange={e => updateBookingRule('latestBookingUnit', e.target.value as 'days' | 'weeks' | 'months')}
                className="rounded-md border border-input bg-background px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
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
        <p className="mt-2 text-xs text-muted-foreground">Control how far in advance or how close to the appointment customers can book.</p>
      </section>

      {/* 3. Special Closures & Holidays */}
      <section className="mb-6 border-t pt-4">
        <h4 className="mb-3 text-sm font-medium text-card-foreground">🚫 Special Closures & Holidays</h4>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-muted text-muted-foreground">
              <tr className="border-b border-border">
                <th className="px-3 py-2 text-left font-medium">Date</th>
                <th className="px-3 py-2 text-left font-medium">Notes</th>
                <th className="px-3 py-2 text-left font-medium">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {isLoading
                ? (
                    <TableSkeleton colSpan={3} />
                  )
                : (() => {
                    // Get next 5 upcoming holidays
                    const today = new Date();
                    today.setHours(0, 0, 0, 0);
                    const upcomingHolidays = data.holidays
                      .filter((h) => {
                        const holidayDate = new Date(h.date);
                        holidayDate.setHours(0, 0, 0, 0);
                        return holidayDate >= today;
                      })
                      .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime())
                      .slice(0, 5);

                    return upcomingHolidays.length > 0
                      ? (
                          upcomingHolidays.map((r) => {
                            // Find original index for edit/delete operations
                            // Use a unique key based on date and notes to avoid issues with duplicates
                            const uniqueKey = `${r.date}-${r.notes || ''}`;
                            const originalIndex = data.holidays.findIndex(h => `${h.date}-${h.notes || ''}` === uniqueKey);
                            return (
                              <tr key={uniqueKey}>
                                <td className="px-3 py-2 text-card-foreground">{r.date}</td>
                                <td className="px-3 py-2 text-card-foreground">{r.notes}</td>
                                <td className="px-3 py-2">
                                  <div className="flex gap-2">
                                    <button
                                      type="button"
                                      onClick={() => editHoliday(originalIndex)}
                                      className="rounded px-2 py-1 text-sm text-blue-600 hover:bg-blue-50 hover:text-blue-800 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-1"
                                      aria-label={`Edit holiday on ${r.date}`}
                                    >
                                      Edit
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => deleteHoliday(originalIndex)}
                                      className="rounded px-2 py-1 text-sm text-red-600 hover:bg-red-50 hover:text-red-800 focus:outline-none focus:ring-2 focus:ring-red-500 focus:ring-offset-1"
                                      aria-label={`Delete holiday on ${r.date}`}
                                    >
                                      Delete
                                    </button>
                                  </div>
                                </td>
                              </tr>
                            );
                          })
                        )
                      : (
                          <tr><td colSpan={3} className="px-3 py-4 text-center text-muted-foreground">No upcoming holidays</td></tr>
                        );
                  })()}
            </tbody>
          </table>
          {data.holidays.length > 5 && (
            <p className="mt-2 px-3 text-xs text-muted-foreground">
              Showing next 5 holidays. Total:
              {' '}
              {data.holidays.length}
              {' '}
              holidays configured.
            </p>
          )}
        </div>
        <div className="mt-3">
          <button
            type="button"
            onClick={openHolidayModal}
            className="inline-flex h-9 items-center justify-center whitespace-nowrap rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2"
            aria-label="Add new holiday"
          >
            + Add Date
          </button>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">Block dates when your business isn't accepting bookings (e.g., holidays, renovations).</p>
      </section>

      {/* 4. Staff Availability */}
      <section className="mb-6 border-t pt-4">
        <h4 className="mb-3 text-sm font-medium text-card-foreground">👥 Staff</h4>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-muted text-muted-foreground">
              <tr className="border-b border-border">
                <th className="px-3 py-2 text-left font-medium">Name</th>
                <th className="px-3 py-2 text-left font-medium">Services</th>
                <th className="px-3 py-2 text-left font-medium">Working Hours</th>
                <th className="px-3 py-2 text-left font-medium">Breaks</th>
                <th className="px-3 py-2 text-left font-medium">Available</th>
                <th className="px-3 py-2 text-left font-medium">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {isLoading
                ? (
                    <TableSkeleton colSpan={6} />
                  )
                : data.staff.length > 0
                  ? (
                      data.staff.map((m, i) => {
                        // Load service names for display (simplified - in real scenario would need full service list)
                        const serviceNames = m.serviceIds.length > 0 ? `${m.serviceIds.length} service(s)` : 'No services';
                        return (
                          <tr key={m.name}>
                            <td className="px-3 py-2 text-card-foreground">{m.name}</td>
                            <td className="px-3 py-2 text-card-foreground">{serviceNames}</td>
                            <td className="px-3 py-2 text-card-foreground">{m.workStart && m.workEnd ? `${m.workStart}–${m.workEnd}` : '—'}</td>
                            <td className="px-3 py-2 text-card-foreground">{m.breakStart && m.breakEnd ? `${m.breakStart}–${m.breakEnd}` : '—'}</td>
                            <td className="px-3 py-2">
                              <span className={`inline-flex items-center rounded-full px-2 py-1 text-xs font-medium ${m.available ? 'bg-green-100 text-green-800' : 'bg-red-100 text-red-800'}`}>
                                {m.available ? 'Available' : 'Unavailable'}
                              </span>
                            </td>
                            <td className="px-3 py-2">
                              <div className="flex gap-2">
                                <button
                                  type="button"
                                  onClick={() => editStaff(i)}
                                  className="rounded px-2 py-1 text-sm text-blue-600 hover:bg-blue-50 hover:text-blue-800 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-1"
                                  aria-label={`Edit staff member ${m.name}`}
                                >
                                  Edit
                                </button>
                                <button
                                  type="button"
                                  onClick={() => deleteStaff(i)}
                                  className="rounded px-2 py-1 text-sm text-red-600 hover:bg-red-50 hover:text-red-800 focus:outline-none focus:ring-2 focus:ring-red-500 focus:ring-offset-1"
                                  aria-label={`Delete staff member ${m.name}`}
                                >
                                  Delete
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )
                  : (
                      <tr><td colSpan={6} className="px-3 py-4 text-center text-muted-foreground">No staff members configured</td></tr>
                    )}
            </tbody>
          </table>
        </div>
        <div className="mt-3">
          <button
            type="button"
            onClick={openStaffModal}
            disabled={staffWritesBlocked}
            className="inline-flex h-9 items-center justify-center whitespace-nowrap rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2"
            aria-label="Add new staff member"
          >
            + Add Staff
          </button>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">Manage staff schedules, working hours, and availability for bookings.</p>
      </section>

      {/* 5. Cancellation Rules */}
      <section className="mb-6 border-t pt-4">
        <h4 className="mb-3 text-sm font-medium text-card-foreground">💸 Cancellation Rules</h4>
        <div className="grid gap-4 md:grid-cols-3">
          <div>
            <span className="mb-1 block text-sm font-medium">Policy Type</span>
            <div className="flex flex-col gap-2 text-sm">
              <label className="inline-flex items-center gap-2">
                <input
                  type="radio"
                  name="cancellationPolicy"
                  checked={data.cancellationRules.policy === 'free'}
                  onChange={() => updateCancellationRule('policy', 'free')}
                  className="size-4 border-gray-300 text-primary focus:ring-2 focus:ring-primary focus:ring-offset-1"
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
                  className="size-4 border-gray-300 text-primary focus:ring-2 focus:ring-primary focus:ring-offset-1"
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
                  className="size-4 border-gray-300 text-primary focus:ring-2 focus:ring-primary focus:ring-offset-1"
                  aria-label="No refund policy"
                />
                No refund
              </label>
            </div>
          </div>

          {(data.cancellationRules.policy === 'free' || data.cancellationRules.policy === 'partial') && (
            <div>
              <span className="mb-1 block text-sm font-medium">Cancel Before</span>
              {fieldErrors.cancellationTimeLimit && (
                <p className="mb-1 text-xs text-red-600" role="alert">{fieldErrors.cancellationTimeLimit}</p>
              )}
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={0}
                  max={168}
                  value={data.cancellationRules.timeLimit}
                  onChange={e => updateCancellationRule('timeLimit', Number.parseInt(e.target.value || '0', 10) || 0)}
                  className="w-32 rounded-md border border-input bg-background px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
                  aria-label="Cancellation time limit in hours"
                  aria-invalid={!!fieldErrors.cancellationTimeLimit}
                />
                <span className="text-sm text-muted-foreground">hours before appointment</span>
              </div>
            </div>
          )}

          {data.cancellationRules.policy === 'partial' && (
            <div>
              <span className="mb-1 block text-sm font-medium">Refund Amount</span>
              {fieldErrors.refundPercentage && (
                <p className="mb-1 text-xs text-red-600" role="alert">{fieldErrors.refundPercentage}</p>
              )}
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={0}
                  max={100}
                  value={data.cancellationRules.refundPercentage}
                  onChange={e => updateCancellationRule('refundPercentage', Number.parseInt(e.target.value || '0', 10) || 0)}
                  className="w-24 rounded-md border border-input bg-background px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
                  aria-label="Refund percentage"
                  aria-invalid={!!fieldErrors.refundPercentage}
                />
                <span className="text-sm text-muted-foreground">% of reservation fee</span>
              </div>
            </div>
          )}
        </div>
        <p className="mt-2 text-xs text-muted-foreground">Define how and when customers can cancel appointments and how much is refunded.</p>
      </section>

      {/* 6. Rescheduling Rules */}
      <section className="mb-6 border-t pt-4">
        <h4 className="mb-3 text-sm font-medium text-card-foreground">🔁 Rescheduling Policy</h4>
        <div className="grid gap-4 md:grid-cols-2">
          <div>
            <span className="mb-1 block text-sm font-medium">Rescheduling Policy</span>
            <div className="flex flex-col gap-2 text-sm">
              <label className="inline-flex items-center gap-2">
                <input
                  type="radio"
                  name="reschedulingPolicy"
                  checked={data.cancellationRules.reschedulingPolicy === 'allowed'}
                  onChange={() => updateCancellationRule('reschedulingPolicy', 'allowed')}
                  className="size-4 border-gray-300 text-primary focus:ring-2 focus:ring-primary focus:ring-offset-1"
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
                  className="size-4 border-gray-300 text-primary focus:ring-2 focus:ring-primary focus:ring-offset-1"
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
                  className="size-4 border-gray-300 text-primary focus:ring-2 focus:ring-primary focus:ring-offset-1"
                  aria-label="Customer rescheduling is never allowed"
                />
                Customer rescheduling is never allowed
              </label>
            </div>
          </div>

          {data.cancellationRules.reschedulingPolicy === 'timeLimit' && (
            <div>
              <span className="mb-1 block text-sm font-medium">Reschedule Limit (hours)</span>
              {fieldErrors.reschedulingTimeLimit && (
                <p className="mb-1 text-xs text-red-600" role="alert">{fieldErrors.reschedulingTimeLimit}</p>
              )}
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={1}
                  max={168}
                  value={data.cancellationRules.reschedulingTimeLimit}
                  onChange={e => updateCancellationRule('reschedulingTimeLimit', Number.parseInt(e.target.value || '0', 10) || 1)}
                  className="w-32 rounded-md border border-input bg-background px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
                  aria-label="Rescheduling time limit in hours"
                  aria-invalid={!!fieldErrors.reschedulingTimeLimit}
                />
                <span className="text-sm text-muted-foreground">hours before appointment</span>
              </div>
            </div>
          )}
        </div>
        <p className="mt-2 text-xs text-muted-foreground">Set how close to the appointment customers can change their booking time.</p>
      </section>

      {/* Service payment hold */}
      <section className="mb-6 border-t pt-4">
        <h4 className="mb-3 text-sm font-medium text-card-foreground">💳 Service Payment Hold</h4>
        <div>
          <span className="mb-1 block text-sm font-medium">Unpaid booking hold duration</span>
          {fieldErrors.serviceBookingHoldMinutes && (
            <p className="mb-1 text-xs text-red-600" role="alert">{fieldErrors.serviceBookingHoldMinutes}</p>
          )}
          <div className="flex items-center gap-2">
            <input
              type="number"
              min={5}
              max={120}
              step={1}
              value={data.servicePaymentSettings.serviceBookingHoldMinutes}
              onChange={(e) => {
                const parsed = Number.parseInt(e.target.value, 10);
                setData(prev => ({
                  ...prev,
                  servicePaymentSettings: {
                    serviceBookingHoldMinutes: Number.isNaN(parsed) ? 0 : parsed,
                  },
                }));
                if (fieldErrors.serviceBookingHoldMinutes) {
                  setFieldErrors((prev) => {
                    const next = { ...prev };
                    delete next.serviceBookingHoldMinutes;
                    return next;
                  });
                }
              }}
              className="w-32 rounded-md border border-input bg-background px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
              aria-label="Unpaid booking hold duration in minutes"
              aria-invalid={!!fieldErrors.serviceBookingHoldMinutes}
            />
            <span className="text-sm text-muted-foreground">minutes</span>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            How long an unpaid booking remains reserved before the time becomes available again.
            Applies only to services requiring payment before confirmation.
          </p>
        </div>
      </section>

      {/* 7. Summary */}
      <section className="mb-6 border-t pt-4">
        <h4 className="mb-3 text-sm font-medium text-card-foreground">📋 Summary</h4>
        {renderSummary()}
      </section>

      {mode === 'settings' && (
        <div className="mt-6 flex items-center gap-3">
          <button
            type="button"
            onClick={save}
            disabled={isSaving || isLoading}
            className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-secondary px-4 py-2 text-sm font-medium text-secondary-foreground hover:bg-secondary/80 focus:outline-none focus:ring-2 focus:ring-secondary focus:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
            aria-label="Save all changes"
          >
            {isSaving ? 'Saving…' : 'Save Changes'}
          </button>
        </div>
      )}

      {!verified && !isLoading && (
        <button type="button" onClick={retryLoad}>Refresh availability settings</button>
      )}
      {(error || loadError) && <div className="mt-3 text-sm text-red-600" role="alert">{error || loadError}</div>}
      {success && <div className="mt-3 text-sm text-green-600" role="status">{success}</div>}

      {/* Holiday Modal */}
      {showHolidayModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
          <button type="button" className="absolute inset-0" aria-label="Close dialog" onClick={() => setShowHolidayModal(false)} />
          <div className="relative mx-4 w-full max-w-md rounded-lg border border-border bg-background p-6">
            <h3 className="mb-4 text-lg font-semibold">{editingHolidayIndex !== null ? 'Edit Holiday' : 'Add Holiday'}</h3>
            <div className="space-y-4">
              <div>
                <label className="mb-1 block text-sm font-medium">
                  Date
                  <input
                    type="date"
                    value={holidayForm.date}
                    onChange={e => setHolidayForm(prev => ({ ...prev, date: e.target.value }))}
                    className="w-full rounded-md border border-input bg-background px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
                    aria-label="Holiday date"
                    required
                  />
                </label>
              </div>
              <div>
                <label className="mb-1 block text-sm font-medium">
                  Notes (optional)
                  <textarea
                    value={holidayForm.notes}
                    onChange={e => setHolidayForm(prev => ({ ...prev, notes: e.target.value }))}
                    className="w-full rounded-md border border-input bg-background px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
                    placeholder="Enter holiday description"
                    rows={3}
                    aria-label="Holiday notes"
                  />
                </label>
              </div>
            </div>
            <div className="mt-6 flex gap-3">
              <button
                type="button"
                onClick={saveHolidayRow}
                className="flex-1 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2"
                aria-label={editingHolidayIndex !== null ? 'Update holiday' : 'Add holiday'}
              >
                {editingHolidayIndex !== null ? 'Update' : 'Add'}
              </button>
              <button
                type="button"
                onClick={() => setShowHolidayModal(false)}
                className="flex-1 rounded-md bg-secondary px-4 py-2 text-sm font-medium text-secondary-foreground hover:bg-secondary/80 focus:outline-none focus:ring-2 focus:ring-secondary focus:ring-offset-2"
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
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
          <button type="button" className="absolute inset-0" aria-label="Close dialog" onClick={() => setShowStaffModal(false)} disabled={staffReadbackNeeded || isSavingStaff} />
          <div className="relative mx-4 max-h-[90vh] w-full max-w-md overflow-y-auto rounded-lg border border-border bg-background p-6">
            <h3 className="mb-4 text-lg font-semibold">{editingStaffIndex !== null ? 'Edit Staff Member' : 'Add Staff Member'}</h3>
            <div className="space-y-4">
              <div>
                <label className="mb-1 block text-sm font-medium">
                  Name
                  <input
                    type="text"
                    value={staffForm.name}
                    onChange={e => setStaffField('name', e.target.value)}
                    className="w-full rounded-md border border-input bg-background px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
                    placeholder="Enter staff name"
                    aria-label="Staff name"
                    required
                  />
                </label>
              </div>
              <div>
                <span className="mb-2 block text-sm font-medium">Services this staff member can perform</span>
                {availableServices.length === 0
                  ? (
                      <p className="text-sm text-muted-foreground">No services available. Add services first.</p>
                    )
                  : (() => {
                      // Group services by business category
                      const groupedServices = new Map<string, Array<{ id: number; name: string; category?: string | null }>>();
                      availableServices.forEach((service) => {
                        const key = service.category || 'Uncategorized';
                        if (!groupedServices.has(key)) {
                          groupedServices.set(key, []);
                        }
                        groupedServices.get(key)!.push(service);
                      });

                      // Handle individual service checkbox toggle
                      const handleServiceToggle = (serviceId: number, checked: boolean) => {
                        const currentIds = staffForm.serviceIds || [];
                        if (checked) {
                          setStaffField('serviceIds', [...currentIds, serviceId]);
                        } else {
                          setStaffField('serviceIds', currentIds.filter(id => id !== serviceId));
                        }
                      };

                      // Handle group-level toggle
                      const handleGroupToggle = (category: string, checked: boolean) => {
                        const servicesInGroup = groupedServices.get(category) || [];
                        const groupIds = servicesInGroup.map(s => s.id);
                        const currentIds = staffForm.serviceIds || [];

                        if (checked) {
                          // Add all services in group that aren't already selected
                          const newIds = [...new Set([...currentIds, ...groupIds])];
                          setStaffField('serviceIds', newIds);
                        } else {
                          // Remove all services in group
                          setStaffField('serviceIds', currentIds.filter(id => !groupIds.includes(id)));
                        }
                      };

                      // Check if all services in a group are selected
                      const isGroupFullySelected = (category: string): boolean => {
                        const servicesInGroup = groupedServices.get(category) || [];
                        if (servicesInGroup.length === 0) {
                          return false;
                        }
                        const currentIds = staffForm.serviceIds || [];
                        return servicesInGroup.every(s => currentIds.includes(s.id));
                      };

                      // Check if any services in a group are selected (for indeterminate state)
                      const isGroupPartiallySelected = (category: string): boolean => {
                        const servicesInGroup = groupedServices.get(category) || [];
                        if (servicesInGroup.length === 0) {
                          return false;
                        }
                        const currentIds = staffForm.serviceIds || [];
                        const selectedCount = servicesInGroup.filter(s => currentIds.includes(s.id)).length;
                        return selectedCount > 0 && selectedCount < servicesInGroup.length;
                      };

                      return (
                        <div className="max-h-96 space-y-4 overflow-y-auto rounded-md border border-input bg-background p-4">
                          {Array.from(groupedServices.entries()).map(([category, services]) => {
                            const isFullySelected = isGroupFullySelected(category);
                            const isPartiallySelected = isGroupPartiallySelected(category);

                            return (
                              <div key={category} className="space-y-2">
                                {/* Group header with toggle */}
                                <div className="flex items-center gap-2 border-b border-border pb-1">
                                  <input
                                    type="checkbox"
                                    checked={isFullySelected}
                                    ref={(input) => {
                                      if (input) {
                                        input.indeterminate = isPartiallySelected;
                                      }
                                    }}
                                    onChange={(e) => {
                                      handleGroupToggle(category, e.target.checked);
                                    }}
                                    className="size-4 rounded border-input focus:ring-2 focus:ring-primary focus:ring-offset-1"
                                    aria-label={`Select all ${category} services`}
                                  />
                                  <label className="text-sm font-semibold text-foreground">
                                    {category}
                                  </label>
                                </div>
                                {/* Individual service checkboxes */}
                                <div className="ml-6 space-y-1.5">
                                  {services.map(service => (
                                    <label
                                      key={service.id}
                                      className="flex cursor-pointer items-center gap-2 text-sm text-muted-foreground hover:text-foreground"
                                    >
                                      <input
                                        type="checkbox"
                                        checked={staffForm.serviceIds?.includes(service.id) || false}
                                        onChange={(e) => {
                                          handleServiceToggle(service.id, e.target.checked);
                                        }}
                                        className="size-4 rounded border-input focus:ring-2 focus:ring-primary focus:ring-offset-1"
                                        aria-label={`Select ${service.name}`}
                                      />
                                      <span>{service.name}</span>
                                    </label>
                                  ))}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      );
                    })()}
              </div>
              <div>
                <span className="mb-1 block text-sm font-medium">Working Hours</span>
                <div className="flex items-center gap-2">
                  <input
                    type="time"
                    value={staffForm.workStart}
                    onChange={e => setStaffField('workStart', e.target.value)}
                    className="flex-1 rounded-md border border-input bg-background px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
                    aria-label="Work start time"
                  />
                  <span className="text-muted-foreground">to</span>
                  <input
                    type="time"
                    value={staffForm.workEnd}
                    onChange={e => setStaffField('workEnd', e.target.value)}
                    className="flex-1 rounded-md border border-input bg-background px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
                    aria-label="Work end time"
                  />
                </div>
              </div>
              <div>
                <span className="mb-1 block text-sm font-medium">Break Hours (optional)</span>
                <div className="flex items-center gap-2">
                  <input
                    type="time"
                    value={staffForm.breakStart}
                    onChange={e => setStaffField('breakStart', e.target.value)}
                    className="flex-1 rounded-md border border-input bg-background px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
                    aria-label="Break start time"
                  />
                  <span className="text-muted-foreground">to</span>
                  <input
                    type="time"
                    value={staffForm.breakEnd}
                    onChange={e => setStaffField('breakEnd', e.target.value)}
                    className="flex-1 rounded-md border border-input bg-background px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-1"
                    aria-label="Break end time"
                  />
                </div>
              </div>
              <div>
                <label className="flex items-center gap-2 text-sm font-medium">
                  <input
                    type="checkbox"
                    checked={staffForm.available}
                    onChange={e => setStaffField('available', e.target.checked)}
                    className="size-4 rounded border-input focus:ring-2 focus:ring-primary focus:ring-offset-1"
                    aria-label="Available for bookings"
                  />
                  Available for bookings
                </label>
              </div>
            </div>
            {staffReadbackNeeded && (
              <button type="button" onClick={() => void refreshSavedStaff()} disabled={isSavingStaff}>Refresh staff</button>
            )}
            <div className="mt-6 flex gap-3">
              <button
                type="button"
                onClick={saveStaffRow}
                disabled={staffWritesBlocked}
                className="flex-1 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
                aria-label={editingStaffIndex !== null ? 'Update staff member' : 'Add staff member'}
              >
                {isSavingStaff ? 'Saving...' : (editingStaffIndex !== null ? 'Update' : 'Add')}
              </button>
              <button
                type="button"
                onClick={() => setShowStaffModal(false)}
                disabled={staffReadbackNeeded || isSavingStaff}
                className="flex-1 rounded-md bg-secondary px-4 py-2 text-sm font-medium text-secondary-foreground hover:bg-secondary/80 focus:outline-none focus:ring-2 focus:ring-secondary focus:ring-offset-2"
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
