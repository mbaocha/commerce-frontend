/* eslint-disable simple-import-sort/imports */
import { observe } from '@/libs/operations';
import { supportsAppointments } from '@/services/serviceScheduling';
import { createHash, randomUUID } from 'node:crypto';

import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  lt,
  notInArray,
  sql,
} from 'drizzle-orm';

import { bookingKeyHash } from '@/libs/bookingLog';
import { clock, computeHoldExpiry } from '@/libs/clock';
import { db } from '@/libs/DB';
import { resolveBookedForCreate, parseStoredBookedFor, projectPublicBookedFor } from '@/libs/validation/bookedFor';
import { BOOKING_ERRORS, BookingError, type BookingErrorCode } from '@/libs/errors/bookingErrors';
import type { BookingPayload } from '@/libs/validation/booking';
import type { CancelBookingInput } from '@/libs/validation/cancellation';
import {
  availabilitySettingsSchema,
  bookingsSchema,
  cancellationsSchema,
  catalogItemsSchema,
  customersSchema,
  organizationsSchema,
  paymentsSchema,
  staffServicesSchema,
  staffSchema,
} from '@/models/Schema';
import { resolveServiceBookingHoldMinutes } from '@/libs/validation/servicePaymentSettings';
import { associateAttachments } from '@/services/attachmentHold';
import { claimIdempotencyKey, completeIdempotencyKey, failIdempotencyKey, readIdempotencyReceipt } from '@/services/idempotency';
import { getAvailabilitySettings } from '@/services/availabilitySettings';
import { acquireServiceStaffSchedulingLocks, NON_BLOCKING_SERVICE_SCHEDULE_STATUSES } from '@/services/schedulingLock';
import { validateServiceStaffInterval } from '@/services/serviceIntervalValidation';
import { getOrganizationTimezone } from '@/utils/whatsapp-formatting';
import { bookingHours, nextScheduleDate, scheduleDate, scheduleInstants, scheduleMinutes } from '@/services/scheduleTime';
import { resolveServiceRecipient } from '@/services/serviceRecipient';
import {
  buildCreateServiceBookingResponse,
  extractCatalogCurrency,
  extractServiceReservationFee,
  isServicePaymentRequiredBeforeConfirmation,
  isServiceCheckoutCurrency,
  resolveUnpaidServiceCurrency,
  readApprovedServiceCurrency,
  readServiceDuration,
  parseServiceHoldExpiresAt,
  readPaymentRequiredBeforeConfirmation,
  readStoredConfirmationReservationFee,
  type CreateServiceBookingResponseBooking,
} from '@/services/serviceBookingLifecycle';
import type { BookingSubjectSnapshot, PublicBookedForProjection } from '@/types/bookedFor';

type DBClient = typeof db;

type BookingType = 'service' | 'room' | 'reservation';

type BookingOptions = {
  /** Room/reservation hold override from request header; ignored for service bookings. */
  holdMinutes?: number;
  idempotencyKey?: string;
};

type OptionMeta = {
  id: number;
  name: string;
  price: number | null;
  quantity: number;
};

type BookingMeta = {
  contact_phone?: string;
  booking_code: string;
  hold_expires_at?: string;
  service_checkout?: true;
  staff_id?: number | null;
  room_id?: number | null;
  addons?: OptionMeta[];
  extras?: OptionMeta[];
  guests?: number;
  notes?: string | null;
  payment_required_before_confirmation?: boolean;
  confirmation_reservation_fee?: number;
  payment_reference?: { payment_url?: string; payment_intent_id?: string };
};

type BookingRow = {
  id: number;
  organizationId: number;
  customerId: number;
  catalogItemId: number;
  bookingType: BookingType;
  status: string;
  startsAt: Date;
  endsAt: Date;
  totalAmount: string;
  paidAmount: string;
  balanceDue: string;
  notes: string | null;
  meta: Record<string, unknown>;
  bookedFor: BookingSubjectSnapshot | null;
  bookingCode: string | null; // Top-level booking_code column
  createdAt: Date;
  updatedAt: Date;
  customerName: string;
  customerEmail: string | null;
  customerPhone: string | null;
  itemName: string;
  itemConfig: Record<string, unknown> | null;
  organizationCountry?: string | null;
  staffId: number | null;
  staffName: string | null;
};

type PaymentSummary = {
  id: number;
  amount: number;
  currency: string;
  method: string | null;
  paid_at: string;
};

type CancellationSummary = {
  cancellation_type: string;
  reason: string | null;
  cancelled_at: string;
  notes: string | null;
};

export type SerializedBooking = {
  id: number;
  booking_code: string;
  booking_type: BookingType;
  status: string;
  start: string;
  end: string;
  check_in?: string;
  check_out?: string;
  total: number;
  paid: number;
  balance_due: number;
  currency: string;
  customer: string;
  customer_details: {
    id: number;
    email: string | null;
    phone: string | null;
  };
  booked_for: PublicBookedForProjection | null;
  service_recipient_name?: string;
  item_id: number;
  item_name: string;
  staff_name: string | null;
  hold_expires_at: string | null;
  meta: BookingMeta;
  payments: PaymentSummary[];
  cancellation: CancellationSummary | null;
};

export type CreateBookingResult = {
  booking: CreateServiceBookingResponseBooking | {
    id: number;
    booking_code: string;
    status: string;
    total_amount: number;
    hold_expires_at: string;
    starts_at: string;
    ends_at: string;
    reservation_fee: number | null;
    type: BookingType;
  };
};

export async function createBooking(
  payload: BookingPayload,
  options: BookingOptions,
): Promise<CreateBookingResult> {
  if (payload.type === 'service') {
    return createServiceBooking(payload, options);
  }

  return createRoomBooking(
    payload as Extract<BookingPayload, { type: 'room' | 'reservation'; bookingKind?: string }>,
    options,
  );
}

const EXACT_CREATE_OPERATION = 'booking.create_exact';
type ServiceBookingPayload = Extract<BookingPayload, { type: 'service' }>;

