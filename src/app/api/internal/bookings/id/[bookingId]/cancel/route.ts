/**
 * Dashboard / Clerk path: cancel by numeric booking database ID.
 * Not for DialogCart Core — Core must use booking_code + customer_id + Idempotency-Key.
 */

import { auth } from '@clerk/nextjs/server';
import { z } from 'zod';

import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { cancelBooking, DashboardCancellationError } from '@/services/cancellation/CancellationService';
import { getOrganization } from '@/utils/organization';

type RouteContext = {
  params: Promise<{
    bookingId: string;
  }>;
};

const dashboardCancelSchema = z.object({
  cancellation_type: z.enum(['cancelled', 'no_show', 'rescheduled', 'user_initiated']),
  reason: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  approved_terms: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  quote_expires_at: z.string().datetime().optional(),
  expected_revision: z.string().datetime().optional(),
});

export async function POST(request: Request, context: RouteContext) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return fail('Unauthorized', 401);
    }

    const organization = await getOrganization();
    if (!organization) {
      return fail('Organization not found', 404);
    }

    const params = await context.params;
    const bookingId = Number.parseInt(params.bookingId, 10);
    if (!Number.isInteger(bookingId) || bookingId <= 0) {
      return fail('bookingId must be a positive integer.', 400);
    }

    const payload = await request.json();
    const parsed = dashboardCancelSchema.safeParse(payload);
    if (!parsed.success) {
      const message = parsed.error.issues.map(i => i.message).join('; ') || 'Validation error';
      return fail(message, 422, parsed.error.flatten());
    }

    const cancellationType
      = parsed.data.cancellation_type === 'user_initiated'
        ? 'cancelled'
        : parsed.data.cancellation_type;

    const idempotencyKey = request.headers.get('Idempotency-Key')?.trim() || undefined;
    if (idempotencyKey && idempotencyKey.length > 255) {
      return fail('Idempotency-Key is too long.', 422);
    }

    const result = await cancelBooking({
      organizationId: organization.id,
      bookingId,
      cancellationType,
      reason: parsed.data.reason || null,
      notes: parsed.data.notes || null,
      userId,
      expectedRevision: parsed.data.expected_revision,
      approvedTerms: parsed.data.approved_terms,
      quoteExpiresAt: parsed.data.quote_expires_at,
      idempotencyKey,
    });

    return ok(result, 200, 'Booking cancelled successfully');
  } catch (err) {
    if (err instanceof DashboardCancellationError) {
      return fail(err.message, err.status, { code: err.code });
    }
    if (err instanceof SyntaxError) {
      return fail('Invalid JSON payload', 400);
    }
    if (err instanceof Error) {
      if (err.message === 'Booking not found' || err.message === 'Booking is already cancelled') {
        return fail(err.message, err.message.includes('already') ? 400 : 404);
      }
      return fail(err.message, 422);
    }
    return errorResponse(err);
  }
}
