/**
 * Core-facing read-only reschedule availability browse for one owned service appointment.
 * Advisory only — POST /reschedule remains the mutation authority.
 */

import { and, eq, gte, lt, lte } from 'drizzle-orm';
import { fromZonedTime, toZonedTime } from 'date-fns-tz';

import { db } from '@/libs/DB';
import {
  availabilitySettingsSchema,
  holidaysSchema,
  staffLeaveSchema,
  staffSchema,
} from '@/models/Schema';
import type { AvailabilityConfig } from '@/types/AvailabilitySettings';
import type { CanonicalRescheduleAvailability } from '@/types/appointment';
import { RESCHEDULABLE_STATUSES } from '@/types/appointment';
import { getOrganizationTimezone } from '@/utils/whatsapp-formatting';

import {
  findOwnedBookingByCode,
  fingerprintRescheduleAvailabilityResponse,
  fingerprintRescheduleAvailabilitySlot,
  toCanonicalAppointment,
  toProviderRevision,
} from './appointments';
import { validateServiceStaffInterval } from './serviceIntervalValidation';

const RESCHEDULABLE = new Set<string>(RESCHEDULABLE_STATUSES);
const QUOTE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_SLOT_STEP_MINUTES = 15;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export type RescheduleAvailabilityInput = {
  organizationId: number;
  customerId: number;
  bookingCode: string;
  /** Organization-local calendar date (YYYY-MM-DD). */
  date: string;
  expectedRevision: string;
};

export type RescheduleAvailabilityOutcome =
  | { ok: true; data: CanonicalRescheduleAvailability }
  | { ok: false; status: number; code: string; message: string };

function durationMinutes(startsAt: Date, endsAt: Date): number {
  return Math.round((endsAt.getTime() - startsAt.getTime()) / (60 * 1000));
}

function localDayOfWeek(date: string, timezone: string): number {
  const anchor = fromZonedTime(`${date}T12:00:00`, timezone);
  return toZonedTime(anchor, timezone).getDay();
}

function localDayBounds(date: string, timezone: string): { dayStart: Date; dayEnd: Date } {
  const dayStart = fromZonedTime(`${date}T00:00:00`, timezone);
  const dayEnd = fromZonedTime(`${date}T23:59:59.999`, timezone);
  return { dayStart, dayEnd };
}

function combineLocalDateTime(date: string, time: string, timezone: string): Date {
  const normalized = time.length === 5 ? `${time}:00` : time;
  return fromZonedTime(`${date}T${normalized}`, timezone);
}

function addMinutes(date: Date, minutes: number): Date {
  return new Date(date.getTime() + minutes * 60 * 1000);
}

function formatStaffTime(value: unknown): string | null {
  if (value instanceof Date) {
    const h = value.getUTCHours();
    const m = value.getUTCMinutes();
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }
  if (typeof value === 'string' && value.length >= 4) {
    return value.slice(0, 5);
  }
  return null;
}

function buildCandidateWindow(
  date: string,
  timezone: string,
  config: AvailabilityConfig,
  staff: {
    workStartTime: unknown;
    workEndTime: unknown;
  },
): { windowStart: Date; windowEnd: Date } | null {
  const dayOfWeek = localDayOfWeek(date, timezone);
  const businessHour = config.business_hours?.find(h => h.dayOfWeek === dayOfWeek);
  if (!businessHour || businessHour.isOpen === false) {
    return null;
  }

  const businessStart = combineLocalDateTime(date, businessHour.startTime, timezone);
  const businessEnd = combineLocalDateTime(date, businessHour.endTime, timezone);
  if (!(businessStart < businessEnd)) {
    return null;
  }

  const staffStartTime = formatStaffTime(staff.workStartTime);
  const staffEndTime = formatStaffTime(staff.workEndTime);
  const staffStart = staffStartTime
    ? combineLocalDateTime(date, staffStartTime, timezone)
    : businessStart;
  const staffEnd = staffEndTime
    ? combineLocalDateTime(date, staffEndTime, timezone)
    : businessEnd;

  const windowStart = staffStart > businessStart ? staffStart : businessStart;
  const windowEnd = staffEnd < businessEnd ? staffEnd : businessEnd;
  if (!(windowStart < windowEnd)) {
    return null;
  }

  return { windowStart, windowEnd };
}

