import type { ZodError } from 'zod';

import { BookingError, bookingErrorResponse } from '@/libs/errors/bookingErrors';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { ok } from '@/libs/http/responses';
import { validateBookingPayload } from '@/libs/validation/booking';
import { createBooking } from '@/services/bookings';

const DEFAULT_HOLD_MINUTES = 15;

export async function POST(request: Request) {
  try {
    const payload = await request.json();
    const parsed = validateBookingPayload(payload);

    if (!parsed.success) {
      return bookingErrorResponse(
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

    let idempotencyKey: string | undefined;
    if (parsed.data.type === 'service' && parsed.data.expectedEndTime) {
      const authError = assertInternalServiceAuth(request);
      if (authError) return authError;
      idempotencyKey = request.headers.get('Idempotency-Key')?.trim();
      if (!idempotencyKey || idempotencyKey.length > 255) {
        return bookingErrorResponse(new BookingError('INVALID_IDEMPOTENCY_KEY'));
      }
    }

    const result = await createBooking(parsed.data, {
      holdMinutes,
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    });

    return ok({ booking: result.booking }, 201);
  } catch (err) {
    if (err instanceof SyntaxError) {
      return bookingErrorResponse(new BookingError('INVALID_JSON'));
    }

    if (err instanceof BookingError) {
      return bookingErrorResponse(err);
    }

    if (err instanceof Error) {
      return bookingErrorResponse(
        new BookingError('INTERNAL_ERROR', { message: err.message }),
      );
    }

    return bookingErrorResponse(new BookingError('INTERNAL_ERROR'));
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
