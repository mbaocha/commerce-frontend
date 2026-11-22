import { addDays, startOfDay } from 'date-fns';
import { and, eq, gt, gte, inArray, isNotNull, lt, lte } from 'drizzle-orm';

import { db } from '@/libs/DB';
import type { StaffAvailabilityQueryInput } from '@/libs/validation/staff-availability';
import {
  bookingsSchema,
  catalogItemsSchema,
  staffLeaveSchema,
  staffSchema,
  staffServicesSchema,
} from '@/models/Schema';

import { getAvailabilitySettings } from './availabilitySettings';

const ACTIVE_SERVICE_BOOKING_STATUSES = ['upcoming', 'confirmed', 'pending'];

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

function formatTime(date: Date): string {
  const hours = date.getHours().toString().padStart(2, '0');
  const minutes = date.getMinutes().toString().padStart(2, '0');
  return `${hours}:${minutes}`;
}

function calculateDurationMinutes(start: Date, end: Date): number {
  return Math.round((end.getTime() - start.getTime()) / (1000 * 60));
}

function combineDateTime(date: Date, time: string | null): Date | null {
  if (!time) {
    return null;
  }
  const [hours, minutes] = time.split(':').map(Number);
  const result = new Date(date);
  result.setHours(hours, minutes, 0, 0);
  return result;
}

function rangesOverlap(start1: Date, end1: Date, start2: Date, end2: Date): boolean {
  return start1 < end2 && start2 < end1;
}

function buildBreakRanges(
  date: Date,
  breakStart: string | null,
  breakEnd: string | null,
): Array<{ start: Date; end: Date }> {
  if (!breakStart || !breakEnd) {
    return [];
  }
  const start = combineDateTime(date, breakStart);
  const end = combineDateTime(date, breakEnd);
  if (!start || !end || start >= end) {
    return [];
  }
  return [{ start, end }];
}

export async function getStaffAvailability(
  input: StaffAvailabilityQueryInput,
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

    if (service) {
      const config = (service.config ?? {}) as Record<string, any>;
      serviceDurationMinutes
        = Number(config.durationMinutes ?? config.duration_minutes ?? config.duration) || 60;
    }
  }

  const durationMinutes = serviceDurationMinutes ?? input.durationMinutes;

  // Get availability settings
  const settings = await getAvailabilitySettings(input.organizationId);
  const availabilityConfig = settings?.config;

  // Get business hours for the date
  const dayOfWeek = input.date.getDay();
  const businessHour = availabilityConfig?.business_hours?.find(bh => bh.dayOfWeek === dayOfWeek);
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
          lte(staffLeaveSchema.startDate, input.date),
          gte(staffLeaveSchema.endDate, input.date),
        ),
      )
    : [];

  const staffOnLeave = new Set(leaveRecords.map(r => r.staffId));

  // Get bookings for the date
  const dayStart = startOfDay(input.date);
  const dayEnd = addDays(dayStart, 1);

  const bookings = staffIds.length
    ? await db
      .select({
        staffId: bookingsSchema.staffId,
        startsAt: bookingsSchema.startsAt,
        endsAt: bookingsSchema.endsAt,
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
          inArray(bookingsSchema.status, ACTIVE_SERVICE_BOOKING_STATUSES),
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
    const staffBookings = bookingsByStaff.get(staff.id) ?? [];

    // Calculate available slots
    const availableSlots: TimeSlot[] = [];
    const bookedSlots: BookedSlot[] = staffBookings.map(booking => ({
      start_time: formatTime(booking.startsAt),
      end_time: formatTime(booking.endsAt),
      duration_minutes: calculateDurationMinutes(booking.startsAt, booking.endsAt),
      booking_code: booking.bookingCode ?? '',
      service_name: serviceNamesByItemId.get(booking.catalogItemId) ?? null,
    }));

    if (!isOnLeave && businessStartTime && businessEndTime) {
      const staffStart = combineDateTime(input.date, staff.workStartTime ?? null);
      const staffEnd = combineDateTime(input.date, staff.workEndTime ?? null);
      const businessStart = combineDateTime(input.date, businessStartTime);
      const businessEnd = combineDateTime(input.date, businessEndTime);

      if (staffStart && staffEnd && businessStart && businessEnd) {
        const windowStart = staffStart > businessStart ? staffStart : businessStart;
        const windowEnd = staffEnd < businessEnd ? staffEnd : businessEnd;

        if (windowStart < windowEnd) {
          const breaks = buildBreakRanges(input.date, staff.breakStartTime ?? null, staff.breakEndTime ?? null);
          const conflicts = staffBookings.map(b => ({ start: b.startsAt, end: b.endsAt }));

          let cursor = new Date(windowStart);

          while (true) {
            const slotStart = new Date(cursor);
            const slotEnd = new Date(slotStart.getTime() + durationMinutes * 60 * 1000);

            if (slotEnd > windowEnd) {
              break;
            }

            // Check break overlap
            const overlapsBreak = breaks.some(range =>
              rangesOverlap(slotStart, slotEnd, range.start, range.end),
            );

            // Check booking conflict
            const overlapsConflict = conflicts.some(range =>
              rangesOverlap(slotStart, slotEnd, range.start, range.end),
            );

            // Apply time filters
            const slotStartTime = formatTime(slotStart);
            const slotEndTime = formatTime(slotEnd);
            const withinTimeFilter
              = (!input.timeFrom || slotStartTime >= input.timeFrom)
              && (!input.timeTo || slotEndTime <= input.timeTo);

            if (!overlapsBreak && !overlapsConflict && withinTimeFilter) {
              availableSlots.push({
                start_time: slotStartTime,
                end_time: slotEndTime,
                duration_minutes: durationMinutes,
              });
            }

            cursor = new Date(slotStart.getTime() + 15 * 60 * 1000); // 15-minute increments
          }
        }
      }
    }

    staffResults.push({
      id: staff.id,
      name: staff.name,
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