async function assertDaySearchable(params: {
  organizationId: number;
  staffId: number;
  date: string;
  timezone: string;
  config: AvailabilityConfig;
}): Promise<{ ok: true } | { ok: false; code: 'availability_unavailable'; message: string }> {
  const { organizationId, staffId, date, timezone, config } = params;
  const dayOfWeek = localDayOfWeek(date, timezone);
  const businessHour = config.business_hours?.find(h => h.dayOfWeek === dayOfWeek);
  if (!businessHour || businessHour.isOpen === false) {
    return {
      ok: false,
      code: 'availability_unavailable',
      message: 'Business is closed on the selected date.',
    };
  }

  const { dayStart } = localDayBounds(date, timezone);
  const dayEndExclusive = addMinutes(dayStart, 24 * 60);

  const holidays = await db
    .select({ date: holidaysSchema.date })
    .from(holidaysSchema)
    .where(
      and(
        eq(holidaysSchema.organizationId, organizationId),
        gte(holidaysSchema.date, dayStart),
        lt(holidaysSchema.date, dayEndExclusive),
      ),
    )
    .limit(1);
  if (holidays.length > 0) {
    return {
      ok: false,
      code: 'availability_unavailable',
      message: 'Selected date is marked as a holiday.',
    };
  }

  const leave = await db
    .select({ staffId: staffLeaveSchema.staffId })
    .from(staffLeaveSchema)
    .where(
      and(
        eq(staffLeaveSchema.staffId, staffId),
        lte(staffLeaveSchema.startDate, dayStart),
        gte(staffLeaveSchema.endDate, dayStart),
      ),
    )
    .limit(1);
  if (leave.length > 0) {
    return {
      ok: false,
      code: 'availability_unavailable',
      message: 'Assigned staff is on leave for the selected date.',
    };
  }

  const blackoutDates = config.hotel_settings?.blackoutDates ?? [];
  if (
    blackoutDates.some((range) => {
      if (!range?.dateFrom) {
        return false;
      }
      const rangeStart = new Date(`${range.dateFrom}T00:00:00.000Z`);
      const rangeEnd = range.dateTo
        ? new Date(`${range.dateTo}T00:00:00.000Z`)
        : rangeStart;
      return dayStart >= rangeStart && dayStart <= rangeEnd;
    })
  ) {
    return {
      ok: false,
      code: 'availability_unavailable',
      message: 'Selected date falls within blackout dates.',
    };
  }

  return { ok: true };
}

