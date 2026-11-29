/**
 * Core-facing read-only reschedule availability browse for one owned service appointment.
 * Advisory only — POST /reschedule remains the mutation authority.
 */

import { and, eq, gte, lte } from 'drizzle-orm';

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
import { scheduleInstants, scheduleMinutes } from './scheduleTime';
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

function localDayOfWeek(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay();
}

function buildCandidateWindow(
  date: string,
  config: AvailabilityConfig,
  staff: { workStartTime: unknown; workEndTime: unknown },
): { open: number; close: number } | null {
  const businessHour = config.business_hours?.find(h => h.dayOfWeek === localDayOfWeek(date));
  const start = scheduleMinutes(businessHour?.startTime);
  const end = scheduleMinutes(businessHour?.endTime);
  if (!businessHour?.isOpen || start === null || end === null) return null;
  const open = Math.max(start, scheduleMinutes(staff.workStartTime) ?? start);
  const close = Math.min(end, scheduleMinutes(staff.workEndTime) ?? end);
  return open < close ? { open, close } : null;
}

async function assertDaySearchable(params: {
  organizationId: number;
  staffId: number;
  date: string;
  config: AvailabilityConfig;
}): Promise<{ ok: true } | { ok: false; code: 'availability_unavailable'; message: string }> {
  const { organizationId, staffId, date, config } = params;
  const dayOfWeek = localDayOfWeek(date);
  const businessHour = config.business_hours?.find(h => h.dayOfWeek === dayOfWeek);
  if (!businessHour || businessHour.isOpen === false) {
    return {
      ok: false,
      code: 'availability_unavailable',
      message: 'Business is closed on the selected date.',
    };
  }

  const holidays = await db
    .select({ date: holidaysSchema.date })
    .from(holidaysSchema)
    .where(
      and(
        eq(holidaysSchema.organizationId, organizationId),
        eq(holidaysSchema.date, date),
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
        lte(staffLeaveSchema.startDate, date),
        gte(staffLeaveSchema.endDate, date),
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
      return range.dateFrom <= date && date <= (range.dateTo || range.dateFrom);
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

  const window = buildCandidateWindow(input.date, config, staff);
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
  const now = new Date();
  const candidates: Date[] = [];
  for (let minute = window.open; minute < window.close; minute += slotStepMinutes) {
    const clock = new Date(Math.round(minute * 60000)).toISOString().slice(11, 19);
    candidates.push(...scheduleInstants(input.date, clock, timezone));
  }
  candidates.sort((a, b) => a.getTime() - b.getTime());
  for (const slotStart of candidates) {
    const slotEnd = new Date(slotStart.getTime() + durationMs);
    const validation = await validateServiceStaffInterval(db, {
      organizationId: input.organizationId,
      staffId: row.staffId,
      startsAt: slotStart,
      endsAt: slotEnd,
      timezone,
      excludeBookingId: row.id,
      enforceReschedulePolicy: true,
      now,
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

  }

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
