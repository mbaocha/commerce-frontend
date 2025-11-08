import type { ZodError } from 'zod';

import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { validateBookingPayload } from '@/libs/validation/booking';
import { createBooking } from '@/services/bookings';

const DEFAULT_HOLD_MINUTES = 15;

export async function POST(request: Request) {
  try {
    const payload = await request.json();
    const parsed = validateBookingPayload(payload);

    if (!parsed.success) {
      const message = formatValidationMessage(parsed.error);
      return fail(message, 422, parsed.error.flatten());
    }

    const holdMinutesHeader = request.headers.get('x-booking-hold-minutes');
    const holdMinutes = normalizeHoldMinutes(holdMinutesHeader);

    const result = await createBooking(parsed.data, { holdMinutes });

    return ok({ booking: result.booking }, 201);
  } catch (err) {
    if (err instanceof SyntaxError) {
      return fail('Invalid JSON payload', 400);
    }

    if (err instanceof Error) {
      return fail(err.message, 422);
    }

    return errorResponse(err);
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