export async function getRescheduleAvailability(
  input: RescheduleAvailabilityInput,
): Promise<RescheduleAvailabilityOutcome> {
  if (!ISO_DATE_RE.test(input.date)) {
    return {
      ok: false,
      status: 422,
      code: 'invalid_date',
      message: 'date must be an ISO date string (YYYY-MM-DD).',
    };
  }

  const row = await findOwnedBookingByCode({
    organizationId: input.organizationId,
    customerId: input.customerId,
    bookingCode: input.bookingCode,
  });

  if (!row) {
    return {
      ok: false,
      status: 404,
      code: 'not_found',
      message: 'Booking not found.',
    };
  }

  if (row.bookingType !== 'service') {
    return {
      ok: false,
      status: 422,
      code: 'malformed_appointment',
      message: 'Only service appointments support reschedule availability.',
    };
  }

  if (!row.staffId) {
    return {
      ok: false,
      status: 422,
      code: 'malformed_appointment',
      message: 'Appointment has no assigned staff.',
    };
  }

  const durationMins = durationMinutes(row.startsAt, row.endsAt);
  if (durationMins <= 0) {
    return {
      ok: false,
      status: 422,
      code: 'malformed_appointment',
      message: 'Appointment duration must be positive.',
    };
  }

  const currentRevision = toProviderRevision(row.updatedAt);
  if (input.expectedRevision !== currentRevision) {
    return {
      ok: false,
      status: 409,
      code: 'stale_revision',
      message: 'Booking was modified since the last read; refresh and retry.',
    };
  }

  const statusLower = row.status.toLowerCase();
  if (!RESCHEDULABLE.has(statusLower)) {
    return {
      ok: false,
      status: 422,
      code: 'not_reschedulable_status',
      message: `Cannot browse reschedule availability for status '${row.status}'.`,
    };
  }

  const timezone = await getOrganizationTimezone(input.organizationId);
  const target = await toCanonicalAppointment(row);
  if (target.provider_revision !== input.expectedRevision) {
    return {
      ok: false,
      status: 409,
      code: 'stale_revision',
      message: 'Booking was modified since the last read; refresh and retry.',
    };
  }

  const [settings] = await db
    .select({ config: availabilitySettingsSchema.config })
    .from(availabilitySettingsSchema)
    .where(eq(availabilitySettingsSchema.organizationId, input.organizationId))
    .limit(1);

  const config = (settings?.config ?? null) as AvailabilityConfig | null;
  if (!config) {
    return {
      ok: false,
      status: 422,
      code: 'availability_unavailable',
      message: 'Availability settings not configured for this organization.',
    };
  }

  if (config.rescheduling_policy?.type === 'not_allowed') {
    return {
      ok: false,
      status: 422,
      code: 'reschedule_policy_denied',
      message: 'Rescheduling is not allowed for this organization.',
    };
  }

  const [staff] = await db
    .select({
      id: staffSchema.id,
      isAvailable: staffSchema.isAvailable,
      workStartTime: staffSchema.workStartTime,
      workEndTime: staffSchema.workEndTime,
    })
    .from(staffSchema)
    .where(
      and(
        eq(staffSchema.id, row.staffId),
        eq(staffSchema.organizationId, input.organizationId),
      ),
    )
    .limit(1);

  if (!staff || staff.isAvailable === false) {
    return {
      ok: false,
      status: 422,
      code: 'availability_unavailable',
      message: 'Assigned staff is not available.',
    };
  }

  const dayCheck = await assertDaySearchable({
    organizationId: input.organizationId,
    staffId: row.staffId,
    date: input.date,
    timezone,
    config,
  });
  if (!dayCheck.ok) {
    return {
      ok: false,
      status: 422,
      code: dayCheck.code,
      message: dayCheck.message,
    };
  }

  const window = buildCandidateWindow(input.date, timezone, config, staff);
  if (!window) {
    return {
      ok: false,
      status: 422,
      code: 'availability_unavailable',
      message: 'No schedulable window on the selected date.',
    };
  }

  const durationMs = durationMins * 60 * 1000;
  const slotStepMinutes = Math.min(DEFAULT_SLOT_STEP_MINUTES, durationMins);
  const bookingCode
    = row.bookingCode
    || (typeof row.meta?.booking_code === 'string' ? row.meta.booking_code : input.bookingCode);

  const availableSlots: CanonicalRescheduleAvailability['available_slots'] = [];
  let cursor = new Date(window.windowStart);

  while (true) {
    const slotStart = new Date(cursor);
    const slotEnd = new Date(slotStart.getTime() + durationMs);
    if (slotEnd > window.windowEnd) {
      break;
    }

    const validation = await validateServiceStaffInterval(db, {
      organizationId: input.organizationId,
      staffId: row.staffId,
      startsAt: slotStart,
      endsAt: slotEnd,
      timezone,
      excludeBookingId: row.id,
      enforceReschedulePolicy: true,
    });

    if (validation.ok) {
      const startsAtIso = slotStart.toISOString();
      const endsAtIso = slotEnd.toISOString();
      availableSlots.push({
        starts_at: startsAtIso,
        ends_at: endsAtIso,
        timezone,
        staff_id: row.staffId,
        availability_fingerprint: fingerprintRescheduleAvailabilitySlot({
          organizationId: input.organizationId,
          customerId: input.customerId,
          appointmentId: row.id,
          bookingCode,
          providerRevision: currentRevision,
          serviceId: row.catalogItemId,
          staffId: row.staffId,
          durationMinutes: durationMins,
          date: input.date,
          startsAt: startsAtIso,
          endsAt: endsAtIso,
        }),
      });
    } else if (validation.error.code === 'min_reschedule_notice') {
      // Exclude slots that violate notice — do not fail the whole browse response.
    } else if (validation.error.code === 'reschedule_policy_denied') {
      return {
        ok: false,
        status: 422,
        code: 'reschedule_policy_denied',
        message: validation.error.message,
      };
    }

    cursor = addMinutes(cursor, slotStepMinutes);
  }

  const now = new Date();
  const slotFingerprints = availableSlots.map(s => s.availability_fingerprint);
  const providerFingerprint = fingerprintRescheduleAvailabilityResponse({
    organizationId: input.organizationId,
    customerId: input.customerId,
    appointmentId: row.id,
    bookingCode,
    providerRevision: currentRevision,
    serviceId: row.catalogItemId,
    staffId: row.staffId,
    durationMinutes: durationMins,
    date: input.date,
    expectedRevision: input.expectedRevision,
    slotFingerprints,
  });

  return {
    ok: true,
    data: {
      target,
      query: {
        date: input.date,
        timezone,
        expected_revision: input.expectedRevision,
        duration_minutes: durationMins,
      },
      available_slots: availableSlots,
      provider_fingerprint: providerFingerprint,
      generated_at: now.toISOString(),
      expires_at: new Date(now.getTime() + QUOTE_TTL_MS).toISOString(),
    },
  };
}
