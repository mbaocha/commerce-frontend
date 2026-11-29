import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { validateCoreBookingCancellation } from '@/libs/validation/booking-cancellation-core';
import { cancelAppointmentByCode } from '@/services/cancelAppointment';

type RouteContext = {
  params: Promise<{
    bookingCode: string;
  }>;
};

/**
 * POST /api/internal/bookings/{bookingCode}/cancel
 * Canonical Core cancellation. Requires Idempotency-Key + internal service auth.
 * bookingCode is always the public code (never interpreted as DB id).
 * Phase C: no automatic refunds; no claimed notification/audit side effects.
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const authError = assertInternalServiceAuth(request);
    if (authError) {
      return authError;
    }

    const params = await context.params;
    const bookingCode = params.bookingCode;
    if (!bookingCode) {
      return fail('booking_code is required.', 400);
    }

    const idempotencyKey = request.headers.get('idempotency-key')?.trim();
    if (!idempotencyKey) {
      return fail('Idempotency-Key header is required.', 422);
    }

    const payload = await request.json();
    const parsed = validateCoreBookingCancellation(payload);

    if (!parsed.success) {
      const message = parsed.error.issues.map(issue => issue.message).join('; ') || 'Validation error';
      return fail(message, 422, parsed.error.flatten());
    }

    const result = await cancelAppointmentByCode({
      ...parsed.data,
      bookingCode,
      idempotencyKey,
    });

    if (!result.ok) {
      return fail(result.message, result.status, { code: result.code });
    }

    return ok(
      {
        cancellation: result.data,
        replayed: result.replayed,
      },
      200,
      result.replayed ? 'Cancellation replayed from idempotency record.' : 'Booking cancelled successfully.',
    );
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
