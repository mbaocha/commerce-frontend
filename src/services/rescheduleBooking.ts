import { and, eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import {
  bookingsSchema,
  staffSchema,
  staffServicesSchema,
} from '@/models/Schema';
import { getAvailabilitySettings } from './availabilitySettings';
import { getOrganizationTimezone } from '@/utils/whatsapp-formatting';

import { acquireServiceStaffSchedulingLocks } from './schedulingLock';
import { validateServiceStaffInterval } from './serviceIntervalValidation';

const MODIFIABLE_STATUSES = ['upcoming', 'confirmed', 'pending'];
const DEFAULT_MIN_RESCHEDULE_NOTICE_MINUTES = 60;

export type RescheduleBookingResult = {
  booking: {
    id: number;
    booking_code: string;
    status: string;
    starts_at: Date;
    ends_at: Date;
    previous_starts_at?: Date;
    previous_ends_at?: Date;
    staff_name: string | null;
    previous_staff_name?: string | null;
  };
  changes: Array<{
    field: string;
    old_value: string | number | null;
    new_value: string | number | null;
  }>;
};

export type RescheduleBookingError =
  | { type: 'booking_not_found' }
  | { type: 'booking_not_modifiable'; message: string }
  | { type: 'validation_error'; message: string }
  | { type: 'conflict'; message: string }
  | { type: 'min_reschedule_notice'; message: string; requiredMinutes: number };

export async function rescheduleBooking(
  organizationId: number,
  bookingCode: string,
  updates: {
    startsAt?: Date;
    endsAt?: Date;
    staffId?: number;
    notes?: string;
  },
): Promise<{ success: true; data: RescheduleBookingResult } | { success: false; error: RescheduleBookingError }> {
  // Get booking
  const [booking] = await db.select().from(bookingsSchema).where(and(
    eq(bookingsSchema.organizationId, organizationId),
    eq(bookingsSchema.bookingCode, bookingCode),
  )).limit(1);

  if (!booking) {
    return { success: false, error: { type: 'booking_not_found' } };
  }

  // Check if booking is modifiable
  const normalizedStatus = booking.status.toLowerCase();
  if (!MODIFIABLE_STATUSES.includes(normalizedStatus)) {
    return {
      success: false,
      error: {
        type: 'booking_not_modifiable',
        message: `Booking cannot be modified. Current status: ${booking.status}`,
      },
    };
  }

  // Get availability settings for min reschedule notice
  const settings = await getAvailabilitySettings(organizationId);
  const reschedulePolicy = settings?.config?.rescheduling_policy;
  const minRescheduleNoticeMinutes =
    reschedulePolicy?.rescheduleBeforeHours
      ? reschedulePolicy.rescheduleBeforeHours * 60
      : DEFAULT_MIN_RESCHEDULE_NOTICE_MINUTES;

  // Validate min reschedule notice if starts_at is being changed
  if (updates.startsAt) {
    const now = new Date();
    const timeDiffMinutes = (updates.startsAt.getTime() - now.getTime()) / (1000 * 60);

    if (timeDiffMinutes < minRescheduleNoticeMinutes) {
      return {
        success: false,
        error: {
          type: 'min_reschedule_notice',
          message: `Rescheduling requires at least ${minRescheduleNoticeMinutes} minutes notice. New time is too soon.`,
          requiredMinutes: minRescheduleNoticeMinutes,
        },
      };
    }
  }

  // Track changes
  const changes: RescheduleBookingResult['changes'] = [];
  const previousStartsAt = booking.startsAt;
  const previousEndsAt = booking.endsAt;
  const previousStaffId = booking.staffId;

  const startsAt = updates.startsAt ?? booking.startsAt;
  const endsAt = updates.endsAt ?? booking.endsAt;
  const staffId = updates.staffId ?? booking.staffId;
  const serviceIntervalChanged = booking.bookingType === 'service' && (
    startsAt.getTime() !== booking.startsAt.getTime()
    || endsAt.getTime() !== booking.endsAt.getTime()
    || staffId !== booking.staffId
  );
  if (serviceIntervalChanged && !staffId) {
    return { success: false, error: { type: 'validation_error', message: 'Assigned staff is required.' } };
  }

  // Build update object
  const updateData: Partial<typeof bookingsSchema.$inferInsert> = {
    updatedAt: new Date(),
  };

  if (updates.startsAt) {
    updateData.startsAt = updates.startsAt;
    changes.push({
      field: 'starts_at',
      old_value: previousStartsAt.toISOString(),
      new_value: updates.startsAt.toISOString(),
    });
  }

  if (updates.endsAt) {
    updateData.endsAt = updates.endsAt;
    changes.push({
      field: 'ends_at',
      old_value: previousEndsAt.toISOString(),
      new_value: updates.endsAt.toISOString(),
    });
  }

  if (updates.staffId !== undefined && updates.staffId !== booking.staffId) {
    updateData.staffId = updates.staffId;
    changes.push({
      field: 'staff_id',
      old_value: previousStaffId,
      new_value: updates.staffId,
    });
  }

  if (updates.notes) {
    const existingNotes = booking.notes ?? '';
    const newNotes = existingNotes
      ? `${existingNotes}\n[Rescheduled] ${updates.notes}`
      : `[Rescheduled] ${updates.notes}`;
    updateData.notes = newNotes;
  }

  const timezone = serviceIntervalChanged ? await getOrganizationTimezone(organizationId) : null;
  const [updatedBooking] = await db.transaction(async (tx) => {
    if (serviceIntervalChanged && staffId && timezone) {
      await acquireServiceStaffSchedulingLocks(tx, organizationId, [staffId, ...(booking.staffId ? [booking.staffId] : [])]);
      if (endsAt.getTime() - startsAt.getTime() !== booking.endsAt.getTime() - booking.startsAt.getTime()) return [];
      const [assignment] = await tx.select({ staffId: staffServicesSchema.staffId }).from(staffServicesSchema)
        .where(and(
          eq(staffServicesSchema.staffId, staffId),
          eq(staffServicesSchema.serviceId, booking.catalogItemId),
        )).limit(1);
      if (!assignment) return [];
      const validation = await validateServiceStaffInterval(tx, {
        organizationId, staffId, startsAt, endsAt, timezone,
        excludeBookingId: booking.id, enforceReschedulePolicy: true,
      });
      if (!validation.ok) return [];
    }
    return tx.update(bookingsSchema).set(updateData).where(and(
      eq(bookingsSchema.id, booking.id),
      eq(bookingsSchema.organizationId, organizationId),
      eq(bookingsSchema.updatedAt, booking.updatedAt),
    )).returning();
  });

  if (!updatedBooking) {
    return {
      success: false,
      error: { type: 'conflict', message: 'The booking changed or the requested time is no longer available.' },
    };
  }

  // Get staff names
  let staffName: string | null = null;
  let previousStaffName: string | null = null;

  if (updatedBooking.staffId) {
    const [staff] = await db
      .select({ name: staffSchema.name })
      .from(staffSchema)
      .where(eq(staffSchema.id, updatedBooking.staffId))
      .limit(1);
    staffName = staff?.name ?? null;
  }

  if (previousStaffId) {
    const [prevStaff] = await db
      .select({ name: staffSchema.name })
      .from(staffSchema)
      .where(eq(staffSchema.id, previousStaffId))
      .limit(1);
    previousStaffName = prevStaff?.name ?? null;
  }

  return {
    success: true,
    data: {
      booking: {
        id: updatedBooking.id,
        booking_code: updatedBooking.bookingCode ?? '',
        status: updatedBooking.status,
        starts_at: updatedBooking.startsAt,
        ends_at: updatedBooking.endsAt,
        previous_starts_at: changes.some(c => c.field === 'starts_at') ? previousStartsAt : undefined,
        previous_ends_at: changes.some(c => c.field === 'ends_at') ? previousEndsAt : undefined,
        staff_name: staffName,
        previous_staff_name: changes.some(c => c.field === 'staff_id') ? previousStaffName : undefined,
      },
      changes,
    },
  };
}

