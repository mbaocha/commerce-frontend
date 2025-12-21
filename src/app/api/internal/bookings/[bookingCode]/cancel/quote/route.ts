/**
 * GET /api/internal/bookings/[bookingCode]/cancel/quote
 * Get cancellation quote (preview policy without cancelling)
 */

import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { getCancellationQuote } from '@/services/bookings';
import { getCancellationQuote as getCancellationQuoteById } from '@/services/cancellation/CancellationService';
import { getOrganization } from '@/utils/organization';

type RouteContext = {
  params: Promise<{
    bookingCode: string;
  }>;
};

export async function GET(_request: Request, context: RouteContext) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return fail('Organization not found', 404);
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
        organizationId: organization.id,
      });
      
      const quote = await getCancellationQuoteById(organization.id, numericId);
      return ok({
        can_cancel: quote.canCancel,
        reason: quote.reason,
        refund_policy: quote.policyResult || null,
      });
    }

    // Use the booking code-based service for non-numeric codes
    const quote = await getCancellationQuote(organization.id, bookingCode);
    return ok(quote);
  } catch (err) {
    console.error('[CancellationQuoteByCode] Error getting quote:', err);
    
    if (err instanceof Error) {
      if (err.message === 'Booking not found.') {
        return fail(err.message, 404);
      }
      return fail(err.message, 422);
    }
    return errorResponse(err);
  }
}

