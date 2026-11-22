import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { getRescheduleAvailability } from '@/services/rescheduleAvailability';

type RouteContext = {
  params: Promise<{
    bookingCode: string;
  }>;
};

/**
 * GET /api/internal/bookings/{bookingCode}/reschedule/availability
 *
 * Read-only Core browse for replacement slots on one owned service appointment.
 * Advisory only — POST /reschedule remains the mutation authority.
 */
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
    const customerIdRaw = url.searchParams.get('customer_id');
    const date = url.searchParams.get('date')?.trim() ?? '';
    const expectedRevision = url.searchParams.get('expected_revision')?.trim() ?? '';

    if (!organizationIdRaw) {
      return fail('organization_id is required.', 422);
    }
    if (!customerIdRaw) {
      return fail('customer_id is required.', 422);
    }
    if (!date) {
      return fail('date is required.', 422, { code: 'invalid_date' });
    }
    if (!expectedRevision) {
      return fail('expected_revision is required.', 422);
    }

    const organizationId = Number(organizationIdRaw);
    const customerId = Number(customerIdRaw);
    if (!Number.isInteger(organizationId) || organizationId <= 0) {
      return fail('organization_id must be a positive integer.', 422);
    }
    if (!Number.isInteger(customerId) || customerId <= 0) {
      return fail('customer_id must be a positive integer.', 422);
    }

    const result = await getRescheduleAvailability({
      organizationId,
      customerId,
      bookingCode,
      date,
      expectedRevision,
    });

    if (!result.ok) {
      return fail(result.message, result.status, { code: result.code });
    }

    return ok(result.data, 200);
  } catch (err) {
    if (err instanceof Error) {
      return fail(err.message, 422);
    }
    return errorResponse(err);
  }
}
