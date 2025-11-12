'use client';

import React, { useEffect, useMemo, useRef } from 'react';

import {
  Drawer,
  DrawerBody,
  DrawerClose,
  DrawerContent,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer';

import {
  type ManualBookingAvailability,
  type ManualBookingForm,
  type ManualBookingType,
} from '../business-dashboard.types';

type ManualBookingModalProps = {
  isOpen: boolean;
  form: ManualBookingForm;
  availability: ManualBookingAvailability;
  serviceOptions: string[];
  staffOptions: string[];
  roomOptions: string[];
  errors?: Partial<Record<keyof ManualBookingForm | 'form' | 'availability', string>>;
  isSaving?: boolean;
  onClose: () => void;
  onChange: <Field extends keyof ManualBookingForm>(field: Field, value: ManualBookingForm[Field]) => void;
  onSubmit: () => void;
};

const SECTION_CLASSES = 'rounded-xl border border-gray-200 bg-white/90 p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-900/80';
const BOOKING_TYPE_OPTIONS: ManualBookingType[] = ['service', 'room'];

export function ManualBookingModal({
  isOpen,
  form,
  availability,
  serviceOptions,
  staffOptions,
  roomOptions,
  errors,
  isSaving = false,
  onClose,
  onChange,
  onSubmit,
}: ManualBookingModalProps) {
  const firstFieldRef = useRef<HTMLInputElement>(null);

  const activeRoomConflicts = useMemo(() => {
    if (!form.roomType) {
      return [];
    }
    const conflict = availability.roomConflicts.find(item => item.roomType === form.roomType);
    return conflict?.ranges ?? [];
  }, [availability.roomConflicts, form.roomType]);

  const handleBookingTypeChange = (value: ManualBookingType) => {
    if (value === form.bookingType) {
      return;
    }
    onChange('bookingType', value);
    if (value === 'service') {
      onChange('roomType', '');
      onChange('checkIn', '');
      onChange('checkOut', '');
    } else {
      onChange('serviceName', '');
      onChange('staffName', '');
      onChange('time', '');
    }
  };

  const helpText = form.bookingType === 'service'
    ? 'Pick a staff member and available slot to log the visit.'
    : 'Choose a room and date range to reserve manually.';

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const timeout = window.setTimeout(() => {
      firstFieldRef.current?.focus({ preventScroll: true });
    }, 40);
    return () => window.clearTimeout(timeout);
  }, [isOpen]);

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
              <DrawerTitle id="manual-booking-title" className="text-xl font-semibold">
                Manual Booking
              </DrawerTitle>
              <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                Log a booking override without the customer flow. {helpText}
              </p>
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

          <DrawerBody className="flex-1 space-y-6 overflow-y-auto px-6 py-6">
          {errors?.form ? (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300">
              {errors.form}
            </div>
          ) : null}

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
                <label className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-200">
                  Customer name
                </label>
                <input
                  type="text"
                  ref={firstFieldRef}
                  value={form.customerName}
                  onChange={event => onChange('customerName', event.target.value)}
                  placeholder="Walk-in guest or caller name"
                  className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-zinc-700 dark:bg-zinc-900 dark:text-gray-100"
                />
                {errors?.customerName ? (
                  <p className="mt-1 text-xs text-rose-500">{errors.customerName}</p>
                ) : null}
              </div>

              <div className="md:col-span-2">
                <span className="mb-2 block text-sm font-medium text-gray-700 dark:text-gray-200">
                  Booking type
                </span>
                <div className="flex flex-wrap gap-2">
                  {BOOKING_TYPE_OPTIONS.map(option => {
                    const isActive = form.bookingType === option;
                    return (
                      <button
                        key={option}
                        type="button"
                        onClick={() => handleBookingTypeChange(option)}
                        className={`flex-1 min-w-[140px] rounded-lg border px-4 py-2 text-sm font-medium capitalize transition ${
                          isActive
                            ? 'border-indigo-500 bg-indigo-500/10 text-indigo-600 shadow-sm dark:border-indigo-400 dark:bg-indigo-500/20 dark:text-indigo-200'
                            : 'border-gray-300 text-gray-600 hover:border-indigo-300 hover:text-indigo-500 dark:border-zinc-700 dark:text-gray-300 dark:hover:border-indigo-400 dark:hover:text-indigo-300'
                        }`}
                      >
                        {option}
                      </button>
                    );
                  })}
                </div>
              </div>

              {form.bookingType === 'service' ? (
                <>
                  <div>
                    <label className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-200">
                      Service name
                    </label>
                    <input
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
                    {errors?.serviceName ? (
                      <p className="mt-1 text-xs text-rose-500">{errors.serviceName}</p>
                    ) : null}
                  </div>

                  <div>
                    <label className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-200">
                      Staff member
                    </label>
                    <input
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
                    {errors?.staffName ? (
                      <p className="mt-1 text-xs text-rose-500">{errors.staffName}</p>
                    ) : null}
                  </div>

                  <div className="md:col-span-2">
                    <label className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-200">
                      Time slot
                    </label>
                    <select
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
                    {errors?.time ? (
                      <p className="mt-1 text-xs text-rose-500">{errors.time}</p>
                    ) : null}
                    {availability.serviceSlots.length > 0 ? (
                      <div className="mt-3 flex flex-wrap gap-2 text-xs">
                        {availability.serviceSlots.slice(0, 8).map(slot => {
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
                    ) : (
                      <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                        Choose a staff member to load their slots.
                      </p>
                    )}
                  </div>
                </>
              ) : (
                <>
                  <div>
                    <label className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-200">
                      Room type
                    </label>
                    <input
                      type="text"
                      list="manual-booking-room-options"
                      value={form.roomType}
                      onChange={event => onChange('roomType', event.target.value as ManualBookingForm['roomType'])}
                      placeholder="Room category"
                      className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-zinc-700 dark:bg-zinc-900 dark:text-gray-100"
                    />
                    <datalist id="manual-booking-room-options">
                      {roomOptions.map(option => (
                        <option key={option} value={option} />
                      ))}
                    </datalist>
                    {errors?.roomType ? (
                      <p className="mt-1 text-xs text-rose-500">{errors.roomType}</p>
                    ) : null}
                  </div>

                  <div>
                    <label className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-200">
                      Check-in
                    </label>
                    <input
                      type="date"
                      value={form.checkIn}
                      onChange={event => onChange('checkIn', event.target.value as ManualBookingForm['checkIn'])}
                      className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-zinc-700 dark:bg-zinc-900 dark:text-gray-100"
                    />
                    {errors?.checkIn ? (
                      <p className="mt-1 text-xs text-rose-500">{errors.checkIn}</p>
                    ) : null}
                  </div>

                  <div>
                    <label className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-200">
                      Check-out
                    </label>
                    <input
                      type="date"
                      value={form.checkOut}
                      min={form.checkIn}
                      onChange={event => onChange('checkOut', event.target.value as ManualBookingForm['checkOut'])}
                      className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-zinc-700 dark:bg-zinc-900 dark:text-gray-100"
                    />
                    {errors?.checkOut ? (
                      <p className="mt-1 text-xs text-rose-500">{errors.checkOut}</p>
                    ) : null}
                  </div>

                  <div className="md:col-span-2">
                    {activeRoomConflicts.length > 0 ? (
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
                    ) : (
                      <p className="text-xs text-gray-500 dark:text-gray-400">
                        Slot looks free. You can add a quick note in the booking later if needed.
                      </p>
                    )}
                    {errors?.availability ? (
                      <p className="mt-2 text-xs text-rose-500">{errors.availability}</p>
                    ) : null}
                  </div>
                </>
              )}
            </div>
          </section>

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
                <label className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-200">
                  Total price
                </label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={form.totalPrice}
                  onChange={event => onChange('totalPrice', event.target.value as ManualBookingForm['totalPrice'])}
                  placeholder="0.00"
                  className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-zinc-700 dark:bg-zinc-900 dark:text-gray-100"
                />
                {errors?.totalPrice ? (
                  <p className="mt-1 text-xs text-rose-500">{errors.totalPrice}</p>
                ) : null}
              </div>

              <div>
                <label className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-200">
                  Amount paid (optional)
                </label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={form.amountPaid}
                  onChange={event => onChange('amountPaid', event.target.value as ManualBookingForm['amountPaid'])}
                  placeholder="0.00"
                  className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-zinc-700 dark:bg-zinc-900 dark:text-gray-100"
                />
                {errors?.amountPaid ? (
                  <p className="mt-1 text-xs text-rose-500">{errors.amountPaid}</p>
                ) : null}
              </div>

              <div>
                <label className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-200">
                  Payment method
                </label>
                <select
                  value={form.paymentMethod}
                  onChange={event => onChange('paymentMethod', event.target.value as ManualBookingForm['paymentMethod'])}
                  className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-zinc-700 dark:bg-zinc-900 dark:text-gray-100"
                >
                  <option value="dialogcart">DialogCart</option>
                  <option value="cash">Cash</option>
                  <option value="transfer/pos">Transfer/POS</option>
                </select>
              </div>

              <div>
                <label className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-200">
                  Status
                </label>
                <div className="flex gap-2">
                  {(['completed', 'upcoming'] as const).map(statusOption => {
                    const isActive = form.status === statusOption;
                    return (
                      <button
                        key={statusOption}
                        type="button"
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
              </div>
            </div>
          </section>

          <footer className="flex flex-col-reverse gap-3 sm:flex-row sm:items-center sm:justify-between">
            <button
              type="button"
              onClick={onClose}
              className="inline-flex items-center justify-center rounded-md border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 transition hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 dark:border-zinc-700 dark:text-gray-200 dark:hover:bg-zinc-800"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={onSubmit}
              disabled={isSaving}
              className="inline-flex items-center justify-center rounded-md bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-sm transition hover:bg-indigo-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {isSaving ? 'Saving…' : 'Save manual booking'}
            </button>
          </footer>
          </DrawerBody>

          <DrawerFooter className="sticky bottom-0 flex flex-col-reverse gap-3 border-t border-gray-200 bg-white/90 px-6 py-5 backdrop-blur-md sm:flex-row sm:items-center sm:justify-between dark:border-zinc-800 dark:bg-zinc-900/90">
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
    </Drawer>
  );
}

