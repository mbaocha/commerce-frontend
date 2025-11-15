'use client';

import React, { useEffect, useMemo, useState } from 'react';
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
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RecordPaymentModal } from './RecordPaymentModal';
import { PhoneInput, usePhoneInput, PHONE_COUNTRIES } from '@/components/ui/PhoneInput';
import { normalizeToE164 } from '@/utils/phone';

// SchedulerBooking type - must match the one in BusinessDashboard2.tsx
type SchedulerBooking = {
  id: string;
  bookingId: number;
  start: Date;
  dateKey: string;
  dateLabel: string;
  timeLabel: string;
  groupKey: string;
  status: 'upcoming' | 'checked_in' | 'completed' | 'cancelled' | 'no-show';
  bookingType: 'service' | 'room';
  customerName: string;
  serviceName: string;
  staffName: string | null;
  paidAmount: number;
  totalAmount: number;
  balanceDue: number;
  source?: string | null;
  roomLabel?: string | null;
  checkInDate?: Date | null;
  checkOutDate?: Date | null;
  checkInAt?: Date | null;
  checkOutAt?: Date | null;
  adults?: number | null;
  children?: number | null;
  guestNotes?: string | null;
  idVerified?: boolean | null;
  damageFees?: number | null;
  damageDescription?: string | null;
  finalNotes?: string | null;
  extras?: Array<{
    id?: string | number;
    name: string;
    quantity: number;
    chargeType: 'per_night' | 'per_person' | 'one_time';
    price: number;
  }>;
  cancellationReason?: string | null;
  cancellationType?: string | null;
  bookingReference?: string | null;
  customerEmail?: string | null;
  customerPhone?: string | null;
  bookedBy?: {
    name: string;
    email?: string | null;
    phone?: string | null;
  } | null;
  endsAt?: Date | null;
};

type EditBookingDrawerProps = {
  isOpen: boolean;
  booking: SchedulerBooking | null;
  onClose: () => void;
  onSubmit: (payload: {
    customerName?: string;
    customerEmail?: string | null;
    customerPhone?: string | null;
    serviceName?: string;
    staffName?: string;
    time?: string;
    roomType?: string;
    checkIn?: string;
    checkOut?: string;
    adults?: number;
    children?: number;
    totalPrice?: number;
    amountPaid?: number;
    adminNotes?: string | null;
    extras?: Array<{
      extraId: number | string;
      name: string;
      price: number;
      chargeType: 'per_night' | 'per_person' | 'one_time';
      quantity: number;
    }>;
  }) => void;
  isSaving: boolean;
  serviceOptions: string[];
  staffOptions: string[];
  roomOptions: string[];
  roomPricing: Record<string, { pricePerNight: number; currency?: string | null; maxGuests?: number | null }>;
  roomExtras: Array<{ id: number | string; name: string; price: number; chargeType: 'per_night' | 'per_person' | 'one_time' }>;
  isHospitality: boolean;
  defaultCountryCode?: string; // ISO country code from organization (e.g., 'NG', 'GB')
  onPaymentRecorded?: () => Promise<void>;
  onRecordPayment?: (payload: {
    amount: number;
    paymentMethod: string;
    notes?: string | null;
  }) => Promise<{ success: boolean; error?: string }>;
};

