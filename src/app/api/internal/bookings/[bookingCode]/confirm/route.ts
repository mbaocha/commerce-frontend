import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { confirmBooking } from '@/services/confirmBooking';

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

    const url = new URL(request.url);
    const organizationIdRaw = url.searchParams.get('organization_id');

    if (!organizationIdRaw) {
      return fail('organization_id is required.', 422);
    }

    const organizationId = Number(organizationIdRaw);
    if (!Number.isInteger(organizationId) || organizationId <= 0) {
      return fail('organization_id must be a positive integer.', 422);
    }

    const result = await confirmBooking(organizationId, bookingCode);

    if (!result.success) {
      const error = result.error;
      switch (error.type) {
        case 'booking_not_found':
          return fail('Booking not found.', 404);
        case 'booking_already_confirmed':
          return fail(error.message, 409);
        case 'booking_cannot_be_confirmed':
          return fail(error.message, 400);
        default:
          return fail('Failed to confirm booking.', 422);
      }
    }

    return ok(result.data, 200, 'Booking confirmed successfully');
  } catch (err) {
    if (err instanceof Error) {
      return fail(err.message, 422);
    }
    return errorResponse(err);
  }
}

