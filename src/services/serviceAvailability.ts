import {
  and,
  eq,
  gte,
  inArray,
  isNotNull,
  lt,
  lte,
} from 'drizzle-orm';

import { db } from '@/libs/DB';
import type { ServiceAvailabilityInput } from '@/libs/validation/availability';
import {
  appointmentsSchema,
  availabilitySettingsSchema,
  catalogItemsSchema,
  holidaysSchema,
  serviceBookingsSchema,
  staffLeaveSchema,
  staffSchema,
} from '@/models/Schema';

type AvailabilityConfig = typeof availabilitySettingsSchema.$inferSelect['config'];
type CatalogConfig = Record<string, unknown>;

type ServiceInfo = {
  id: number;
  name: string;
  duration_minutes: number;
  price: number | null;
  currency: string | null;
};

type Slot = {
  start_time: string;
  end_time: string;
  staff: {
    id: number;
    name: string;
  };
};

export type ServiceAvailabilityResult =
  | {
    violation: string;
  }
  | {
    message?: string;
    data: {
      service: ServiceInfo;
      date: string;
      available_slots: Slot[];
    };
  };

const ACTIVE_SERVICE_BOOKING_STATUSES = ['pending', 'confirmed'] as const;
const ACTIVE_APPOINTMENT_STATUSES = ['scheduled', 'confirmed'] as const;
const HOUR_IN_MS = 1000 * 60 * 60;

