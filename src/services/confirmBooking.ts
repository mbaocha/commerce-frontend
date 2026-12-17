import { and, eq, ne } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { bookingsSchema } from '@/models/Schema';

import { getBookingByCode } from './bookings';

export type ConfirmBookingResult = {
  booking: {
    id: number;
    booking_code: string;
    status: string;
    previous_status: string;
  };
};

export type ConfirmBookingError =
  | { type: 'booking_not_found' }
  | { type: 'booking_already_confirmed'; message: string }
  | { type: 'booking_cannot_be_confirmed'; message: string };

const CONFIRMABLE_STATUSES = ['pending', 'upcoming'];
const CONFIRMED_STATUS = 'confirmed';

export async function confirmBooking(
  organizationId: number,
  bookingCode: string,
): Promise<
  | { success: true; data: ConfirmBookingResult }
  | { success: false; error: ConfirmBookingError }
  > {
  const booking = await getBookingByCode(organizationId, bookingCode);

  if (!booking) {
    return { success: false, error: { type: 'booking_not_found' } };
  }

  if (booking.booking_type === 'service') {
    return {
      success: false,
      error: {
        type: 'booking_cannot_be_confirmed',
        message: 'Service appointments cannot be confirmed manually.',
      },
    };
  }

  const normalizedStatus = booking.status.toLowerCase();

  // Check if already confirmed
  if (normalizedStatus === CONFIRMED_STATUS) {
    return {
      success: false,
      error: {
        type: 'booking_already_confirmed',
        message: `Booking is already confirmed. Current status: ${booking.status}`,
      },
    };
  }

  // Check if booking can be confirmed
  if (!CONFIRMABLE_STATUSES.includes(normalizedStatus)) {
    return {
      success: false,
      error: {
        type: 'booking_cannot_be_confirmed',
        message: `Booking cannot be confirmed. Current status: ${booking.status}. Only pending or upcoming bookings can be confirmed.`,
      },
    };
  }

  const previousStatus = booking.status;

  // Update booking status to confirmed
  const [updatedBooking] = await db
    .update(bookingsSchema)
    .set({
      status: CONFIRMED_STATUS,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(bookingsSchema.organizationId, organizationId),
        eq(bookingsSchema.id, booking.id),
        ne(bookingsSchema.bookingType, 'service'),
      ),
    )
    .returning();

  if (!updatedBooking) {
    return {
      success: false,
      error: { type: 'booking_not_found' },
    };
  }

  return {
    success: true,
    data: {
      booking: {
        id: updatedBooking.id,
        booking_code: updatedBooking.bookingCode ?? '',
        status: updatedBooking.status,
        previous_status: previousStatus,
      },
    },
  };
}
