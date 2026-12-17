/**
 * GET /api/internal/bookings/[bookingCode]/refund/quote
 * Get refund quote for a booking (without requiring cancellation record)
 */

import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { getRefundQuote } from '@/services/refund/RefundService';
import { getOrganization } from '@/utils/organization';

type RouteContext = {
  params: Promise<{
    bookingCode: string;
  }>;
};

export async function GET(request: Request, context: RouteContext) {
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

    const url = new URL(request.url);
    const requestedAmount = Number(url.searchParams.get('amount') || '0');
    const refundMethod = url.searchParams.get('method') || 'cash';

    if (requestedAmount <= 0) {
      return fail('Requested amount must be greater than zero', 400);
    }

    // If bookingCode is numeric, it's actually a bookingId
    const numericId = Number.parseInt(bookingCode, 10);
    let bookingId: number | undefined;

    if (!Number.isNaN(numericId) && String(numericId) === bookingCode) {
      bookingId = numericId;
    } else {
      // TODO: Look up booking by code if needed
      return fail('Booking ID is required for non-numeric booking codes', 400);
    }

    const quote = await getRefundQuote(
      organization.id,
      null, // No cancellation ID
      requestedAmount,
      refundMethod as any,
      bookingId,
      url.searchParams.get('currency') ?? undefined,
    );

    return ok({
      can_refund: quote.canRefund,
      reason: quote.reason,
      refundable_amount: quote.refundableAmount,
      max_refundable: quote.maxRefundable,
      policy: quote.policyResult,
    });
  } catch (err) {
    if (err instanceof Error) {
      return fail(err.message, 422);
    }

    return errorResponse(err);
  }
}
