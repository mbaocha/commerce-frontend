import {
  and,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  lt,
  lte,
  notInArray,
} from 'drizzle-orm';

import { clock } from '@/libs/clock';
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
import { NON_BLOCKING_SERVICE_SCHEDULE_STATUSES } from '@/services/schedulingLock';
import { expireServiceCheckoutHold } from '@/services/serviceCheckoutExpiry';
import { supportsAppointments } from '@/services/serviceScheduling';
import { getOrganizationTimezone } from '@/utils/whatsapp-formatting';

import {
  bookingHours,
  nextScheduleDate,
  scheduleDate,
  scheduleDayStart,
  scheduleInstants,
  scheduleIntervalFits,
  scheduleMinutes,
} from './scheduleTime';
import { extractCatalogCurrency } from './serviceBookingLifecycle';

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
  slot_interval_minutes: number;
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

const HOUR_IN_MS = 1000 * 60 * 60;
const MAX_SCAN_DAYS = 60;
const MAX_AVAILABLE_DATES = 3;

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

  if (!serviceRecord?.isActive || !supportsAppointments(serviceRecord.config)) {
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
        params.staffId === undefined ? undefined : eq(staffSchema.id, params.staffId),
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
          currency: extractCatalogCurrency(serviceConfig),
        },
        date: params.dateString,
        available_slots: [],
      },
    };
  }

  const staffIds = staffMembers.map(s => s.id);

  const timezone = await getOrganizationTimezone(params.organizationId);
  const now = clock.now();
  if (params.dateString) {
    // --- Single-day path ---
    const date = params.dateString;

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

    const dayStart = scheduleDayStart(date, timezone);
    const dayEnd = scheduleDayStart(nextScheduleDate(date), timezone);
    const conflicts = await fetchConflicts(params.organizationId, staffIds, dayStart, dayEnd);

    const availableSlots = computeSlotsForDay(
      date,
      staffMembers,
      staffOnLeave,
      conflicts,
      availabilityConfig,
      effectiveServiceDuration,
      slotStepMinutes,
      timezone,
      now,
    );

    return {
      data: buildServiceResponse(serviceRecord, effectiveServiceDuration, serviceConfig, params.dateString, availableSlots),
      message: availableSlots.length === 0 ? 'No available slots for the selected date.' : undefined,
    };
  }

  // Scan whole days until enough dates have slots or the scan horizon is reached.
  const scanStart = scheduleDate(now, timezone);
  const scanEnd = nextScheduleDate(scanStart, MAX_SCAN_DAYS);

  const [leaveRecords, allConflicts] = await Promise.all([
    fetchLeaveForRange(staffIds, scanStart, scanEnd),
    fetchConflicts(params.organizationId, staffIds, scheduleDayStart(scanStart, timezone), scheduleDayStart(scanEnd, timezone)),
  ]);

  const collected: Slot[] = [];
  let availableDates = 0;
  let currentDay = scanStart;

  while (availableDates < MAX_AVAILABLE_DATES && currentDay < scanEnd) {
    const businessHour = findBusinessHour(availabilityConfig, currentDay);
    const isOpen = businessHour && businessHour.isOpen !== false;
    const isBlackout = hasBlackoutConflict(availabilityConfig, currentDay);
    const isHol = isOpen && !isBlackout && await isHoliday(params.organizationId, currentDay);

    if (isOpen && !isBlackout && !isHol) {
      const dayStart = scheduleDayStart(currentDay, timezone);
      const dayEnd = scheduleDayStart(nextScheduleDate(currentDay), timezone);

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
        timezone,
        now,
      );

      if (slots.length > 0) {
        collected.push(...slots);
        availableDates += 1;
      }
    }

    currentDay = nextScheduleDate(currentDay);
  }

  const availableSlots = collected.sort(
    (a, b) => new Date(a.start_time).getTime() - new Date(b.start_time).getTime(),
  );

  return {
    data: buildServiceResponse(serviceRecord, effectiveServiceDuration, serviceConfig, null, availableSlots),
    message: availableSlots.length === 0 ? 'No available slots in the next 60 days.' : undefined,
  };
}

