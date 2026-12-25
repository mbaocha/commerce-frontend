import { NextResponse } from 'next/server';
import { z } from 'zod';

import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { createBookingPaymentIntent } from '@/services/createBookingPaymentIntent';

const requestSchema = z.object({
  organization_id: z.coerce.number().int().positive(),
  booking_id: z.coerce.number().int().positive(),
  payment: z.object({
    amount: z.coerce.number().positive('amount must be greater than zero'),
    currency: z.string().optional(),
    method: z.literal('stripe'),
  }),
  // Optional chat origin: a malformed value is dropped, never a failed payment.
  conversation_id: z.string().uuid().optional().catch(undefined),
  actor_id: z.string().uuid().optional().catch(undefined),
});

export async function POST(request: Request) {
  try {
    const authError = assertInternalServiceAuth(request);
    if (authError) {
      return authError;
    }

    const payload = await request.json();
    const parsed = requestSchema.safeParse(payload);

    if (!parsed.success) {
      const message = formatValidationMessage(parsed.error);
      return fail(message, 422, parsed.error.flatten());
    }

    const {
      organization_id: organizationId,
      booking_id: bookingId,
      payment: { amount: requestedAmount, currency: overrideCurrency, method },
      conversation_id: conversationId,
      actor_id: actorId,
    } = parsed.data;

    const result = await createBookingPaymentIntent({
      organizationId,
      bookingId,
      requestedAmount,
      overrideCurrency,
      method,
      conversationId,
      actorId,
    });

    if (!result.ok) {
      return NextResponse.json(
        { success: false, code: result.code, message: result.message },
        { status: result.status },
      );
    }

    return ok({ payment_url: result.paymentUrl, ...(result.checkout ? { checkout: result.checkout } : {}) });
  } catch (err) {
    if (err instanceof SyntaxError) {
      return fail('Invalid JSON payload', 400);
    }

    if (err instanceof Error) {
      return fail(err.message, 422);
    }

    return errorResponse(err);
  }
}

function formatValidationMessage(error: z.ZodError) {
  return error.issues.map(issue => issue.message).join('; ') || 'Validation error';
}
