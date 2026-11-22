import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { getCanonicalCancellationQuote } from '@/services/cancelAppointment';

type RouteContext = {
  params: Promise<{
    bookingCode: string;
  }>;
};

/**
 * GET /api/internal/bookings/{bookingCode}/cancellation-quote
 * Canonical Core quote. bookingCode is always the public code.
 * Does not promise or execute refunds.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const authError = assertInternalServiceAuth(request);
    if (authError) {
      return authError;
    }

    const url = new URL(request.url);
    const organizationIdRaw = url.searchParams.get('organization_id');
    const customerIdRaw = url.searchParams.get('customer_id');

    if (!organizationIdRaw) {
      return fail('organization_id is required.', 422);
    }
    if (!customerIdRaw) {
      return fail('customer_id is required.', 422);
    }

    const organizationId = Number(organizationIdRaw);
    const customerId = Number(customerIdRaw);
    if (!Number.isInteger(organizationId) || organizationId <= 0) {
      return fail('organization_id must be a positive integer.', 422);
    }
    if (!Number.isInteger(customerId) || customerId <= 0) {
      return fail('customer_id must be a positive integer.', 422);
    }

    const params = await context.params;
    const bookingCode = params.bookingCode;
    if (!bookingCode) {
      return fail('booking_code is required.', 400);
    }

    const result = await getCanonicalCancellationQuote({
      organizationId,
      customerId,
      bookingCode,
    });

    if (!result.ok) {
      return fail(result.message, result.status);
    }

    return ok({ quote: result.quote });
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
