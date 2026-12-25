import { z } from 'zod';

import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { getPaymentUrl, recoverPaymentUrl } from '@/services/paymentUrl';

// Optional chat origin: a malformed value is dropped, never a failed payment.
const chatOrigin = z.object({
  conversation_id: z.string().uuid().optional().catch(undefined),
  actor_id: z.string().uuid().optional().catch(undefined),
});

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

    const rawCustomerId = url.searchParams.get('customer_id');
    const customerId = rawCustomerId === null ? undefined : Number(rawCustomerId);
    if (customerId !== undefined && (!Number.isSafeInteger(customerId) || customerId <= 0)) {
      return fail('customer_id must be a positive integer.', 422);
    }
    const result = customerId === undefined
      ? await getPaymentUrl(organizationId, bookingCode)
      : await getPaymentUrl(organizationId, bookingCode, customerId);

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

export async function POST(request: Request, context: RouteContext) {
  const authError = assertInternalServiceAuth(request);
  if (authError) {
    return authError;
  }
  const { bookingCode } = await context.params;
  const query = new URL(request.url).searchParams;
  const organizationId = Number(query.get('organization_id'));
  const customerId = Number(query.get('customer_id'));
  if (!bookingCode || !Number.isSafeInteger(organizationId) || organizationId <= 0
    || !Number.isSafeInteger(customerId) || customerId <= 0) {
    return fail('Invalid booking scope.', 422);
  }
  const { conversation_id: conversationId, actor_id: actorId } = chatOrigin.parse(Object.fromEntries(query));
  const result = await recoverPaymentUrl(organizationId, bookingCode, customerId, { conversationId, actorId });
  return result ? ok(result, 200) : fail('Booking not found.', 404);
}