export function EditBookingDrawer({
  isOpen,
  booking,
  onClose,
  onSubmit,
  isSaving,
  serviceOptions,
  staffOptions,
  roomOptions,
  roomPricing,
  roomExtras,
  isHospitality,
  defaultCountryCode,
  onPaymentRecorded,
  onRecordPayment,
}: EditBookingDrawerProps) {
  // Payment modal state
  const [isPaymentModalOpen, setIsPaymentModalOpen] = useState(false);
  const [isRecordingPayment, setIsRecordingPayment] = useState(false);

  // Reset payment state when modal opens/closes
  useEffect(() => {
    if (isPaymentModalOpen) {
      // Force reset processing state when modal opens to ensure clean state
      // Use a small delay to ensure state update happens after modal is mounted
      const timer = setTimeout(() => {
        setIsRecordingPayment(false);
        console.log('[EditBookingDrawer] Payment modal opened, reset processing state (delayed)');
      }, 0);
      return () => clearTimeout(timer);
    } else {
      // Also reset when modal closes
      setIsRecordingPayment(false);
      console.log('[EditBookingDrawer] Payment modal closed, reset processing state');
    }
  }, [isPaymentModalOpen]);

  // Phone input state - use hook to manage country code and local number
  // Default to organization's country, fallback to GB if not provided
  // Will be initialized when booking loads
  const [phoneInputInitialized, setPhoneInputInitialized] = useState(false);
  const phoneInput = usePhoneInput(defaultCountryCode || 'GB', null);

  // Form state
  const [customerName, setCustomerName] = useState('');
  const [customerEmail, setCustomerEmail] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [serviceName, setServiceName] = useState('');
  const [staffName, setStaffName] = useState('');
  const [time, setTime] = useState('');
  const [roomType, setRoomType] = useState('');
  const [checkIn, setCheckIn] = useState('');
  const [checkOut, setCheckOut] = useState('');
  const [adults, setAdults] = useState(1);
  const [children, setChildren] = useState(0);
  const [totalPrice, setTotalPrice] = useState(0);
  const [amountPaid, setAmountPaid] = useState(0);
  const [adminNotes, setAdminNotes] = useState('');
  const [hasPriceOverride, setHasPriceOverride] = useState(false);
  const [selectedExtras, setSelectedExtras] = useState<Array<{
    extraId: number | string;
    name: string;
    price: number;
    chargeType: 'per_night' | 'per_person' | 'one_time';
    quantity: number;
  }>>([]);

  // Determine if booking is editable
  const isEditable = useMemo(() => {
    if (!booking) return false;
    const normalizedStatus = booking.status.toLowerCase();
    return normalizedStatus === 'upcoming';
  }, [booking]);

  const isCheckedIn = useMemo(() => {
    if (!booking) return false;
    const normalizedStatus = booking.status.toLowerCase();
    return normalizedStatus === 'checked_in';
  }, [booking]);

  const isCompleted = useMemo(() => {
    if (!booking) return false;
    const normalizedStatus = booking.status.toLowerCase();
    return normalizedStatus === 'completed';
  }, [booking]);

  // Initialize form from booking
  useEffect(() => {
    if (isOpen && booking) {
      // Get booking meta for additional data
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const bookingWithMeta = booking as any;
      const meta = (bookingWithMeta.meta ?? {}) as Record<string, unknown>;
      
      // Extract customer data
      setCustomerName(booking.customerName || '');
      setCustomerEmail(booking.customerEmail || '');
      const bookingPhone = booking.customerPhone || '';
      setCustomerPhone(bookingPhone);
      
      // Initialize phone input from E.164 value
      if (bookingPhone) {
        const parseE164Module = require('@/utils/phone');
        const parsed = parseE164Module.parseE164(bookingPhone);
        if (parsed) {
          // Find country by phone code
          const country = PHONE_COUNTRIES.find(c => c.phoneCode === parsed.phoneCode);
          if (country) {
            phoneInput.setCountryCode(country.code);
          }
          phoneInput.setLocalNumber(parsed.localNumber);
        } else {
          // If not E.164, treat as local number (legacy data)
          phoneInput.setLocalNumber(bookingPhone);
        }
      } else {
        phoneInput.setLocalNumber('');
      }
      setPhoneInputInitialized(true);
      
      // Extract service/room data
      if (booking.bookingType === 'service') {
        setServiceName(booking.serviceName || '');
        setStaffName(booking.staffName || '');
        // Extract time from booking start
        const startDate = booking.start;
        if (startDate) {
          const hours = String(startDate.getHours()).padStart(2, '0');
          const minutes = String(startDate.getMinutes()).padStart(2, '0');
          setTime(`${hours}:${minutes}`);
        }
      } else {
        setRoomType((booking.roomLabel || booking.serviceName || '').trim());
        // Extract dates
        if (booking.checkInDate) {
          const checkInDate = booking.checkInDate;
          setCheckIn(checkInDate.toISOString().split('T')[0] || '');
        } else if (booking.start) {
          setCheckIn(booking.start.toISOString().split('T')[0] || '');
        }
        if (booking.checkOutDate) {
          const checkOutDate = booking.checkOutDate;
          setCheckOut(checkOutDate.toISOString().split('T')[0] || '');
        } else if (booking.endsAt) {
          const endsAt = booking.endsAt;
          if (endsAt) {
            const endDate = endsAt instanceof Date ? endsAt : new Date(endsAt);
            setCheckOut(endDate.toISOString().split('T')[0] || '');
          }
        }
        setAdults(booking.adults || 1);
        setChildren(booking.children || 0);
      }
      
      // Extract pricing
      setTotalPrice(booking.totalAmount || 0);
      setAmountPaid(booking.paidAmount || 0);
      setHasPriceOverride(false);
      
      // Extract notes
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const notes = (booking as any).notes || '';
      setAdminNotes(notes);
      
      // Extract extras
      const extras = booking.extras || [];
      if (extras.length > 0) {
        setSelectedExtras(extras.map(extra => ({
          extraId: String(extra.id || ''),
          name: extra.name,
          price: extra.price,
          chargeType: extra.chargeType || 'one_time',
          quantity: extra.quantity || 1,
        })));
      } else {
        setSelectedExtras([]);
      }
      
    } else if (!isOpen) {
      // Reset form
      setCustomerName('');
      setCustomerEmail('');
      setCustomerPhone('');
      phoneInput.setLocalNumber('');
      phoneInput.setCountryCode('GB');
      setPhoneInputInitialized(false);
      setServiceName('');
      setStaffName('');
      setTime('');
      setRoomType('');
      setCheckIn('');
      setCheckOut('');
      setAdults(1);
      setChildren(0);
      setTotalPrice(0);
      setAmountPaid(0);
      setAdminNotes('');
      setHasPriceOverride(false);
      setSelectedExtras([]);
    }
  }, [booking, isOpen]);

  const handleAddExtra = () => {
    if (roomExtras.length === 0) return;
    const firstExtra = roomExtras[0];
    setSelectedExtras(prev => [...prev, {
      extraId: String(firstExtra.id),
      name: firstExtra.name,
      price: firstExtra.price,
      chargeType: firstExtra.chargeType,
      quantity: 1,
    }]);
  };

  const handleRemoveExtra = (index: number) => {
    setSelectedExtras(prev => prev.filter((_, i) => i !== index));
  };

  const handleExtraChange = (index: number, field: 'name' | 'price' | 'quantity' | 'chargeType', value: string | number) => {
    setSelectedExtras(prev => prev.map((extra, i) => {
      if (i !== index) return extra;
      if (field === 'name') {
        // Find matching extra from roomExtras
        const matchingExtra = roomExtras.find(e => e.name === value);
        if (matchingExtra) {
          return {
            ...extra,
            extraId: String(matchingExtra.id),
            name: matchingExtra.name,
            price: matchingExtra.price,
            chargeType: matchingExtra.chargeType,
          };
        }
        return { ...extra, name: value as string };
      }
      return { ...extra, [field]: value };
    }));
  };

  const handleSubmit = () => {
    if (!booking || !customerName.trim()) {
      return;
    }

    // Validate phone number if provided
    if (!customerPhone || !customerPhone.trim()) {
      alert('Phone number is required. Please enter a valid phone number.');
      return;
    }

    // Ensure phone is in E.164 format
    let normalizedPhone = customerPhone.trim();
    if (!normalizedPhone.startsWith('+')) {
      // If not E.164, try to normalize using current phone code
      const e164 = normalizeToE164(phoneInput.phoneCode, phoneInput.localNumber);
      if (e164) {
        normalizedPhone = e164;
      }
    }

    const payload: Parameters<typeof onSubmit>[0] = {
      customerName: customerName.trim(),
      customerEmail: customerEmail.trim() || null,
      customerPhone: normalizedPhone || null,
    };

    if (booking.bookingType === 'service') {
      if (isEditable) {
        payload.serviceName = serviceName.trim();
        payload.staffName = staffName.trim();
        payload.time = time;
      }
    } else {
      if (isEditable) {
        payload.roomType = roomType.trim();
        payload.checkIn = checkIn;
        payload.checkOut = checkOut;
        payload.adults = adults;
        payload.children = children;
      }
    }

    if (isEditable) {
      if (hasPriceOverride) {
        payload.totalPrice = totalPrice;
      }
      payload.amountPaid = amountPaid;
      if (selectedExtras.length > 0) {
        payload.extras = selectedExtras;
      }
    }

    payload.adminNotes = adminNotes.trim() || null;

    onSubmit(payload);
  };

  const formatCurrency = (amount: number) => {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount);
  };

  // Get booking code from bookingReference (prioritizes top-level booking_code column, with fallback to meta.booking_code for legacy data)
  const bookingCode = useMemo(() => {
    if (!booking) return '—';
    return booking.bookingReference || '—';
  }, [booking]);

  // Get booker info from meta
  const bookerInfo = useMemo(() => {
    if (!booking) return null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const bookingWithMeta = booking as any;
    const meta = (bookingWithMeta.meta ?? {}) as Record<string, unknown>;
    const bookedBy = typeof meta.booked_by === 'object' && meta.booked_by !== null
      ? meta.booked_by as Record<string, unknown>
      : null;
    return bookedBy;
  }, [booking]);

  // Calculate balance
  const balanceDue = useMemo(() => {
    return Math.max(0, totalPrice - amountPaid);
  }, [totalPrice, amountPaid]);

  if (!booking) {
    return null;
  }

  const handleClose = (open: boolean) => {
    // Prevent drawer from closing if payment modal is open
    if (!open && !isPaymentModalOpen) {
      onClose();
    }
  };

  return (
    <Drawer open={isOpen} onOpenChange={handleClose}>
      <DrawerContent className="bg-white/95 backdrop-blur-sm dark:bg-zinc-950/95">
        <DrawerHeader className="border-b border-border bg-white/60 px-6 py-5 dark:bg-zinc-900/70">
          <DrawerTitle className="text-lg font-semibold text-foreground">
            {isCompleted ? 'Edit Booking (Read-Only)' : isCheckedIn ? 'Edit Booking (Read-Only)' : 'Edit Booking'}
          </DrawerTitle>
          <DrawerDescription className="text-sm text-muted-foreground">
            {isCompleted
              ? 'This booking is completed. Only notes can be edited.'
              : isCheckedIn
                ? 'This guest is currently checked in. Core booking details cannot be edited.'
                : 'Update booking details and pricing.'}
          </DrawerDescription>
        </DrawerHeader>

        <DrawerBody className="px-6 py-5">
          <div className="space-y-6">
            {/* Info Banner for Checked-In/Completed */}
            {(isCheckedIn || isCompleted) && (
              <div className="rounded-lg border border-amber-200 bg-amber-50/50 p-3 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-950/20 dark:text-amber-200">
                {isCompleted
                  ? 'This booking is completed. Only notes can be edited.'
                  : 'This guest is currently checked in. Core booking details cannot be edited.'}
              </div>
            )}

            {/* Read-Only Fields Section */}
            <div className="rounded-lg border border-border bg-muted/30 p-4">
              <h4 className="mb-3 text-sm font-semibold text-foreground">Booking Information</h4>
              <div className="space-y-2 text-sm">
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Booking Code:</span>
                  <span className="font-medium text-foreground">{bookingCode}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Status:</span>
                  <span className="inline-flex items-center rounded-full bg-blue-100 px-2 py-0.5 text-xs font-semibold text-blue-700 dark:bg-blue-900/30 dark:text-blue-400">
                    {booking.status}
                  </span>
                </div>
                {bookerInfo && (
                  <div className="mt-2 border-t border-border pt-2">
                    <div className="mb-1 text-xs font-medium text-muted-foreground">Booked By:</div>
                    <div className="text-sm text-foreground">
                      {typeof bookerInfo.name === 'string' ? bookerInfo.name : '—'}
                      {typeof bookerInfo.email === 'string' && bookerInfo.email && (
                        <span className="ml-2 text-muted-foreground">• {bookerInfo.email}</span>
                      )}
                      {typeof bookerInfo.phone === 'string' && bookerInfo.phone && (
                        <span className="ml-2 text-muted-foreground">• {bookerInfo.phone}</span>
                      )}
                    </div>
                  </div>
                )}
                {booking.checkInAt && (
                  <div className="flex items-center justify-between">
                    <span className="text-muted-foreground">Checked In:</span>
                    <span className="font-medium text-foreground">
                      {booking.checkInAt.toLocaleString()}
                    </span>
                  </div>
                )}
                {booking.checkOutAt && (
                  <div className="flex items-center justify-between">
                    <span className="text-muted-foreground">Checked Out:</span>
                    <span className="font-medium text-foreground">
                      {booking.checkOutAt.toLocaleString()}
                    </span>
                  </div>
                )}
              </div>
            </div>

            {/* Customer Section */}
            <div className="rounded-lg border border-border bg-muted/20 p-4">
              <h4 className="mb-3 text-sm font-semibold text-foreground">Customer</h4>
              <div className="space-y-3">
                {/* Customer Details - Editable fields for existing customer */}
                <div>
                  <Label className="mb-1 block text-sm font-medium text-foreground">Name</Label>
                  <Input
                    type="text"
                    value={customerName}
                    onChange={e => setCustomerName(e.target.value)}
                    disabled={!isEditable}
                    className="w-full"
                  />
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <Label className="mb-1 block text-sm font-medium text-foreground">Email</Label>
                    <Input
                      type="email"
                      value={customerEmail}
                      onChange={e => setCustomerEmail(e.target.value)}
                      disabled={!isEditable}
                      className="w-full"
                    />
                  </div>
                  <div>
                    <Label className="mb-1 block text-sm font-medium text-foreground">Phone <span className="text-rose-500">*</span></Label>
                    {phoneInputInitialized && (
                      <PhoneInput
                        value={phoneInput.localNumber}
                        onChange={(localNumber) => {
                          phoneInput.setLocalNumber(localNumber);
                          // Normalize to E.164 when local number changes
                          const e164 = normalizeToE164(phoneInput.phoneCode, localNumber);
                          setCustomerPhone(e164 || '');
                        }}
                        onPhoneCodeChange={(phoneCode) => {
                          // Find country with matching phone code and update
                          const matchedCountry = PHONE_COUNTRIES.find((c) => c.phoneCode === phoneCode);
                          if (matchedCountry) {
                            phoneInput.setCountryCode(matchedCountry.code);
                          }
                          // Normalize to E.164
                          const e164 = normalizeToE164(phoneCode, phoneInput.localNumber);
                          setCustomerPhone(e164 || '');
                        }}
                        defaultCountryCode={phoneInput.countryCode}
                        required={true}
                        disabled={!isEditable}
                        placeholder="8123456789"
                        error={undefined}
                        aria-label="Customer phone number"
                      />
                    )}
                  </div>
                </div>
              </div>
            </div>

            {/* Service/Room Section */}
            {booking.bookingType === 'service' ? (
              <div className="rounded-lg border border-border bg-muted/20 p-4">
                <h4 className="mb-3 text-sm font-semibold text-foreground">Service Details</h4>
                <div className="space-y-3">
                  <div>
                    <Label className="mb-1 block text-sm font-medium text-foreground">Service</Label>
                    <select
                      value={serviceName}
                      onChange={e => setServiceName(e.target.value)}
                      disabled={!isEditable}
                      className="h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"
                    >
                      <option value="">Select service</option>
                      {serviceOptions.map(option => (
                        <option key={option} value={option}>{option}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <Label className="mb-1 block text-sm font-medium text-foreground">Staff</Label>
                    <select
                      value={staffName}
                      onChange={e => setStaffName(e.target.value)}
                      disabled={!isEditable}
                      className="h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"
                    >
                      <option value="">Select staff</option>
                      {staffOptions.map(option => (
                        <option key={option} value={option}>{option}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <Label className="mb-1 block text-sm font-medium text-foreground">Time</Label>
                    <Input
                      type="time"
                      value={time}
                      onChange={e => setTime(e.target.value)}
                      disabled={!isEditable}
                      className="w-full"
                    />
                  </div>
                </div>
              </div>
            ) : (
              <div className="rounded-lg border border-border bg-muted/20 p-4">
                <h4 className="mb-3 text-sm font-semibold text-foreground">Room Details</h4>
                <div className="space-y-3">
                  <div>
                    <Label className="mb-1 block text-sm font-medium text-foreground">Room Type</Label>
                    <select
                      value={roomType}
                      onChange={e => setRoomType(e.target.value)}
                      disabled={!isEditable}
                      className="h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"
                    >
                      <option value="">Select room</option>
                      {roomOptions.map(option => (
                        <option key={option} value={option}>{option}</option>
                      ))}
                    </select>
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <Label className="mb-1 block text-sm font-medium text-foreground">Check-in Date</Label>
                      <Input
                        type="date"
                        value={checkIn}
                        onChange={e => setCheckIn(e.target.value)}
                        disabled={!isEditable}
                        className="w-full"
                      />
                    </div>
                    <div>
                      <Label className="mb-1 block text-sm font-medium text-foreground">Check-out Date</Label>
                      <Input
                        type="date"
                        value={checkOut}
                        onChange={e => setCheckOut(e.target.value)}
                        disabled={!isEditable}
                        min={checkIn || undefined}
                        className="w-full"
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <Label className="mb-1 block text-sm font-medium text-foreground">Adults</Label>
                      <Input
                        type="number"
                        min={1}
                        value={adults}
                        onChange={e => setAdults(Math.max(1, Number(e.target.value) || 1))}
                        disabled={!isEditable}
                        className="w-full"
                      />
                    </div>
                    <div>
                      <Label className="mb-1 block text-sm font-medium text-foreground">Children</Label>
                      <Input
                        type="number"
                        min={0}
                        value={children}
                        onChange={e => setChildren(Math.max(0, Number(e.target.value) || 0))}
                        disabled={!isEditable}
                        className="w-full"
                      />
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* Extras Section */}
            {isHospitality && booking.bookingType === 'room' && (
              <div className="rounded-lg border border-border bg-muted/20 p-4">
                <div className="mb-3 flex items-center justify-between">
                  <h4 className="text-sm font-semibold text-foreground">Extras</h4>
                  {isEditable && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={handleAddExtra}
                      disabled={roomExtras.length === 0}
                    >
                      + Add Extra
                    </Button>
                  )}
                </div>
                {selectedExtras.length > 0 ? (
                  <div className="space-y-2">
                    {selectedExtras.map((extra, index) => (
                      <div key={index} className="flex items-center gap-2 rounded-md border border-border bg-background p-2">
                        <div className="flex-1 grid grid-cols-12 gap-2">
                          <select
                            value={extra.name}
                            onChange={e => handleExtraChange(index, 'name', e.target.value)}
                            disabled={!isEditable}
                            className="col-span-5 h-8 rounded-md border border-input bg-background px-2 text-xs focus:outline-none focus:ring-2 focus:ring-primary/40"
                          >
                            <option value="">Select extra</option>
                            {roomExtras.map(opt => (
                              <option key={opt.id} value={opt.name}>{opt.name}</option>
                            ))}
                          </select>
                          <Input
                            type="number"
                            min="0"
                            step="0.01"
                            value={extra.price}
                            onChange={e => handleExtraChange(index, 'price', Number(e.target.value))}
                            disabled={!isEditable}
                            placeholder="Price"
                            className="col-span-3 h-8 text-xs"
                          />
                          <Input
                            type="number"
                            min="1"
                            value={extra.quantity}
                            onChange={e => handleExtraChange(index, 'quantity', Number(e.target.value))}
                            disabled={!isEditable}
                            placeholder="Qty"
                            className="col-span-2 h-8 text-xs"
                          />
                          <span className="col-span-2 flex items-center text-xs text-muted-foreground">
                            {formatCurrency(extra.price * extra.quantity)}
                          </span>
                        </div>
                        {isEditable && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => handleRemoveExtra(index)}
                            className="h-8 w-8 p-0 text-red-600 hover:text-red-700"
                          >
                            ×
                          </Button>
                        )}
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">No extras added</p>
                )}
              </div>
            )}

            {/* Pricing Section */}
            <div className="rounded-lg border border-border bg-muted/20 p-4">
              <h4 className="mb-3 text-sm font-semibold text-foreground">Pricing</h4>
              <div className="space-y-3">
                <div>
                  <div className="mb-1 flex items-center justify-between">
                    <Label className="text-sm font-medium text-foreground">Total Price</Label>
                    {isEditable && (
                      <label className="flex items-center gap-2 text-xs">
                        <input
                          type="checkbox"
                          checked={hasPriceOverride}
                          onChange={e => setHasPriceOverride(e.target.checked)}
                          className="size-3"
                        />
                        <span className="text-muted-foreground">Override</span>
                      </label>
                    )}
                  </div>
                  <Input
                    type="number"
                    min="0"
                    step="0.01"
                    value={totalPrice}
                    onChange={e => setTotalPrice(Math.max(0, Number(e.target.value) || 0))}
                    disabled={!isEditable || !hasPriceOverride}
                    className="w-full"
                  />
                </div>
                {isEditable && (
                  <div>
                    <Label className="mb-1 block text-sm font-medium text-foreground">Amount Paid</Label>
                    <Input
                      type="number"
                      min="0"
                      step="0.01"
                      value={amountPaid}
                      onChange={e => setAmountPaid(Math.max(0, Number(e.target.value) || 0))}
                      className="w-full"
                    />
                  </div>
                )}
              </div>
            </div>

            {/* Payment Summary (Read-Only) */}
            <div className="rounded-lg border border-border bg-muted/30 p-4">
              <h4 className="mb-3 text-sm font-semibold text-foreground">Payment Summary</h4>
              <div className="space-y-2 text-sm">
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Total Amount:</span>
                  <span className="font-medium text-foreground">{formatCurrency(totalPrice)}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Paid Amount:</span>
                  <span className="font-medium text-foreground">{formatCurrency(amountPaid)}</span>
                </div>
                <div className="flex items-center justify-between border-t border-border pt-2">
                  <span className="text-muted-foreground">Balance Due:</span>
                  {balanceDue > 0 ? (
                    <span className="font-semibold text-amber-600 dark:text-amber-500">
                      {formatCurrency(balanceDue)}
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-semibold text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400">
                      ✓ Fully Paid
                    </span>
                  )}
                </div>
              </div>
              {balanceDue > 0 && (
                <div className="mt-3">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => setIsPaymentModalOpen(true)}
                    className="w-full"
                  >
                    Record Payment
                  </Button>
                </div>
              )}
            </div>

            {/* Notes Section */}
            <div>
              <Label className="mb-1 block text-sm font-medium text-foreground">Admin Notes</Label>
              <textarea
                className="h-24 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"
                value={adminNotes}
                onChange={e => setAdminNotes(e.target.value)}
                placeholder="Internal notes about this booking"
              />
            </div>
          </div>
        </DrawerBody>

        <DrawerFooter className="flex flex-wrap items-center justify-end gap-3 border-t border-border bg-white/60 px-6 py-4 dark:bg-zinc-900/70">
          <DrawerClose asChild>
            <Button variant="outline" disabled={isSaving}>
              Cancel
            </Button>
          </DrawerClose>
          <Button
            onClick={handleSubmit}
            disabled={isSaving || !customerName.trim() || isCompleted || (isCheckedIn && !isEditable)}
          >
            {isSaving ? 'Saving…' : 'Save Changes'}
          </Button>
          </DrawerFooter>
        </DrawerContent>

        {/* Record Payment Modal */}
        {booking && (
          <RecordPaymentModal
            isOpen={isPaymentModalOpen}
            onClose={() => {
              setIsPaymentModalOpen(false);
              setIsRecordingPayment(false); // Force reset on close
            }}
            onRecord={async (payload) => {
              if (!booking || !onRecordPayment) {
                console.error('[EditBookingDrawer] Missing booking or onRecordPayment:', { hasBooking: !!booking, hasOnRecordPayment: !!onRecordPayment });
                alert('Cannot record payment: Missing booking information.');
                return;
              }
              
              setIsRecordingPayment(true);
              
              // Safety timeout to prevent UI from getting stuck
              const timeoutId = setTimeout(() => {
                console.warn('[EditBookingDrawer] Payment recording timeout - resetting state');
                setIsRecordingPayment(false);
              }, 30000); // 30 second timeout
              
              try {
                console.log('[EditBookingDrawer] Recording payment:', { bookingId: booking.bookingId, payload });
                const result = await onRecordPayment(payload);
                console.log('[EditBookingDrawer] Payment result:', result);
                
                clearTimeout(timeoutId);
                
                if (result.success) {
                  setIsPaymentModalOpen(false);
                  if (onPaymentRecorded) {
                    await onPaymentRecorded();
                  }
                } else {
                  const errorMessage = result.error || 'Failed to record payment';
                  console.error('[EditBookingDrawer] Payment failed:', errorMessage);
                  alert(errorMessage);
                }
              } catch (error) {
                clearTimeout(timeoutId);
                console.error('[EditBookingDrawer] Exception during payment recording:', error);
                alert(`An error occurred while recording payment: ${error instanceof Error ? error.message : 'Unknown error'}. Please try again.`);
              } finally {
                setIsRecordingPayment(false);
              }
            }}
            balanceDue={balanceDue}
            totalAmount={totalPrice}
            paidAmount={amountPaid}
            isProcessing={!!isRecordingPayment}
          />
        )}
      </Drawer>
    );
  }

