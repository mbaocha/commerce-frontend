import {
  and,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  lt,
  lte,
} from 'drizzle-orm';

import { db } from '@/libs/DB';
import type { ServiceAvailabilityInput } from '@/libs/validation/availability';
import {
  availabilitySettingsSchema,
  bookingsSchema,
  catalogItemsSchema,
  holidaysSchema,
  staffLeaveSchema,
  staffSchema,
  staffServicesSchema,
} from '@/models/Schema';
import {
  parseServiceHoldExpiresAt,
  serviceBookingBlocksAvailability,
} from '@/services/serviceBookingLifecycle';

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

export const SERVICE_AVAILABILITY_VIOLATION_CODE = {
  BUSINESS_CLOSED: 'BUSINESS_CLOSED',
} as const;

export type ServiceAvailabilityViolationCode =
  (typeof SERVICE_AVAILABILITY_VIOLATION_CODE)[keyof typeof SERVICE_AVAILABILITY_VIOLATION_CODE];

export type ServiceAvailabilityViolation = {
  message: string;
  code?: ServiceAvailabilityViolationCode;
};

export type ServiceAvailabilityResult =
  | {
    violation: ServiceAvailabilityViolation;
  }
  | {
    message?: string;
    data: {
      service: ServiceInfo;
      date: string | null;
      available_slots: Slot[];
    };
  };

const ACTIVE_SERVICE_BOOKING_STATUSES = ['pending', 'confirmed', 'upcoming'] as const;
const HOUR_IN_MS = 1000 * 60 * 60;
const MAX_SCAN_DAYS = 60;
const MULTI_DAY_SLOT_LIMIT = 20;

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
    return { violation: { message: 'Service not found or inactive.' } };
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
    return { violation: { message: 'Availability settings not configured for this organization.' } };
  }

  const availabilityConfig = settings.config as AvailabilityConfig;

  const staffMembers = await db
    .select({
      id: staffSchema.id,
      name: staffSchema.name,
      organizationId: staffSchema.organizationId,
      isAvailable: staffSchema.isAvailable,
      workStartTime: staffSchema.workStartTime,
      workEndTime: staffSchema.workEndTime,
      breakStartTime: staffSchema.breakStartTime,
      breakEndTime: staffSchema.breakEndTime,
    })
    .from(staffSchema)
    .innerJoin(staffServicesSchema, eq(staffSchema.id, staffServicesSchema.staffId))
    .where(
      and(
        eq(staffSchema.organizationId, params.organizationId),
        eq(staffSchema.isAvailable, true),
        eq(staffServicesSchema.serviceId, params.serviceId),
      ),
    );

  if (staffMembers.length === 0) {
    return {
      message: 'No available staff for this service.',
      data: {
        service: {
          id: serviceRecord.id,
          name: serviceRecord.name,
          duration_minutes: effectiveServiceDuration,
          price: extractNumber(serviceConfig.price),
          currency: extractCurrency(serviceConfig),
        },
        date: params.dateString,
        available_slots: [],
      },
    };
  }

  const staffIds = staffMembers.map(s => s.id);

  if (params.date) {
    // --- Single-day path ---
    const date = params.date;

    const businessHour = findBusinessHour(availabilityConfig, date);
    if (!businessHour || businessHour.isOpen === false) {
      return {
        violation: {
          message: 'Business is closed on the selected date.',
          code: SERVICE_AVAILABILITY_VIOLATION_CODE.BUSINESS_CLOSED,
        },
      };
    }
    if (hasBlackoutConflict(availabilityConfig, date)) {
      return { violation: { message: 'Selected date falls within blackout dates.' } };
    }
    if (await isHoliday(params.organizationId, date)) {
      return { violation: { message: 'Selected date is marked as a holiday.' } };
    }

    const leaveRecords = await fetchLeaveForRange(staffIds, date, date);
    const staffOnLeave = new Set(leaveRecords.map(r => r.staffId));

    const dayStart = startOfDay(date);
    const dayEnd = addDays(dayStart, 1);
    const conflicts = await fetchConflicts(params.organizationId, staffIds, dayStart, dayEnd);

    const availableSlots = computeSlotsForDay(
      date,
      staffMembers,
      staffOnLeave,
      conflicts,
      availabilityConfig,
      effectiveServiceDuration,
      slotStepMinutes,
    );

    return {
      data: buildServiceResponse(serviceRecord, effectiveServiceDuration, serviceConfig, params.dateString, availableSlots),
      message: availableSlots.length === 0 ? 'No available slots for the selected date.' : undefined,
    };
  }

  // --- Multi-day path: scan forward up to MAX_SCAN_DAYS, return first MULTI_DAY_SLOT_LIMIT slots ---
  const scanStart = startOfDay(new Date());
  const scanEnd = addDays(scanStart, MAX_SCAN_DAYS);

  const [leaveRecords, allConflicts] = await Promise.all([
    fetchLeaveForRange(staffIds, scanStart, scanEnd),
    fetchConflicts(params.organizationId, staffIds, scanStart, scanEnd),
  ]);

  const collected: Slot[] = [];
  let currentDay = scanStart;

  while (collected.length < MULTI_DAY_SLOT_LIMIT && currentDay < scanEnd) {
    const businessHour = findBusinessHour(availabilityConfig, currentDay);
    const isOpen = businessHour && businessHour.isOpen !== false;
    const isBlackout = hasBlackoutConflict(availabilityConfig, currentDay);
    const isHol = isOpen && !isBlackout && await isHoliday(params.organizationId, currentDay);

    if (isOpen && !isBlackout && !isHol) {
      const dayStart = startOfDay(currentDay);
      const dayEnd = addDays(dayStart, 1);

      const staffOnLeaveToday = new Set(
        leaveRecords
          .filter(r => r.startDate <= currentDay && r.endDate >= currentDay)
          .map(r => r.staffId),
      );
      const dayConflicts = allConflicts.filter(
        c => c.start < dayEnd && c.end > dayStart,
      );

      const slots = computeSlotsForDay(
        currentDay,
        staffMembers,
        staffOnLeaveToday,
        dayConflicts,
        availabilityConfig,
        effectiveServiceDuration,
        slotStepMinutes,
      );

      collected.push(...slots);
    }

    currentDay = addDays(currentDay, 1);
  }

  const availableSlots = collected
    .sort((a, b) => new Date(a.start_time).getTime() - new Date(b.start_time).getTime())
    .slice(0, MULTI_DAY_SLOT_LIMIT);

  return {
    data: buildServiceResponse(serviceRecord, effectiveServiceDuration, serviceConfig, null, availableSlots),
    message: availableSlots.length === 0 ? 'No available slots in the next 60 days.' : undefined,
  };
}

