import { fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { validateCoreBookingReschedule } from '@/libs/validation/booking-reschedule-core';
import { lookupRescheduleOutcome } from '@/services/rescheduleAppointment';

/** Read the receipt for an exact reschedule request without claiming its key. */
export async function POST(request: Request, context: { params: Promise<{ bookingCode: string }> }) {
  const authError = assertInternalServiceAuth(request);
  if (authError) {
    return authError;
  }
  const { bookingCode } = await context.params;
  const idempotencyKey = request.headers.get('idempotency-key')?.trim();
  const parsed = validateCoreBookingReschedule(await request.json().catch(() => null));
  if (!bookingCode || !idempotencyKey || !parsed.success || !parsed.data.newEndsAt) {
    return fail('Invalid reschedule outcome lookup.', 422);
  }

  return ok(await lookupRescheduleOutcome({
    ...parsed.data,
    newEndsAt: parsed.data.newEndsAt,
    bookingCode,
    idempotencyKey,
  }));
}
