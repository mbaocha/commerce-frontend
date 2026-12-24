'use client';

import { formatInTimeZone } from 'date-fns-tz';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { getBookingPayments, getBookingRefundRecords, getBookingRefundTotals, reversePayment, type UpdateBookingPayload } from '@/app/actions/dashboard';
import { getUsersInfo } from '@/app/actions/users';
import { Button } from '@/components/ui/button';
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
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { operatorDialog } from '@/components/ui/operatorDialog';
import { PhoneInput } from '@/components/ui/PhoneInput';
import { PHONE_COUNTRIES, usePhoneInput } from '@/components/ui/usePhoneInput';
import { bookingSubjectDisplayFields, buildDashboardBookedForNameUpdate, parseStoredBookedFor } from '@/services/serviceRecipient';
import type { BookingSubjectSnapshot } from '@/types/bookedFor';
import { normalizeToE164, parseE164 } from '@/utils/phone';
import { formatUserName } from '@/utils/user';

import { formatPersistedPaymentAmount } from '../formatPersistedPaymentAmount';
import { BookingDocuments } from './BookingDocuments';
import { formatCollectionMinor } from './formatCollectionMinor';
import { RecordPaymentModal } from './RecordPaymentModal';
import { ReversePaymentModal } from './ReversePaymentModal';