function fingerprintExactServiceBooking(payload: ServiceBookingPayload, end: Date): string {
  const canonical = JSON.stringify({
    organizationId: payload.organizationId,
    customerId: payload.customerId,
    serviceId: payload.itemId,
    startsAt: payload.startTime.toISOString(),
    endsAt: end.toISOString(),
    staffId: payload.staffId ?? null,
    bookedFor: payload.bookedFor ?? null,
    addons: payload.addons,
    ...(payload.financialFingerprint ? { financialFingerprint: payload.financialFingerprint } : {}),
    // Only when present, so every other request keeps its fingerprint.
    ...(payload.attachments ? { operationKey: payload.operationKey, attachments: payload.attachments } : {}),
  }, (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return value;
    }
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
  return createHash('sha256').update(canonical).digest('hex');
}

async function createServiceBooking(
  payload: ServiceBookingPayload,
  options: BookingOptions,
): Promise<CreateBookingResult> {
  const expectedEnd = payload.expectedEndTime;
  if (!expectedEnd) {
    if (payload.financialFingerprint) {
      throw new BookingError('INVALID_TIME_WINDOW');
    }
    return placeServiceBooking(payload);
  }

  if (payload.windowEndTime || !Number.isFinite(payload.startTime.getTime())
    || !Number.isFinite(expectedEnd.getTime()) || expectedEnd <= payload.startTime) {
    throw new BookingError('INVALID_TIME_WINDOW');
  }
  const key = options.idempotencyKey?.trim();
  if (!key || key.length > 255) {
    throw new BookingError('INVALID_IDEMPOTENCY_KEY');
  }
  const requestFingerprint = fingerprintExactServiceBooking(payload, expectedEnd);
  const outcome = await db.transaction(async (tx) => {
    const scopeError = await exactServiceScopeError(tx, payload);
    if (scopeError) {
      throw new BookingError(scopeError);
    }
    const claim = await claimIdempotencyKey(tx, {
      organizationId: payload.organizationId,
      operation: EXACT_CREATE_OPERATION,
      idempotencyKey: key,
      requestFingerprint,
    });
    if (claim.kind === 'conflict') {
      throw new BookingError('IDEMPOTENCY_CONFLICT');
    }
    if (claim.kind === 'in_progress') {
      throw new BookingError('IDEMPOTENCY_IN_PROGRESS');
    }
    if (claim.kind === 'terminal_failure') {
      throw new BookingError(exactCreateFailureCode(claim.record.response?.code));
    }
    if (claim.kind === 'replay') {
      const result = claim.record.response as CreateBookingResult | null;
      if (typeof result?.booking?.id !== 'number' || !result.booking.booking_code) {
        throw new BookingError('INTERNAL_ERROR');
      }
      return { status: 'succeeded' as const, result, replay: true };
    }

    // Keep the key claimed in the outer transaction while the booking work
    // rolls back to a savepoint. A late request can never reclaim this key.
    let workFailure: { error: unknown } | undefined;
    try {
      return await tx.transaction(async (bookingTx) => {
        try {
          const result = await placeServiceBooking(payload, bookingTx);
          await completeIdempotencyKey(bookingTx, claim.record.id, result);
          return { status: 'succeeded' as const, result };
        } catch (error) {
          workFailure = { error };
          throw error;
        }
      });
    } catch (error) {
      // Drizzle rethrows the original work error after rolling back. Errors
      // opening/releasing/rolling back the savepoint cannot prove failure.
      if (!workFailure || error !== workFailure.error) {
        throw error;
      }
      await failIdempotencyKey(tx, claim.record.id, {
        terminal: true,
        code: error instanceof BookingError ? error.code : 'INTERNAL_ERROR',
      });
      return { status: 'failed' as const, failure: workFailure };
    }
  });
  if (outcome.status === 'failed') {
    throw outcome.failure.error;
  }
  if (!('replay' in outcome)) {
    observe('booking', 'committed', payload.organizationId, outcome.result.booking.id);
  }
  return outcome.result;
}

// Catalogue writers take FOR UPDATE on the tenant before changing services.
// KEY SHARE preserves that order without blocking concurrent booking code allocation.
async function lockCatalogueOwner(tx: BookingTx, organizationId: number) {
  await tx.execute(sql`SELECT id FROM organizations WHERE id = ${organizationId} FOR KEY SHARE`);
}

async function exactServiceScopeError(
  reader: BookingTx,
  { organizationId, customerId, itemId, staffId, addons }: ServiceBookingPayload,
): Promise<BookingErrorCode | null> {
  const [customer] = await reader.select({ id: customersSchema.id })
    .from(customersSchema)
    .where(and(eq(customersSchema.organizationId, organizationId), eq(customersSchema.id, customerId)))
    .limit(1)
    .for('share');
  if (!customer) {
    return 'BOOKING_CUSTOMER_NOT_FOUND';
  }

  await lockCatalogueOwner(reader, organizationId);
  const [service] = await reader.select({ id: catalogItemsSchema.id })
    .from(catalogItemsSchema)
    .where(and(
      eq(catalogItemsSchema.organizationId, organizationId),
      eq(catalogItemsSchema.id, itemId),
      eq(catalogItemsSchema.type, 'service'),
    ))
    .limit(1)
    .for('share');
  if (!service) {
    return 'BOOKING_CONFLICT';
  }

  if (staffId) {
    const [staff] = await reader.select({ id: staffSchema.id })
      .from(staffSchema)
      .where(and(eq(staffSchema.organizationId, organizationId), eq(staffSchema.id, staffId)))
      .limit(1)
      .for('share');
    if (!staff) {
      return 'NO_STAFF_AVAILABLE';
    }
  }

  if (addons.length) {
    const allowed = await reader.select({ id: catalogItemsSchema.id })
      .from(catalogItemsSchema)
      .where(and(
        eq(catalogItemsSchema.organizationId, organizationId),
        eq(catalogItemsSchema.type, 'reservation'),
        eq(catalogItemsSchema.canonicalKey, 'extra'),
        inArray(catalogItemsSchema.id, addons.map(addon => addon.id)),
      ))
      .for('share');
    if (allowed.length !== addons.length) {
      return 'ADDON_INVALID';
    }
  }
  return null;
}

function exactCreateFailureCode(code: unknown): BookingErrorCode {
  return typeof code === 'string' && Object.hasOwn(BOOKING_ERRORS, code)
    ? code as BookingErrorCode
    : 'INTERNAL_ERROR';
}

/** Seal an unclaimed exact-create key without dispatching booking work. */
export async function resolveExactServiceCreate(payload: ServiceBookingPayload, key: string) {
  if (!payload.expectedEndTime) {
    return null;
  }
  const requestFingerprint = fingerprintExactServiceBooking(payload, payload.expectedEndTime);
  function logUnknown(errorCode: 'IDEMPOTENCY_CONFLICT' | 'IDEMPOTENCY_IN_PROGRESS' | '55P03') {
    observe('recovery', 'unknown');
    console.warn('booking.exact_create.resolve_unknown', {
      operation: 'booking.create_exact.resolve',
      outcome: 'unknown',
      errorCode,
      idempotencyKeyHash: bookingKeyHash(key),
    });
  }

  try {
    const resolved = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '750ms'`);
      if (await exactServiceScopeError(tx, payload)) {
        return 'out_of_scope' as const;
      }
      const claim = await claimIdempotencyKey(tx, {
        organizationId: payload.organizationId,
        operation: EXACT_CREATE_OPERATION,
        idempotencyKey: key,
        requestFingerprint,
        reclaimFailed: false,
      });
      if (claim.kind === 'claimed') {
        await failIdempotencyKey(tx, claim.record.id, { terminal: true, code: 'INTERNAL_ERROR' });
      }
      return claim.kind;
    });
    if (resolved === 'out_of_scope') {
      return null;
    }
    if (resolved === 'conflict' || resolved === 'in_progress') {
      logUnknown(resolved === 'conflict' ? 'IDEMPOTENCY_CONFLICT' : 'IDEMPOTENCY_IN_PROGRESS');
      return null;
    }
    return await lookupExactServiceCreate(payload, key);
  } catch (error) {
    // PostgreSQL lock_not_available. Drizzle may wrap the database error.
    const pgError = error as { code?: string; cause?: { code?: string } } | null;
    if (pgError?.code === '55P03' || pgError?.cause?.code === '55P03') {
      logUnknown('55P03');
      return null;
    }
    throw error;
  }
}

/** Read the authoritative receipt using the same validation and fingerprint as creation. */
export async function lookupExactServiceCreate(payload: ServiceBookingPayload, key: string) {
  if (!payload.expectedEndTime) {
    return null;
  }
  const receipt = await readIdempotencyReceipt(payload.organizationId, EXACT_CREATE_OPERATION, key);
  if (!receipt || receipt.requestFingerprint !== fingerprintExactServiceBooking(payload, payload.expectedEndTime)) {
    return null;
  }
  if (receipt.status === 'failed' && receipt.response?.terminal === true) {
    return { status: 'failed' as const, code: exactCreateFailureCode(receipt.response.code) };
  }
  if (receipt.status !== 'completed') {
    return null;
  }
  const original = (receipt.response as CreateBookingResult | null)?.booking;
  if (!original || !Number.isSafeInteger(original.id) || original.id <= 0 || !original.booking_code
    || Date.parse(original.starts_at) !== payload.startTime.getTime()
    || Date.parse(original.ends_at) !== payload.expectedEndTime.getTime()) {
    return null;
  }
  const current = await fetchBookingWithRelations(payload.organizationId, original.booking_code, db);
  if (!current || current.id !== original.id || current.customerId !== payload.customerId || current.bookingType !== 'service') {
    return null;
  }
  const status = current.status;
  const meta = current.meta ?? {};
  const reservationFee = readStoredConfirmationReservationFee(meta) ?? 0;
  const paymentRequired = readPaymentRequiredBeforeConfirmation(meta);
  const { booking } = buildCreateServiceBookingResponse({
    id: current.id,
    bookingCode: original.booking_code,
    status,
    totalAmount: Number(current.totalAmount),
    holdExpiresAt: parseServiceHoldExpiresAt(meta),
    startsAt: current.startsAt.toISOString(),
    endsAt: current.endsAt.toISOString(),
    reservationFee,
    paymentRequiredBeforeConfirmation: paymentRequired,
    currency: readApprovedServiceCurrency(meta) ?? extractCatalogCurrency(current.itemConfig ?? {}),
    createdAt: current.createdAt,
  });

  // Recovery can observe states reached after the immediate create response.
  const lifecycleStatus = status === 'no-show' ? 'no_show' : status;
  const confirmedOrLater = ['confirmed', 'cancelled', 'expired', 'no_show', 'checked_in', 'checked_out', 'completed'];
  const recoveryBooking = confirmedOrLater.includes(lifecycleStatus)
    ? {
        ...booking,
        lifecycle_status: lifecycleStatus,
        payment: {
          ...booking.payment,
          status: !paymentRequired
            ? 'not_required' as const
            : Number(current.paidAmount) > 0 && Number(current.paidAmount) >= reservationFee
              ? 'paid' as const
              : 'pending' as const,
          amount_due: 0,
        },
        next_action: { type: 'none' as const, expires_at: null },
      }
    : booking;
  return { status: 'succeeded' as const, booking: recoveryBooking, current_status: status };
}

async function calculateServiceFinancials(
  reader: DBClient | BookingTx,
  payload: ServiceBookingPayload,
  serviceConfig: Record<string, unknown>,
) {
  const addonsRecords = payload.addons.length
    ? await reader
      .select()
      .from(catalogItemsSchema)
      .where(
        and(
          eq(catalogItemsSchema.organizationId, payload.organizationId),
          eq(catalogItemsSchema.type, 'reservation'),
          eq(catalogItemsSchema.canonicalKey, 'extra'),
          inArray(
            catalogItemsSchema.id,
            payload.addons.map(addon => addon.id),
          ),
        ),
      )
    : [];

  if (addonsRecords.length !== payload.addons.length) {
    throw new BookingError('ADDON_INVALID', { service_id: payload.itemId });
  }

  const addonsMeta: OptionMeta[] = addonsRecords.map((record) => {
    const payloadAddon = payload.addons.find(addon => addon.id === record.id)!;
    return {
      id: record.id,
      name: record.name,
      price: extractNumber((record.config ?? {})?.price),
      quantity: payloadAddon.quantity ?? 1,
    };
  });

  const basePrice = extractNumber(serviceConfig.price) ?? 0;
  const addonsTotal = addonsMeta.reduce((sum, addon) => {
    const price = addon.price ?? 0;
    return sum + price * addon.quantity;
  }, 0);
  const reservationFee = extractServiceReservationFee(serviceConfig);
  const paymentRequiredBeforeConfirmation = isServicePaymentRequiredBeforeConfirmation(reservationFee);

  const totalAmount = roundCurrency(basePrice + addonsTotal);

  return { addonsMeta, totalAmount, reservationFee, paymentRequiredBeforeConfirmation };
}

async function exactFinancialTerms(
  tx: BookingTx,
  payload: ServiceBookingPayload,
  config: Record<string, unknown>,
  { totalAmount, reservationFee, paymentRequiredBeforeConfirmation }:
  Pick<Awaited<ReturnType<typeof calculateServiceFinancials>>, 'totalAmount' | 'reservationFee' | 'paymentRequiredBeforeConfirmation'>,
) {
  const [organization] = await tx.select({ country: organizationsSchema.country })
    .from(organizationsSchema)
    .where(eq(organizationsSchema.id, payload.organizationId))
    .for(payload.financialFingerprint ? 'no key update' : 'share');
  const currency = resolveUnpaidServiceCurrency({}, config, organization?.country ?? null);
  if (!organization || !Intl.supportedValuesOf('currency').includes(currency)
    || !Number.isFinite(totalAmount) || totalAmount < 0 || !Number.isFinite(reservationFee)
    || (paymentRequiredBeforeConfirmation && !isServiceCheckoutCurrency(currency))) {
    throw new BookingError(payload.financialFingerprint
      ? 'BOOKING_FINANCIAL_TERMS_CHANGED'
      : 'BOOKING_FINANCIAL_TERMS_UNAVAILABLE');
  }
  const terms = {
    total_amount: totalAmount,
    upfront_amount: reservationFee,
    remaining_balance: roundCurrency(Math.max(0, totalAmount - reservationFee)),
    currency,
    payment_required: paymentRequiredBeforeConfirmation,
  };
  const draft = fingerprintExactServiceBooking({
    ...payload,
    financialFingerprint: undefined,
    // Files are not financial terms: the quote is read without them.
    operationKey: undefined,
    attachments: undefined,
    addons: payload.addons.map(({ id, quantity }) => ({ id, quantity: quantity ?? 1 }))
      .sort((left, right) => left.id - right.id),
  }, payload.expectedEndTime!);
  const fingerprint = createHash('sha256').update(JSON.stringify([draft, terms])).digest('hex');
  return { ...terms, fingerprint };
}

/** Read terms for the same normalized draft and tenant scope as exact create. */
export async function quoteExactServiceBooking(payload: ServiceBookingPayload) {
  if (!payload.expectedEndTime || payload.financialFingerprint) {
    throw new BookingError('VALIDATION_ERROR');
  }
  return db.transaction(async (tx) => {
    const scopeError = await exactServiceScopeError(tx, payload);
    if (scopeError) {
      throw new BookingError(scopeError);
    }
    const [item] = await tx.select().from(catalogItemsSchema)
      .where(eq(catalogItemsSchema.id, payload.itemId));
    if (!item?.isActive || !supportsAppointments(item.config)) {
      throw new BookingError('BOOKING_CONFLICT');
    }
    const config = item.config;
    if (payload.expectedEndTime!.getTime() - payload.startTime.getTime() !== (readServiceDuration(config) ?? 0) * 60000) {
      throw new BookingError('BOOKING_CONFLICT');
    }
    const financials = await calculateServiceFinancials(tx, payload, config);
    return exactFinancialTerms(tx, payload, config, financials);
  });
}

async function placeServiceBooking(
  payload: ServiceBookingPayload,
  transaction?: BookingTx,
): Promise<CreateBookingResult> {
  const reader = transaction ?? db;
  const windowStart = payload.startTime;
  const expectedEnd = payload.expectedEndTime;
  const windowEnd = payload.windowEndTime && payload.windowEndTime > windowStart ? payload.windowEndTime : null;
  const isExactStart = !windowEnd || windowEnd.getTime() === windowStart.getTime();
  const timezone = await getOrganizationTimezone(payload.organizationId, reader);

  const [serviceItem] = await reader
    .select()
    .from(catalogItemsSchema)
    .where(
      and(
        eq(catalogItemsSchema.id, payload.itemId),
        eq(catalogItemsSchema.organizationId, payload.organizationId),
        eq(catalogItemsSchema.type, 'service'),
      ),
    )
    .limit(1);

  if (!serviceItem?.isActive || !supportsAppointments(serviceItem.config)) {
    throw new BookingError(expectedEnd ? 'BOOKING_CONFLICT' : 'SERVICE_NOT_FOUND', { service_id: payload.itemId });
  }

  const serviceConfig = (serviceItem.config ?? {}) as Record<string, unknown>;
  const durationMinutes = readServiceDuration(serviceConfig);
  if (!durationMinutes) {
    throw new BookingError(expectedEnd ? 'BOOKING_CONFLICT' : 'SERVICE_CONFIGURATION_ERROR', { service_id: payload.itemId });
  }

  const durationMs = durationMinutes * 60 * 1000;

  if (windowEnd && windowEnd < windowStart) {
    throw new BookingError('INVALID_TIME_WINDOW', {
      start_time: windowStart.toISOString(),
      end_time: windowEnd.toISOString(),
    });
  }

  // Resolve staff assigned to the service
  const staffMembers = await reader
    .select({
      id: staffSchema.id,
      workStartTime: staffSchema.workStartTime,
      breakEndTime: staffSchema.breakEndTime,
    })
    .from(staffSchema)
    .innerJoin(staffServicesSchema, eq(staffSchema.id, staffServicesSchema.staffId))
    .where(
      and(
        eq(staffSchema.organizationId, payload.organizationId),
        eq(staffSchema.isAvailable, true),
        eq(staffServicesSchema.serviceId, payload.itemId),
      ),
    );

  if (staffMembers.length === 0) {
    throw new BookingError('NO_STAFF_AVAILABLE', { service_id: payload.itemId });
  }

  let staffIds = staffMembers.map(staff => staff.id);

  if (payload.staffId) {
    if (!staffIds.includes(payload.staffId)) {
      throw new BookingError('NO_STAFF_AVAILABLE', { service_id: payload.itemId, staff_id: payload.staffId });
    }
    staffIds = expectedEnd
      ? [payload.staffId]
      : [payload.staffId, ...staffIds.filter(id => id !== payload.staffId)];
  }
  const conflictWindowEnd = expectedEnd ?? windowEnd ?? new Date(windowStart.getTime() + durationMs);

  const { addonsMeta, totalAmount, reservationFee, paymentRequiredBeforeConfirmation }
    = await calculateServiceFinancials(reader, payload, serviceConfig);
  const initialStatus = paymentRequiredBeforeConfirmation ? 'pending' : 'confirmed';

  const availabilitySettings = transaction
    ? (await transaction.select({ config: availabilitySettingsSchema.config })
        .from(availabilitySettingsSchema)
        .where(eq(availabilitySettingsSchema.organizationId, payload.organizationId))
        .limit(1))[0]
    : await getAvailabilitySettings(payload.organizationId);
  const serviceHoldMinutes = resolveServiceBookingHoldMinutes(availabilitySettings?.config);

  const bookedForResolved = resolveBookedForCreate(payload.bookedFor ?? null);
  if (!bookedForResolved.ok) {
    throw new BookingError('VALIDATION_ERROR', { message: bookedForResolved.error }, bookedForResolved.error);
  }

  // Advisory lock + conflict check + code allocation + insert must share one transaction.
  // Overlap-row FOR UPDATE alone cannot serialize empty-slot races.
  const insertBooking = async (trx: BookingTx) => {
    // Exact creates already hold the catalogue row through exactServiceScopeError.
    if (!transaction) {
      await lockCatalogueOwner(trx, payload.organizationId);
      const [current] = await trx.select({ config: catalogItemsSchema.config }).from(catalogItemsSchema)
        .where(and(
          eq(catalogItemsSchema.id, payload.itemId),
          eq(catalogItemsSchema.organizationId, payload.organizationId),
          eq(catalogItemsSchema.type, 'service'),
          eq(catalogItemsSchema.isActive, true),
        )).for('share');
      if (!current || !supportsAppointments(current.config)) {
        throw new BookingError('BOOKING_CONFLICT');
      }
    }
    await acquireServiceStaffSchedulingLocks(trx, payload.organizationId, staffIds);

    const now = clock.now();
    const rules = availabilitySettings?.config?.booking_rules;
    const latestHours = bookingHours(rules?.latestBookingHours);
    const earliest = now.getTime() + (bookingHours(rules?.earliestBookingHours) ?? 0) * 3600000;
    const latest = latestHours !== null && latestHours > 0 ? now.getTime() + latestHours * 3600000 : Infinity;
    const firstWindowStart = Math.max(windowStart.getTime(), earliest);
    const finalWindowStart = windowEnd ? Math.min(latest, windowEnd.getTime() - durationMs) : firstWindowStart;
    if (!isExactStart && firstWindowStart > finalWindowStart) {
      throw new BookingError('BOOKING_CONFLICT', { item_id: payload.itemId });
    }
    const exactCandidates = expectedEnd
      ? await exactServiceCandidates(trx, payload, staffIds, expectedEnd, durationMinutes, timezone, now)
      : null;

    const bookingConflicts = await trx
      .select({
        staffId: bookingsSchema.staffId,
        startTime: bookingsSchema.startsAt,
        endTime: bookingsSchema.endsAt,
      })
      .from(bookingsSchema)
      .where(
        and(
          eq(bookingsSchema.organizationId, payload.organizationId),
          eq(bookingsSchema.bookingType, 'service'),
          isNotNull(bookingsSchema.staffId),
          inArray(bookingsSchema.staffId, staffIds),
          notInArray(bookingsSchema.status, [...NON_BLOCKING_SERVICE_SCHEDULE_STATUSES]),
          lt(bookingsSchema.startsAt, isExactStart ? conflictWindowEnd : new Date(finalWindowStart + durationMs)),
          gt(bookingsSchema.endsAt, isExactStart ? windowStart : new Date(firstWindowStart)),
        ),
      );

    const conflictMap = new Map<number, Array<{ start: Date; end: Date }>>();
    for (const bookingConflict of bookingConflicts) {
      if (!bookingConflict.staffId || !bookingConflict.startTime || !bookingConflict.endTime) {
        continue;
      }
      const list = conflictMap.get(bookingConflict.staffId) ?? [];
      list.push({ start: bookingConflict.startTime, end: bookingConflict.endTime });
      conflictMap.set(bookingConflict.staffId, list);
    }

    const slot = await findEarliestSlotForAnyStaff({
      staffIds: exactCandidates ?? staffIds,
      conflictMap,
      windowStart,
      windowEnd,
      durationMs,
      exactStart: isExactStart,
      timezone,
      earliest,
      latest,
      businessHours: availabilitySettings?.config?.business_hours,
      staffMembers,
      validate: exactCandidates
        ? undefined
        : async (staffId, startsAt, endsAt) => (
          await validateServiceStaffInterval(trx, {
            organizationId: payload.organizationId,
            staffId,
            startsAt,
            endsAt,
            timezone,
            now,
            forExactCreate: true,
          })
        ).ok,
    });

    if (!slot) {
      throw new BookingError('BOOKING_CONFLICT', {
        window_start: windowStart.toISOString(),
        ...(windowEnd ? { window_end: windowEnd.toISOString() } : {}),
        service_id: payload.itemId,
        duration_minutes: durationMinutes,
      });
    }

    // Take the organization lock at the established code-allocation boundary,
    // in the same mode as code allocation to avoid concurrent lock upgrades.
    const quotedTerms = payload.financialFingerprint
      ? await exactFinancialTerms(trx, payload, serviceConfig, {
        totalAmount,
        reservationFee,
        paymentRequiredBeforeConfirmation,
      })
      : null;
    if (quotedTerms && quotedTerms.fingerprint !== payload.financialFingerprint) {
      throw new BookingError('BOOKING_FINANCIAL_TERMS_CHANGED');
    }
    const currency = quotedTerms?.currency ?? extractCatalogCurrency(serviceConfig);
    const code = await generateSequentialBookingCodeInTx(trx, payload.organizationId);
    const createdAt = clock.now();
    const holdExpiresAt = paymentRequiredBeforeConfirmation
      ? computeHoldExpiry(serviceHoldMinutes, createdAt)
      : null;

    const meta: BookingMeta = {
      booking_code: code,
      ...(payload.contactPhone ? { contact_phone: payload.contactPhone } : {}),
      ...(holdExpiresAt ? { hold_expires_at: holdExpiresAt.toISOString(), service_checkout: true } : {}),
      staff_id: slot.staffId,
      addons: addonsMeta,
      payment_required_before_confirmation: paymentRequiredBeforeConfirmation,
      confirmation_reservation_fee: reservationFee,
      ...(quotedTerms ? { approved_service_currency: quotedTerms.currency } : {}),
    };

    const insertValues: typeof bookingsSchema.$inferInsert = {
      organizationId: payload.organizationId,
      customerId: payload.customerId,
      catalogItemId: payload.itemId,
      bookingType: 'service',
      refundBalanceVerified: true,
      status: initialStatus,
      startsAt: slot.start,
      endsAt: slot.end,
      totalAmount: totalAmount.toFixed(2),
      paidAmount: '0.00',
      balanceDue: totalAmount.toFixed(2),
      notes: null,
      meta: meta as Record<string, unknown>,
      bookingSubject: bookedForResolved.value,
      staffId: slot.staffId,
      roomId: null,
      bookingCode: code,
      createdAt,
      updatedAt: createdAt,
    };

    const [created] = await trx
      .insert(bookingsSchema)
      .values(insertValues)
      .returning()
      .catch((error: unknown) => {
        // Drizzle may wrap a PostgreSQL error in a query error.
        const isStaffOverlap = (value: unknown) =>
          typeof value === 'object' && value !== null
          && 'code' in value && value.code === '23P01'
          && 'constraint' in value && value.constraint === 'bookings_staff_time_excl';
        if (isStaffOverlap(error) || isStaffOverlap(error instanceof Error ? error.cause : undefined)) {
          throw new BookingError('BOOKING_CONFLICT', { service_id: payload.itemId });
        }
        throw error;
      });

    if (!created) {
      throw new BookingError('BOOKING_CREATION_FAILED');
    }
    if (payload.attachments) {
      await associateAttachments(trx, payload.organizationId, payload.operationKey!, payload.attachments, created.id);
    }

    return {
      booking: created,
      bookingCode: code,
      chosenStartTime: slot.start,
      chosenEndTime: slot.end,
      holdExpiresAt,
      createdAt,
      currency,
    };
  };

  const { booking, bookingCode, chosenStartTime, chosenEndTime, holdExpiresAt, createdAt, currency } = transaction
    ? await insertBooking(transaction)
    : await db.transaction(insertBooking);
  return buildCreateServiceBookingResponse({
    id: booking.id,
    bookingCode,
    status: booking.status,
    totalAmount,
    holdExpiresAt,
    startsAt: chosenStartTime.toISOString(),
    endsAt: chosenEndTime.toISOString(),
    reservationFee,
    paymentRequiredBeforeConfirmation,
    currency,
    createdAt,
  });
}

async function exactServiceCandidates(
  trx: BookingTx,
  payload: Extract<BookingPayload, { type: 'service' }>,
  lockedStaffIds: number[],
  expectedEnd: Date,
  quotedDuration: number,
  timezone: string,
  now: Date,
): Promise<number[]> {
  const [service] = await trx
    .select({ config: catalogItemsSchema.config })
    .from(catalogItemsSchema)
    .innerJoin(organizationsSchema, eq(organizationsSchema.id, catalogItemsSchema.organizationId))
    .where(and(
      eq(catalogItemsSchema.id, payload.itemId),
      eq(catalogItemsSchema.organizationId, payload.organizationId),
      eq(catalogItemsSchema.type, 'service'),
      eq(catalogItemsSchema.isActive, true),
    ))
    .limit(1);
  const duration = service ? readServiceDuration(service.config ?? {}) : null;
  if (duration !== quotedDuration
    || expectedEnd.getTime() !== payload.startTime.getTime() + quotedDuration * 60000) {
    throw new BookingError('BOOKING_CONFLICT', { service_id: payload.itemId });
  }

  const eligible = await trx
    .select({ id: staffSchema.id })
    .from(staffSchema)
    .innerJoin(staffServicesSchema, eq(staffServicesSchema.staffId, staffSchema.id))
    .where(and(
      eq(staffSchema.organizationId, payload.organizationId),
      eq(staffSchema.isAvailable, true),
      eq(staffServicesSchema.serviceId, payload.itemId),
      inArray(staffSchema.id, lockedStaffIds),
    ));
  const eligibleIds = new Set(eligible.map(staff => staff.id));
  const candidates: number[] = [];
  for (const staffId of lockedStaffIds) {
    if (!eligibleIds.has(staffId)) {
      continue;
    }
    const validation = await validateServiceStaffInterval(trx, {
      organizationId: payload.organizationId,
      staffId,
      startsAt: payload.startTime,
      endsAt: expectedEnd,
      timezone,
      forExactCreate: true,
      now,
    });
    if (validation.ok) {
      candidates.push(staffId);
    }
  }
  return candidates;
}

async function findEarliestSlotForAnyStaff({
  staffIds,
  conflictMap,
  windowStart,
  windowEnd,
  durationMs,
  exactStart,
  timezone,
  earliest,
  latest,
  businessHours,
  staffMembers,
  validate,
}: {
  staffIds: number[];
  conflictMap: Map<number, Array<{ start: Date; end: Date }>>;
  windowStart: Date;
  windowEnd: Date | null;
  durationMs: number;
  exactStart: boolean;
  timezone: string;
  earliest: number;
  latest: number;
  businessHours?: Array<{ dayOfWeek: number; isOpen: boolean; startTime: string; endTime: string }>;
  staffMembers: Array<{ id: number; workStartTime: string | null; breakEndTime: string | null }>;
  validate?: (staffId: number, start: Date, end: Date) => Promise<boolean>;
}): Promise<{ staffId: number; start: Date; end: Date } | null> {
  const first = exactStart ? windowStart.getTime() : Math.max(windowStart.getTime(), earliest);
  const last = exactStart ? first : Math.min(latest, windowEnd!.getTime() - durationMs);
  if (first > last) {
    return null;
  }
  for (const staffId of staffIds) {
    const conflicts = conflictMap.get(staffId) ?? [];
    const firstDate = scheduleDate(new Date(first), timezone);
    const lastDate = scheduleDate(new Date(last), timezone);
    for (let date = firstDate; date <= lastDate; date = nextScheduleDate(date)) {
      const candidates = new Set<number>();
      if (date === firstDate) {
        candidates.add(first);
      }
      if (!exactStart) {
        for (const conflict of conflicts) {
          const end = conflict.end.getTime();
          if (end >= first && end <= last && scheduleDate(conflict.end, timezone) === date) {
            candidates.add(end);
          }
        }
        const staff = staffMembers.find(member => member.id === staffId);
        const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
        const hours = businessHours?.find(entry => entry.dayOfWeek === weekday && entry.isOpen);
        for (const time of [hours?.startTime, staff?.workStartTime, staff?.breakEndTime]) {
          if (!time) {
            continue;
          }
          const minute = scheduleMinutes(time);
          const close = scheduleMinutes(hours?.endTime);
          if (minute === null || close === null) {
            continue;
          }
          // If a schedule boundary is in the gap, begin at the next valid clock.
          for (let next = minute; next < close; next += 1) {
            const clock = new Date(Math.round(next * 60000)).toISOString().slice(11, 19);
            const instants = scheduleInstants(date, clock, timezone);
            for (const instant of instants) {
              candidates.add(instant.getTime());
            }
            if (instants.length) {
              break;
            }
          }
        }
      }
      for (const instant of [...candidates].sort((a, b) => a - b)) {
        if (instant < first || instant > last) {
          continue;
        }
        const start = new Date(instant);
        const end = new Date(instant + durationMs);
        if (conflicts.some(conflict => start < conflict.end && conflict.start < end)) {
          continue;
        }
        if (!validate || await validate(staffId, start, end)) {
          return { staffId, start, end };
        }
      }
    }
  }
  return null;
}

async function createRoomBooking(
  payload: Extract<BookingPayload, { type: 'room' | 'reservation'; bookingKind?: string }>,
  options: BookingOptions,
): Promise<CreateBookingResult> {
  const checkIn = payload.checkIn;
  const checkOut = payload.checkOut;

  if (checkIn >= checkOut) {
    throw new BookingError('INVALID_DATE_RANGE', {
      check_in: checkIn.toISOString(),
      check_out: checkOut.toISOString(),
    });
  }

  const { findAvailableReservations } = await import('@/services/reservationAvailability');
  const availability = await findAvailableReservations({
    organizationId: payload.organizationId,
    checkIn,
    checkOut,
    guests: payload.guests,
  });

  if (availability.violation) {
    throw new BookingError('INVALID_DATE_RANGE', { violation: availability.violation }, availability.violation);
  }

  if (!availability.rooms.some(room => room.id === payload.itemId)) {
    throw new BookingError('BOOKING_CONFLICT', { item_id: payload.itemId });
  }

  const [roomItem] = await db
    .select()
    .from(catalogItemsSchema)
    .where(
      and(
        eq(catalogItemsSchema.id, payload.itemId),
        eq(catalogItemsSchema.organizationId, payload.organizationId),
        eq(catalogItemsSchema.type, 'reservation'),
        eq(catalogItemsSchema.canonicalKey, 'room'),
      ),
    )
    .limit(1);

  if (!roomItem) {
    throw new BookingError('ROOM_CONFIGURATION_ERROR', { item_id: payload.itemId });
  }

  const roomConfig = (roomItem.config ?? {}) as Record<string, unknown>;
  const inventoryCount = extractNumber(roomConfig.inventoryCount ?? roomConfig.inventory_count) ?? 0;
  const capacity = extractNumber(roomConfig.capacity ?? roomConfig.maxGuests ?? roomConfig.max_guests) ?? null;
  const minStay = extractNumber(roomConfig.minStayNights ?? roomConfig.min_stay_nights) ?? null;
  const maxStay = extractNumber(roomConfig.maxStayNights ?? roomConfig.max_stay_nights) ?? null;

  if (!inventoryCount || inventoryCount <= 0) {
    throw new BookingError('ROOM_CONFIGURATION_ERROR', { item_id: payload.itemId, reason: 'inventory_missing' });
  }

  const timezone = await getOrganizationTimezone(payload.organizationId);
  const arrival = Date.parse(`${scheduleDate(checkIn, timezone)}T00:00:00Z`);
  const departure = Date.parse(`${scheduleDate(checkOut, timezone)}T00:00:00Z`);
  const nights = Math.max(1, (departure - arrival) / 86400000);

  const enforceStayRules = payload.bookingKind === 'reservation';

  if (enforceStayRules && minStay && nights < minStay) {
    throw new BookingError('MIN_STAY_VIOLATION', { nights, min_stay: minStay });
  }
  if (enforceStayRules && maxStay && nights > maxStay) {
    throw new BookingError('MAX_STAY_VIOLATION', { nights, max_stay: maxStay });
  }
  if (capacity && payload.guests && payload.guests > capacity) {
    throw new BookingError('ROOM_CONFIGURATION_ERROR', { capacity, guests: payload.guests });
  }

  const extrasRecords = payload.extras.length
    ? await db
      .select()
      .from(catalogItemsSchema)
      .where(
        and(
          eq(catalogItemsSchema.organizationId, payload.organizationId),
          eq(catalogItemsSchema.type, 'reservation'),
          eq(catalogItemsSchema.canonicalKey, 'extra'),
          inArray(
            catalogItemsSchema.id,
            payload.extras.map(extra => extra.id),
          ),
        ),
      )
    : [];

  if (extrasRecords.length !== payload.extras.length) {
    throw new BookingError('ADDON_INVALID', { item_id: payload.itemId });
  }

  const extrasMeta: OptionMeta[] = extrasRecords.map((record) => {
    const payloadExtra = payload.extras.find(extra => extra.id === record.id)!;
    return {
      id: record.id,
      name: record.name,
      price: extractNumber((record.config ?? {})?.price),
      quantity: payloadExtra.quantity ?? 1,
    };
  });

  const basePricePerNight
    = extractNumber((roomItem.config ?? {})?.pricePerNight ?? (roomItem.config ?? {})?.price_per_night) ?? 0;
  const baseTotal = basePricePerNight * nights;
  const extrasTotal = extrasMeta.reduce((sum, extra) => {
    const price = extra.price ?? 0;
    return sum + price * extra.quantity;
  }, 0);
  const totalAmount = roundCurrency(baseTotal + extrasTotal);
  const holdExpiresAt = computeHoldExpiry(options.holdMinutes ?? 15);

  // Generate sequential booking code (same as manual booking)
  const bookingCode = await generateSequentialBookingCode(payload.organizationId);

  const meta: BookingMeta = {
    booking_code: bookingCode,
    hold_expires_at: holdExpiresAt.toISOString(),
    room_id: payload.itemId,
    extras: extrasMeta,
    guests: payload.guests,
  };

  const insertValues: typeof bookingsSchema.$inferInsert = {
    organizationId: payload.organizationId,
    customerId: payload.customerId,
    catalogItemId: payload.itemId,
    bookingType: 'room',
    status: 'pending',
    startsAt: payload.checkIn,
    endsAt: payload.checkOut,
    totalAmount: totalAmount.toFixed(2),
    paidAmount: '0.00',
    balanceDue: totalAmount.toFixed(2),
    notes: null,
    meta: meta as Record<string, unknown>,
    staffId: null,
    roomId: payload.itemId,
    bookingCode, // Set top-level booking_code column
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const [booking] = await db.transaction(async (trx) => {
    // Lock overlapping bookings for this room type to prevent overselling
    await trx.execute(
      sql`SELECT id FROM bookings WHERE organization_id = ${payload.organizationId} AND booking_type IN ('room', 'reservation') AND catalog_item_id = ${payload.itemId} AND starts_at < ${checkOut} AND ends_at > ${checkIn} FOR UPDATE`,
    );

    const overlappingCountResult = await trx
      .select({ count: sql<number>`COUNT(*)` })
      .from(bookingsSchema)
      .where(
        and(
          eq(bookingsSchema.organizationId, payload.organizationId),
          inArray(bookingsSchema.bookingType, ['room', 'reservation']),
          inArray(bookingsSchema.status, ['pending', 'confirmed', 'upcoming', 'checked_in']),
          eq(bookingsSchema.catalogItemId, payload.itemId),
          lt(bookingsSchema.startsAt, checkOut),
          gt(bookingsSchema.endsAt, checkIn),
        ),
      );

    const overlappingCount = Number(overlappingCountResult[0]?.count ?? 0);
    if (overlappingCount >= inventoryCount) {
      throw new BookingError('NO_INVENTORY', {
        check_in: checkIn.toISOString(),
        check_out: checkOut.toISOString(),
        room_type_id: payload.itemId,
      });
    }

    const inserted = await trx
      .insert(bookingsSchema)
      .values(insertValues)
      .returning();

    return inserted;
  });

  if (!booking) {
    throw new Error('Failed to create booking.');
  }

  return {
    booking: {
      id: booking.id,
      booking_code: bookingCode,
      status: booking.status,
      total_amount: totalAmount,
      hold_expires_at: holdExpiresAt.toISOString(),
      starts_at: checkIn.toISOString(),
      ends_at: checkOut.toISOString(),
      reservation_fee: null,
      type: 'room',
    },
  };
}

export async function getBookingByCode(organizationId: number, bookingCode: string) {
  const row = await fetchBookingWithRelations(organizationId, bookingCode, db);
  if (!row) {
    return null;
  }

  const payments = await fetchPayments(row.id, db);
  const cancellation = await fetchLatestCancellation(row.id, db);

  return serializeBooking(row, payments, cancellation);
}

export async function getCancellationQuote(organizationId: number, bookingCode: string) {
  const row = await fetchBookingWithRelations(organizationId, bookingCode, db);
  if (!row) {
    throw new Error('Booking not found.');
  }

  const payments = await fetchPayments(row.id, db);
  const meta = normalizeMeta(row.meta);
  const now = new Date();

  // Prioritize top-level bookingCode, fallback to meta for legacy data
  const resolvedBookingCode = row.bookingCode || meta.booking_code || '';

  if (row.status === 'cancelled') {
    return {
      booking_type: row.bookingType,
      booking_code: resolvedBookingCode,
      status: row.status,
      cancellable: false,
      reason: 'already_cancelled' as const,
      message: 'This booking has already been cancelled.',
    };
  }

  if (['completed', 'checked_out'].includes(row.status.toLowerCase())) {
    return {
      booking_type: row.bookingType,
      booking_code: resolvedBookingCode,
      status: row.status,
      cancellable: false,
      reason: 'completed' as const,
      message: 'This booking has already been completed.',
    };
  }

  if (now >= row.startsAt) {
    return {
      booking_type: row.bookingType,
      booking_code: resolvedBookingCode,
      status: row.status,
      cancellable: false,
      reason: 'past_start' as const,
      message: `This booking can no longer be cancelled because the ${row.bookingType === 'room' ? 'check-in' : 'start'} time has passed.`,
    };
  }

  const paidAmountMinor = sumPayments(payments);
  const currency = determineCurrency(row.itemConfig, payments) ?? 'GBP';

  return {
    booking_type: row.bookingType,
    booking_code: resolvedBookingCode,
    status: row.status,
    cancellable: true,
    policy: {
      type: 'free' as const,
      limit_hours: 0,
      refund_percent: 100,
    },
    financials: {
      paid_amount: paidAmountMinor,
      currency,
      refund_amount: paidAmountMinor,
      penalty_amount: 0,
    },
    explanation: 'Full refund available for cancellations before the booking begins.',
    requires_confirmation: paidAmountMinor > 0,
  };
}

/**
 * Generate a sequential booking code for an organization.
 * This function is transactional and ensures thread-safe sequential numbering.
 * Format: {ORG_PREFIX}-{SEQUENCE_PADDED} (e.g., ORG1-000050)
 *
 * @param organizationId - The organization ID
 * @returns The generated booking code
 */
export async function generateSequentialBookingCode(organizationId: number): Promise<string> {
  return await db.transaction(async (tx) => {
    return generateSequentialBookingCodeInTx(tx, organizationId);
  });
}

type BookingTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function generateSequentialBookingCodeInTx(
  tx: BookingTx,
  organizationId: number,
): Promise<string> {
  // Code allocation changes no key columns. Keep this lock compatible with
  // organization foreign-key checks held by exact-create claims.
  const orgResult = await tx.execute(
    sql`SELECT booking_code_prefix, next_booking_number
        FROM organizations
        WHERE id = ${organizationId}
        FOR NO KEY UPDATE`,
  );

  const rows = orgResult.rows || (Array.isArray(orgResult) ? orgResult : []);
  const org = rows[0] as { booking_code_prefix: string | null; next_booking_number: number } | undefined;

  if (!org) {
    throw new Error(`Organization ${organizationId} not found`);
  }

  const prefix = org.booking_code_prefix || `ORG${organizationId}`;
  const sequence = org.next_booking_number || 1;
  const paddedSequence = String(sequence).padStart(6, '0');
  const bookingCode = `${prefix}-${paddedSequence}`;

  await tx
    .update(organizationsSchema)
    .set({
      nextBookingNumber: sequence + 1,
      updatedAt: new Date(),
    })
    .where(eq(organizationsSchema.id, organizationId));

  return bookingCode;
}

/**
 * Generate a random booking code (fallback for legacy data or when organizationId is not available).
 * Format: {PREFIX}-{RANDOM_UUID} (e.g., R-9C5EE290)
 *
 * @param prefix - The prefix for the booking code (e.g., 'R' for room, 'S' for service)
 * @returns The generated booking code
 */
function generateBookingCode(prefix: string) {
  const uuid = randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase();
  return `${prefix}-${uuid}`;
}

function extractNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value))) {
    return Number(value);
  }

  return null;
}

function roundCurrency(value: number) {
  return Number(value.toFixed(2));
}

function normalizeMeta(raw: Record<string, unknown> | null | undefined): BookingMeta {
  const base = raw && typeof raw === 'object' ? raw : {};
  const bookingCode = typeof base.booking_code === 'string' && base.booking_code.length > 0
    ? base.booking_code
    : generateBookingCode('B');

  return {
    booking_code: bookingCode,
    hold_expires_at: typeof base.hold_expires_at === 'string' ? base.hold_expires_at : new Date().toISOString(),
    staff_id: typeof base.staff_id === 'number' ? base.staff_id : null,
    room_id: typeof base.room_id === 'number' ? base.room_id : null,
    addons: Array.isArray(base.addons) ? (base.addons as OptionMeta[]) : [],
    extras: Array.isArray(base.extras) ? (base.extras as OptionMeta[]) : [],
    guests: typeof base.guests === 'number' ? base.guests : undefined,
    notes: typeof base.notes === 'string' ? base.notes : null,
  };
}

export async function fetchBookingWithRelations(
  organizationId: number,
  bookingCode: string,
  client: DBClient,
): Promise<BookingRow | null> {
  const rows = await client
    .select({
      id: bookingsSchema.id,
      organizationId: bookingsSchema.organizationId,
      customerId: bookingsSchema.customerId,
      catalogItemId: bookingsSchema.catalogItemId,
      bookingType: bookingsSchema.bookingType,
      status: bookingsSchema.status,
      startsAt: bookingsSchema.startsAt,
      endsAt: bookingsSchema.endsAt,
      totalAmount: bookingsSchema.totalAmount,
      paidAmount: bookingsSchema.paidAmount,
      balanceDue: bookingsSchema.balanceDue,
      notes: bookingsSchema.notes,
      meta: bookingsSchema.meta,
      bookedFor: bookingsSchema.bookingSubject,
      bookingCode: bookingsSchema.bookingCode, // Include top-level booking_code column
      createdAt: bookingsSchema.createdAt,
      updatedAt: bookingsSchema.updatedAt,
      customerName: customersSchema.name,
      customerEmail: customersSchema.email,
      customerPhone: customersSchema.phone,
      itemName: catalogItemsSchema.name,
      itemConfig: catalogItemsSchema.config,
      organizationCountry: organizationsSchema.country,
      staffId: bookingsSchema.staffId,
      staffName: staffSchema.name,
    })
    .from(bookingsSchema)
    .innerJoin(organizationsSchema, eq(bookingsSchema.organizationId, organizationsSchema.id))
    .innerJoin(customersSchema, eq(bookingsSchema.customerId, customersSchema.id))
    .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
    .leftJoin(staffSchema, eq(bookingsSchema.staffId, staffSchema.id))
    .where(
      and(
        eq(bookingsSchema.organizationId, organizationId),
        // Search in both top-level booking_code and meta.booking_code (for legacy data)
        // Use OR condition to support both new and legacy booking codes
        sql`(bookings.booking_code = ${bookingCode} OR bookings.meta ->> 'booking_code' = ${bookingCode})`,
      ),
    )
    .limit(1);

  if (rows.length === 0) {
    return null;
  }

  const [result] = rows;
  if (!result) {
    return null;
  }

  const bookingRow: BookingRow = {
    id: result.id,
    organizationId: result.organizationId,
    customerId: result.customerId,
    catalogItemId: result.catalogItemId,
    bookingType: result.bookingType as BookingType,
    status: result.status,
    startsAt: result.startsAt,
    endsAt: result.endsAt,
    totalAmount: result.totalAmount,
    paidAmount: result.paidAmount,
    balanceDue: result.balanceDue,
    notes: result.notes ?? null,
    meta: (result.meta ?? {}) as Record<string, unknown>,
    bookedFor: parseStoredBookedFor(result.bookedFor),
    bookingCode: result.bookingCode ?? null, // Map top-level booking_code column
    createdAt: result.createdAt,
    updatedAt: result.updatedAt,
    customerName: result.customerName,
    customerEmail: result.customerEmail ?? null,
    customerPhone: result.customerPhone ?? null,
    itemName: result.itemName,
    organizationCountry: result.organizationCountry,
    itemConfig: (result.itemConfig ?? {}) as Record<string, unknown>,
    staffId: result.staffId ?? null,
    staffName: result.staffName ?? null,
  };

  return bookingRow;
}

async function fetchPayments(bookingId: number, client: DBClient): Promise<PaymentSummary[]> {
  const rows = await client
    .select({
      id: paymentsSchema.id,
      amount: paymentsSchema.amount,
      currency: paymentsSchema.currency,
      paymentMethod: paymentsSchema.paymentMethod,
      paymentDate: paymentsSchema.paymentDate,
    })
    .from(paymentsSchema)
    .where(eq(paymentsSchema.bookingId, bookingId))
    .orderBy(desc(paymentsSchema.paymentDate));

  return rows.map(row => ({
    id: row.id,
    amount: Number(row.amount ?? '0'),
    currency: row.currency ?? 'GBP',
    method: row.paymentMethod ?? null,
    paid_at: row.paymentDate?.toISOString() ?? new Date().toISOString(),
  }));
}

async function fetchLatestCancellation(bookingId: number, client: DBClient): Promise<CancellationSummary | null> {
  const rows = await client
    .select({
      cancellationType: cancellationsSchema.cancellationType,
      reason: cancellationsSchema.reason,
      cancelledAt: cancellationsSchema.cancelledAt,
      notes: cancellationsSchema.notes,
    })
    .from(cancellationsSchema)
    .where(eq(cancellationsSchema.bookingId, bookingId))
    .orderBy(desc(cancellationsSchema.cancelledAt))
    .limit(1);

  if (rows.length === 0) {
    return null;
  }

  const [row] = rows;
  if (!row) {
    return null;
  }
  return {
    cancellation_type: row.cancellationType,
    reason: row.reason ?? null,
    cancelled_at: row.cancelledAt?.toISOString() ?? new Date().toISOString(),
    notes: row.notes ?? null,
  };
}

function serializeBooking(
  row: BookingRow,
  payments: PaymentSummary[],
  cancellation: CancellationSummary | null,
): SerializedBooking {
  const meta = normalizeMeta(row.meta);
  const total = Number(row.totalAmount ?? '0');
  const paid = Number(row.paidAmount ?? '0');
  const balance = Number(row.balanceDue ?? '0');
  const currency = determineCurrency(row.itemConfig, payments) ?? 'GBP';

  const serviceRecipient = row.bookingType === 'service'
    ? resolveServiceRecipient({
      bookingType: row.bookingType,
      bookedFor: row.bookedFor,
      meta: row.meta,
      contactName: row.customerName,
    })
    : null;

  return {
    id: row.id,
    booking_code: row.bookingCode || meta.booking_code || generateBookingCode('B'), // Prioritize top-level column, fallback to meta, then generate
    booking_type: row.bookingType,
    status: row.status,
    start: row.startsAt.toISOString(),
    end: row.endsAt.toISOString(),
    check_in: row.bookingType === 'room' ? row.startsAt.toISOString() : undefined,
    check_out: row.bookingType === 'room' ? row.endsAt.toISOString() : undefined,
    total,
    paid,
    balance_due: balance,
    currency,
    customer: row.customerName,
    customer_details: {
      id: row.customerId,
      email: row.customerEmail,
      phone: row.customerPhone,
    },
    booked_for: row.bookingType === 'service'
      ? projectPublicBookedFor(row.bookedFor)
      : null,
    ...(serviceRecipient
      ? { service_recipient_name: serviceRecipient.name }
      : {}),
    item_id: row.catalogItemId,
    item_name: row.itemName,
    staff_name: row.staffName,
    hold_expires_at: meta.hold_expires_at ?? null,
    meta,
    payments,
    cancellation,
  };
}

function sumPayments(payments: PaymentSummary[]): number {
  return payments.reduce((sum, payment) => sum + Math.round(payment.amount * 100), 0);
}

function determineCurrency(
  config: Record<string, unknown> | null,
  payments: PaymentSummary[],
): string | null {
  const firstPayment = payments[0];
  if (firstPayment && firstPayment.currency) {
    return firstPayment.currency;
  }

  if (config && typeof config === 'object') {
    const candidateKeys = ['currency', 'currencyCode', 'currency_code', 'priceCurrency'];
    for (const key of candidateKeys) {
      const value = (config as Record<string, unknown>)[key];
      if (typeof value === 'string' && value.trim().length > 0) {
        return value.trim().toUpperCase();
      }
    }
  }

  return null;
}

export async function cancelBookingByCode(
  organizationId: number,
  bookingCode: string,
  payload: CancelBookingInput,
) {
  return db.transaction(async (tx) => {
    const row = await fetchBookingWithRelations(
      organizationId,
      bookingCode,
      tx as unknown as DBClient,
    );
    if (!row) {
      throw new Error('Booking not found.');
    }

    if (row.status === 'cancelled') {
      throw new Error('Booking is already cancelled.');
    }

    const meta = normalizeMeta(row.meta);
    const now = new Date();

    await tx
      .update(bookingsSchema)
      .set({
        status: 'cancelled',
        updatedAt: now,
      })
      .where(eq(bookingsSchema.id, row.id));

    // Check if cancellation record already exists (prevent duplicates)
    const existingCancellations = await tx
      .select({ id: cancellationsSchema.id })
      .from(cancellationsSchema)
      .where(
        and(
          eq(cancellationsSchema.organizationId, organizationId),
          eq(cancellationsSchema.bookingType, row.bookingType),
          eq(cancellationsSchema.bookingId, row.id),
        ),
      )
      .limit(1);

    let cancellationRecord: typeof cancellationsSchema.$inferSelect;

    if (existingCancellations.length > 0 && existingCancellations[0]) {
      // Update existing cancellation record instead of creating duplicate
      const [updatedCancellation] = await tx
        .update(cancellationsSchema)
        .set({
          cancellationType: payload.cancellationType,
          reason: payload.reason ?? null,
          notes: payload.notes ?? null,
          cancelledAt: now,
          updatedAt: now,
        })
        .where(eq(cancellationsSchema.id, existingCancellations[0].id))
        .returning();

      if (!updatedCancellation) {
        throw new Error('Failed to update existing cancellation record.');
      }
      cancellationRecord = updatedCancellation;
    } else {
      // Create new cancellation record
      const [newCancellation] = await tx
        .insert(cancellationsSchema)
        .values({
          organizationId,
          bookingType: row.bookingType,
          bookingId: row.id,
          cancellationType: payload.cancellationType,
          reason: payload.reason ?? null,
          notes: payload.notes ?? null,
          cancelledAt: now,
        })
        .returning();

      if (!newCancellation) {
        throw new Error('Failed to record cancellation.');
      }
      cancellationRecord = newCancellation;
    }

    // Prioritize top-level bookingCode, fallback to meta for legacy data
    const resolvedBookingCode = row.bookingCode || meta.booking_code || '';

    return {
      booking_type: row.bookingType,
      booking_code: resolvedBookingCode,
      cancellation_type: cancellationRecord.cancellationType,
      reason: cancellationRecord.reason ?? null,
      cancelled_at: cancellationRecord.cancelledAt?.toISOString() ?? now.toISOString(),
    };
  });
}
