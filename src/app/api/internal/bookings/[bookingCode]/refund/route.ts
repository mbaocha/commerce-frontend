/**
 * Booking-based Refund API Route
 *
 * Processes refunds for bookings without requiring a cancellation record.
 * Supports manual refunds (cash, POS, transfer) and Stripe refunds.
 * Handles both numeric bookingId and string bookingCode.
 */

import { auth } from '@clerk/nextjs/server';
import { z } from 'zod';

import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { processRefund, ServiceRefundError } from '@/services/refund/RefundService';
import { getOrganization } from '@/utils/organization';

type RouteContext = {
  params: Promise<{
    bookingCode: string;
  }>;
};

const refundRequestSchema = z.object({
  booking_id: z.coerce.number().positive('Booking ID must be a positive number').optional(),
  refund_amount: z.coerce.number().positive('Refund amount must be greater than zero'),
  refund_currency: z.string().min(1, 'Currency is required'),
  refund_method: z.enum([
    'stripe_automatic',
    'stripe_manual',
    'cash',
    'pos',
    'transfer',
    'mobile_money',
    'other',
  ]),
  notes: z.string().optional().nullable(),
  policy_override_reason: z.string().trim().min(1).max(500).optional(),
  skip_booking_status_check: z.boolean().optional().default(false),
});

/**
 * POST /api/internal/bookings/[bookingCode]/refund
 * Process a refund for a booking (without requiring cancellation record)
 */
export async function POST(request: Request, context: RouteContext) {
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
    const bookingCode = params.bookingCode;
    if (!bookingCode) {
      return fail('booking_code is required.', 400);
    }

    const payload = await request.json();
    const parsed = refundRequestSchema.safeParse(payload);

    if (!parsed.success) {
      const message = parsed.error.issues.map(issue => issue.message).join('; ') || 'Validation error';
      return fail(message, 422, parsed.error.flatten());
    }

    // If bookingCode is numeric, it's actually a bookingId
    const numericId = Number.parseInt(bookingCode, 10);
    let bookingId: number;

    if (!Number.isNaN(numericId) && String(numericId) === bookingCode) {
      // Numeric ID provided directly
      bookingId = numericId;
    } else if (parsed.data.booking_id) {
      // booking_id provided in payload
      bookingId = parsed.data.booking_id;
    } else {
      // Need to look up booking by code
      // TODO: Implement booking lookup by code if needed
      return fail('Booking ID is required for non-numeric booking codes', 400);
    }

    const result = await processRefund({
      organizationId: organization.id,
      cancellationId: null, // No cancellation record
      bookingId,
      refundAmount: parsed.data.refund_amount,
      invalidServiceAmountType: typeof payload.refund_amount !== 'number' && typeof payload.refund_amount !== 'string',
      refundCurrency: parsed.data.refund_currency,
      refundMethod: parsed.data.refund_method,
      notes: parsed.data.notes || null,
      userId,
      policyOverrideReason: parsed.data.policy_override_reason,
      idempotencyKey: request.headers.get('Idempotency-Key') ?? undefined,
      skipBookingStatusCheck: parsed.data.skip_booking_status_check,
    });

    if (!result.success) {
      return fail(result.error || 'Failed to process refund', 422, result.operationId ? { operation_id: result.operationId, status: result.refundStatus } : null);
    }

    return ok({
      message: result.error ?? 'Refund processed successfully',
      refund: {
        id: result.refundId,
        ...(result.operationId ? { operation_id: result.operationId } : {}),
        booking_id: bookingId,
        amount: parsed.data.refund_amount,
        currency: parsed.data.refund_currency,
        method: parsed.data.refund_method,
        status: result.refundStatus,
        refund_reason: 'manual_refund_without_cancellation',
        refund_context: 'booking_refund',
      },
    });
  } catch (err) {
    if (err instanceof SyntaxError) {
      return fail('Invalid JSON payload', 400);
    }

    if (err instanceof ServiceRefundError) {
      return fail(err.message, err.status, { retryable: false });
    }

    if (err instanceof Error) {
      return fail(err.message, 422);
    }

    return errorResponse(err);
  }
}
