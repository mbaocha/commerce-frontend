import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { cancelBookingByCode } from '@/services/bookings';
import { cancelBooking } from '@/services/cancellation/CancellationService';
import { validateCancellationPayload } from '@/libs/validation/cancellation';
import { z } from 'zod';

type RouteContext = {
  params: Promise<{
    bookingCode: string;
  }>;
};

// Extended schema for internal API that includes optional fields
const internalCancelRequestSchema = z.object({
  organization_id: z.coerce.number().int().positive(),
  cancellation_type: z.enum(['cancelled', 'no_show', 'rescheduled', 'user_initiated']),
  reason: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  refundMethod: z.string().optional(),
  notifyCustomer: z.boolean().optional(),
});

export async function POST(request: Request, context: RouteContext) {
  try {
    const params = await context.params;
    const bookingCode = params.bookingCode;
    if (!bookingCode) {
      return fail('booking_code is required.', 400);
    }

    const payload = await request.json();
    const parsed = internalCancelRequestSchema.safeParse(payload);

    if (!parsed.success) {
      const message = parsed.error.issues.map(issue => issue.message).join('; ') || 'Validation error';
      return fail(message, 422, parsed.error.flatten());
    }

    const organizationId = parsed.data.organization_id;
    const cancellationType = parsed.data.cancellation_type;

    // If the bookingCode is numeric, it's actually a bookingId
    // Next.js routes match [bookingCode] before [bookingId] alphabetically
    // So we need to handle numeric IDs here by using the CancellationService directly
    const numericId = parseInt(bookingCode, 10);
    if (!isNaN(numericId) && String(numericId) === bookingCode) {
      // This is a numeric ID, use the CancellationService directly
      console.log('[CancelBookingByCode] Detected numeric ID, using CancellationService', {
        bookingId: numericId,
        organizationId: organizationId,
      });
      
      console.log('[CancelBookingByCode] Calling cancelBooking service');
      
      const result = await cancelBooking({
        organizationId: organizationId,
        bookingId: numericId,
        cancellationType: cancellationType,
        reason: parsed.data.reason || null,
        notes: parsed.data.notes || null,
        userId: null, // Internal API doesn't require user context
      });

      console.log('[CancelBookingByCode] cancelBooking completed', {
        success: result.success,
        cancellationId: result.cancellationId,
      });

      return ok({
        cancellation: {
          id: result.cancellationId,
          booking_id: result.booking.id,
          booking_code: result.booking.bookingCode,
          cancellation_type: cancellationType,
          cancelled_at: new Date().toISOString(),
          refund_policy: result.policyResult,
        },
      }, 200, 'Booking cancelled successfully');
    }

    // cancelBookingByCode expects CancelBookingInput which includes organizationId
    // Use the validation function to get the properly transformed input
    const validatedInput = validateCancellationPayload({
      organization_id: organizationId,
      cancellation_type: cancellationType,
      reason: parsed.data.reason,
      notes: parsed.data.notes,
    });

    if (!validatedInput.success) {
      const message = validatedInput.error.issues.map(issue => issue.message).join('; ') || 'Validation error';
      return fail(message, 422, validatedInput.error.flatten());
    }

    const result = await cancelBookingByCode(organizationId, bookingCode, validatedInput.data);

    return ok({
      cancellation: {
        ...result,
        cancelled_at: result.cancelled_at || new Date().toISOString(),
      },
    }, 200, 'Booking cancelled successfully.');
  } catch (err) {
    if (err instanceof SyntaxError) {
      return fail('Invalid JSON payload', 400);
    }

    if (err instanceof Error) {
      if (err.message === 'Booking not found.') {
        return fail(err.message, 404);
      }
      if (err.message === 'Booking is already cancelled.') {
        return fail(err.message, 400);
      }
      return fail(err.message, 422);
    }

    return errorResponse(err);
  }
}
