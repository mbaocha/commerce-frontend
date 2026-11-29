import type { ZodError } from 'zod';

import { bookingKeyHash } from '@/libs/bookingLog';
import { BookingError, bookingErrorResponse } from '@/libs/errors/bookingErrors';
import { ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { validateBookingPayload } from '@/libs/validation/booking';
import { createBooking } from '@/services/bookings';
import { bindReservationDates } from '@/services/reservationAvailability';

const DEFAULT_HOLD_MINUTES = 15;

export async function POST(request: Request) {
  let idempotencyKey: string | undefined;

  function respondWithFailure(error: BookingError) {
    const log = error.status >= 500 ? console.error : console.warn;
    log('booking.create.failed', {
      operation: 'booking.create',
      errorCode: error.code,
      httpStatus: error.status,
      idempotencyKeyHash: bookingKeyHash(idempotencyKey),
    });
    return bookingErrorResponse(error);
  }

  try {
    const payload = await request.json();
    const input = payload?.booking_type === 'room' || payload?.booking_type === 'reservation'
      ? await bindReservationDates(payload)
      : payload;
    const parsed = validateBookingPayload(input);

    if (!parsed.success) {
      return respondWithFailure(
        new BookingError(
          'VALIDATION_ERROR',
          { issues: parsed.error.flatten() },
          formatValidationMessage(parsed.error),
        ),
      );
    }

    const holdMinutes = parsed.data.type === 'service'
      ? undefined
      : normalizeHoldMinutes(request.headers.get('x-booking-hold-minutes'));

    if (parsed.data.type === 'service' && parsed.data.expectedEndTime) {
      const authError = assertInternalServiceAuth(request);
      if (authError) return authError;
      const key = request.headers.get('Idempotency-Key')?.trim();
      if (!key || key.length > 255) {
        return respondWithFailure(new BookingError('INVALID_IDEMPOTENCY_KEY'));
      }
      idempotencyKey = key;
    }

    const result = await createBooking(parsed.data, {
      holdMinutes,
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    });

    return ok({ booking: result.booking }, 201);
  } catch (err) {
    if (err instanceof SyntaxError) {
      return respondWithFailure(new BookingError('INVALID_JSON'));
    }

    if (err instanceof BookingError) {
      return respondWithFailure(err);
    }

    return respondWithFailure(
      new BookingError('INTERNAL_ERROR', err instanceof Error ? { message: err.message } : undefined),
    );
  }
}

function formatValidationMessage(error: ZodError) {
  return error.issues.map(issue => issue.message).join('; ') || 'Validation error';
}

function normalizeHoldMinutes(raw: string | null) {
  if (!raw) {
    return DEFAULT_HOLD_MINUTES;
  }

  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_HOLD_MINUTES;
  }

  return Math.floor(parsed);
}