async function fetchLeaveForRange(
  staffIds: number[],
  from: Date,
  to: Date,
) {
  if (staffIds.length === 0) return [];
  return db
    .select({
      staffId: staffLeaveSchema.staffId,
      startDate: staffLeaveSchema.startDate,
      endDate: staffLeaveSchema.endDate,
    })
    .from(staffLeaveSchema)
    .where(
      and(
        inArray(staffLeaveSchema.staffId, staffIds),
        lte(staffLeaveSchema.startDate, to),
        gte(staffLeaveSchema.endDate, from),
      ),
    );
}

async function fetchConflicts(
  organizationId: number,
  staffIds: number[],
  from: Date,
  to: Date,
) {
  if (staffIds.length === 0) return [];
  const rows = await db
    .select({
      staffId: bookingsSchema.staffId,
      start: bookingsSchema.startsAt,
      end: bookingsSchema.endsAt,
      status: bookingsSchema.status,
      meta: bookingsSchema.meta,
      createdAt: bookingsSchema.createdAt,
    })
    .from(bookingsSchema)
    .where(
      and(
        eq(bookingsSchema.organizationId, organizationId),
        eq(bookingsSchema.bookingType, 'service'),
        isNotNull(bookingsSchema.staffId),
        inArray(bookingsSchema.staffId, staffIds),
        inArray(bookingsSchema.status, ACTIVE_SERVICE_BOOKING_STATUSES),
        lt(bookingsSchema.startsAt, to),
        gt(bookingsSchema.endsAt, from),
      ),
    );
  return rows
    .filter((r) => {
      if (!r.staffId || !r.start || !r.end) {
        return false;
      }
      const meta = (r.meta ?? {}) as Record<string, unknown>;
      const holdExpiresAt = parseServiceHoldExpiresAt(meta);
      return serviceBookingBlocksAvailability(r.status, holdExpiresAt, r.createdAt);
    })
    .map(r => ({
      staffId: r.staffId as number,
      start: r.start as Date,
      end: r.end as Date,
    }));
}

