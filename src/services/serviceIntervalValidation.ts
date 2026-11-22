/**
 * Authoritative interval validation for service appointment placement.
 * Uses organization-local timezone (never UTC date-string slicing).
 */

import {
  and,
  eq,
  gt,
  gte,
  inArray,
  lt,
  lte,
  ne,
} from 'drizzle-orm';
import { toZonedTime } from 'date-fns-tz';

import type { db } from '@/libs/DB';
import {
  availabilitySettingsSchema,
  bookingsSchema,
  holidaysSchema,
  staffLeaveSchema,
  staffSchema,
} from '@/models/Schema';
import { ACTIVE_SERVICE_SCHEDULE_STATUSES } from '@/services/schedulingLock';
import type { AvailabilityConfig } from '@/types/AvailabilitySettings';

export type ScheduleTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type ScheduleClient = typeof db | ScheduleTx;

export type IntervalValidationFailure = {
  code:
    | 'replacement_unavailable'
    | 'reschedule_policy_denied'
    | 'min_reschedule_notice';
  message: string;
};

function timeToMinutes(value: unknown): number | null {
  if (value == null) {
    return null;
  }
  if (value instanceof Date) {
    return value.getUTCHours() * 60 + value.getUTCMinutes();
  }
  if (typeof value === 'string') {
    const [hRaw, mRaw = '0'] = value.split(':');
    const h = Number(hRaw);
    const m = Number(mRaw);
    if (!Number.isFinite(h) || !Number.isFinite(m)) {
      return null;
    }
    return h * 60 + m;
  }
  return null;
}

function localParts(instant: Date, timezone: string) {
  const zoned = toZonedTime(instant, timezone);
  return {
    dayOfWeek: zoned.getDay(),
    minutes: zoned.getHours() * 60 + zoned.getMinutes(),
    dateOnly: new Date(Date.UTC(zoned.getFullYear(), zoned.getMonth(), zoned.getDate())),
  };
}

function rangesOverlap(startA: Date, endA: Date, startB: Date, endB: Date) {
  return startA < endB && startB < endA;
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
    /** When true, enforce rescheduling_policy against startsAt. */
    enforceReschedulePolicy?: boolean;
    now?: Date;
    /** Create checks hold-aware overlaps under its existing scheduling locks. */
    forExactCreate?: boolean;
  },
): Promise<{ ok: true } | { ok: false; error: IntervalValidationFailure }> {
  const now = params.now ?? new Date();
  const { organizationId, staffId, startsAt, endsAt, timezone } = params;

  if (!(startsAt < endsAt)) {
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
    return {
      ok: false,
      error: {
        code: 'replacement_unavailable',
        message: 'Availability settings not configured for this organization.',
      },
    };
  }

  if (params.enforceReschedulePolicy) {
    const policy = config.rescheduling_policy;
    if (policy?.type === 'not_allowed') {
      return {
        ok: false,
        error: {
          code: 'reschedule_policy_denied',
          message: 'Rescheduling is not allowed for this organization.',
        },
      };
    }
    if (policy?.type === 'allowed_until') {
      const hours = policy.rescheduleBeforeHours ?? 0;
      const requiredMs = Math.max(0, hours) * 60 * 60 * 1000;
      if (startsAt.getTime() - now.getTime() < requiredMs) {
        return {
          ok: false,
          error: {
            code: 'min_reschedule_notice',
            message: `Rescheduling requires at least ${hours} hours notice.`,
          },
        };
      }
    }
  }

  const startLocal = localParts(startsAt, timezone);
  const endLocal = localParts(endsAt, timezone);

  // Multi-day intervals are not supported for service appointments.
  if (startLocal.dateOnly.getTime() !== endLocal.dateOnly.getTime()) {
    return {
      ok: false,
      error: {
        code: 'replacement_unavailable',
        message: 'Service appointments must start and end on the same local day.',
      },
    };
  }

  const businessHour = config.business_hours?.find(h => h.dayOfWeek === startLocal.dayOfWeek);
  if (!businessHour || businessHour.isOpen === false) {
    return {
      ok: false,
      error: {
        code: 'replacement_unavailable',
        message: 'Business is closed on the selected date.',
      },
    };
  }

  const bizStart = timeToMinutes(businessHour.startTime);
  const bizEnd = timeToMinutes(businessHour.endTime);
  if (bizStart == null || bizEnd == null || startLocal.minutes < bizStart || endLocal.minutes > bizEnd) {
    return {
      ok: false,
      error: {
        code: 'replacement_unavailable',
        message: 'Requested time is outside business hours.',
      },
    };
  }

  const workStart = timeToMinutes(staff.workStartTime);
  const workEnd = timeToMinutes(staff.workEndTime);
  if (workStart != null && startLocal.minutes < workStart) {
    return {
      ok: false,
      error: {
        code: 'replacement_unavailable',
        message: 'Requested time is outside staff working hours.',
      },
    };
  }
  if (workEnd != null && endLocal.minutes > workEnd) {
    return {
      ok: false,
      error: {
        code: 'replacement_unavailable',
        message: 'Requested time is outside staff working hours.',
      },
    };
  }

  const breakStart = timeToMinutes(staff.breakStartTime);
  const breakEnd = timeToMinutes(staff.breakEndTime);
  if (
    breakStart != null
    && breakEnd != null
    && breakStart < breakEnd
    && startLocal.minutes < breakEnd
    && endLocal.minutes > breakStart
  ) {
    return {
      ok: false,
      error: {
        code: 'replacement_unavailable',
        message: 'Requested time overlaps staff break.',
      },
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
      const day = startLocal.dateOnly;
      return day >= rangeStart && day <= rangeEnd;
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

  const dayStart = startLocal.dateOnly;
  const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
  const holidays = await client
    .select({ date: holidaysSchema.date })
    .from(holidaysSchema)
    .where(
      and(
        eq(holidaysSchema.organizationId, organizationId),
        gte(holidaysSchema.date, dayStart),
        lt(holidaysSchema.date, dayEnd),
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
        lte(staffLeaveSchema.startDate, dayStart),
        gte(staffLeaveSchema.endDate, dayStart),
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

  const earliestHours = config.booking_rules?.earliestBookingHours;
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
    const latestHours = config.booking_rules?.latestBookingHours;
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
        inArray(bookingsSchema.status, [...ACTIVE_SERVICE_SCHEDULE_STATUSES]),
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
