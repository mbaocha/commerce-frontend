/**
 * GET /api/internal/cancellations/[cancellationId]/refund/quote
 * Get refund quote (preview policy without processing)
 */

import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { getRefundQuote } from '@/services/refund/RefundService';
import { getOrganization } from '@/utils/organization';

type RouteContext = {
  params: Promise<{
    cancellationId: string;
  }>;
};

export async function GET(request: Request, context: RouteContext) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return fail('Organization not found', 404);
    }

    const params = await context.params;
    const cancellationId = Number.parseInt(params.cancellationId, 10);

    if (!Number.isInteger(cancellationId) || cancellationId <= 0) {
      return fail('Invalid cancellation ID', 400);
    }

    const url = new URL(request.url);
    const requestedAmount = Number(url.searchParams.get('amount') || '0');
    const refundMethod = url.searchParams.get('method') || 'stripe_automatic';

    if (requestedAmount <= 0) {
      return fail('Requested amount must be greater than zero', 400);
    }

    const quote = await getRefundQuote(
      organization.id,
      cancellationId, // cancellationId (2nd parameter)
      requestedAmount, // requestedAmount (3rd parameter)
      refundMethod as any, // refundMethod (4th parameter)
      undefined, // bookingId not needed when cancellationId is provided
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
