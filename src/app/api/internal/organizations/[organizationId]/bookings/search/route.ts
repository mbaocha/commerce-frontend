import type { ZodError } from 'zod';

import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { bookingSearchSchema, CORE_ACTIVE_STATUS_IN } from '@/libs/validation/booking-search';
import { searchBookings } from '@/services/bookingSearch';
import { CANONICAL_CORE_SEARCH_DOC } from '@/types/appointment';

type RouteContext = {
  params: Promise<{
    organizationId: string;
  }>;
};

/**
 * GET /api/internal/organizations/{organizationId}/bookings/search
 *
 * Canonical Core request:
 *   customer_id=<required>
 *   date_from=<ISO now>
 *   status_in=pending,confirmed,upcoming
 *   sort_by=starts_at&sort_order=asc
 *   limit&offset
 *
 * upcoming_only=true ⇒ starts_at >= now AND status IN pending|confirmed|upcoming
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const authError = assertInternalServiceAuth(request);
    if (authError) {
      return authError;
    }

    const params = await context.params;
    const url = new URL(request.url);

    const rawParams = {
      organization_id: params.organizationId,
      customer_id: url.searchParams.get('customer_id') ?? undefined,
      customer_phone: url.searchParams.get('customer_phone') ?? undefined,
      customer_email: url.searchParams.get('customer_email') ?? undefined,
      date_from: url.searchParams.get('date_from') ?? undefined,
      date_to: url.searchParams.get('date_to') ?? undefined,
      date: url.searchParams.get('date') ?? undefined,
      status: url.searchParams.get('status') ?? undefined,
      status_in: url.searchParams.get('status_in') ?? undefined,
      booking_type: url.searchParams.get('booking_type') ?? undefined,
      appointment_ids: url.searchParams.get('appointment_ids') ?? undefined,
      include_inquiry_facts: url.searchParams.get('include_inquiry_facts') ?? undefined,
      routine_appointments: url.searchParams.get('routine_appointments') ?? undefined,
      limit: url.searchParams.get('limit') ?? undefined,
      offset: url.searchParams.get('offset') ?? undefined,
      sort_by: url.searchParams.get('sort_by') ?? undefined,
      sort_order: url.searchParams.get('sort_order') ?? undefined,
      upcoming_only: url.searchParams.get('upcoming_only') ?? undefined,
      has_balance_due: url.searchParams.get('has_balance_due') ?? undefined,
      require_customer_id: 'true',
    };

    const parsed = bookingSearchSchema.safeParse(rawParams);

    if (!parsed.success) {
      const message = formatValidationMessage(parsed.error);
      return fail(message, 422, parsed.error.flatten());
    }

    const result = await searchBookings(parsed.data);

    return ok(
      {
        appointments: result.appointments,
        bookings: result.bookings,
        total: result.total,
        has_more: result.has_more,
        limit: parsed.data.limit,
        offset: parsed.data.offset,
        core_search_hint: {
          status_in: CORE_ACTIVE_STATUS_IN,
          docs: CANONICAL_CORE_SEARCH_DOC,
        },
      },
      200,
    );
  } catch (err) {
    if (err instanceof Error) {
      return fail(err.message, 422);
    }
    return errorResponse(err);
  }
}

function formatValidationMessage(error: ZodError) {
  return error.issues.map(issue => issue.message).join('; ') || 'Validation error';
}
