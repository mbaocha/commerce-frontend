import { auth } from '@clerk/nextjs/server';
import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { getOrganization } from '@/utils/organization';
import { cancelBookingByCode } from '@/services/bookings';
import { cancelBooking } from '@/services/cancellation/CancellationService';
import { z } from 'zod';

type RouteContext = {
  params: Promise<{
    bookingCode: string;
  }>;
};

const cancelRequestSchema = z.object({
  cancellation_type: z.enum(['cancelled', 'no_show', 'rescheduled']),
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
    const bookingCode = params.bookingCode;
    if (!bookingCode) {
      return fail('booking_code is required.', 400);
    }

    const payload = await request.json();
    const parsed = cancelRequestSchema.safeParse(payload);

    if (!parsed.success) {
      const message = parsed.error.issues.map(issue => issue.message).join('; ') || 'Validation error';
      return fail(message, 422, parsed.error.flatten());
    }

    // If the bookingCode is numeric, it's actually a bookingId
    // Next.js routes match [bookingCode] before [bookingId] alphabetically
    // So we need to handle numeric IDs here by using the CancellationService directly
    const numericId = parseInt(bookingCode, 10);
    if (!isNaN(numericId) && String(numericId) === bookingCode) {
      // This is a numeric ID, use the CancellationService directly
      console.log('[CancelBookingByCode] Detected numeric ID, using CancellationService', {
        bookingId: numericId,
        organizationId: organization.id,
      });
      
      console.log('[CancelBookingByCode] Calling cancelBooking service');
      
      const result = await cancelBooking({
        organizationId: organization.id,
        bookingId: numericId,
        cancellationType: parsed.data.cancellation_type,
        reason: parsed.data.reason || null,
        notes: parsed.data.notes || null,
        userId,
      });

      console.log('[CancelBookingByCode] cancelBooking completed', {
        success: result.success,
        cancellationId: result.cancellationId,
      });

      return ok({
        message: 'Booking cancelled successfully',
        cancellation: {
          id: result.cancellationId,
          booking_id: result.booking.id,
          booking_code: result.booking.bookingCode,
          cancellation_type: parsed.data.cancellation_type,
          refund_policy: result.policyResult,
        },
      });
    }

    // cancelBookingByCode expects CancelBookingInput which includes organizationId
    // but we pass it as a separate parameter, so we need to include it in the payload
    const result = await cancelBookingByCode(organization.id, bookingCode, {
      organizationId: organization.id,
      cancellationType: parsed.data.cancellation_type,
      reason: parsed.data.reason || undefined,
      notes: parsed.data.notes || undefined,
    });

    return ok({
      message: 'Booking cancelled successfully.',
      cancellation: result,
    });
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
