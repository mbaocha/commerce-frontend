import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { getPaymentStatus } from '@/services/paymentStatus';

type RouteContext = {
  params: Promise<{
    bookingCode: string;
  }>;
};

export async function GET(request: Request, context: RouteContext) {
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

    const url = new URL(request.url);
    const organizationIdRaw = url.searchParams.get('organization_id');

    if (!organizationIdRaw) {
      return fail('organization_id is required.', 422);
    }

    const organizationId = Number(organizationIdRaw);
    if (!Number.isInteger(organizationId) || organizationId <= 0) {
      return fail('organization_id must be a positive integer.', 422);
    }

    const result = await getPaymentStatus(organizationId, bookingCode);

    if (!result) {
      return fail('Booking not found.', 404);
    }

    return ok(result, 200);
  } catch (err) {
    if (err instanceof Error) {
      return fail(err.message, 422);
    }
    return errorResponse(err);
  }
}

