/**
 * Authoritative interval validation for service appointment placement.
 * Uses organization-local timezone (never UTC date-string slicing).
 */

import {
  and,
  eq,
  gt,
  gte,
  lt,
  lte,
  ne,
  notInArray,
} from 'drizzle-orm';

import type { db } from '@/libs/DB';
import {
  availabilitySettingsSchema,
  bookingsSchema,
  catalogItemsSchema,
  holidaysSchema,
  staffLeaveSchema,
  staffSchema,
  staffServicesSchema,
} from '@/models/Schema';
import { NON_BLOCKING_SERVICE_SCHEDULE_STATUSES } from '@/services/schedulingLock';
import { supportsAppointments } from '@/services/serviceScheduling';
import type { AvailabilityConfig } from '@/types/AvailabilitySettings';

import { bookingHours, scheduleDate, scheduleIntervalFits, scheduleMinutes } from './scheduleTime';

export type ScheduleTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type ScheduleClient = typeof db | ScheduleTx;

export type IntervalValidationFailure = {
  code:
    | 'replacement_unavailable'
    | 'reschedule_policy_denied'
    | 'min_reschedule_notice';
  message: string;
};

function rangesOverlap(startA: Date, endA: Date, startB: Date, endB: Date) {
  return startA < endB && startB < endA;
}

export function reschedulePolicyError(
  policy: AvailabilityConfig['rescheduling_policy'],
  appointmentStartsAt: Date,
  now: Date,
): IntervalValidationFailure | undefined {
  if (policy?.type === 'not_allowed') {
    return { code: 'reschedule_policy_denied', message: 'Rescheduling is not allowed for this organization.' };
  }
  if (policy?.type === 'allowed_until') {
    const hours = policy.rescheduleBeforeHours ?? 0;
    const requiredMs = Math.max(0, hours) * 60 * 60 * 1000;
    if (appointmentStartsAt.getTime() - now.getTime() < requiredMs) {
      return {
        code: 'min_reschedule_notice',
        message: `Rescheduling requires at least ${hours} hours notice.`,
      };
    }
  }
  return undefined;
}

export async function findEligibleRescheduleStaff(
  client: ScheduleClient,
  organizationId: number,
  serviceId: number,
  preferredStaffId?: number,
) {
  return client.select({
    id: staffSchema.id,
    name: staffSchema.name,
    workStartTime: staffSchema.workStartTime,
    workEndTime: staffSchema.workEndTime,
  }).from(staffSchema)
    .innerJoin(staffServicesSchema, eq(staffServicesSchema.staffId, staffSchema.id))
    .where(and(
      eq(staffSchema.organizationId, organizationId),
      eq(staffServicesSchema.serviceId, serviceId),
      eq(staffSchema.isAvailable, true),
      preferredStaffId === undefined ? undefined : eq(staffSchema.id, preferredStaffId),
    ))
    .orderBy(staffSchema.id);
}

/**
 * Validate that [startsAt, endsAt) may be occupied by staffId for a service booking.
 * Caller must already hold the shared staff scheduling lock.
 */