export async function findAvailableServiceSlots(
  params: ServiceAvailabilityInput,
): Promise<ServiceAvailabilityResult> {
  const service = await db
    .select()
    .from(catalogItemsSchema)
    .where(
      and(
        eq(catalogItemsSchema.id, params.serviceId),
        eq(catalogItemsSchema.organizationId, params.organizationId),
        eq(catalogItemsSchema.type, 'service'),
      ),
    )
    .limit(1);

  const serviceRecord = service[0];

  if (!serviceRecord || serviceRecord.isActive === false) {
    return { violation: 'Service not found or inactive.' };
  }

  const serviceConfig = (serviceRecord.config ?? {}) as CatalogConfig;
  const serviceDurationMinutes
    = extractNumber(
      serviceConfig.durationMinutes
      ?? serviceConfig.duration_minutes
      ?? serviceConfig.duration
      ?? serviceConfig.defaultDuration,
    ) ?? 60;

  const slotDurationMinutes
    = extractNumber(
      serviceConfig.slotDuration
      ?? serviceConfig.slot_duration
      ?? serviceConfig.intervalMinutes
      ?? serviceConfig.interval_minutes,
    ) ?? serviceDurationMinutes;

  const slotStepMinutes = slotDurationMinutes > 0 ? slotDurationMinutes : serviceDurationMinutes;
  const effectiveServiceDuration = serviceDurationMinutes > 0 ? serviceDurationMinutes : 60;

  const [settings] = await db
    .select()
    .from(availabilitySettingsSchema)
    .where(eq(availabilitySettingsSchema.organizationId, params.organizationId))
    .limit(1);

  if (!settings) {
    return { violation: 'Availability settings not configured for this organization.' };
  }

  const availabilityConfig = settings.config as AvailabilityConfig;
  const businessHour = findBusinessHour(availabilityConfig, params.date);

  if (!businessHour || businessHour.isOpen === false) {
    return { violation: 'Business is closed on the selected date.' };
  }

  if (hasBlackoutConflict(availabilityConfig, params.date)) {
    return { violation: 'Selected date falls within blackout dates.' };
  }

  if (await isHoliday(params.organizationId, params.date)) {
    return { violation: 'Selected date is marked as a holiday.' };
  }

  const serviceRole
    = typeof serviceConfig.role === 'string' && serviceConfig.role.trim().length > 0
      ? serviceConfig.role.trim()
      : null;

  const staffConditions = [
    eq(staffSchema.organizationId, params.organizationId),
    eq(staffSchema.isAvailable, true),
  ];

  if (serviceRole) {
    staffConditions.push(eq(staffSchema.role, serviceRole));
  }

  const staffMembers = await db
    .select()
    .from(staffSchema)
    .where(and(...staffConditions));

  if (staffMembers.length === 0) {
    return {
      message: 'No available staff for this service.',
      data: buildEmptyServiceResponse(serviceRecord, effectiveServiceDuration, serviceConfig, params),
    };
  }

  const staffIds = staffMembers.map(staff => staff.id);
  const leaveRecords = staffIds.length
    ? await db
      .select({
        staffId: staffLeaveSchema.staffId,
        startDate: staffLeaveSchema.startDate,
        endDate: staffLeaveSchema.endDate,
      })
      .from(staffLeaveSchema)
      .where(
        and(
          inArray(staffLeaveSchema.staffId, staffIds),
          lte(staffLeaveSchema.startDate, params.date),
          gte(staffLeaveSchema.endDate, params.date),
        ),
      )
    : [];

  const staffOnLeave = new Set(leaveRecords.map(record => record.staffId));

  const dayStart = startOfDay(params.date);
  const dayEnd = addDays(dayStart, 1);

  const serviceBookingConflicts = staffIds.length
    ? await db
      .select({
        staffId: serviceBookingsSchema.staffId,
        startTime: serviceBookingsSchema.startTime,
        endTime: serviceBookingsSchema.endTime,
      })
      .from(serviceBookingsSchema)
      .where(
        and(
          eq(serviceBookingsSchema.organizationId, params.organizationId),
          isNotNull(serviceBookingsSchema.staffId),
          inArray(serviceBookingsSchema.staffId, staffIds),
          inArray(serviceBookingsSchema.status, ACTIVE_SERVICE_BOOKING_STATUSES),
          gte(serviceBookingsSchema.startTime, dayStart),
          lt(serviceBookingsSchema.startTime, dayEnd),
        ),
      )
    : [];

  const appointmentConflicts = staffIds.length
    ? await db
      .select({
        staffId: appointmentsSchema.staffId,
        startTime: appointmentsSchema.appointmentDatetime,
        serviceConfig: catalogItemsSchema.config,
      })
      .from(appointmentsSchema)
      .innerJoin(
        catalogItemsSchema,
        eq(appointmentsSchema.catalogItemId, catalogItemsSchema.id),
      )
      .where(
        and(
          eq(appointmentsSchema.organizationId, params.organizationId),
          isNotNull(appointmentsSchema.staffId),
          inArray(appointmentsSchema.staffId, staffIds),
          eq(catalogItemsSchema.type, 'service'),
          inArray(appointmentsSchema.status, ACTIVE_APPOINTMENT_STATUSES),
          gte(appointmentsSchema.appointmentDatetime, dayStart),
          lt(appointmentsSchema.appointmentDatetime, dayEnd),
        ),
      )
    : [];

  const conflictMap = new Map<number, Array<{ start: Date; end: Date }>>();

  for (const booking of serviceBookingConflicts) {
    if (!booking.staffId || !booking.startTime || !booking.endTime) {
      continue;
    }
    const list = conflictMap.get(booking.staffId) ?? [];
    list.push({
      start: booking.startTime,
      end: booking.endTime,
    });
    conflictMap.set(booking.staffId, list);
  }

  for (const appointment of appointmentConflicts) {
    if (!appointment.staffId || !appointment.startTime) {
      continue;
    }
    const config = (appointment.serviceConfig ?? {}) as CatalogConfig;
    const appointmentDuration
      = extractNumber(
        config.durationMinutes ?? config.duration_minutes ?? config.duration ?? effectiveServiceDuration,
      ) ?? effectiveServiceDuration;

    const start = appointment.startTime as Date;
    const end = addMinutes(start, appointmentDuration);
    const list = conflictMap.get(appointment.staffId) ?? [];
    list.push({ start, end });
    conflictMap.set(appointment.staffId, list);
  }

  const businessStart = combineDateTime(params.date, businessHour.startTime);
  const businessEnd = combineDateTime(params.date, businessHour.endTime);

  if (!businessStart || !businessEnd || businessStart >= businessEnd) {
    return { violation: 'Invalid business hours configuration for selected date.' };
  }

  const earliestBooking = extractNumber(availabilityConfig?.booking_rules?.earliestBookingHours);
  const latestBooking = extractNumber(availabilityConfig?.booking_rules?.latestBookingHours);
  const now = new Date();

  const availableSlots: Slot[] = [];

  for (const staff of staffMembers) {
    if (staffOnLeave.has(staff.id)) {
      continue;
    }

    const staffStart = combineDateTime(params.date, staff.workStartTime ?? null) ?? businessStart;
    const staffEnd = combineDateTime(params.date, staff.workEndTime ?? null) ?? businessEnd;

    const windowStart = maxDate(businessStart, staffStart);
    const windowEnd = minDate(businessEnd, staffEnd);

    if (windowStart >= windowEnd) {
      continue;
    }

    const breaks = buildBreakRanges(params.date, staff.breakStartTime, staff.breakEndTime);
    const conflicts = conflictMap.get(staff.id) ?? [];

    let cursor = new Date(windowStart);

    while (true) {
      const slotStart = new Date(cursor);
      const slotEnd = addMinutes(slotStart, effectiveServiceDuration);

      if (slotEnd > windowEnd) {
        break;
      }

      const diffHours = (slotStart.getTime() - now.getTime()) / HOUR_IN_MS;
      if (earliestBooking !== null && diffHours < earliestBooking) {
        cursor = addMinutes(cursor, slotStepMinutes);
        continue;
      }
      if (latestBooking !== null && latestBooking > 0 && diffHours > latestBooking) {
        cursor = addMinutes(cursor, slotStepMinutes);
        continue;
      }

      const overlapsBreak = breaks.some(range => rangesOverlap(slotStart, slotEnd, range.start, range.end));
      if (overlapsBreak) {
        cursor = addMinutes(cursor, slotStepMinutes);
        continue;
      }

      const overlapsConflict = conflicts.some(range =>
        rangesOverlap(slotStart, slotEnd, range.start, range.end),
      );
      if (!overlapsConflict) {
        availableSlots.push({
          start_time: slotStart.toISOString(),
          end_time: slotEnd.toISOString(),
          staff: {
            id: staff.id,
            name: staff.name,
          },
        });
      }

      cursor = addMinutes(cursor, slotStepMinutes);
    }
  }

  availableSlots.sort((a, b) => new Date(a.start_time).getTime() - new Date(b.start_time).getTime());

  const responseData = buildServiceResponse(
    serviceRecord,
    effectiveServiceDuration,
    serviceConfig,
    params,
    availableSlots,
  );

  return {
    data: responseData,
    message: availableSlots.length === 0 ? 'No available slots for the selected date.' : undefined,
  };
}