async function fetchLeaveForRange(
  staffIds: number[],
  from: string,
  to: string,
) {
  if (staffIds.length === 0) {
    return [];
  }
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
  if (staffIds.length === 0) {
    return [];
  }
  const rows = await db
    .select({
      id: bookingsSchema.id,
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
        notInArray(bookingsSchema.status, [...NON_BLOCKING_SERVICE_SCHEDULE_STATUSES]),
        lt(bookingsSchema.startsAt, to),
        gt(bookingsSchema.endsAt, from),
      ),
    );
  const conflicts: Array<{ staffId: number; start: Date; end: Date }> = [];
  for (const row of rows) {
    if (!row.staffId || !row.start || !row.end) {
      continue;
    }
    if (await expireServiceCheckoutHold({ ...row, meta: row.meta ?? {} })) {
      continue;
    }
    conflicts.push({ staffId: row.staffId, start: row.start, end: row.end });
  }
  return conflicts;
}

function computeSlotsForDay(
  date: string,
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
  serviceDuration: number,
  slotStepMinutes: number,
  timezone: string,
  now: Date,
): Slot[] {
  const businessHour = findBusinessHour(availabilityConfig, date);
  const open = scheduleMinutes(businessHour?.startTime);
  const close = scheduleMinutes(businessHour?.endTime);
  if (open === null || close === null || open >= close) {
    return [];
  }

  const earliest = bookingHours(availabilityConfig.booking_rules?.earliestBookingHours);
  const latest = bookingHours(availabilityConfig.booking_rules?.latestBookingHours);
  const slots: Slot[] = [];
  for (const staff of staffMembers) {
    if (staffOnLeave.has(staff.id)) {
      continue;
    }
    const workStart = Math.max(open, scheduleMinutes(staff.workStartTime) ?? open);
    const workEnd = Math.min(close, scheduleMinutes(staff.workEndTime) ?? close);
    const breakStart = scheduleMinutes(staff.breakStartTime);
    const breakEnd = scheduleMinutes(staff.breakEndTime);
    const staffConflicts = conflicts.filter(conflict => conflict.staffId === staff.id);
    for (let minute = workStart; minute < workEnd; minute += slotStepMinutes) {
      const clock = new Date(Math.round(minute * 60000)).toISOString().slice(11, 19);
      for (const start of scheduleInstants(date, clock, timezone)) {
        const end = new Date(start.getTime() + serviceDuration * 60000);
        const advanceHours = (start.getTime() - now.getTime()) / HOUR_IN_MS;
        if ((advanceHours < (earliest ?? 0))
          || (latest !== null && latest > 0 && advanceHours > latest)) {
          continue;
        }
        if (!scheduleIntervalFits(start, end, date, timezone, workStart, workEnd, breakStart, breakEnd)) {
          continue;
        }
        if (staffConflicts.some(conflict => rangesOverlap(start, end, conflict.start, conflict.end))) {
          continue;
        }
        slots.push({
          slot_interval_minutes: slotStepMinutes,
          start_time: start.toISOString(),
          end_time: end.toISOString(),
          staff: { id: staff.id, name: staff.name },
        });
      }
    }
  }
  return slots.sort((a, b) => a.start_time.localeCompare(b.start_time));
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
      currency: extractCatalogCurrency(serviceConfig),
    },
    date: dateString,
    available_slots: availableSlots,
  };
}

function findBusinessHour(config: AvailabilityConfig, date: string) {
  const dayOfWeek = new Date(`${date}T00:00:00Z`).getUTCDay();
  return config.business_hours?.find(entry => entry?.dayOfWeek === dayOfWeek);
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

function hasBlackoutConflict(config: AvailabilityConfig, date: string): boolean {
  return (config.hotel_settings?.blackoutDates ?? []).some(
    range => range?.dateFrom && range.dateFrom <= date && date <= (range.dateTo || range.dateFrom),
  );
}

async function isHoliday(organizationId: number, date: string): Promise<boolean> {
  const result = await db
    .select({ date: holidaysSchema.date })
    .from(holidaysSchema)
    .where(and(eq(holidaysSchema.organizationId, organizationId), eq(holidaysSchema.date, date)));
  return result.length > 0;
}