function BookingSubjectDetails({ snapshot }: { snapshot: BookingSubjectSnapshot | null | undefined }) {
  const fields = bookingSubjectDisplayFields(snapshot);
  if (!fields.length) {
    return null;
  }
  return (
    <section aria-label="Booking information" className="rounded-lg border border-border bg-muted/20 p-4">
      <h4 className="mb-3 text-sm font-semibold text-foreground">Booking information</h4>
      <dl className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
        {fields.map(field => (
          <div key={field.key} className="min-w-0">
            <dt className="break-words text-xs font-medium text-muted-foreground">{field.label}</dt>
            <dd className="whitespace-pre-wrap break-words text-sm text-foreground">{field.value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

// SchedulerBooking type - must match the one in BusinessDashboard2.tsx
export type SchedulerBookingStatus = 'upcoming' | 'checked_in' | 'completed' | 'cancelled' | 'no-show';
export type ManualBookingType = 'service' | 'room';

export type SchedulerBooking = {
  id: string;
  bookingId: number;
  start: Date;
  dateKey: string;
  dateLabel: string;
  timeLabel: string;
  groupKey: string;
  status: SchedulerBookingStatus;
  bookingType: ManualBookingType;
  customerName: string;
  /** Contact/account holder name (service bookings) */
  contactName?: string;
  /** Full sanitized admin booking subject snapshot (service; flat) */
  bookedFor?: BookingSubjectSnapshot | null;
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
  cancelledAt?: Date | null;
  extras?: Array<{
    id?: string | number;
    name: string;
    quantity: number;
    chargeType: 'per_night' | 'per_person' | 'one_time';
    price: number;
  }>;
  cancellationReason?: string | null;
  cancellationType?: string | null;
  bookingCode?: string | null;
  bookingReference?: string | null;
  customerEmail?: string | null;
  customerPhone?: string | null;
  bookingContactPhone?: string | null;
  bookedBy?: {
    name: string;
    email?: string | null;
    phone?: string | null;
  } | null;
  endsAt?: Date | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
  notes?: string | null;
  refundTotals?: {
    totalRefunded: number;
    currency: string;
  } | null;
};

type BookingFormSnapshot = { booking: SchedulerBooking; timezone: string };

type EditBookingDrawerProps = {
  timezone?: string;
  isOpen: boolean;
  booking: SchedulerBooking | null;
  organizationId: number; // Required - organization must be resolved at request boundary
  onClose: () => void;
  onSubmit: (payload: UpdateBookingPayload) => void | Promise<void | { stale: boolean }>;
  onReload?: (rejectedRevision?: string) => Promise<BookingFormSnapshot | null>;
  isSaving: boolean;
  serviceOptions: string[];
  staffOptions: string[];
  roomOptions: string[];
  roomPricing: Record<string, { pricePerNight: number; currency?: string | null; maxGuests?: number | null }>;
  roomExtras: Array<{ id: number | string; name: string; price: number; chargeType: 'per_night' | 'per_person' | 'one_time' }>;
  isHospitality: boolean;
  defaultCountryCode?: string; // ISO country code from organization (e.g., 'NG', 'GB')
  onCancelBooking?: (booking: SchedulerBooking) => void;
  onIssueRefund?: (booking: SchedulerBooking) => void;
  onPaymentRecorded?: () => Promise<void>;
  onRecordPayment?: (payload: {
    amount: number;
    paymentMethod: string;
    notes?: string | null;
    expectedRevision?: string;
  }) => Promise<{ success: boolean; error?: string; stale?: boolean; outcomeUnknown?: boolean }>;
};

export function EditBookingDrawer({
  timezone = 'UTC',
  isOpen,
  booking,
  onClose,
  onSubmit,
  onReload,
  isSaving,
  serviceOptions,
  staffOptions,
  roomOptions,
  roomExtras,
  isHospitality,
  defaultCountryCode,
  onPaymentRecorded,
  onRecordPayment,
  onCancelBooking,
  onIssueRefund,
}: EditBookingDrawerProps) {
  // Payment modal state
  const [paymentBooking, setPaymentBooking] = useState<SchedulerBooking | null>(null);
  const isPaymentModalOpen = paymentBooking !== null;
  const [isRecordingPayment, setIsRecordingPayment] = useState(false);

  // Payments history state
  const [payments, setPayments] = useState<Array<{
    id: number;
    amount: number;
    paymentMethod: string;
    paymentDate: Date;
    source: string | null;
    notes: string | null;
    reversedPaymentId: number | null;
    currency: string | null;
    reconciliationRequired: boolean;
    createdBy: string | null;
    updatedBy: string | null;
    createdAt: Date;
  }>>([]);
  const [isLoadingPayments, setIsLoadingPayments] = useState(false);
  const [userNames, setUserNames] = useState<Record<string, { firstName: string | null; lastName: string | null; fullName: string; email: string | null }>>({});
  const [refundTotals, setRefundTotals] = useState<NonNullable<Awaited<ReturnType<typeof getBookingRefundTotals>>['data']> | null>(null);
  const [serviceMoney, setServiceMoney] = useState<{ bookingId: number; revision: string; currency: string | null } | null>(null);
  const lookupGeneration = useRef(0);
  const invalidateLookup = useCallback(() => {
    lookupGeneration.current++;
  }, []);
  const pendingServicePayment = useRef(false);
  const bookingId = booking?.bookingId;
  const paymentReviewRevision = booking?.bookingType === 'service' ? booking.updatedAt?.toISOString() : undefined;
  const [refundRecords, setRefundRecords] = useState<Array<{
    id: number;
    amount: number;
    currency: string | null;
    processedAt: Date;
    refundMethod: string;
    updatedBy: string | null;
  }>>([]);

  // Reverse payment modal state
  const [selectedPaymentForReversal, setSelectedPaymentForReversal] = useState<{
    bookingId: number;
    expectedRevision?: string;
    id: number;
    amount: number;
    currency: string | null;
    paymentMethod: string;
    source: string | null;
    notes: string | null;
  } | null>(null);
  const [isReversingPayment, setIsReversingPayment] = useState(false);

  // Fetch payments when drawer opens or booking changes
  // ✅ FIX: Use booking.bookingId (primitive) instead of booking (object) in dependencies
  const fetchPayments = useCallback(async () => {
    if (!isOpen || !bookingId) {
      return;
    }

    const generation = ++lookupGeneration.current;
    setIsLoadingPayments(true);
    try {
      const [result, totals] = await Promise.all([getBookingPayments(bookingId), getBookingRefundTotals(bookingId)]);
      if (generation !== lookupGeneration.current) {
        return;
      }
      setRefundTotals(totals.success && totals.data ? totals.data : null);
      setServiceMoney(result.success && result.serviceMoney
        ? { ...result.serviceMoney, bookingId }
        : null);

      if (result.success && result.data) {
        const paymentsData = result.data.map(p => ({
          id: p.id,
          amount: p.amount,
          currency: p.persistedCurrency,
          paymentMethod: p.paymentMethod,
          paymentDate: p.paymentDate instanceof Date ? p.paymentDate : new Date(p.paymentDate),
          source: p.source,
          notes: p.notes,
          reversedPaymentId: p.reversedPaymentId,
          reconciliationRequired: p.reconciliationRequired,
          createdBy: p.createdBy || null,
          updatedBy: p.updatedBy || null,
          createdAt: p.createdAt instanceof Date ? p.createdAt : new Date(p.createdAt),
        }));
        setPayments(paymentsData);

        // Fetch user names for all unique user IDs (payments + refunds + booking audit)
        const userIds = new Set<string>();
        paymentsData.forEach((p) => {
          if (p.createdBy) {
            userIds.add(p.createdBy);
          }
          if (p.updatedBy) {
            userIds.add(p.updatedBy);
          }
        });
        // Also add booking audit user IDs
        const bookingWithMeta = booking as any;
        if (bookingWithMeta.createdBy) {
          userIds.add(bookingWithMeta.createdBy);
        }
        if (bookingWithMeta.updatedBy) {
          userIds.add(bookingWithMeta.updatedBy);
        }

        // Fetch refund records and add their user IDs
        const refundRecordsResult = await getBookingRefundRecords(bookingId);
        if (generation !== lookupGeneration.current) {
          return;
        }
        if (refundRecordsResult.success && refundRecordsResult.data) {
          const refundsData = refundRecordsResult.data.map(r => ({
            ...r,
            processedAt: r.processedAt instanceof Date ? r.processedAt : new Date(r.processedAt),
          }));
          setRefundRecords(refundsData);
          refundsData.forEach((r) => {
            if (r.updatedBy) {
              userIds.add(r.updatedBy);
            }
          });
        }

        if (userIds.size > 0) {
          const users = await getUsersInfo(Array.from(userIds));
          if (generation === lookupGeneration.current) {
            setUserNames(users);
          }
        }
      }
    } catch (error) {
      console.error('Error fetching payments:', error);
    } finally {
      if (generation === lookupGeneration.current) {
        setIsLoadingPayments(false);
      }
    }
  }, [booking, bookingId, isOpen]);

  useEffect(() => {
    setPayments([]);
    setRefundTotals(null);
    setRefundRecords([]);
    setServiceMoney(null);
    if (isOpen && bookingId) {
      void fetchPayments();
    }
    return invalidateLookup;
  }, [bookingId, isOpen, fetchPayments, paymentReviewRevision, invalidateLookup]);

  // Reset payment state when modal opens/closes
  useEffect(() => {
    if (isPaymentModalOpen) {
      // Force reset processing state when modal opens to ensure clean state
      // Use a small delay to ensure state update happens after modal is mounted
      const timer = setTimeout(() => {
        setIsRecordingPayment(false);
      }, 0);
      return () => clearTimeout(timer);
    } else {
      // Also reset when modal closes
      setIsRecordingPayment(false);
    }
    return undefined;
  }, [isPaymentModalOpen]);

  // Phone input state - use hook to manage country code and local number
  // Default to organization's country, fallback to GB if not provided
  // Will be initialized when booking loads
  const [phoneInputInitialized, setPhoneInputInitialized] = useState(false);
  const phoneInput = usePhoneInput(defaultCountryCode || 'GB', null);
  const { setCountryCode, setLocalNumber } = phoneInput;

  // The revision and clock must belong to the snapshot that initialized the inputs.
  const [formSnapshot, setFormSnapshot] = useState<BookingFormSnapshot | null>(null);
  const [review, setReview] = useState<{
    rejectedRevision: string;
    outcomeUnknown?: boolean;
    reloadedSnapshot?: BookingFormSnapshot;
  } | null>(null);
  const [isReloading, setIsReloading] = useState(false);
  const [reloadFailed, setReloadFailed] = useState(false);
  const [customerName, setCustomerName] = useState('');
  const [bookedForName, setBookedForName] = useState('');
  const [initialBookedForName, setInitialBookedForName] = useState('');
  const [existingBookedFor, setExistingBookedFor] = useState<BookingSubjectSnapshot | null>(null);
  const [customerEmail, setCustomerEmail] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [serviceName, setServiceName] = useState('');
  const [staffName, setStaffName] = useState('');
  const [time, setTime] = useState('');
  const [rescheduleOverrideReason, setRescheduleOverrideReason] = useState('');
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
    rowKey: string;
    extraId: number | string;
    name: string;
    price: number;
    chargeType: 'per_night' | 'per_person' | 'one_time';
    quantity: number;
  }>>([]);

  // Determine if booking is editable
  const isEditable = useMemo(() => {
    if (!booking) {
      return false;
    }
    const normalizedStatus = booking.status.toLowerCase();
    return normalizedStatus === 'upcoming';
  }, [booking]);

  const isCheckedIn = useMemo(() => {
    if (!booking) {
      return false;
    }
    const normalizedStatus = booking.status.toLowerCase();
    return normalizedStatus === 'checked_in';
  }, [booking]);

  const isCompleted = useMemo(() => {
    if (!booking) {
      return false;
    }
    const normalizedStatus = booking.status.toLowerCase();
    return normalizedStatus === 'completed';
  }, [booking]);

  // Initialize form from booking
  useEffect(() => {
    if (isOpen && booking) {
      setFormSnapshot({ booking, timezone });
      // Get booking meta for additional data
      // Extract customer data — service: contact vs recipient; room: unchanged primary-guest display
      if (booking.bookingType === 'service') {
        setCustomerName(booking.contactName || booking.bookedBy?.name || '');
        const sanitized = parseStoredBookedFor(booking.bookedFor ?? null);
        setExistingBookedFor(sanitized);
        const initialRecipient = typeof sanitized?.name === 'string'
          ? sanitized.name.trim()
          : '';
        setBookedForName(initialRecipient);
        setInitialBookedForName(initialRecipient);
      } else {
        setCustomerName(booking.customerName || '');
        setBookedForName('');
        setInitialBookedForName('');
        setExistingBookedFor(null);
      }
      setCustomerEmail(booking.customerEmail || '');
      const bookingPhone = booking.customerPhone || '';
      setCustomerPhone(bookingPhone);

      // Initialize phone input from E.164 value
      if (bookingPhone) {
        const parsed = parseE164(bookingPhone);
        if (parsed) {
          // Find country by phone code
          const country = PHONE_COUNTRIES.find(c => c.phoneCode === parsed.phoneCode);
          if (country) {
            setCountryCode(country.code);
          }
          setLocalNumber(parsed.localNumber);
        } else {
          // If not E.164, treat as local number (legacy data)
          setLocalNumber(bookingPhone);
        }
      } else {
        setLocalNumber('');
      }
      setPhoneInputInitialized(true);

      // Extract service/room data
      if (booking.bookingType === 'service') {
        setServiceName(booking.serviceName || '');
        setStaffName(booking.staffName || '');
        // Extract time from booking start
        const startDate = booking.start;
        if (startDate) {
          setTime(formatInTimeZone(startDate, timezone, 'HH:mm'));
          setRescheduleOverrideReason('');
        }
      } else {
        setRoomType((booking.roomLabel || booking.serviceName || '').trim());
        // Extract dates
        if (booking.checkInDate) {
          const checkInDate = booking.checkInDate;
          setCheckIn(formatInTimeZone(checkInDate, timezone, 'yyyy-MM-dd'));
        } else if (booking.start) {
          setCheckIn(formatInTimeZone(booking.start, timezone, 'yyyy-MM-dd'));
        }

        // Try to get checkout date from checkOutDate first, then endsAt as fallback
        const bookingWithData = booking as any;
        let checkOutDateToUse: Date | null = null;

        if (booking.checkOutDate) {
          checkOutDateToUse = booking.checkOutDate instanceof Date ? booking.checkOutDate : new Date(booking.checkOutDate);
        } else if (bookingWithData.endsAt) {
          checkOutDateToUse = bookingWithData.endsAt instanceof Date ? bookingWithData.endsAt : new Date(bookingWithData.endsAt);
        }

        if (checkOutDateToUse && !Number.isNaN(checkOutDateToUse.getTime())) {
          const dateString = formatInTimeZone(checkOutDateToUse, timezone, 'yyyy-MM-dd');
          setCheckOut(dateString);
        }
        setAdults(booking.adults || 1);
        setChildren(booking.children || 0);
      }

      // Extract pricing
      setTotalPrice(booking.totalAmount || 0);
      setAmountPaid(booking.paidAmount || 0);
      setHasPriceOverride(false);

      // Extract notes
      setAdminNotes(booking.notes || '');

      // Extract extras
      const extras = booking.extras || [];
      if (extras.length > 0) {
        setSelectedExtras(extras.map(extra => ({
          rowKey: crypto.randomUUID(),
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
      setFormSnapshot(null);
      setSelectedPaymentForReversal(null);
      setReview(null);
      setReloadFailed(false);
      // Reset form
      setCustomerName('');
      setCustomerEmail('');
      setCustomerPhone('');
      setLocalNumber('');
      setCountryCode('GB');
      setPhoneInputInitialized(false);
      setServiceName('');
      setStaffName('');
      setTime('');
      setRescheduleOverrideReason('');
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
  }, [booking, isOpen, timezone, setCountryCode, setLocalNumber]);

  const handleAddExtra = () => {
    if (roomExtras.length === 0) {
      return;
    }
    const firstExtra = roomExtras[0];
    if (!firstExtra) {
      return;
    }
    setSelectedExtras(prev => [...prev, {
      rowKey: crypto.randomUUID(),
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
      if (i !== index) {
        return extra;
      }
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

  const serviceRevision = formSnapshot?.booking.updatedAt?.toISOString();
  const serviceNeedsReload = booking?.bookingType === 'service' && review !== null
    && (!review.reloadedSnapshot || review.reloadedSnapshot.booking !== formSnapshot?.booking
      || review.reloadedSnapshot.timezone !== formSnapshot?.timezone);
  const serviceFormReady = booking?.bookingType !== 'service'
    || (formSnapshot?.booking === booking && formSnapshot.timezone === timezone && Boolean(serviceRevision));

  const handleReload = async () => {
    if (!onReload || !review || isReloading) {
      return;
    }
    setIsReloading(true);
    setReloadFailed(false);
    try {
      const reloadedSnapshot = await onReload(review.outcomeUnknown ? undefined : review.rejectedRevision);
      if (reloadedSnapshot) {
        setReview({ ...review, reloadedSnapshot });
      } else {
        setReloadFailed(true);
      }
    } catch {
      setReloadFailed(true);
    } finally {
      setIsReloading(false);
    }
  };

  const handleSubmit = async () => {
    if (!booking || !customerName.trim() || !serviceFormReady || serviceNeedsReload || isSaving || isReloading) {
      return;
    }

    // Validate phone number if provided
    if (!customerPhone || !customerPhone.trim()) {
      void operatorDialog('Phone number is required. Please enter a valid phone number.');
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
      payload.expectedRevision = serviceRevision;
      if (isEditable) {
        if (serviceName.trim() !== booking.serviceName.trim()) {
          payload.serviceName = serviceName.trim();
        }
        payload.staffName = staffName.trim();
        if (time !== formatInTimeZone(booking.start, timezone, 'HH:mm')) {
          payload.time = time;
        }
        const overrideReason = rescheduleOverrideReason.trim();
        if (payload.time && overrideReason) {
          payload.rescheduleOverrideReason = overrideReason;
        }

        // Only send bookedFor when the recipient name input genuinely changed.
        // Name-only edits re-submit the complete existing sanitized snapshot so fields are preserved.
        const bookedForUpdate = buildDashboardBookedForNameUpdate({
          existing: existingBookedFor,
          nextName: bookedForName,
          initialName: initialBookedForName,
        });
        if (bookedForUpdate !== undefined) {
          payload.bookedFor = bookedForUpdate;
        }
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
      // Note: amountPaid is NOT included in payload - payments must be recorded via Payments section
      if (booking.bookingType === 'room' && selectedExtras.length > 0) {
        payload.extras = selectedExtras.map(({ rowKey: _rowKey, ...extra }) => extra);
      }
    }

    payload.adminNotes = adminNotes.trim() || null;

    const result = await onSubmit(payload);
    if (result && result.stale && serviceRevision) {
      setReview({ rejectedRevision: serviceRevision });
    } else if (result && !result.stale) {
      setReview(null);
    }
  };

  const formatCurrency = (amount: number) => {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount);
  };

  const serviceCurrency = serviceMoney && serviceMoney.bookingId === bookingId
    && serviceMoney.revision === paymentReviewRevision
    ? serviceMoney.currency
    : null;
  const compatibleServiceRefunds = Boolean(serviceCurrency && refundTotals && refundTotals.unresolvedCount === 0
    && refundTotals.verified.every(refund => refund.currency === serviceCurrency));
  const paidMinor = BigInt(Math.round(amountPaid * 100));
  const refundMinor = compatibleServiceRefunds && refundTotals?.verified.length
    ? BigInt(refundTotals.verified[0]!.amountMinor)
    : 0n;

  // Get booking code from bookingReference (prioritizes top-level booking_code column, with fallback to meta.booking_code for legacy data)
  const bookingCode = useMemo(() => {
    if (!booking) {
      return '—';
    }
    return booking.bookingReference || '—';
  }, [booking]);

  // Get booker info from meta
  const bookerInfo = useMemo(() => {
    if (!booking) {
      return null;
    }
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
    <Drawer key={booking?.bookingId} open={isOpen} onOpenChange={handleClose}>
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
            {/* Cancellation Banner - Dynamic based on refund state */}
            {(booking.status === 'cancelled' || booking.status === 'no-show') && (() => {
              const totalRefunded = refundTotals?.totalRefunded || 0;
              const netPaid = booking.paidAmount - totalRefunded;

              // A. Cancelled + refundable (netPaid > 0)
              if (netPaid > 0) {
                return (
                  <div className="rounded-lg border border-yellow-300 bg-yellow-100 p-3 text-sm font-medium text-yellow-800 dark:border-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-200">
                    This booking is cancelled. You can no longer edit booking details, but payments may still be refunded below.
                  </div>
                );
              }

              // B. Cancelled + fully refunded (netPaid = 0 AND totalPaid > 0)
              if (netPaid === 0 && booking.paidAmount > 0) {
                return (
                  <div className="rounded-lg border border-yellow-300 bg-yellow-100 p-3 text-sm font-medium text-yellow-800 dark:border-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-200">
                    This booking is cancelled and has been fully refunded. Booking details and payments can no longer be modified.
                  </div>
                );
              }

              // C. Cancelled + no payment (totalPaid = 0)
              if (booking.paidAmount === 0) {
                return (
                  <div className="rounded-lg border border-yellow-300 bg-yellow-100 p-3 text-sm font-medium text-yellow-800 dark:border-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-200">
                    This booking is cancelled. No payments were recorded for this booking.
                  </div>
                );
              }

              // Fallback
              return (
                <div className="rounded-lg border border-yellow-300 bg-yellow-100 p-3 text-sm font-medium text-yellow-800 dark:border-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-200">
                  This booking is cancelled. You can no longer edit booking details, but payments may still be refunded below.
                </div>
              );
            })()}
            {/* Info Banner for Checked-In/Completed */}
            {(isCheckedIn || isCompleted) && !(booking.status === 'cancelled' || booking.status === 'no-show') && (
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
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-foreground">{bookingCode}</span>
                    {(booking.status === 'cancelled' || booking.status === 'no-show') && (
                      <span className="inline-flex items-center rounded-full bg-yellow-200 px-2 py-0.5 text-xs font-medium text-yellow-800 dark:bg-yellow-900/50 dark:text-yellow-200">
                        Cancelled
                      </span>
                    )}
                  </div>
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
                        <span className="ml-2 text-muted-foreground">
                          •
                          {bookerInfo.email}
                        </span>
                      )}
                      {typeof bookerInfo.phone === 'string' && bookerInfo.phone && (
                        <span className="ml-2 text-muted-foreground">
                          •
                          {bookerInfo.phone}
                        </span>
                      )}
                    </div>
                  </div>
                )}
                {booking.checkInAt && (
                  <div className="flex flex-col gap-1">
                    <div className="flex items-center justify-between">
                      <span className="text-muted-foreground">Checked In:</span>
                      <span className="font-medium text-foreground">
                        {booking.checkInAt.toLocaleString()}
                      </span>
                    </div>
                    {/* Check-in audit trail: who checked in (use updatedBy when status changed to checked_in) */}
                    {(() => {
                      const bookingWithMeta = booking as any;
                      const checkInUserId = bookingWithMeta.updatedBy && isCheckedIn ? bookingWithMeta.updatedBy : null;
                      if (checkInUserId) {
                        return (
                          <div className="text-xs text-muted-foreground/70">
                            Checked in by
                            {' '}
                            {formatUserName(userNames[checkInUserId], checkInUserId)}
                          </div>
                        );
                      }
                      return null;
                    })()}
                  </div>
                )}
                {booking.checkOutAt && (
                  <div className="flex flex-col gap-1">
                    <div className="flex items-center justify-between">
                      <span className="text-muted-foreground">Checked Out:</span>
                      <span className="font-medium text-foreground">
                        {booking.checkOutAt.toLocaleString()}
                      </span>
                    </div>
                    {/* Check-out audit trail: who checked out (use updatedBy when status changed to completed) */}
                    {(() => {
                      const bookingWithMeta = booking as any;
                      const checkOutUserId = bookingWithMeta.updatedBy && isCompleted ? bookingWithMeta.updatedBy : null;
                      if (checkOutUserId) {
                        return (
                          <div className="text-xs text-muted-foreground/70">
                            Checked out by
                            {' '}
                            {formatUserName(userNames[checkOutUserId], checkOutUserId)}
                          </div>
                        );
                      }
                      return null;
                    })()}
                  </div>
                )}
              </div>
            </div>

            {booking.bookingType === 'service' && <BookingSubjectDetails snapshot={booking.bookedFor} />}

            {/* Booking Details Section - Dimmed when cancelled */}
            <div className={(booking.status === 'cancelled' || booking.status === 'no-show') ? 'pointer-events-none opacity-50' : ''}>
              {/* Customer Section */}
              <div className="rounded-lg border border-border bg-muted/20 p-4">
                <h4 className="mb-3 text-sm font-semibold text-foreground">
                  {booking.bookingType === 'service' ? 'Contact' : 'Customer'}
                </h4>
                <div className="space-y-3">
                  {booking.bookingType === 'service' && booking.bookingContactPhone && (
                    <p>
                      Phone for this booking:
                      {' '}
                      <span>{booking.bookingContactPhone}</span>
                    </p>
                  )}
                  {/* Customer Details - Editable fields for existing customer */}
                  <div>
                    <Label className="mb-1 block text-sm font-medium text-foreground">
                      {booking.bookingType === 'service' ? 'Contact name' : 'Name'}
                    </Label>
                    <Input
                      type="text"
                      value={customerName}
                      onChange={e => setCustomerName(e.target.value)}
                      disabled={!isEditable}
                      className="w-full"
                    />
                  </div>
                  {booking.bookingType === 'service'
                    ? (
                        <div>
                          <Label className="mb-1 block text-sm font-medium text-foreground">
                            Booking for
                            <span className="ml-1 text-xs font-normal text-muted-foreground">
                              (optional — blank if same as contact)
                            </span>
                          </Label>
                          <Input
                            type="text"
                            value={bookedForName}
                            onChange={e => setBookedForName(e.target.value)}
                            disabled={!isEditable}
                            placeholder="Person receiving the service"
                            className="w-full"
                          />
                        </div>
                      )
                    : null}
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
                      <Label className="mb-1 block text-sm font-medium text-foreground">
                        Phone
                        <span className="text-rose-500">*</span>
                      </Label>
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
                            const matchedCountry = PHONE_COUNTRIES.find(c => c.phoneCode === phoneCode);
                            if (matchedCountry) {
                              phoneInput.setCountryCode(matchedCountry.code);
                            }
                            // Normalize to E.164
                            const e164 = normalizeToE164(phoneCode, phoneInput.localNumber);
                            setCustomerPhone(e164 || '');
                          }}
                          defaultCountryCode={phoneInput.countryCode}
                          required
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
              {booking.bookingType === 'service'
                ? (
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
                        {isEditable && time !== formatInTimeZone(booking.start, timezone, 'HH:mm') && (
                          <span className="block text-sm font-medium text-foreground">
                            Policy override reason (optional, owners and admins)
                            <Input
                              value={rescheduleOverrideReason}
                              onChange={e => setRescheduleOverrideReason(e.target.value)}
                              className="mt-1 w-full"
                            />
                          </span>
                        )}
                      </div>
                    </div>
                  )
                : (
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
                            <DateInput
                              value={checkIn}
                              onChange={e => setCheckIn(e.target.value)}
                              disabled={!isEditable}
                              className="w-full"
                            />
                          </div>
                          <div>
                            <Label className="mb-1 block text-sm font-medium text-foreground">Check-out Date</Label>
                            <DateInput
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
                  {selectedExtras.length > 0
                    ? (
                        <div className="space-y-2">
                          {selectedExtras.map((extra, index) => (
                            <div key={extra.rowKey} className="flex items-center gap-2 rounded-md border border-border bg-background p-2">
                              <div className="grid flex-1 grid-cols-12 gap-2">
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
                                  className="size-8 p-0 text-red-600 hover:text-red-700"
                                >
                                  ×
                                </Button>
                              )}
                            </div>
                          ))}
                        </div>
                      )
                    : (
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
                  <div className="rounded-md bg-amber-50/50 p-2 text-xs text-amber-800 dark:bg-amber-950/20 dark:text-amber-200">
                    <strong>Note:</strong>
                    {' '}
                    Payment amounts cannot be edited directly. Use the Payments section below to record or reverse payments.
                  </div>
                </div>
              </div>
            </div>
            {/* End of dimmed booking details section */}

            {/* Payments Section */}
            <div className="rounded-lg border border-border bg-muted/30 p-4">
              <div className="mb-3 flex items-center justify-between">
                <h4 className="text-sm font-semibold text-foreground">Payments</h4>
                <div className="flex gap-2">
                  {booking.status === 'cancelled' || booking.status === 'no-show'
                    ? (
                        <>
                          {(() => {
                            const totalRefunded = refundTotals?.totalRefunded || 0;
                            const netPaid = booking.paidAmount - totalRefunded;
                            // Only show Issue Refund button if netPaid > 0
                            if (netPaid > 0 && onIssueRefund) {
                              return (
                                <Button
                                  type="button"
                                  variant="secondary"
                                  size="sm"
                                  onClick={() => {
                                    if (onIssueRefund) {
                                      onIssueRefund(booking);
                                    }
                                  }}
                                >
                                  Issue Refund
                                </Button>
                              );
                            }
                            return null;
                          })()}
                        </>
                      )
                    : (
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          disabled={!serviceFormReady || serviceNeedsReload || isReloading || isRecordingPayment}
                          onClick={() => setPaymentBooking(booking)}
                        >
                          Record Payment
                        </Button>
                      )}
                </div>
              </div>
              {(booking.status === 'cancelled' || booking.status === 'no-show') && (
                <div className="mb-3 rounded-md bg-blue-50/50 p-2 text-xs text-blue-800 dark:bg-blue-950/20 dark:text-blue-200">
                  <strong>Note:</strong>
                  {' '}
                  Booking is cancelled, but payments may still be refunded.
                </div>
              )}

              {isLoadingPayments
                ? (
                    <div className="py-4 text-center text-sm text-muted-foreground">Loading payments...</div>
                  )
                : payments.length === 0 && refundRecords.length === 0
                  ? (
                      <div className="py-4 text-center text-sm text-muted-foreground">No payments recorded</div>
                    )
                  : (
                      <div className="space-y-2">
                        {/* Payment entries */}
                        {payments.map((payment) => {
                          // A payment is a reversal if:
                          // 1. Amount is negative
                          // 2. Payment method is 'reversal'
                          // 3. reversedPaymentId is set (this payment reversed another payment)
                          const isReversal = payment.amount < 0
                            || payment.paymentMethod === 'reversal'
                            || payment.reversedPaymentId !== null;

                          // Check if this payment has already been reversed
                          // (i.e., there's another payment that reversed this one)
                          // A payment has been reversed if another payment has reversedPaymentId pointing to this payment's ID
                          const hasBeenReversed = payments.some(p => p.reversedPaymentId === payment.id);

                          // Only show reverse button if:
                          // 1. Payment is not already a reversal
                          // 2. Payment amount is positive (payment has been made)
                          // 3. This payment hasn't been reversed by another payment
                          // 4. Booking is not cancelled or no-show (use refund instead)
                          const isCancelledOrNoShow = booking.status === 'cancelled' || booking.status === 'no-show';
                          const canReverse = !isReversal
                            && payment.amount > 0
                            && !hasBeenReversed
                            && !(booking.bookingType === 'service' && payment.reconciliationRequired)
                            && !isCancelledOrNoShow;

                          return (
                            <div
                              key={payment.id}
                              className="flex items-center justify-between rounded-md border border-border bg-background p-3"
                            >
                              <div className="flex-1 space-y-1">
                                <div className="flex items-center justify-between">
                                  <span className={`text-sm font-medium ${isReversal ? 'text-red-600 dark:text-red-400' : 'text-foreground'}`}>
                                    {isReversal ? '-' : ''}
                                    {formatPersistedPaymentAmount(Math.abs(payment.amount), payment.currency)}
                                  </span>
                                  <span className="text-xs text-muted-foreground">
                                    {payment.paymentDate.toLocaleDateString()}
                                    {' '}
                                    {payment.paymentDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                  </span>
                                </div>
                                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                                  <span className="capitalize">{payment.paymentMethod || 'Offline'}</span>
                                  {payment.source && (
                                    <>
                                      <span>•</span>
                                      <span className="text-xs">{payment.source.replace(/_/g, ' ')}</span>
                                    </>
                                  )}
                                  {payment.notes && (() => {
                                    // Check if notes is JSON (technical data from Stripe webhooks)
                                    const isJson = payment.notes.trim().startsWith('{') || payment.notes.trim().startsWith('[');
                                    // Hide JSON notes as they're technical metadata, not user-facing information
                                    if (isJson) {
                                      return null;
                                    }
                                    // Show non-JSON notes (user-entered notes)
                                    return (
                                      <>
                                        <span>•</span>
                                        <span className="truncate">{payment.notes}</span>
                                      </>
                                    );
                                  })()}
                                </div>
                                {/* Audit trail: who recorded this payment */}
                                {payment.createdBy && (
                                  <div className="text-xs text-muted-foreground/70">
                                    {isReversal ? 'Reversed' : 'Recorded'}
                                    {' '}
                                    by
                                    {formatUserName(userNames[payment.createdBy], payment.createdBy)}
                                    {' '}
                                    on
                                    {payment.createdAt.toLocaleDateString()}
                                    {' '}
                                    {payment.createdAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                  </div>
                                )}
                              </div>
                              {canReverse && (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  disabled={!serviceFormReady || serviceNeedsReload || isReloading}
                                  onClick={() => {
                                    setSelectedPaymentForReversal({
                                      ...payment,
                                      bookingId: booking.bookingId,
                                      expectedRevision: booking.bookingType === 'service' ? serviceRevision : undefined,
                                    });
                                  }}
                                  className="ml-2 h-8 text-xs text-red-600 hover:bg-red-50 hover:text-red-700 dark:hover:bg-red-900/20"
                                >
                                  Reverse
                                </Button>
                              )}
                            </div>
                          );
                        })}

                        {/* Refund entries (as negative ledger entries) */}
                        {refundRecords.map(refund => (
                          <div
                            key={`refund-${refund.id}`}
                            className="flex items-center justify-between rounded-md border border-border bg-background p-3"
                          >
                            <div className="flex-1 space-y-1">
                              <div className="flex items-center justify-between">
                                <span className="text-sm font-medium text-red-600 dark:text-red-400">
                                  {formatPersistedPaymentAmount(-refund.amount, refund.currency)}
                                </span>
                                <span className="text-xs text-muted-foreground">
                                  {refund.processedAt.toLocaleDateString()}
                                  {' '}
                                  {refund.processedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                </span>
                              </div>
                              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                                <span className="capitalize">Refund</span>
                                {refund.refundMethod && refund.refundMethod !== 'manual' && (
                                  <>
                                    <span>•</span>
                                    <span className="text-xs">{refund.refundMethod.replace(/_/g, ' ')}</span>
                                  </>
                                )}
                              </div>
                              {/* Audit trail: who processed this refund */}
                              {refund.updatedBy && (
                                <div className="text-xs text-muted-foreground/70">
                                  Refunded by
                                  {' '}
                                  {formatUserName(userNames[refund.updatedBy], refund.updatedBy)}
                                  {' '}
                                  on
                                  {' '}
                                  {refund.processedAt.toLocaleDateString()}
                                  {' '}
                                  {refund.processedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                </div>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

              {booking.bookingType === 'service'
                ? (
                    <dl className="mt-4 space-y-2 border-t border-border pt-3 text-sm">
                      <div className="flex justify-between">
                        <dt>Paid:</dt>
                        <dd>{formatPersistedPaymentAmount(amountPaid, serviceCurrency)}</dd>
                      </div>
                      {refundTotals && refundTotals.refundCount > 0 && (
                        <div className="flex justify-between">
                          <dt>Refunded:</dt>
                          <dd>
                            {compatibleServiceRefunds && serviceCurrency
                              ? formatCollectionMinor(String(refundMinor), serviceCurrency)
                              : 'Unavailable'}
                          </dd>
                        </div>
                      )}
                      <div className="flex justify-between">
                        <dt>Net Paid:</dt>
                        <dd>
                          {compatibleServiceRefunds && serviceCurrency && refundMinor <= paidMinor
                            ? formatCollectionMinor(String(paidMinor - refundMinor), serviceCurrency)
                            : 'Unavailable'}
                        </dd>
                      </div>
                      <div className="flex justify-between">
                        <dt>Balance Due:</dt>
                        <dd>{formatPersistedPaymentAmount(balanceDue, serviceCurrency)}</dd>
                      </div>
                    </dl>
                  )
                : (
                    <div className="mt-4 space-y-2 border-t border-border pt-3 text-sm">
                      <div className="flex items-center justify-between">
                        <span className="text-muted-foreground">Paid:</span>
                        <span className="font-medium text-foreground">{formatCurrency(amountPaid)}</span>
                      </div>
                      {refundTotals && refundTotals.totalRefunded > 0 && (
                        <div className="flex items-center justify-between">
                          <span className="text-muted-foreground">Refunded:</span>
                          <span className="font-medium text-red-600 dark:text-red-400">{formatCurrency(refundTotals.totalRefunded)}</span>
                        </div>
                      )}
                      <div className="flex items-center justify-between">
                        <span className="text-muted-foreground">Net Paid:</span>
                        {(() => {
                          const totalRefunded = refundTotals?.totalRefunded || 0;
                          const netPaid = amountPaid - totalRefunded;
                          if (netPaid <= 0 && amountPaid > 0) {
                            return (
                              <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-semibold text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400">
                                ✓ Fully refunded
                              </span>
                            );
                          }
                          return (
                            <span className={`font-medium ${netPaid > 0 ? 'text-foreground' : 'text-muted-foreground'}`}>
                              {formatCurrency(netPaid)}
                            </span>
                          );
                        })()}
                      </div>
                      {(() => {
                        const totalRefunded = refundTotals?.totalRefunded || 0;
                        const netPaid = amountPaid - totalRefunded;
                        // Only show balance due if netPaid > 0
                        if (netPaid > 0) {
                          return (
                            <div className="flex items-center justify-between">
                              <span className="text-muted-foreground">Balance Due:</span>
                              {balanceDue > 0
                                ? (
                                    <span className="font-semibold text-amber-600 dark:text-amber-500">
                                      {formatCurrency(balanceDue)}
                                    </span>
                                  )
                                : (
                                    <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-semibold text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400">
                                      ✓ Fully Paid
                                    </span>
                                  )}
                            </div>
                          );
                        }
                        return null;
                      })()}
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

            {/* Booking Metadata Footer (Audit Trail) */}
            {(() => {
              const bookingWithMeta = booking as any;
              const createdBy = bookingWithMeta.createdBy;
              const updatedBy = bookingWithMeta.updatedBy;
              const createdAt = bookingWithMeta.createdAt;
              const updatedAt = bookingWithMeta.updatedAt;

              if (createdBy || updatedBy) {
                return (
                  <div className="mt-4 border-t border-border pt-3">
                    <div className="text-xs text-muted-foreground/60">
                      {createdBy && (
                        <span>
                          Created by
                          {' '}
                          {formatUserName(userNames[createdBy], createdBy)}
                          {createdAt && ` on ${new Date(createdAt).toLocaleDateString()}`}
                        </span>
                      )}
                      {createdBy && updatedBy && <span> • </span>}
                      {updatedBy && (
                        <span>
                          Last updated by
                          {' '}
                          {formatUserName(userNames[updatedBy], updatedBy)}
                          {updatedAt && ` on ${new Date(updatedAt).toLocaleDateString()}`}
                        </span>
                      )}
                    </div>
                  </div>
                );
              }
              return null;
            })()}

            {booking?.bookingType === 'service' && <BookingDocuments bookingId={booking.bookingId} />}

            {/* More Actions Section */}
            {booking && (
              <div className="border-t border-border pt-4">
                <h3 className="mb-3 text-sm font-semibold text-foreground">More Actions</h3>
                <div className="flex flex-wrap gap-2">
                  {booking.status !== 'cancelled' && booking.status !== 'no-show' && (
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => {
                        if (onCancelBooking) {
                          onCancelBooking(booking);
                        }
                      }}
                      className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                    >
                      Cancel Booking
                    </Button>
                  )}
                  {/* Issue Refund button - visible when there's a paid amount > 0 */}
                  {booking.paidAmount > 0 && onIssueRefund && (
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => {
                        onIssueRefund(booking);
                      }}
                    >
                      Issue Refund
                    </Button>
                  )}
                </div>
              </div>
            )}
          </div>
        </DrawerBody>

        <DrawerFooter className="flex flex-wrap items-center justify-end gap-3 border-t border-border bg-white/60 px-6 py-4 dark:bg-zinc-900/70">
          {serviceNeedsReload && (
            <>
              <p role="status">
                {reloadFailed
                  ? 'Could not reload this booking. Try again or close the drawer.'
                  : review?.outcomeUnknown
                    ? 'The payment outcome is unknown. Reload this booking and review its payment history before recording another payment.'
                    : 'This booking changed. Reload it and review the current details before continuing.'}
              </p>
              {onReload && (
                <Button onClick={handleReload} disabled={isReloading}>
                  {isReloading ? 'Reloading…' : 'Reload booking for review'}
                </Button>
              )}
            </>
          )}
          <DrawerClose asChild>
            <Button variant="outline" disabled={isSaving || isReloading}>
              Cancel
            </Button>
          </DrawerClose>
          {(booking.status === 'cancelled' || booking.status === 'no-show')
            ? (
                <button
                  type="button"
                  disabled
                  className="w-full cursor-not-allowed rounded-md bg-gray-200 px-4 py-2 text-sm font-medium text-gray-500"
                >
                  Save Changes (Disabled — Booking Cancelled)
                </button>
              )
            : (
                <Button
                  onClick={handleSubmit}
                  disabled={isSaving || isReloading || serviceNeedsReload || !serviceFormReady || !customerName.trim() || isCompleted || (isCheckedIn && !isEditable)}
                >
                  {isSaving ? 'Saving…' : 'Save Changes'}
                </Button>
              )}
        </DrawerFooter>
      </DrawerContent>

      {/* Record Payment Modal */}
      {booking && (
        <RecordPaymentModal
          isOpen={isPaymentModalOpen}
          onClose={() => {
            setPaymentBooking(null);
            setIsRecordingPayment(false); // Force reset on close
          }}
          onRecord={async (payload) => {
            if (!paymentBooking || !onRecordPayment) {
              console.error('[EditBookingDrawer] Missing booking or onRecordPayment:', { hasBooking: !!booking, hasOnRecordPayment: !!onRecordPayment });
              void operatorDialog('Cannot record payment: Missing booking information.');
              return;
            }

            const expectedRevision = paymentBooking.bookingType === 'service'
              ? paymentBooking.updatedAt?.toISOString()
              : undefined;
            if (paymentBooking.bookingType === 'service'
              && (!expectedRevision || paymentBooking.bookingId !== booking.bookingId || serviceNeedsReload)) {
              setPaymentBooking(null);
              return;
            }

            const service = paymentBooking.bookingType === 'service';
            if (service && pendingServicePayment.current) {
              return;
            }
            if (service) {
              pendingServicePayment.current = true;
            }
            setIsRecordingPayment(true);

            const timeoutId = service
              ? undefined
              : setTimeout(() => {
                console.warn('[EditBookingDrawer] Payment recording timeout - resetting state');
                setIsRecordingPayment(false);
              }, 30000);

            try {
              const result = await onRecordPayment({ ...payload, expectedRevision });

              clearTimeout(timeoutId);

              if (result.success) {
                setPaymentBooking(null);
                // Refresh payments list
                await fetchPayments();
                if (onPaymentRecorded) {
                  await onPaymentRecorded().catch((error) => {
                    console.error('[EditBookingDrawer] Payment recorded, booking refresh failed:', error);
                    if (expectedRevision) {
                      setReview({ rejectedRevision: expectedRevision });
                    }
                  });
                }
              } else if ((result.stale || result.outcomeUnknown) && expectedRevision) {
                setPaymentBooking(null);
                setReview({ rejectedRevision: expectedRevision, outcomeUnknown: result.outcomeUnknown });
              } else {
                const errorMessage = result.error || 'Failed to record payment';
                console.error('[EditBookingDrawer] Payment failed');
                void operatorDialog(errorMessage);
              }
            } catch (error) {
              clearTimeout(timeoutId);
              console.error('[EditBookingDrawer] Exception during payment recording:', error);
              if (service && expectedRevision) {
                setPaymentBooking(null);
                setReview({ rejectedRevision: expectedRevision, outcomeUnknown: true });
              } else {
                void operatorDialog(`An error occurred while recording payment: ${error instanceof Error ? error.message : 'Unknown error'}. Please try again.`);
              }
            } finally {
              if (service) {
                pendingServicePayment.current = false;
              }
              setIsRecordingPayment(false);
            }
          }}
          balanceDue={paymentBooking?.bookingType === 'service' ? paymentBooking.balanceDue : balanceDue}
          totalAmount={paymentBooking?.bookingType === 'service' ? paymentBooking.totalAmount : totalPrice}
          paidAmount={paymentBooking?.bookingType === 'service' ? paymentBooking.paidAmount : amountPaid}
          isProcessing={!!isRecordingPayment}
        />
      )}

      {/* Reverse Payment Modal */}
      {isOpen && booking && selectedPaymentForReversal?.bookingId === booking.bookingId && (
        <ReversePaymentModal
          isOpen
          onClose={() => setSelectedPaymentForReversal(null)}
          onConfirm={async () => {
            const { bookingId, id, expectedRevision } = selectedPaymentForReversal;
            if (booking.bookingType === 'service' && (!expectedRevision || serviceNeedsReload)) {
              return;
            }

            setIsReversingPayment(true);
            try {
              const result = expectedRevision
                ? await reversePayment(bookingId, id, expectedRevision)
                : await reversePayment(bookingId, id);
              if (result.success) {
                // Refresh payments list
                await fetchPayments();
                // Update local state with new totals
                if (result.data) {
                  setAmountPaid(result.data.paidAmount);
                }
                setSelectedPaymentForReversal(null);
                if (onPaymentRecorded) {
                  await onPaymentRecorded();
                }
              } else if ('stale' in result && result.stale === true && expectedRevision) {
                setSelectedPaymentForReversal(null);
                setReview({ rejectedRevision: expectedRevision });
              } else {
                throw new Error(result.error || 'Failed to reverse payment');
              }
            } finally {
              setIsReversingPayment(false);
            }
          }}
          payment={selectedPaymentForReversal}
          isProcessing={isReversingPayment}
        />
      )}
    </Drawer>
  );
}
