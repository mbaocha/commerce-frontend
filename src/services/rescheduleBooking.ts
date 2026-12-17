import { and, eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import {
  bookingsSchema,
  staffSchema,
} from '@/models/Schema';
import { RESCHEDULABLE_STATUSES } from '@/types/appointment';
import { getOrganizationTimezone } from '@/utils/whatsapp-formatting';

import { toProviderRevision } from './appointments';
import { getAvailabilitySettings } from './availabilitySettings';
import { lockBookingRowForUpdate } from './idempotency';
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
  authorized: {
    bookingId: number;
    customerId: number;
    bookingType: string;
    expectedRevision: string;
  },
  updates: {
    startsAt?: Date;
    endsAt?: Date;
    staffId?: number;
    notes?: string;
  },
): Promise<{ success: true; data: RescheduleBookingResult } | { success: false; error: RescheduleBookingError }> {
  const conflict = {
    success: false,
    error: { type: 'conflict', message: 'The booking changed or the requested time is no longer available.' },
  } as const;

  const result = await db.transaction(async (tx) => {
    const isService = authorized.bookingType === 'service';
    if (isService) {
      await lockBookingRowForUpdate(tx, authorized.bookingId, organizationId);
    }

    const [booking] = await tx.select().from(bookingsSchema).where(and(
      eq(bookingsSchema.organizationId, organizationId),
      eq(bookingsSchema.id, authorized.bookingId),
      eq(bookingsSchema.customerId, authorized.customerId),
      eq(bookingsSchema.bookingCode, bookingCode),
    )).limit(1);

    if (!booking || booking.bookingType !== authorized.bookingType) {
      return { success: false, error: { type: 'booking_not_found' } } as const;
    }

    if (isService && toProviderRevision(booking.updatedAt) !== authorized.expectedRevision) {
      return conflict;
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
      } as const;
    }

    // Get availability settings for min reschedule notice
    const settings = await getAvailabilitySettings(organizationId, tx);
    const reschedulePolicy = settings?.config?.rescheduling_policy;
    const minRescheduleNoticeMinutes
      = reschedulePolicy?.rescheduleBeforeHours
        ? reschedulePolicy.rescheduleBeforeHours * 60
        : DEFAULT_MIN_RESCHEDULE_NOTICE_MINUTES;

    // Validate min reschedule notice if starts_at is being changed
    if (!isService && updates.startsAt) {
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
        } as const;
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
    const serviceIntervalChanged = isService && (
      startsAt.getTime() !== booking.startsAt.getTime()
      || endsAt.getTime() !== booking.endsAt.getTime()
      || staffId !== booking.staffId
    );
    if (serviceIntervalChanged && !staffId) {
      return { success: false, error: { type: 'validation_error', message: 'Assigned staff is required.' } } as const;
    }

    // Build update object
    const updateData: Partial<typeof bookingsSchema.$inferInsert> = {
      updatedAt: isService ? new Date(Math.max(Date.now(), booking.updatedAt.getTime() + 1)) : new Date(),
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

    if (serviceIntervalChanged && staffId) {
      const timezone = await getOrganizationTimezone(organizationId, tx);
      await acquireServiceStaffSchedulingLocks(tx, organizationId, [staffId, ...(booking.staffId ? [booking.staffId] : [])]);
      if (endsAt.getTime() - startsAt.getTime() !== booking.endsAt.getTime() - booking.startsAt.getTime()) {
        return conflict;
      }
      if (!RESCHEDULABLE_STATUSES.includes(normalizedStatus as typeof RESCHEDULABLE_STATUSES[number]) || booking.startsAt <= new Date()) {
        return { success: false, error: { type: 'booking_not_modifiable', message: 'Only future confirmed or upcoming appointments can be moved.' } } as const;
      }
      const validation = await validateServiceStaffInterval(tx, {
        organizationId,
        staffId,
        startsAt,
        endsAt,
        timezone,
        excludeBookingId: booking.id,
        reschedule: { serviceId: booking.catalogItemId, originalStartsAt: booking.startsAt },
      });
      if (!validation.ok) {
        return conflict;
      }
    }

    const [updatedBooking] = await tx.update(bookingsSchema).set(updateData).where(and(
      eq(bookingsSchema.id, booking.id),
      eq(bookingsSchema.organizationId, organizationId),
      eq(bookingsSchema.customerId, authorized.customerId),
      isService ? undefined : eq(bookingsSchema.updatedAt, booking.updatedAt),
    )).returning();

    if (!updatedBooking) {
      return conflict;
    }
    return { success: true, updatedBooking, changes, previousStartsAt, previousEndsAt, previousStaffId } as const;
  });

  if (!result.success) {
    return result;
  }
  const { updatedBooking, changes, previousStartsAt, previousEndsAt, previousStaffId } = result;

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
