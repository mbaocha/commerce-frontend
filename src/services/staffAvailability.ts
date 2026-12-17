import { formatInTimeZone } from 'date-fns-tz';
import { and, eq, gt, gte, inArray, isNotNull, lt, lte, notInArray } from 'drizzle-orm';

import { clock } from '@/libs/clock';
import { db } from '@/libs/DB';
import type { StaffAvailabilityQueryInput } from '@/libs/validation/staff-availability';
import {
  bookingsSchema,
  catalogItemsSchema,
  holidaysSchema,
  staffLeaveSchema,
  staffSchema,
  staffServicesSchema,
} from '@/models/Schema';
import { supportsAppointments } from '@/services/serviceScheduling';
import { formatAvailabilitySlots, getOrganizationTimezone } from '@/utils/whatsapp-formatting';

import { getAvailabilitySettings } from './availabilitySettings';
import { bookingHours, nextScheduleDate, scheduleDayStart, scheduleInstants, scheduleIntervalFits, scheduleMinutes } from './scheduleTime';
import { NON_BLOCKING_SERVICE_SCHEDULE_STATUSES } from './schedulingLock';

const BOOKED_SLOT_DETAIL_STATUSES = ['upcoming', 'confirmed', 'pending'];

type TimeSlot = {
  start_time: string; // HH:MM format
  end_time: string; // HH:MM format
  duration_minutes: number;
};

type BookedSlot = {
  start_time: string; // HH:MM format
  end_time: string; // HH:MM format
  duration_minutes: number;
  booking_code: string;
  service_name: string | null;
};

type StaffAvailabilityResult = {
  date: string;
  service_duration_minutes: number | null;
  staff: Array<{
    id: number;
    name: string;
    role: string;
    formatted?: string;
    formatted_slots?: ReturnType<typeof formatAvailabilitySlots>['slots'];
    is_available: boolean;
    work_schedule: {
      work_start_time: string | null;
      work_end_time: string | null;
      break_start_time: string | null;
      break_end_time: string | null;
    };
    availability: {
      is_on_leave: boolean;
      available_slots: TimeSlot[];
      booked_slots: BookedSlot[];
    };
  }>;
  total_available: number;
  total_staff: number;
};

function calculateDurationMinutes(start: Date, end: Date): number {
  return Math.round((end.getTime() - start.getTime()) / 60000);
}