export async function validateServiceStaffInterval(
  client: ScheduleClient,
  params: {
    organizationId: number;
    staffId: number;
    startsAt: Date;
    endsAt: Date;
    timezone: string;
    /** Exclude this booking id from overlap checks (self during reschedule). */
    excludeBookingId?: number;
    /** For a move, identify the service and the persisted original interval start. */
    reschedule?: { serviceId: number; originalStartsAt: Date; overridePolicy?: boolean };
    now?: Date;
    /** Create checks hold-aware overlaps under its existing scheduling locks. */
    forExactCreate?: boolean;
    /** Manual creation preserves the legacy unconfigured and lead-time behavior. */
    forManualCreate?: boolean;
  },
): Promise<{ ok: true } | { ok: false; error: IntervalValidationFailure }> {
  const now = params.now ?? new Date();
  const { organizationId, staffId, startsAt, endsAt, timezone } = params;

  if (!(startsAt < endsAt) || (params.reschedule && !(startsAt > now && params.reschedule.originalStartsAt > now))) {
    return {
      ok: false,
      error: {
        code: 'replacement_unavailable',
        message: 'Requested interval is invalid.',
      },
    };
  }

  const [staff] = await client
    .select({
      id: staffSchema.id,
      isAvailable: staffSchema.isAvailable,
      workStartTime: staffSchema.workStartTime,
      workEndTime: staffSchema.workEndTime,
      breakStartTime: staffSchema.breakStartTime,
      breakEndTime: staffSchema.breakEndTime,
    })
    .from(staffSchema)
    .where(
      and(
        eq(staffSchema.id, staffId),
        eq(staffSchema.organizationId, organizationId),
      ),
    )
    .limit(1);

  if (!staff || staff.isAvailable === false) {
    return {
      ok: false,
      error: {
        code: 'replacement_unavailable',
        message: 'Assigned staff is not available.',
      },
    };
  }

  const [settings] = await client
    .select({ config: availabilitySettingsSchema.config })
    .from(availabilitySettingsSchema)
    .where(eq(availabilitySettingsSchema.organizationId, organizationId))
    .limit(1);

  const config = (settings?.config ?? null) as AvailabilityConfig | null;
  if (!config) {
    if (params.forManualCreate) {
      return { ok: true };
    }
    return {
      ok: false,
      error: {
        code: 'replacement_unavailable',
        message: 'Availability settings not configured for this organization.',
      },
    };
  }

  if (params.reschedule) {
    const error = reschedulePolicyError(config.rescheduling_policy, params.reschedule.originalStartsAt, now);
    if (error && !params.reschedule.overridePolicy) {
      return { ok: false, error };
    }

    const [assignment] = await client.select({ config: catalogItemsSchema.config })
      .from(staffServicesSchema)
      .innerJoin(catalogItemsSchema, eq(catalogItemsSchema.id, staffServicesSchema.serviceId))
      .where(and(
        eq(staffServicesSchema.staffId, staffId),
        eq(staffServicesSchema.serviceId, params.reschedule.serviceId),
        eq(catalogItemsSchema.organizationId, organizationId),
        eq(catalogItemsSchema.type, 'service'),
        eq(catalogItemsSchema.isActive, true),
      ))
      .limit(1).for('share', { of: catalogItemsSchema });
    if (!assignment || !supportsAppointments(assignment.config)) {
      return { ok: false, error: { code: 'replacement_unavailable', message: 'Staff is not eligible for this service.' } };
    }
  }

  const date = scheduleDate(startsAt, timezone);
  const dayOfWeek = new Date(`${date}T00:00:00Z`).getUTCDay();
  const businessHour = config.business_hours?.find(h => h.dayOfWeek === dayOfWeek);
  const open = scheduleMinutes(businessHour?.startTime);
  const close = scheduleMinutes(businessHour?.endTime);
  if (!businessHour?.isOpen || open === null || close === null
    || !scheduleIntervalFits(
      startsAt,
      endsAt,
      date,
      timezone,
      Math.max(open, scheduleMinutes(staff.workStartTime) ?? open),
      Math.min(close, scheduleMinutes(staff.workEndTime) ?? close),
      scheduleMinutes(staff.breakStartTime),
      scheduleMinutes(staff.breakEndTime),
    )) {
    return {
      ok: false,
      error: {
        code: 'replacement_unavailable',
        message: 'Requested interval is outside the available staff schedule.',
      },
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
      error: {
        code: 'replacement_unavailable',
        message: 'Selected date falls within blackout dates.',
      },
    };
  }

  const holidays = await client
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
      error: {
        code: 'replacement_unavailable',
        message: 'Selected date is marked as a holiday.',
      },
    };
  }

  const leave = await client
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
      error: {
        code: 'replacement_unavailable',
        message: 'Assigned staff is on leave for the selected date.',
      },
    };
  }

  if (params.forManualCreate) {
    return { ok: true };
  }

  const earliestHours = bookingHours(config.booking_rules?.earliestBookingHours) ?? (params.forExactCreate ? 0 : undefined);
  if (typeof earliestHours === 'number' && Number.isFinite(earliestHours)) {
    const diffHours = (startsAt.getTime() - now.getTime()) / (1000 * 60 * 60);
    if (diffHours < earliestHours) {
      return {
        ok: false,
        error: {
          code: 'replacement_unavailable',
          message: 'Requested time is too soon under booking rules.',
        },
      };
    }
  }

  if (params.forExactCreate) {
    const latestHours = bookingHours(config.booking_rules?.latestBookingHours);
    if (typeof latestHours === 'number' && latestHours > 0
      && startsAt.getTime() - now.getTime() > latestHours * 3600000) {
      return {
        ok: false,
        error: {
          code: 'replacement_unavailable',
          message: 'Requested time is beyond the booking window.',
        },
      };
    }
    return { ok: true };
  }

  const overlaps = await client
    .select({
      id: bookingsSchema.id,
      startsAt: bookingsSchema.startsAt,
      endsAt: bookingsSchema.endsAt,
    })
    .from(bookingsSchema)
    .where(
      and(
        eq(bookingsSchema.organizationId, organizationId),
        eq(bookingsSchema.bookingType, 'service'),
        eq(bookingsSchema.staffId, staffId),
        notInArray(bookingsSchema.status, [...NON_BLOCKING_SERVICE_SCHEDULE_STATUSES]),
        lt(bookingsSchema.startsAt, endsAt),
        gt(bookingsSchema.endsAt, startsAt),
        params.excludeBookingId != null
          ? ne(bookingsSchema.id, params.excludeBookingId)
          : undefined,
      ),
    )
    .limit(1);

  if (
    overlaps[0]
    && rangesOverlap(startsAt, endsAt, overlaps[0].startsAt, overlaps[0].endsAt)
  ) {
    return {
      ok: false,
      error: {
        code: 'replacement_unavailable',
        message: 'Requested time slot is not available.',
      },
    };
  }

  return { ok: true };
}
