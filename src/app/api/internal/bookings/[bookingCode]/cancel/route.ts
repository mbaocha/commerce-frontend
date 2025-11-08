import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { validateCancellationPayload } from '@/libs/validation/cancellation';
import { cancelBookingByCode } from '@/services/bookings';

type RouteContext = {
  params: Promise<{
    bookingCode: string;
  }>;
};

export async function POST(request: Request, context: RouteContext) {
  try {
    const params = await context.params;
    const bookingCode = params.bookingCode;
    if (!bookingCode) {
      return fail('booking_code is required.', 400);
    }

    const payload = await request.json();
    const parsed = validateCancellationPayload(payload);

    if (!parsed.success) {
      const message = parsed.error.issues.map(issue => issue.message).join('; ') || 'Validation error';
      return fail(message, 422, parsed.error.flatten());
    }

    const result = await cancelBookingByCode(parsed.data.organizationId, bookingCode, parsed.data);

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
