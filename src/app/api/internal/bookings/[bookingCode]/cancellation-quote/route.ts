import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { getCancellationQuote } from '@/services/bookings';
import { getCancellationQuote as getCancellationQuoteById } from '@/services/cancellation/CancellationService';

type RouteContext = {
  params: Promise<{
    bookingCode: string;
  }>;
};

export async function GET(request: Request, context: RouteContext) {
  try {
    const url = new URL(request.url);
    const organizationIdRaw = url.searchParams.get('organization_id');

    if (!organizationIdRaw) {
      return fail('organization_id is required.', 422);
    }

    const organizationId = Number(organizationIdRaw);
    if (!Number.isInteger(organizationId) || organizationId <= 0) {
      return fail('organization_id must be a positive integer.', 422);
    }

    const params = await context.params;
    const bookingCode = params.bookingCode;
    if (!bookingCode) {
      return fail('booking_code is required.', 400);
    }

    // If the bookingCode is numeric, it's actually a bookingId
    // Use the CancellationService directly for numeric IDs
    const numericId = parseInt(bookingCode, 10);
    if (!isNaN(numericId) && String(numericId) === bookingCode) {
      console.log('[CancellationQuoteByCode] Detected numeric ID, using CancellationService', {
        bookingId: numericId,
        organizationId: organizationId,
      });
      
      const quote = await getCancellationQuoteById(organizationId, numericId);
      return ok({
        can_cancel: quote.canCancel,
        reason: quote.reason,
        refund_policy: quote.policyResult || null,
      });
    }

    // Use the booking code-based service for non-numeric codes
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
