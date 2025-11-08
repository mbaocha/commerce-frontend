import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { getCancellationQuote } from '@/services/bookings';

type RouteContext = {
  params: Promise<{
    bookingCode: string;
  }>;
};

export async function GET(request: Request, context: RouteContext) {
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

    const quote = await getCancellationQuote(organizationId, bookingCode);
    return ok(quote);
  } catch (err) {
    if (err instanceof Error) {
      if (err.message === 'Booking not found.') {
        return fail(err.message, 404);
      }
      return fail(err.message, 422);
    }
    return errorResponse(err);
  }
}
