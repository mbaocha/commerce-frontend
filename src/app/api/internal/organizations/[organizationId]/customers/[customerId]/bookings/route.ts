import type { ZodError } from 'zod';

import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { validateCustomerBookingsQuery } from '@/libs/validation/customer-bookings';
import { getCustomerBookings } from '@/services/customerBookings';

type RouteContext = {
  params: Promise<{
    organizationId: string;
    customerId: string;
  }>;
};

export async function GET(request: Request, context: RouteContext) {
  try {
    const params = await context.params;
    const url = new URL(request.url);

    const rawParams = {
      organization_id: params.organizationId,
      customer_id: params.customerId,
      customer_phone: url.searchParams.get('customer_phone') ?? undefined,
      customer_email: url.searchParams.get('customer_email') ?? undefined,
      upcoming_only: url.searchParams.get('upcoming_only') ?? undefined,
      status: url.searchParams.get('status') ?? undefined,
      booking_type: url.searchParams.get('booking_type') ?? undefined,
      date_from: url.searchParams.get('date_from') ?? undefined,
      date_to: url.searchParams.get('date_to') ?? undefined,
      limit: url.searchParams.get('limit') ?? undefined,
      offset: url.searchParams.get('offset') ?? undefined,
    };

    const parsed = validateCustomerBookingsQuery(rawParams);

    if (!parsed.success) {
      const message = formatValidationMessage(parsed.error);
      return fail(message, 422, parsed.error.flatten());
    }

    const result = await getCustomerBookings(parsed.data);

    return ok(
      {
        bookings: result.bookings,
        total: result.total,
        limit: parsed.data.limit,
        offset: parsed.data.offset,
      },
      200,
    );
  } catch (err) {
    return errorResponse(err);
  }
}

function formatValidationMessage(error: ZodError) {
  return error.issues.map(issue => issue.message).join('; ') || 'Validation error';
}

