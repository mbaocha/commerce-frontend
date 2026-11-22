import { db } from '@/libs/DB';
import { bookingsSchema } from '@/models/Schema';
import { eq, sql } from 'drizzle-orm';
import { getBookingByCode } from './bookings';

export type PaymentUrlResult = {
  booking_code: string;
  payment_url: string | null;
  payment_intent_id: string | null;
  has_payment_intent: boolean;
};

export async function getPaymentUrl(
  organizationId: number,
  bookingCode: string,
): Promise<PaymentUrlResult | null> {
  const booking = await getBookingByCode(organizationId, bookingCode);

  if (!booking) {
    return null;
  }

  // Extract payment reference from meta
  const meta = booking.meta as Record<string, unknown>;
  const paymentReference = meta?.payment_reference as
    | {
        payment_intent_id?: string;
        payment_url?: string;
        stored_at?: string;
      }
    | undefined;

  const paymentUrl = paymentReference?.payment_url ?? null;
  const paymentIntentId = paymentReference?.payment_intent_id ?? null;

  return {
    booking_code: booking.bookingCode ?? '',
    payment_url: paymentUrl,
    payment_intent_id: paymentIntentId,
    has_payment_intent: paymentIntentId !== null,
  };
}

