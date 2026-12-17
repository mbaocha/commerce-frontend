import { BookingError, bookingErrorResponse } from '@/libs/errors/bookingErrors';
import { ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { validateBookingPayload } from '@/libs/validation/booking';
import { quoteExactServiceBooking } from '@/services/bookings';

export async function POST(request: Request) {
  const authError = assertInternalServiceAuth(request);
  if (authError) {
    return authError;
  }

  try {
    const parsed = validateBookingPayload(await request.json());
    if (!parsed.success || parsed.data.type !== 'service') {
      return bookingErrorResponse(new BookingError('VALIDATION_ERROR'));
    }
    const terms = await quoteExactServiceBooking(parsed.data);
    return ok({ terms });
  } catch (error) {
    if (error instanceof SyntaxError) {
      return bookingErrorResponse(new BookingError('INVALID_JSON'));
    }
    return bookingErrorResponse(error instanceof BookingError ? error : new BookingError('INTERNAL_ERROR'));
  }
}
