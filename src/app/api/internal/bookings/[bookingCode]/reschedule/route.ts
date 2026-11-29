import type { ZodError } from 'zod';

import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { validateCoreBookingReschedule } from '@/libs/validation/booking-reschedule-core';
import { rescheduleAppointmentByCode } from '@/services/rescheduleAppointment';

type RouteContext = {
  params: Promise<{
    bookingCode: string;
  }>;
};

/**
 * POST /api/internal/bookings/{bookingCode}/reschedule
 *
 * Canonical Core service appointment reschedule.
 * Requires x-internal-service-key + Idempotency-Key.
 * bookingCode is always the public code (never interpreted as DB id).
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
    const parsed = validateCoreBookingReschedule(payload);

    if (!parsed.success) {
      return fail(formatValidationMessage(parsed.error), 422, parsed.error.flatten());
    }

    const body = parsed.data;
    const result = await rescheduleAppointmentByCode({
      organizationId: body.organizationId,
      customerId: body.customerId,
      bookingCode,
      newStartsAt: body.newStartsAt,
      newEndsAt: body.newEndsAt,
      expectedRevision: body.expectedRevision,
      reason: body.reason,
      availabilityFingerprint: body.availabilityFingerprint,
      ...(body.staffAssignment ? { staffAssignment: body.staffAssignment, preferredStaffId: body.preferredStaffId } : {}),
      idempotencyKey,
    });

    if (!result.ok) {
      return fail(result.message, result.status, { code: result.code });
    }

    return ok(
      result.data,
      200,
      result.data.replayed
        ? 'Reschedule replayed from idempotency record.'
        : 'Booking rescheduled successfully.',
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

function formatValidationMessage(error: ZodError) {
  return error.issues.map(issue => issue.message).join('; ') || 'Validation error';
}
