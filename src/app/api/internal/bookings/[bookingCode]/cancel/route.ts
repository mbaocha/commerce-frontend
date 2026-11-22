import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth, INTERNAL_SERVICE_KEY_HEADER } from '@/libs/internalAuth';
import { cancelAppointmentByCode } from '@/services/cancelAppointment';
import { z } from 'zod';

type RouteContext = {
  params: Promise<{
    bookingCode: string;
  }>;
};

const coreCancelRequestSchema = z.object({
  organization_id: z.coerce.number().int().positive(),
  customer_id: z.coerce.number().int().positive(),
  cancellation_type: z.enum(['cancelled', 'no_show', 'rescheduled', 'user_initiated']),
  reason: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  expected_revision: z.string().min(1).optional().nullable(),
});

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
    const parsed = coreCancelRequestSchema.safeParse(payload);

    if (!parsed.success) {
      const message = parsed.error.issues.map(issue => issue.message).join('; ') || 'Validation error';
      return fail(message, 422, parsed.error.flatten());
    }

    const result = await cancelAppointmentByCode({
      organizationId: parsed.data.organization_id,
      customerId: parsed.data.customer_id,
      bookingCode,
      cancellationType: parsed.data.cancellation_type,
      reason: parsed.data.reason,
      notes: parsed.data.notes,
      expectedRevision: parsed.data.expected_revision,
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

/** Documented for Core clients — do not put this secret in browser code. */
export const CORE_CANCEL_AUTH_HEADER = INTERNAL_SERVICE_KEY_HEADER;