function buildServiceResponse(
  serviceRecord: typeof catalogItemsSchema.$inferSelect,
  durationMinutes: number,
  serviceConfig: CatalogConfig,
  params: ServiceAvailabilityInput,
  availableSlots: Slot[],
) {
  return {
    service: {
      id: serviceRecord.id,
      name: serviceRecord.name,
      duration_minutes: durationMinutes,
      price: extractNumber(serviceConfig.price),
      currency: extractCurrency(serviceConfig),
    },
    date: params.dateString,
    available_slots: availableSlots,
  };
}

function buildEmptyServiceResponse(
  serviceRecord: typeof catalogItemsSchema.$inferSelect,
  durationMinutes: number,
  serviceConfig: CatalogConfig,
  params: ServiceAvailabilityInput,
) {
  return buildServiceResponse(serviceRecord, durationMinutes, serviceConfig, params, []);
}

function extractCurrency(config: CatalogConfig): string | null {
  const currencyCandidates = [
    config.currency,
    config.priceCurrency,
    config.currencyCode,
    config.currency_code,
  ];

  for (const candidate of currencyCandidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim().toUpperCase();
    }
  }

  return null;
}

function buildBreakRanges(date: Date, start: unknown, end: unknown) {
  const startDate = combineDateTime(date, start);
  const endDate = combineDateTime(date, end);

  if (!startDate || !endDate || startDate >= endDate) {
    return [];
  }

  return [{ start: startDate, end: endDate }];
}

function findBusinessHour(config: AvailabilityConfig, date: Date) {
  const dayOfWeek = date.getUTCDay();
  return config?.business_hours?.find?.(entry => entry?.dayOfWeek === dayOfWeek) ?? null;
}

function combineDateTime(baseDate: Date, time: unknown): Date | null {
  if (!time) {
    return null;
  }

  if (time instanceof Date) {
    return new Date(
      Date.UTC(
        baseDate.getUTCFullYear(),
        baseDate.getUTCMonth(),
        baseDate.getUTCDate(),
        time.getUTCHours(),
        time.getUTCMinutes(),
        time.getUTCSeconds(),
      ),
    );
  }

  if (typeof time === 'string') {
    const [hoursStr, minutesStr = '0', secondsStr = '0'] = time.split(':');
    const hours = Number(hoursStr);
    const minutes = Number(minutesStr);
    const seconds = Number(secondsStr);

    if (Number.isNaN(hours) || Number.isNaN(minutes) || Number.isNaN(seconds)) {
      return null;
    }

    return new Date(
      Date.UTC(
        baseDate.getUTCFullYear(),
        baseDate.getUTCMonth(),
        baseDate.getUTCDate(),
        hours,
        minutes,
        seconds,
      ),
    );
  }

  return null;
}

function rangesOverlap(startA: Date, endA: Date, startB: Date, endB: Date) {
  return startA < endB && startB < endA;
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

function addMinutes(date: Date, minutes: number) {
  return new Date(date.getTime() + minutes * 60 * 1000);
}

function addDays(date: Date, days: number) {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

function startOfDay(date: Date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function maxDate(a: Date, b: Date) {
  return a > b ? a : b;
}

function minDate(a: Date, b: Date) {
  return a < b ? a : b;
}

function hasBlackoutConflict(config: AvailabilityConfig, date: Date) {
  const blackoutDates = config?.hotel_settings?.blackoutDates ?? [];
  if (!Array.isArray(blackoutDates) || blackoutDates.length === 0) {
    return false;
  }

  const dayStart = startOfDay(date);
  const dayEnd = addDays(dayStart, 1);

  return blackoutDates.some((range) => {
    if (!range?.dateFrom) {
      return false;
    }
    const rangeStart = parseDate(range.dateFrom);
    const rangeEnd = range.dateTo ? addDays(parseDate(range.dateTo), 1) : addDays(rangeStart, 1);

    return rangesOverlap(dayStart, dayEnd, rangeStart, rangeEnd);
  });
}

async function isHoliday(organizationId: number, date: Date) {
  const dayStart = startOfDay(date);
  const dayEnd = addDays(dayStart, 1);

  const result = await db
    .select({ date: holidaysSchema.date })
    .from(holidaysSchema)
    .where(
      and(
        eq(holidaysSchema.organizationId, organizationId),
        gte(holidaysSchema.date, dayStart),
        lt(holidaysSchema.date, dayEnd),
      ),
    );

  return result.length > 0;
}

function parseDate(value: string) {
  return new Date(`${value}T00:00:00.000Z`);
}
