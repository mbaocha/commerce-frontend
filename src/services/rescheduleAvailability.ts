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
import type { CanonicalRescheduleAvailability, RescheduleStaffConstraint } from '@/types/appointment';
import { RESCHEDULABLE_STATUSES } from '@/types/appointment';
import type { AvailabilityConfig } from '@/types/AvailabilitySettings';
import { getOrganizationTimezone } from '@/utils/whatsapp-formatting';

import {
  findOwnedBookingByCode,
  fingerprintRescheduleAvailabilityResponse,
  fingerprintRescheduleAvailabilitySlot,
  rescheduleStaffBinding,
  toCanonicalAppointment,
  toProviderRevision,
} from './appointments';
import { scheduleInstants, scheduleMinutes } from './scheduleTime';
import { findEligibleRescheduleStaff, reschedulePolicyError, validateServiceStaffInterval } from './serviceIntervalValidation';

const RESCHEDULABLE = new Set<string>(RESCHEDULABLE_STATUSES);
const QUOTE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_SLOT_STEP_MINUTES = 15;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export type RescheduleAvailabilityInput = RescheduleStaffConstraint & {
  includeStaffOptions?: boolean;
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
  if (!businessHour?.isOpen || start === null || end === null) {
    return null;
  }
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

  if (!row.staffId && input.staffAssignment !== 'flexible') {
    return {
      ok: false,
      status: 422,
      code: 'malformed_appointment',
      message: 'Appointment has no assigned staff.',
    };
  }

  const durationMs = row.endsAt.getTime() - row.startsAt.getTime();
  const durationMins = durationMinutes(row.startsAt, row.endsAt);
  if (durationMs <= 0) {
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
  const now = new Date();
  if (!RESCHEDULABLE.has(statusLower) || row.startsAt <= now) {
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

  const policyError = reschedulePolicyError(config.rescheduling_policy, row.startsAt, now);
  if (policyError?.code === 'reschedule_policy_denied') {
    return {
      ok: false,
      status: 422,
      ...policyError,
    };
  }

  const staff = input.staffAssignment
    ? await findEligibleRescheduleStaff(db, input.organizationId, row.catalogItemId, input.preferredStaffId)
    : await db.select({
      id: staffSchema.id,
      name: staffSchema.name,
      workStartTime: staffSchema.workStartTime,
      workEndTime: staffSchema.workEndTime,
    }).from(staffSchema)
      .where(and(
        eq(staffSchema.id, row.staffId!),
        eq(staffSchema.organizationId, input.organizationId),
        eq(staffSchema.isAvailable, true),
      ));
  if (!staff.length) {
    return {
      ok: false,
      status: 422,
      code: 'availability_unavailable',
      message: 'No eligible staff is available for this appointment.',
    };
  }
  staff.sort((left, right) => Number(right.id === row.staffId) - Number(left.id === row.staffId) || left.id - right.id);
  const slotStepMinutes = Math.min(DEFAULT_SLOT_STEP_MINUTES, Math.max(1, durationMins));
  const bookingCode
    = row.bookingCode
    || (typeof row.meta?.booking_code === 'string' ? row.meta.booking_code : input.bookingCode);
  const slotsByStart = new Map<string, CanonicalRescheduleAvailability['available_slots'][number]>();
  for (const member of staff) {
    const dayCheck = await assertDaySearchable({
      organizationId: input.organizationId,
      staffId: member.id,
      date: input.date,
      config,
    });
    const window = buildCandidateWindow(input.date, config, member);
    if (!dayCheck.ok || !window) {
      if (input.staffAssignment) {
        continue;
      }
      return {
        ok: false,
        status: 422,
        code: 'availability_unavailable',
        message: dayCheck.ok ? 'No schedulable window on the selected date.' : dayCheck.message,
      };
    }
    if (policyError) {
      continue;
    }
    for (let minute = window.open; minute < window.close; minute += slotStepMinutes) {
      const clock = new Date(Math.round(minute * 60000)).toISOString().slice(11, 19);
      for (const slotStart of scheduleInstants(input.date, clock, timezone)) {
        const startsAtIso = slotStart.toISOString();
        const existing = slotsByStart.get(startsAtIso);
        if (existing && !input.includeStaffOptions) {
          continue;
        }
        const slotEnd = new Date(slotStart.getTime() + durationMs);
        const validation = await validateServiceStaffInterval(db, {
          organizationId: input.organizationId,
          staffId: member.id,
          startsAt: slotStart,
          endsAt: slotEnd,
          timezone,
          excludeBookingId: row.id,
          now,
          reschedule: { serviceId: row.catalogItemId, originalStartsAt: row.startsAt },
        });
        if (!validation.ok) {
          continue;
        }
        const option = { id: member.id, name: member.name };
        if (existing) {
          existing.staff_options?.push(option);
          continue;
        }
        const endsAtIso = slotEnd.toISOString();
        slotsByStart.set(startsAtIso, {
          starts_at: startsAtIso,
          ends_at: endsAtIso,
          timezone,
          staff_id: member.id,
          ...(input.includeStaffOptions ? { staff_options: [option] } : {}),
          availability_fingerprint: fingerprintRescheduleAvailabilitySlot({
            ...input,
            appointmentId: row.id,
            bookingCode,
            providerRevision: currentRevision,
            serviceId: row.catalogItemId,
            staffId: member.id,
            durationMinutes: durationMins,
            startsAt: startsAtIso,
            endsAt: endsAtIso,
          }),
        });
      }
    }
  }
  const availableSlots = [...slotsByStart.values()].sort((a, b) => a.starts_at.localeCompare(b.starts_at));
  const slotFingerprints = availableSlots.map(s => s.availability_fingerprint);
  const providerFingerprint = fingerprintRescheduleAvailabilityResponse({
    ...input,
    appointmentId: row.id,
    bookingCode,
    providerRevision: currentRevision,
    serviceId: row.catalogItemId,
    staffId: row.staffId ?? null,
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
        ...rescheduleStaffBinding(input),
      },
      available_slots: availableSlots,
      provider_fingerprint: providerFingerprint,
      generated_at: now.toISOString(),
      expires_at: new Date(now.getTime() + QUOTE_TTL_MS).toISOString(),
    },
  };
}
