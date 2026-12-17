import type { ZodError } from 'zod';

import { bookingKeyHash } from '@/libs/bookingLog';
import { BookingError, bookingErrorResponse } from '@/libs/errors/bookingErrors';
import { ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { observe } from '@/libs/operations';
import { validateBookingPayload } from '@/libs/validation/booking';
import { createBooking } from '@/services/bookings';

export async function POST(request: Request) {
  const authError = assertInternalServiceAuth(request);
  if (authError) {
    return authError;
  }

  let idempotencyKey: string | undefined;

  function respondWithFailure(error: BookingError) {
    observe('booking', error.status >= 500 ? 'failed' : 'rejected');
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
    const parsed = validateBookingPayload(payload);

    if (!parsed.success) {
      return respondWithFailure(
        new BookingError(
          'VALIDATION_ERROR',
          { issues: parsed.error.flatten() },
          formatValidationMessage(parsed.error),
        ),
      );
    }

    if (parsed.data.type !== 'service' || !parsed.data.expectedEndTime) {
      return respondWithFailure(new BookingError('VALIDATION_ERROR'));
    }
    const key = request.headers.get('Idempotency-Key')?.trim();
    if (!key || key.length > 255) {
      return respondWithFailure(new BookingError('INVALID_IDEMPOTENCY_KEY'));
    }
    idempotencyKey = key;

    const result = await createBooking(parsed.data, { idempotencyKey });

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
