import { bookingKeyHash } from '@/libs/bookingLog';
import { fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { logger } from '@/libs/Logger';
import { validateBookingPayload } from '@/libs/validation/booking';
import { lookupExactServiceCreate, resolveExactServiceCreate } from '@/services/bookings';

/** Lookup is read-only unless the caller explicitly requests resolution. */
export async function POST(request: Request) {
  const authError = assertInternalServiceAuth(request);
  if (authError) {
    return authError;
  }
  const mode = new URL(request.url).searchParams.get('mode');
  if (mode !== null && mode !== 'resolve') {
    return fail('Invalid booking outcome mode.', 422);
  }
  const key = request.headers.get('Idempotency-Key')?.trim();
  const parsed = validateBookingPayload(await request.json().catch(() => null));
  if (!key || key.length > 255 || !parsed.success
    || parsed.data.type !== 'service' || !parsed.data.expectedEndTime || parsed.data.windowEndTime) {
    return fail('Invalid exact booking outcome lookup.', 422);
  }
  if (mode !== 'resolve') {
    const outcome = await lookupExactServiceCreate(parsed.data, key);
    return ok({ outcome: outcome ?? { status: 'unknown' } });
  }

  const context = {
    operation: 'booking.create_exact.resolve',
    idempotencyKeyHash: bookingKeyHash(key),
  };
  let outcome: Awaited<ReturnType<typeof resolveExactServiceCreate>>;
  try {
    outcome = await resolveExactServiceCreate(parsed.data, key);
  } catch (error) {
    console.error('booking.exact_create.resolve_error', {
      ...context,
      outcome: 'error',
      errorCode: 'INTERNAL_ERROR',
    });
    throw error;
  }

  const status = outcome?.status ?? 'unknown';
  const record = {
    ...context,
    outcome: status,
    ...(outcome?.status === 'failed' ? { errorCode: outcome.code } : {}),
  };
  if (status === 'succeeded') {
    logger.info(record, 'booking.exact_create.resolve_outcome');
  } else {
    console.warn('booking.exact_create.resolve_outcome', record);
  }
  return ok({ outcome: outcome ?? { status: 'unknown' } });
}
