/**
 * GET /api/internal/bookings/[bookingCode]/cancel/quote
 *
 * DEPRECATED for Core. Forwards to the canonical cancellation-quote contract when
 * called with internal auth + customer_id + organization_id.
 *
 * Dashboard numeric-ID flows must use:
 *   GET /api/internal/bookings/id/{bookingId}/cancel/quote
 */

import { GET as canonicalQuoteGet } from '@/app/api/internal/bookings/[bookingCode]/cancellation-quote/route';
import { fail } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';

type RouteContext = {
  params: Promise<{
    bookingCode: string;
  }>;
};

export async function GET(request: Request, context: RouteContext) {
  const authError = assertInternalServiceAuth(request);
  if (authError) {
    return authError;
  }

  const url = new URL(request.url);
  if (!url.searchParams.get('customer_id') || !url.searchParams.get('organization_id')) {
    return fail(
      'Deprecated route. Use GET /api/internal/bookings/{bookingCode}/cancellation-quote with organization_id and customer_id, or GET /api/internal/bookings/id/{bookingId}/cancel/quote for dashboard numeric IDs.',
      410,
    );
  }

  return canonicalQuoteGet(request, context);
}
