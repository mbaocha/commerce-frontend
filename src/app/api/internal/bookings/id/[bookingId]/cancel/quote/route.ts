/**
 * Dashboard / Clerk path: cancellation quote by numeric booking database ID.
 */

import { auth } from '@clerk/nextjs/server';
import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { getCancellationQuote } from '@/services/cancellation/CancellationService';
import { getOrganization } from '@/utils/organization';

type RouteContext = {
  params: Promise<{
    bookingId: string;
  }>;
};

export async function GET(_request: Request, context: RouteContext) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return fail('Unauthorized', 401);
    }

    const organization = await getOrganization();
    if (!organization) {
      return fail('Organization not found', 404);
    }

    const params = await context.params;
    const bookingId = Number.parseInt(params.bookingId, 10);
    if (!Number.isInteger(bookingId) || bookingId <= 0) {
      return fail('bookingId must be a positive integer.', 400);
    }

    const quote = await getCancellationQuote(organization.id, bookingId);
    return ok({
      provider_revision: quote.providerRevision,
      can_cancel: quote.canCancel,
      reason: quote.reason,
      refund_policy: quote.policyResult || null,
      automatic_refund: false,
      note: 'Policy classification only. Dashboard refunds are a separate action.',
    });
  } catch (err) {
    if (err instanceof Error) {
      return fail(err.message, 422);
    }
    return errorResponse(err);
  }
}
