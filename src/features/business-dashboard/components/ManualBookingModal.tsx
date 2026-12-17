'use client';

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';

import { DateInput } from '@/components/ui/date-input';
import {
  Drawer,
  DrawerBody,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer';
import { operatorDialog } from '@/components/ui/operatorDialog';
import { PhoneInput } from '@/components/ui/PhoneInput';
import { PHONE_COUNTRIES, usePhoneInput } from '@/components/ui/usePhoneInput';
import { normalizeToE164 } from '@/utils/phone';

import type {
  ManualBookingAvailability,
  ManualBookingExtraDisplay,
  ManualBookingForm,
} from '../business-dashboard.types';
import { RecordPaymentModal } from './RecordPaymentModal';

type RoomPricingMeta = {
  pricePerNight: number;
  currency?: string | null;
  maxGuests?: number | null;
};

type ManualBookingModalProps = {
  isOpen: boolean;
  form: ManualBookingForm;
  availability: ManualBookingAvailability;
  serviceOptions: string[];
  staffOptions: string[];
  roomOptions: string[];
  isHospitality: boolean;
  roomMeta: RoomPricingMeta | null;
  extras: ManualBookingExtraDisplay[];
  selectedExtras: Array<{ option: ManualBookingExtraDisplay; quantity: number }>;
  maxGuests: number | null;
  errors?: Partial<Record<keyof ManualBookingForm | 'form' | 'availability', string>>;
  isSaving?: boolean;
  minimumServiceDate?: string;
  defaultCountryCode?: string; // ISO country code from organization (e.g., 'NG', 'GB')
  onClose: () => void;
  onChange: <Field extends keyof ManualBookingForm>(field: Field, value: ManualBookingForm[Field]) => void;
  onSubmit: () => void;
  onRecordPayment?: (bookingId: number, payload: {
    amount: number;
    paymentMethod: string;
    notes?: string | null;
  }) => Promise<{ success: boolean; data?: { paidAmount: number; balanceDue: number }; error?: string }>;
  createdBookingId?: number | null;
  createdBookingCode?: string | null;
  onPaymentSuccess?: () => void;
};

const SECTION_CLASSES = 'rounded-xl border border-gray-200 bg-white/90 p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-900/80';
const DEFAULT_CURRENCY = 'GBP';

const parseNumber = (value: number | string | null | undefined): number => {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value === 'string') {
    const parsed = Number.parseFloat(value.trim());
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
};

const formatCurrency = (value: number, currency = DEFAULT_CURRENCY) => {
  const amount = Number.isFinite(value) ? value : 0;
  try {
    return new Intl.NumberFormat('en-GB', {
      style: 'currency',
      currency,
      minimumFractionDigits: Math.abs(amount - Math.trunc(amount)) > 0.001 ? 2 : 0,
      maximumFractionDigits: Math.abs(amount - Math.trunc(amount)) > 0.001 ? 2 : 0,
    }).format(amount);
  } catch {
    return `${currency} ${amount.toFixed(2)}`;
  }
};
export function ManualBookingModal({
  isOpen,
  form,
  availability,
  serviceOptions,
  staffOptions,
  roomOptions,
  isHospitality,
  roomMeta,
  extras,
  selectedExtras,
  maxGuests,
  errors,
  isSaving = false,
  minimumServiceDate,
  onClose,
  onChange,
  onSubmit,
  onRecordPayment,
  createdBookingId,
  createdBookingCode,
  onPaymentSuccess,
  defaultCountryCode,
}: ManualBookingModalProps) {
  const fieldId = useId();
  const firstFieldRef = useRef<HTMLInputElement>(null);

  // Phone input state - use hook to manage country code and local number
  // Default to organization's country, fallback to GB if not provided
  // Initialize with null for new bookings to ensure blank field
  const phoneInput = usePhoneInput(defaultCountryCode || 'GB', form.customerPhone || null);

  // Track if modal was just opened to reset phone input only once
  const prevIsOpenRef = useRef(isOpen);

  // Reset phone input when modal opens for a new booking (form.customerPhone is empty or blank)
  useEffect(() => {
    // Only reset when modal transitions from closed to open
    if (isOpen && !prevIsOpenRef.current) {
      const hasPhoneValue = form.customerPhone && form.customerPhone.trim() !== '';
      if (!hasPhoneValue) {
        // Reset phone input to blank when opening modal for new booking
        phoneInput.setLocalNumber('');
        phoneInput.setCountryCode(defaultCountryCode || 'GB');
      }
    }
    prevIsOpenRef.current = isOpen;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]); // Only depend on isOpen to avoid resetting while user types

  // Payment state
  const [isPaymentModalOpen, setIsPaymentModalOpen] = useState(false);
  const [isRecordingPayment, setIsRecordingPayment] = useState(false);
  const [paidAmount, setPaidAmount] = useState(0);
  const [balanceDue, setBalanceDue] = useState(parseNumber(form.totalPrice));

  // Reset payment state when drawer closes or booking ID changes
  useEffect(() => {
    if (!isOpen) {
      setPaidAmount(0);
      setBalanceDue(parseNumber(form.totalPrice));
      setIsPaymentModalOpen(false);
    }
  }, [isOpen, form.totalPrice]);

  // Update balance when total price changes
  useEffect(() => {
    const total = parseNumber(form.totalPrice);
    setBalanceDue(total - paidAmount);
  }, [form.totalPrice, paidAmount]);

  // Auto-open payment modal when booking is created
  useEffect(() => {
    if (createdBookingId && onRecordPayment) {
      // Payment data will be updated after payment is recorded
      // For now, start with 0 paid amount
      setPaidAmount(0);
      setBalanceDue(parseNumber(form.totalPrice));
      // Auto-open payment modal immediately after booking creation
      setIsPaymentModalOpen(true);
    }
  }, [createdBookingId, form.totalPrice, onRecordPayment]);
  const [hasManualPriceOverride, setHasManualPriceOverride] = useState(false);
  const [autoPriceContextKey, setAutoPriceContextKey] = useState<string | null>(null);
  const [manualOverrideContextKey, setManualOverrideContextKey] = useState<string | null>(null);
  const [pendingRecalc, setPendingRecalc] = useState<{ price: string; contextKey: string } | null>(null);

  const activeRoomConflicts = useMemo(() => {
    if (!form.roomType) {
      return [];
    }
    const conflict = availability.roomConflicts.find(item => item.roomType === form.roomType);
    return conflict?.ranges ?? [];
  }, [availability.roomConflicts, form.roomType]);

  const helpText = form.bookingType === 'service'
    ? 'Pick a staff member and available slot to log the visit.'
    : 'Choose a room and date range to reserve manually.';

  const currencyCode = roomMeta?.currency ?? DEFAULT_CURRENCY;

  useEffect(() => {
    if (!isOpen) {
      setHasManualPriceOverride(false);
      setAutoPriceContextKey(null);
      setManualOverrideContextKey(null);
      setPendingRecalc(null);
      return;
    }
    // Clear any stale errors when modal opens
    // Errors will be set again by server validation if needed
    const timeout = window.setTimeout(() => {
      firstFieldRef.current?.focus({ preventScroll: true });
    }, 40);
    return () => window.clearTimeout(timeout);
  }, [isOpen]);

  const normalizeRoomKey = useCallback((roomType: string) => roomType.trim().toLowerCase(), []);

  const currentContextKey = useMemo(() => {
    if (form.bookingType !== 'room') {
      return null;
    }
    const extrasKey = selectedExtras
      .map(({ option, quantity }) => `${option.id}:${quantity}`)
      .join(',');
    return [
      normalizeRoomKey(form.roomType),
      form.checkIn,
      form.checkOut,
      form.adults,
      form.children,
      extrasKey,
    ].join('|');
  }, [form.bookingType, form.roomType, form.checkIn, form.checkOut, form.adults, form.children, normalizeRoomKey, selectedExtras]);

  useEffect(() => {
    if (form.bookingType !== 'room') {
      setPendingRecalc(null);
      return;
    }
    const contextKey = currentContextKey;
    if (!contextKey) {
      setPendingRecalc(null);
      return;
    }

    const nights = calculateNights(form.checkIn, form.checkOut);
    if (nights <= 0) {
      setPendingRecalc(null);
      return;
    }
    const effectiveNights = Math.max(1, nights);
    const baseRate = roomMeta ? Math.max(0, roomMeta.pricePerNight || 0) : 0;
    const guestTotal = Math.max(0, form.adults + form.children);

    const extrasTotal = selectedExtras.reduce((sum, { option, quantity }) => {
      const price = Math.max(0, option.price || 0);
      const units = Math.max(1, quantity || 1);
      if (option.chargeType === 'per_person') {
        return sum + price * guestTotal * units;
      }
      if (option.chargeType === 'one_time') {
        return sum + price * units;
      }
      return sum + price * effectiveNights * units;
    }, 0);

    const calculatedPrice = (baseRate * effectiveNights + extrasTotal).toFixed(2);

    if (!form.totalPrice) {
      onChange('totalPrice', calculatedPrice as ManualBookingForm['totalPrice']);
      setHasManualPriceOverride(false);
      setAutoPriceContextKey(contextKey);
      setManualOverrideContextKey(null);
      setPendingRecalc(null);
      return;
    }

    if (!hasManualPriceOverride) {
      if (autoPriceContextKey !== contextKey || form.totalPrice !== calculatedPrice) {
        onChange('totalPrice', calculatedPrice as ManualBookingForm['totalPrice']);
        setAutoPriceContextKey(contextKey);
      }
      setPendingRecalc(null);
      return;
    }

    if (manualOverrideContextKey === contextKey) {
      setPendingRecalc(null);
      return;
    }

    setPendingRecalc({ price: calculatedPrice, contextKey });
  }, [
    autoPriceContextKey,
    currentContextKey,
    form.adults,
    form.bookingType,
    form.checkIn,
    form.checkOut,
    form.children,
    form.totalPrice,
    hasManualPriceOverride,
    manualOverrideContextKey,
    onChange,
    roomMeta,
    selectedExtras,
  ]);

  const handleConfirmRecalculation = useCallback(() => {
    if (!pendingRecalc) {
      return;
    }
    onChange('totalPrice', pendingRecalc.price as ManualBookingForm['totalPrice']);
    setHasManualPriceOverride(false);
    setAutoPriceContextKey(pendingRecalc.contextKey);
    setManualOverrideContextKey(null);
    setPendingRecalc(null);
  }, [onChange, pendingRecalc]);

  const handleKeepManualPrice = useCallback(() => {
    if (!pendingRecalc) {
      return;
    }
    setHasManualPriceOverride(true);
    setManualOverrideContextKey(pendingRecalc.contextKey);
    setPendingRecalc(null);
  }, [pendingRecalc]);

  const handleTotalPriceChange = useCallback((rawValue: string) => {
    const sanitized = rawValue.replace(/[^0-9.,]/g, '').replace(',', '.');
    const parts = sanitized.split('.');
    const normalized = parts.length > 1
      ? `${parts[0]}.${parts.slice(1).join('')}`
      : parts[0];
    const finalValue = rawValue === '' ? '' : normalized;
    onChange('totalPrice', finalValue as ManualBookingForm['totalPrice']);
    if (form.bookingType === 'room' && currentContextKey) {
      setHasManualPriceOverride(true);
      setManualOverrideContextKey(currentContextKey);
      setAutoPriceContextKey(null);
      setPendingRecalc(null);
    } else if (form.bookingType !== 'room') {
      setHasManualPriceOverride(true);
    }
  }, [currentContextKey, form.bookingType, onChange]);

  if (!isOpen) {
    return null;
  }

  const handleOpenChange = (open: boolean) => {
    if (!open) {
      onClose();
    }
  };

  return (
    <Drawer open={isOpen} onOpenChange={handleOpenChange}>
      <DrawerContent className="bg-gradient-to-br from-white via-white to-slate-50 dark:from-zinc-950 dark:via-zinc-900 dark:to-zinc-950">
        <div className="flex h-full flex-col overflow-hidden">
          <DrawerHeader className="sticky top-0 z-10 flex items-start justify-between gap-4 border-b border-gray-200 bg-white/90 px-6 py-5 backdrop-blur-md dark:border-zinc-800 dark:bg-zinc-900/90">
            <div>
              <DrawerTitle className="text-xl font-semibold">
                Manual Booking
              </DrawerTitle>
              <DrawerDescription className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                Log a booking override without the customer flow.
                {' '}
                {helpText}
              </DrawerDescription>
            </div>
            <DrawerClose asChild>
              <button
                type="button"
                onClick={onClose}
                className="rounded-full border border-gray-200 p-2 text-gray-500 transition hover:bg-gray-100 hover:text-gray-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:border-zinc-700 dark:text-gray-300 dark:hover:bg-zinc-800"
                aria-label="Close manual booking drawer"
              >
                ✕
              </button>
            </DrawerClose>
          </DrawerHeader>

          <DrawerBody className="flex-1 space-y-6 overflow-y-auto p-6">
            {errors?.form
              ? (
                  <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300">
                    {errors.form}
                  </div>
                )
              : null}

            <section className={SECTION_CLASSES}>
              <header className="mb-4 flex items-center justify-between">
                <div>
                  <h3 className="text-base font-semibold text-gray-900 dark:text-gray-100">Booking Info</h3>
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    Keep it light—just the essentials for your override.
                  </p>
                </div>
                <div className="inline-flex items-center rounded-full bg-indigo-50 px-3 py-1 text-xs font-semibold text-indigo-600 dark:bg-indigo-500/10 dark:text-indigo-300">
                  Source: Manual dashboard
                </div>
              </header>

              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <div className="md:col-span-2">
                  <label htmlFor={`${fieldId}-customerName`} className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-200">
                    {form.bookingType === 'service' ? 'Contact name' : 'Customer name'}
                    {' '}
                    <span className="text-rose-500">*</span>
                  </label>
                  <input
                    id={`${fieldId}-customerName`}
                    type="text"
                    ref={firstFieldRef}
                    value={form.customerName}
                    onChange={event => onChange('customerName', event.target.value)}
                    placeholder={form.bookingType === 'service' ? 'Account holder / person to notify' : 'Walk-in guest or caller name'}
                    className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-zinc-700 dark:bg-zinc-900 dark:text-gray-100"
                  />
                  {errors?.customerName
                    ? (
                        <p className="mt-1 text-xs text-rose-500">{errors.customerName}</p>
                      )
                    : null}
                </div>
                {form.bookingType === 'service'
                  ? (
                      <div className="md:col-span-2">
                        <label htmlFor={`${fieldId}-bookedForName`} className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-200">
                          Booking for
                          {' '}
                          <span className="text-xs text-gray-500">(optional — leave blank if same as contact)</span>
                        </label>
                        <input
                          id={`${fieldId}-bookedForName`}
                          type="text"
                          value={form.bookedForName || ''}
                          onChange={event => onChange('bookedForName', event.target.value)}
                          placeholder="Person receiving the service"
                          className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-zinc-700 dark:bg-zinc-900 dark:text-gray-100"
                        />
                        {errors?.bookedForName
                          ? (
                              <p className="mt-1 text-xs text-rose-500">{errors.bookedForName}</p>
                            )
                          : null}
                      </div>
                    )
                  : null}
                <div>
                  <label htmlFor={`${fieldId}-customerEmail`} className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-200">
                    Email
                    {' '}
                    <span className="text-xs text-gray-500">(optional)</span>
                  </label>
                  <input
                    id={`${fieldId}-customerEmail`}
                    type="email"
                    value={form.customerEmail || ''}
                    onChange={event => onChange('customerEmail', event.target.value)}
                    placeholder="customer@example.com"
                    className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-zinc-700 dark:bg-zinc-900 dark:text-gray-100"
                  />
                  {errors?.customerEmail
                    ? (
                        <p className="mt-1 text-xs text-rose-500">{errors.customerEmail}</p>
                      )
                    : null}
                </div>
                <div>
                  <p className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-200">
                    Phone
                    {' '}
                    <span className="text-rose-500">*</span>
                  </p>
                  <PhoneInput
                    value={phoneInput.localNumber}
                    onChange={(localNumber) => {
                      phoneInput.setLocalNumber(localNumber);
                      // Normalize to E.164 when local number changes
                      const e164 = normalizeToE164(phoneInput.phoneCode, localNumber);
                      onChange('customerPhone', e164 || '');
                    }}
                    onPhoneCodeChange={(phoneCode) => {
                    // Find country with matching phone code and update
                      const matchedCountry = PHONE_COUNTRIES.find(c => c.phoneCode === phoneCode);
                      if (matchedCountry) {
                        phoneInput.setCountryCode(matchedCountry.code);
                      }
                      // Normalize to E.164
                      const e164 = normalizeToE164(phoneCode, phoneInput.localNumber);
                      onChange('customerPhone', e164 || '');
                    }}
                    defaultCountryCode={phoneInput.countryCode}
                    required
                    placeholder="8123456789"
                    error={errors?.customerPhone}
                    aria-label="Customer phone number"
                  />
                  {!errors?.customerPhone && (
                    <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                      Required for WhatsApp notifications
                    </p>
                  )}
                </div>

                {form.bookingType === 'service'
                  ? (
                      <>
                        <div>
                          <label htmlFor={`${fieldId}-serviceName`} className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-200">
                            Service name
                          </label>
                          <input
                            id={`${fieldId}-serviceName`}
                            type="text"
                            list="manual-booking-service-options"
                            value={form.serviceName}
                            onChange={event => onChange('serviceName', event.target.value as ManualBookingForm['serviceName'])}
                            placeholder="Service to deliver"
                            className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-zinc-700 dark:bg-zinc-900 dark:text-gray-100"
                          />
                          <datalist id="manual-booking-service-options">
                            {serviceOptions.map(option => (
                              <option key={option} value={option} />
                            ))}
                          </datalist>
                          {errors?.serviceName
                            ? (
                                <p className="mt-1 text-xs text-rose-500">{errors.serviceName}</p>
                              )
                            : null}
                        </div>

                        <div>
                          <label htmlFor={`${fieldId}-staffName`} className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-200">
                            Staff member
                          </label>
                          <input
                            id={`${fieldId}-staffName`}
                            type="text"
                            list="manual-booking-staff-options"
                            value={form.staffName}
                            onChange={event => onChange('staffName', event.target.value as ManualBookingForm['staffName'])}
                            placeholder="Who is handling it?"
                            className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-zinc-700 dark:bg-zinc-900 dark:text-gray-100"
                          />
                          <datalist id="manual-booking-staff-options">
                            {staffOptions.map(option => (
                              <option key={option} value={option} />
                            ))}
                          </datalist>
                          {errors?.staffName
                            ? (
                                <p className="mt-1 text-xs text-rose-500">{errors.staffName}</p>
                              )
                            : null}
                        </div>

                        <div>
                          <label htmlFor={`${fieldId}-appointmentDate`} className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-200">
                            Appointment date
                          </label>
                          <DateInput
                            id={`${fieldId}-appointmentDate`}
                            value={form.appointmentDate ?? ''}
                            min={minimumServiceDate}
                            onChange={event => onChange('appointmentDate', event.target.value)}
                          />
                          {errors?.appointmentDate && <p className="mt-1 text-xs text-rose-500">{errors.appointmentDate}</p>}
                        </div>

                        <div className="md:col-span-2">
                          <label htmlFor={`${fieldId}-time`} className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-200">
                            Time slot
                          </label>
                          <select
                            id={`${fieldId}-time`}
                            value={form.time}
                            onChange={event => onChange('time', event.target.value as ManualBookingForm['time'])}
                            className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-zinc-700 dark:bg-zinc-900 dark:text-gray-100"
                          >
                            <option value="">Select time</option>
                            {availability.serviceSlots.map(slot => (
                              <option key={slot.value} value={slot.value} disabled={!slot.available}>
                                {slot.label}
                                {!slot.available ? ' — booked' : ''}
                              </option>
                            ))}
                          </select>
                          {errors?.time
                            ? (
                                <p className="mt-1 text-xs text-rose-500">{errors.time}</p>
                              )
                            : null}
                          {availability.serviceSlots.length > 0
                            ? (
                                <div className="mt-3 flex flex-wrap gap-2 text-xs">
                                  {availability.serviceSlots.slice(0, 8).map((slot) => {
                                    const isSelected = form.time === slot.value;
                                    return (
                                      <span
                                        key={`mini-${slot.value}`}
                                        className={`inline-flex items-center rounded-full px-2.5 py-1 ${
                                          isSelected
                                            ? 'bg-indigo-500 text-white'
                                            : slot.available
                                              ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300'
                                              : 'bg-rose-100 text-rose-600 opacity-70 dark:bg-rose-900/40 dark:text-rose-300'
                                        }`}
                                      >
                                        {slot.label.replace(/\s+/g, '')}
                                      </span>
                                    );
                                  })}
                                </div>
                              )
                            : (
                                <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                                  Choose a staff member to load their slots.
                                </p>
                              )}
                        </div>
                      </>
                    )
                  : (
                      <>
                        <div>
                          <label htmlFor={`${fieldId}-roomType`} className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-200">
                            Room type
                          </label>
                          <select
                            id={`${fieldId}-roomType`}
                            value={form.roomType}
                            onChange={event => onChange('roomType', event.target.value as ManualBookingForm['roomType'])}
                            className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-zinc-700 dark:bg-zinc-900 dark:text-gray-100"
                          >
                            <option value="">Select room type</option>
                            {roomOptions.map(option => (
                              <option key={option} value={option}>{option}</option>
                            ))}
                          </select>
                          {errors?.roomType
                            ? (
                                <p className="mt-1 text-xs text-rose-500">{errors.roomType}</p>
                              )
                            : null}
                        </div>

                        <div>
                          <label htmlFor={`${fieldId}-checkIn`} className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-200">
                            Check-in
                          </label>
                          <DateInput
                            id={`${fieldId}-checkIn`}
                            value={form.checkIn}
                            onChange={event => onChange('checkIn', event.target.value as ManualBookingForm['checkIn'])}
                            className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-zinc-700 dark:bg-zinc-900 dark:text-gray-100"
                          />
                          {errors?.checkIn
                            ? (
                                <p className="mt-1 text-xs text-rose-500">{errors.checkIn}</p>
                              )
                            : null}
                        </div>

                        <div>
                          <label htmlFor={`${fieldId}-checkOut`} className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-200">
                            Check-out
                          </label>
                          <DateInput
                            id={`${fieldId}-checkOut`}
                            value={form.checkOut}
                            min={form.checkIn}
                            onChange={event => onChange('checkOut', event.target.value as ManualBookingForm['checkOut'])}
                            className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-zinc-700 dark:bg-zinc-900 dark:text-gray-100"
                          />
                          {errors?.checkOut
                            ? (
                                <p className="mt-1 text-xs text-rose-500">{errors.checkOut}</p>
                              )
                            : null}
                        </div>

                        <div className="md:col-span-2">
                          {errors?.availability
                            ? (
                                <p className="text-xs text-rose-500">{errors.availability}</p>
                              )
                            : activeRoomConflicts.length > 0
                              ? (
                                  <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-700 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-300">
                                    <p className="font-semibold">Heads up: overlapping stays detected</p>
                                    <ul className="mt-2 space-y-1">
                                      {activeRoomConflicts.map(range => (
                                        <li key={`${range.checkIn}-${range.checkOut}-${range.customerName}`}>
                                          <span className="font-medium">{range.customerName}</span>
                                          {' • '}
                                          {range.checkIn}
                                          {' → '}
                                          {range.checkOut}
                                        </li>
                                      ))}
                                    </ul>
                                  </div>
                                )
                              : (
                                  <p className="text-xs text-gray-500 dark:text-gray-400">
                                    Slot looks free. You can add a quick note in the booking later if needed.
                                  </p>
                                )}
                        </div>
                      </>
                    )}
              </div>
            </section>

            {isHospitality && form.bookingType === 'room'
              ? (
                  <section className={SECTION_CLASSES}>
                    <header className="mb-4">
                      <h3 className="text-base font-semibold text-gray-900 dark:text-gray-100">Guests</h3>
                      <p className="text-xs text-gray-500 dark:text-gray-400">
                        Count guests to keep availability and pricing accurate.
                      </p>
                    </header>

                    <div className="grid gap-4 md:grid-cols-2">
                      <GuestCounter
                        label="Adults"
                        value={form.adults}
                        min={1}
                        max={maxGuests ?? undefined}
                        onChange={value => onChange('adults', value as ManualBookingForm['adults'])}
                      />
                      <GuestCounter
                        label="Children"
                        value={form.children}
                        min={0}
                        max={maxGuests != null ? Math.max(0, maxGuests - form.adults) : undefined}
                        onChange={value => onChange('children', value as ManualBookingForm['children'])}
                      />
                    </div>
                    {errors?.adults
                      ? (
                          <p className="mt-1 text-xs text-rose-500">{errors.adults}</p>
                        )
                      : null}
                    {errors?.children
                      ? (
                          <p className="mt-1 text-xs text-rose-500">{errors.children}</p>
                        )
                      : null}
                  </section>
                )
              : null}

            {isHospitality && form.bookingType === 'room' && extras.length > 0
              ? (
                  <section className={SECTION_CLASSES}>
                    <header className="mb-4">
                      <h3 className="text-base font-semibold text-gray-900 dark:text-gray-100">Extras</h3>
                      <p className="text-xs text-gray-500 dark:text-gray-400">
                        Optional add-ons to personalise the stay.
                      </p>
                    </header>

                    <div className="space-y-4">
                      {extras.map((extra) => {
                        const isSelected = form.selectedExtras.some(item => item.extraId === String(extra.id));
                        const quantity = form.selectedExtras.find(item => item.extraId === String(extra.id))?.quantity ?? 1;
                        const chargeLabel = extra.chargeType === 'per_person'
                          ? 'Per person'
                          : extra.chargeType === 'one_time'
                            ? 'One-time'
                            : 'Per night';

                        return (
                          <div
                            key={extra.id}
                            className="rounded-lg border border-gray-200 bg-white p-3 shadow-sm dark:border-zinc-700 dark:bg-zinc-900"
                          >
                            <div className="flex items-start gap-3">
                              <input
                                type="checkbox"
                                checked={isSelected}
                                onChange={(event) => {
                                  if (event.target.checked) {
                                    onChange(
                                      'selectedExtras',
                                      [
                                        ...form.selectedExtras,
                                        { extraId: String(extra.id), quantity: 1 },
                                      ] as ManualBookingForm['selectedExtras'],
                                    );
                                  } else {
                                    onChange(
                                      'selectedExtras',
                                      form.selectedExtras.filter(item => item.extraId !== String(extra.id)) as ManualBookingForm['selectedExtras'],
                                    );
                                  }
                                }}
                                className="mt-1 size-4 rounded border-gray-300 text-indigo-600 focus:ring-indigo-500"
                              />

                              <div className="flex-1 space-y-2">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                                    {extra.name}
                                  </span>
                                  <span className="text-xs text-gray-500 dark:text-gray-400">
                                    {formatCurrency(extra.price, currencyCode)}
                                    {' '}
                                    •
                                    {chargeLabel}
                                  </span>
                                </div>
                                {extra.description
                                  ? (
                                      <p className="text-xs text-gray-500 dark:text-gray-400">{extra.description}</p>
                                    )
                                  : null}

                                {isSelected && extra.allowQuantity
                                  ? (
                                      <QuantityStepper
                                        value={quantity}
                                        min={1}
                                        onChange={(value) => {
                                          onChange(
                                            'selectedExtras',
                                            form.selectedExtras.map(item =>
                                              item.extraId === String(extra.id)
                                                ? { ...item, quantity: value }
                                                : item,
                                            ) as ManualBookingForm['selectedExtras'],
                                          );
                                        }}
                                      />
                                    )
                                  : null}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                )
              : null}

            <section className={SECTION_CLASSES}>
              <header className="mb-4 flex items-center justify-between">
                <div>
                  <h3 className="text-base font-semibold text-gray-900 dark:text-gray-100">Payment & Status</h3>
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    Capture the essentials so reporting stays in sync.
                  </p>
                </div>
              </header>

              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <div>
                  <label htmlFor={`${fieldId}-totalPrice`} className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-200">
                    Total price
                  </label>
                  <input
                    id={`${fieldId}-totalPrice`}
                    type="number"
                    min="0"
                    step="0.01"
                    value={form.totalPrice}
                    onChange={event => handleTotalPriceChange(event.target.value)}
                    placeholder="0.00"
                    className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-zinc-700 dark:bg-zinc-900 dark:text-gray-100"
                  />
                  {errors?.totalPrice
                    ? (
                        <p className="mt-1 text-xs text-rose-500">{errors.totalPrice}</p>
                      )
                    : null}
                  <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                    Auto-calculated from room pricing. You may override it if needed.
                  </p>
                  {pendingRecalc
                    ? (
                        <div className="mt-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-700 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300">
                          <p>Recalculate price based on room pricing?</p>
                          <div className="mt-2 flex flex-wrap gap-2">
                            <button
                              type="button"
                              onClick={handleConfirmRecalculation}
                              className="rounded-md bg-amber-500 px-3 py-1 text-xs font-semibold text-white shadow-sm transition hover:bg-amber-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500/70"
                            >
                              Yes, recalculate
                            </button>
                            <button
                              type="button"
                              onClick={handleKeepManualPrice}
                              className="rounded-md border border-amber-400 px-3 py-1 text-xs font-semibold text-amber-600 transition hover:bg-amber-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70 dark:border-amber-700 dark:text-amber-200 dark:hover:bg-amber-900/40"
                            >
                              No, keep my price
                            </button>
                          </div>
                        </div>
                      )
                    : null}
                </div>

                {/* Payment Summary - Read-only */}
                <div className="md:col-span-2">
                  <div className="rounded-lg border border-gray-200 bg-gray-50 p-3 dark:border-zinc-700 dark:bg-zinc-800/50">
                    <h4 className="mb-2 text-xs font-semibold text-gray-700 dark:text-gray-300">Payment Summary</h4>
                    {createdBookingCode && (
                      <div className="mb-2 rounded-md bg-emerald-50 px-2 py-1.5 text-xs dark:bg-emerald-900/20">
                        <span className="font-medium text-emerald-700 dark:text-emerald-300">Booking Code: </span>
                        <span className="font-mono font-semibold text-emerald-800 dark:text-emerald-200">{createdBookingCode}</span>
                      </div>
                    )}
                    <div className="space-y-1 text-xs">
                      <div className="flex items-center justify-between">
                        <span className="text-gray-600 dark:text-gray-400">Total Price:</span>
                        <span className="font-medium text-gray-900 dark:text-gray-100">{formatCurrency(parseNumber(form.totalPrice))}</span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-gray-600 dark:text-gray-400">Paid:</span>
                        <span className="font-medium text-gray-900 dark:text-gray-100">{formatCurrency(paidAmount)}</span>
                      </div>
                      <div className="flex items-center justify-between border-t border-gray-200 pt-1 dark:border-zinc-700">
                        <span className="text-gray-600 dark:text-gray-400">Balance:</span>
                        <span className="font-semibold text-gray-900 dark:text-gray-100">{formatCurrency(balanceDue)}</span>
                      </div>
                    </div>
                    {!createdBookingId && (
                      <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                        You can record payments after saving the booking.
                      </p>
                    )}
                  </div>
                </div>

                {form.bookingType === 'service' || !isHospitality
                  ? (
                      <fieldset className="min-w-0">
                        <legend className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-200">
                          Status
                        </legend>
                        <div className="flex gap-2">
                          {(['completed', 'upcoming'] as const).map((statusOption) => {
                            const isActive = form.status === statusOption;
                            return (
                              <button
                                key={statusOption}
                                type="button"
                                aria-pressed={isActive}
                                onClick={() => onChange('status', statusOption)}
                                className={`flex-1 rounded-md border px-3 py-2 text-sm font-medium capitalize transition ${
                                  isActive
                                    ? 'border-emerald-500 bg-emerald-500/10 text-emerald-600 shadow-sm dark:border-emerald-400 dark:bg-emerald-500/20 dark:text-emerald-200'
                                    : 'border-gray-300 text-gray-600 hover:border-emerald-300 hover:text-emerald-500 dark:border-zinc-700 dark:text-gray-300 dark:hover:border-emerald-400 dark:hover:text-emerald-300'
                                }`}
                              >
                                {statusOption}
                              </button>
                            );
                          })}
                        </div>
                      </fieldset>
                    )
                  : null}
              </div>
            </section>

            {isHospitality
              ? (
                  <section className={SECTION_CLASSES}>
                    <header className="mb-2">
                      <h3 className="text-base font-semibold text-gray-900 dark:text-gray-100">Notes</h3>
                      <p className="text-xs text-gray-500 dark:text-gray-400">
                        Internal comments only. Do not store passport or ID numbers here.
                      </p>
                    </header>
                    <textarea
                      value={form.adminNotes ?? ''}
                      onChange={event => onChange('adminNotes', event.target.value as ManualBookingForm['adminNotes'])}
                      rows={4}
                      placeholder="Add arrival details, preferences, or reminders for the team."
                      className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-zinc-700 dark:bg-zinc-900 dark:text-gray-100"
                    />
                  </section>
                )
              : null}

          </DrawerBody>

          <DrawerFooter className="sticky bottom-0 flex flex-col gap-3 border-t border-gray-200 bg-white/90 px-6 py-5 backdrop-blur-md dark:border-zinc-800 dark:bg-zinc-900/90 sm:flex-row sm:items-center sm:justify-between">
            <DrawerClose asChild>
              <button
                type="button"
                onClick={onClose}
                className="inline-flex items-center justify-center rounded-md border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 transition hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 dark:border-zinc-700 dark:text-gray-200 dark:hover:bg-zinc-800"
              >
                Cancel
              </button>
            </DrawerClose>
            <button
              type="button"
              onClick={onSubmit}
              disabled={isSaving}
              className="inline-flex items-center justify-center rounded-md bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-sm transition hover:bg-indigo-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {isSaving ? 'Saving…' : 'Save manual booking'}
            </button>
          </DrawerFooter>
        </div>
      </DrawerContent>

      {/* Record Payment Modal */}
      {createdBookingId && onRecordPayment && (
        <RecordPaymentModal
          isOpen={isPaymentModalOpen}
          onClose={() => setIsPaymentModalOpen(false)}
          onRecord={async (payload: {
            amount: number;
            paymentMethod: string;
            notes?: string | null;
          }) => {
            if (!createdBookingId || !onRecordPayment) {
              console.error('[ManualBookingModal] Missing createdBookingId or onRecordPayment:', { createdBookingId, hasOnRecordPayment: !!onRecordPayment });
              void operatorDialog('Cannot record payment: Booking ID is missing. Please save the booking first.');
              return;
            }
            setIsRecordingPayment(true);
            try {
              const result = await onRecordPayment(createdBookingId, payload);

              if (result.success && result.data) {
                setPaidAmount(result.data.paidAmount);
                setBalanceDue(result.data.balanceDue);
                setIsPaymentModalOpen(false);
                // Show success toast
                if (onPaymentSuccess) {
                  onPaymentSuccess();
                }
              } else {
                const errorMessage = result.error || 'Failed to record payment';
                console.error('[ManualBookingModal] Payment failed');
                void operatorDialog(errorMessage);
              }
            } catch (error) {
              console.error('[ManualBookingModal] Exception during payment recording:', error);
              void operatorDialog(`An error occurred while recording payment: ${error instanceof Error ? error.message : 'Unknown error'}. Please try again.`);
            } finally {
              setIsRecordingPayment(false);
            }
          }}
          balanceDue={balanceDue}
          totalAmount={parseNumber(form.totalPrice)}
          paidAmount={paidAmount}
          isProcessing={isRecordingPayment}
        />
      )}
    </Drawer>
  );
}

type CounterProps = {
  label: string;
  value: number;
  min: number;
  max?: number | null;
  onChange: (value: number) => void;
};

function GuestCounter({
  label,
  value,
  min,
  max,
  onChange,
}: CounterProps) {
  const decrease = () => {
    const next = Math.max(min, value - 1);
    onChange(next);
  };
  const increase = () => {
    const limit = max != null ? max : Number.POSITIVE_INFINITY;
    const next = Math.min(limit, value + 1);
    onChange(next);
  };
  const disableDecrease = value <= min;
  const disableIncrease = max != null && value >= max;

  return (
    <div className="space-y-2">
      <label className="block text-sm font-medium text-gray-700 dark:text-gray-200">{label}</label>
      <div className="inline-flex items-center gap-3 rounded-md border border-gray-300 bg-white px-3 py-2 dark:border-zinc-700 dark:bg-zinc-900">
        <button
          type="button"
          onClick={decrease}
          disabled={disableDecrease}
          className="size-7 rounded-full border border-gray-300 text-sm font-semibold text-gray-700 transition hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-600 dark:text-gray-200 dark:hover:bg-zinc-800"
        >
          −
        </button>
        <span className="min-w-6 text-center text-sm font-semibold text-gray-900 dark:text-gray-100">
          {value}
        </span>
        <button
          type="button"
          onClick={increase}
          disabled={disableIncrease}
          className="size-7 rounded-full border border-gray-300 text-sm font-semibold text-gray-700 transition hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-600 dark:text-gray-200 dark:hover:bg-zinc-800"
        >
          +
        </button>
      </div>
    </div>
  );
}

type QuantityStepperProps = {
  value: number;
  min?: number;
  max?: number | null;
  onChange: (value: number) => void;
};

function QuantityStepper({ value, min = 1, max, onChange }: QuantityStepperProps) {
  const decrease = () => {
    const next = Math.max(min, value - 1);
    onChange(next);
  };
  const increase = () => {
    const limit = max != null ? max : Number.POSITIVE_INFINITY;
    const next = Math.min(limit, value + 1);
    onChange(next);
  };
  const disableDecrease = value <= min;
  const disableIncrease = max != null && value >= max;

  return (
    <div className="inline-flex items-center gap-2 rounded-md border border-gray-200 bg-white px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-900">
      <span className="text-muted-foreground">Qty</span>
      <button
        type="button"
        onClick={decrease}
        disabled={disableDecrease}
        className="size-6 rounded-full border border-gray-300 text-xs font-semibold text-gray-700 transition hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-600 dark:text-gray-200 dark:hover:bg-zinc-800"
      >
        −
      </button>
      <span className="min-w-5 text-center font-semibold text-gray-900 dark:text-gray-100">{value}</span>
      <button
        type="button"
        onClick={increase}
        disabled={disableIncrease}
        className="size-6 rounded-full border border-gray-300 text-xs font-semibold text-gray-700 transition hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-600 dark:text-gray-200 dark:hover:bg-zinc-800"
      >
        +
      </button>
    </div>
  );
}

function calculateNights(checkIn: string, checkOut: string): number {
  if (!checkIn || !checkOut) {
    return 0;
  }
  const start = new Date(checkIn);
  const end = new Date(checkOut);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    return 0;
  }
  const diffMs = end.getTime() - start.getTime();
  if (diffMs <= 0) {
    return 0;
  }
  const nights = diffMs / (1000 * 60 * 60 * 24);
  return Math.max(0, Math.ceil(nights));
}
