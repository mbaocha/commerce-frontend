import { fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { validateCoreBookingCancellation } from '@/libs/validation/booking-cancellation-core';
import { lookupCancellationOutcome } from '@/services/cancelAppointment';

/** Read the receipt for an exact canonical cancellation without claiming its key. */
export async function POST(request: Request, context: { params: Promise<{ bookingCode: string }> }) {
  const authError = assertInternalServiceAuth(request);
  if (authError) {
    return authError;
  }

  const { bookingCode } = await context.params;
  const idempotencyKey = request.headers.get('idempotency-key')?.trim();
  const parsed = validateCoreBookingCancellation(await request.json().catch(() => null));
  if (!bookingCode || !idempotencyKey || idempotencyKey.length > 255 || !parsed.success) {
    return fail('Invalid cancellation outcome lookup.', 422);
  }

  const outcome = await lookupCancellationOutcome({ ...parsed.data, bookingCode, idempotencyKey });
  if (!outcome) {
    return fail('Booking not found.', 404);
  }
  return ok(outcome);
}
