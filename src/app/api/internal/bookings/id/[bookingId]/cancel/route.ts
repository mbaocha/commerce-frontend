/**
 * Dashboard / Clerk path: cancel by numeric booking database ID.
 * Not for DialogCart Core — Core must use booking_code + customer_id + Idempotency-Key.
 */

import { auth } from '@clerk/nextjs/server';
import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { cancelBooking } from '@/services/cancellation/CancellationService';
import { getOrganization } from '@/utils/organization';
import { z } from 'zod';

type RouteContext = {
  params: Promise<{
    bookingId: string;
  }>;
};

const dashboardCancelSchema = z.object({
  cancellation_type: z.enum(['cancelled', 'no_show', 'rescheduled', 'user_initiated']),
  reason: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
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

    const result = await cancelBooking({
      organizationId: organization.id,
      bookingId,
      cancellationType,
      reason: parsed.data.reason || null,
      notes: parsed.data.notes || null,
      userId,
    });

    return ok(
      {
        cancellation: {
          id: result.cancellationId,
          booking_id: result.booking.id,
          booking_code: result.booking.bookingCode,
          cancellation_type: cancellationType,
          cancelled_at: result.booking.updatedAt.toISOString(),
          refund_policy: result.policyResult,
        },
      },
      200,
      'Booking cancelled successfully',
    );
  } catch (err) {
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