function computeSlotsForDay(
  date: Date,
  staffMembers: Array<{
    id: number;
    name: string;
    workStartTime: unknown;
    workEndTime: unknown;
    breakStartTime: unknown;
    breakEndTime: unknown;
  }>,
  staffOnLeave: Set<number>,
  conflicts: Array<{ staffId: number; start: Date; end: Date }>,
  availabilityConfig: AvailabilityConfig,
  effectiveServiceDuration: number,
  slotStepMinutes: number,
): Slot[] {
  const businessHour = findBusinessHour(availabilityConfig, date);
  if (!businessHour) return [];

  const businessStart = combineDateTime(date, businessHour.startTime);
  const businessEnd = combineDateTime(date, businessHour.endTime);

  if (!businessStart || !businessEnd || businessStart >= businessEnd) return [];

  const earliestBooking = extractNumber(availabilityConfig?.booking_rules?.earliestBookingHours);
  const latestBooking = extractNumber(availabilityConfig?.booking_rules?.latestBookingHours);
  const now = new Date();
  const slots: Slot[] = [];

  const conflictMap = new Map<number, Array<{ start: Date; end: Date }>>();
  for (const c of conflicts) {
    const list = conflictMap.get(c.staffId) ?? [];
    list.push({ start: c.start, end: c.end });
    conflictMap.set(c.staffId, list);
  }

  for (const staff of staffMembers) {
    if (staffOnLeave.has(staff.id)) continue;

    const staffStart = combineDateTime(date, staff.workStartTime ?? null) ?? businessStart;
    const staffEnd = combineDateTime(date, staff.workEndTime ?? null) ?? businessEnd;

    const windowStart = maxDate(businessStart, staffStart);
    const windowEnd = minDate(businessEnd, staffEnd);

    if (windowStart >= windowEnd) continue;

    const breaks = buildBreakRanges(date, staff.breakStartTime, staff.breakEndTime);
    const staffConflicts = conflictMap.get(staff.id) ?? [];
    let cursor = new Date(windowStart);

    while (true) {
      const slotStart = new Date(cursor);
      const slotEnd = addMinutes(slotStart, effectiveServiceDuration);
      if (slotEnd > windowEnd) break;

      const diffHours = (slotStart.getTime() - now.getTime()) / HOUR_IN_MS;
      if (earliestBooking !== null && diffHours < earliestBooking) {
        cursor = addMinutes(cursor, slotStepMinutes);
        continue;
      }
      if (latestBooking !== null && latestBooking > 0 && diffHours > latestBooking) {
        cursor = addMinutes(cursor, slotStepMinutes);
        continue;
      }
      if (breaks.some(r => rangesOverlap(slotStart, slotEnd, r.start, r.end))) {
        cursor = addMinutes(cursor, slotStepMinutes);
        continue;
      }
      if (!staffConflicts.some(r => rangesOverlap(slotStart, slotEnd, r.start, r.end))) {
        slots.push({
          start_time: slotStart.toISOString(),
          end_time: slotEnd.toISOString(),
          staff: { id: staff.id, name: staff.name },
        });
      }
      cursor = addMinutes(cursor, slotStepMinutes);
    }
  }

  return slots;
}

function buildServiceResponse(
  serviceRecord: typeof catalogItemsSchema.$inferSelect,
  durationMinutes: number,
  serviceConfig: CatalogConfig,
  dateString: string | null,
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
    date: dateString,
    available_slots: availableSlots,
  };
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