export async function getStaffAvailability(
  input: StaffAvailabilityQueryInput,
  formatWhatsApp = false,
): Promise<StaffAvailabilityResult> {
  // Get service duration if service_id provided
  let serviceDurationMinutes: number | null = null;

  if (input.serviceId) {
    const [service] = await db
      .select()
      .from(catalogItemsSchema)
      .where(
        and(
          eq(catalogItemsSchema.id, input.serviceId),
          eq(catalogItemsSchema.organizationId, input.organizationId),
          eq(catalogItemsSchema.type, 'service'),
        ),
      )
      .limit(1);

    if (!service?.isActive || !supportsAppointments(service.config)) {
      return { date: input.dateString, service_duration_minutes: null, staff: [], total_available: 0, total_staff: 0 };
    }
    const config = service.config;
    serviceDurationMinutes = Number(config.durationMinutes ?? config.duration_minutes ?? config.duration) || 60;
  }

  const durationMinutes = serviceDurationMinutes ?? input.durationMinutes;

  // Get availability settings
  const settings = await getAvailabilitySettings(input.organizationId);
  const availabilityConfig = settings?.config;

  // Get business hours for the date
  const timezone = await getOrganizationTimezone(input.organizationId);
  const date = input.dateString;
  const dayOfWeek = new Date(`${date}T00:00:00Z`).getUTCDay();
  const businessHour = availabilityConfig?.business_hours?.find(bh => bh.dayOfWeek === dayOfWeek);
  const [holiday] = await db.select({ date: holidaysSchema.date }).from(holidaysSchema)
    .where(and(eq(holidaysSchema.organizationId, input.organizationId), eq(holidaysSchema.date, date))).limit(1);
  const blackout = (availabilityConfig?.hotel_settings?.blackoutDates ?? []).some(
    range => range?.dateFrom && range.dateFrom <= date && date <= (range.dateTo || range.dateFrom),
  );
  const now = clock.now().getTime();
  const earliest = (bookingHours(availabilityConfig?.booking_rules?.earliestBookingHours) ?? 0) * 3600000;
  const latest = (bookingHours(availabilityConfig?.booking_rules?.latestBookingHours) ?? 0) * 3600000;
  const businessStartTime = businessHour?.isOpen ? businessHour.startTime : null;
  const businessEndTime = businessHour?.isOpen ? businessHour.endTime : null;

  // Get staff members - filter by service if serviceId provided, otherwise get all available staff
  const baseConditions = [
    eq(staffSchema.organizationId, input.organizationId),
    eq(staffSchema.isAvailable, true),
  ];

  let allStaff;
  if (input.serviceId) {
    // Get staff assigned to this specific service
    allStaff = await db
      .select({
        id: staffSchema.id,
        name: staffSchema.name,
        organizationId: staffSchema.organizationId,
        isAvailable: staffSchema.isAvailable,
        workStartTime: staffSchema.workStartTime,
        workEndTime: staffSchema.workEndTime,
        breakStartTime: staffSchema.breakStartTime,
        breakEndTime: staffSchema.breakEndTime,
        role: staffSchema.role, // Keep for backward compatibility
      })
      .from(staffSchema)
      .innerJoin(staffServicesSchema, eq(staffSchema.id, staffServicesSchema.staffId))
      .where(
        and(
          ...baseConditions,
          eq(staffServicesSchema.serviceId, input.serviceId),
        ),
      );
  } else {
    // Get all available staff (no service filter)
    allStaff = await db.select().from(staffSchema).where(and(...baseConditions));
  }
  const staffIds = allStaff.map(s => s.id);

  // Get leave records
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
          lte(staffLeaveSchema.startDate, date),
          gte(staffLeaveSchema.endDate, date),
        ),
      )
    : [];

  const staffOnLeave = new Set(leaveRecords.map(r => r.staffId));

  // Get bookings for the date
  const dayStart = scheduleDayStart(date, timezone);
  const dayEnd = scheduleDayStart(nextScheduleDate(date), timezone);

  const bookings = staffIds.length
    ? await db
      .select({
        staffId: bookingsSchema.staffId,
        startsAt: bookingsSchema.startsAt,
        endsAt: bookingsSchema.endsAt,
        status: bookingsSchema.status,
        bookingCode: bookingsSchema.bookingCode,
        catalogItemId: bookingsSchema.catalogItemId,
      })
      .from(bookingsSchema)
      .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
      .where(
        and(
          eq(bookingsSchema.organizationId, input.organizationId),
          eq(bookingsSchema.bookingType, 'service'),
          isNotNull(bookingsSchema.staffId),
          inArray(bookingsSchema.staffId, staffIds),
          notInArray(bookingsSchema.status, [...NON_BLOCKING_SERVICE_SCHEDULE_STATUSES]),
          lt(bookingsSchema.startsAt, dayEnd),
          gt(bookingsSchema.endsAt, dayStart),
        ),
      )
    : [];

  // Group bookings by staff
  const bookingsByStaff = new Map<number, typeof bookings>();
  for (const booking of bookings) {
    if (!booking.staffId) {
      continue;
    }
    const list = bookingsByStaff.get(booking.staffId) ?? [];
    list.push(booking);
    bookingsByStaff.set(booking.staffId, list);
  }

  // Get service names for bookings
  const catalogItemIds = [...new Set(bookings.map(b => b.catalogItemId))];
  const catalogItems = catalogItemIds.length
    ? await db
      .select({
        id: catalogItemsSchema.id,
        name: catalogItemsSchema.name,
      })
      .from(catalogItemsSchema)
      .where(inArray(catalogItemsSchema.id, catalogItemIds))
    : [];

  const serviceNamesByItemId = new Map(catalogItems.map(item => [item.id, item.name]));

  // Build staff availability
  const staffResults: StaffAvailabilityResult['staff'] = [];

  for (const staff of allStaff) {
    const isOnLeave = staffOnLeave.has(staff.id);
    const staffBookings = (bookingsByStaff.get(staff.id) ?? []).sort(
      (a, b) => a.startsAt.getTime() - b.startsAt.getTime(),
    );

    // Calculate available slots
    const availableSlots: TimeSlot[] = [];
    const bookedSlots: BookedSlot[] = staffBookings
      .filter(booking => BOOKED_SLOT_DETAIL_STATUSES.includes(booking.status))
      .map(booking => ({
        start_time: formatInTimeZone(booking.startsAt, timezone, 'HH:mm'),
        end_time: formatInTimeZone(booking.endsAt, timezone, 'HH:mm'),
        duration_minutes: calculateDurationMinutes(booking.startsAt, booking.endsAt),
        booking_code: booking.bookingCode ?? '',
        service_name: serviceNamesByItemId.get(booking.catalogItemId) ?? null,
      }));

    const offers: Array<{ start_time: string; end_time: string; staff: { id: number; name: string } }> = [];
    const businessStart = scheduleMinutes(businessStartTime);
    const businessEnd = scheduleMinutes(businessEndTime);
    if (!isOnLeave && !holiday && !blackout && businessStart !== null && businessEnd !== null) {
      const open = Math.max(businessStart, scheduleMinutes(staff.workStartTime) ?? businessStart);
      const close = Math.min(businessEnd, scheduleMinutes(staff.workEndTime) ?? businessEnd);
      const breakStart = scheduleMinutes(staff.breakStartTime);
      const breakEnd = scheduleMinutes(staff.breakEndTime);
      for (let minute = open; minute < close; minute += 15) {
        const time = new Date(Math.round(minute * 60000)).toISOString().slice(11, 19);
        for (const start of scheduleInstants(date, time, timezone)) {
          const advance = start.getTime() - now;
          if (advance < earliest || (latest > 0 && advance > latest)) {
            continue;
          }
          const end = new Date(start.getTime() + durationMinutes * 60000);
          if (!scheduleIntervalFits(start, end, date, timezone, open, close, breakStart, breakEnd)) {
            continue;
          }
          if (staffBookings.some(booking => start < booking.endsAt && booking.startsAt < end)) {
            continue;
          }
          const startLabel = formatInTimeZone(start, timezone, 'HH:mm');
          const endLabel = formatInTimeZone(end, timezone, 'HH:mm');
          if ((input.timeFrom && startLabel < input.timeFrom) || (input.timeTo && endLabel > input.timeTo)) {
            continue;
          }
          offers.push({
            start_time: start.toISOString(),
            end_time: end.toISOString(),
            staff: { id: staff.id, name: staff.name },
          });
        }
      }
    }
    offers.sort((a, b) => a.start_time.localeCompare(b.start_time));
    for (const offer of offers) {
      availableSlots.push({
        start_time: formatInTimeZone(offer.start_time, timezone, 'HH:mm'),
        end_time: formatInTimeZone(offer.end_time, timezone, 'HH:mm'),
        duration_minutes: durationMinutes,
      });
    }
    const formatted = formatWhatsApp ? formatAvailabilitySlots(offers, date, timezone, staff.name) : null;

    staffResults.push({
      id: staff.id,
      name: staff.name,
      ...(formatted ? { formatted: formatted.formatted, formatted_slots: formatted.slots } : {}),
      role: staff.role || '', // Keep for backward compatibility but can be empty
      is_available: staff.isAvailable,
      work_schedule: {
        work_start_time: staff.workStartTime,
        work_end_time: staff.workEndTime,
        break_start_time: staff.breakStartTime,
        break_end_time: staff.breakEndTime,
      },
      availability: {
        is_on_leave: isOnLeave,
        available_slots: availableSlots,
        booked_slots: bookedSlots,
      },
    });
  }

  const availableCount = staffResults.filter(s => !s.availability.is_on_leave && s.is_available).length;

  return {
    date: input.dateString,
    service_duration_minutes: serviceDurationMinutes,
    staff: staffResults,
    total_available: availableCount,
    total_staff: staffResults.length,
  };
}
