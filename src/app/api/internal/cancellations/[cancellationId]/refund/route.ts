/**
 * Universal Refund API Route
 *
 * Processes refunds using the universal RefundService.
 * Supports Stripe automatic refunds and manual refunds.
 */

import { auth } from '@clerk/nextjs/server';
import { z } from 'zod';

import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { processRefund, ServiceRefundError } from '@/services/refund/RefundService';
import { getOrganization } from '@/utils/organization';

type RouteContext = {
  params: Promise<{
    cancellationId: string;
  }>;
};

const refundRequestSchema = z.object({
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
});

/**
 * POST /api/internal/cancellations/[cancellationId]/refund
 * Process a refund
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
    const cancellationId = Number.parseInt(params.cancellationId, 10);

    if (!Number.isInteger(cancellationId) || cancellationId <= 0) {
      return fail('Invalid cancellation ID', 400);
    }

    const payload = await request.json();
    const parsed = refundRequestSchema.safeParse(payload);

    if (!parsed.success) {
      const message = parsed.error.issues.map(issue => issue.message).join('; ') || 'Validation error';
      return fail(message, 422, parsed.error.flatten());
    }

    const result = await processRefund({
      organizationId: organization.id,
      cancellationId,
      refundAmount: parsed.data.refund_amount,
      invalidServiceAmountType: typeof payload.refund_amount !== 'number' && typeof payload.refund_amount !== 'string',
      refundCurrency: parsed.data.refund_currency,
      refundMethod: parsed.data.refund_method,
      notes: parsed.data.notes || null,
      userId,
      policyOverrideReason: parsed.data.policy_override_reason,
      idempotencyKey: request.headers.get('Idempotency-Key') ?? undefined,
    });

    if (!result.success) {
      return fail(result.error || 'Failed to process refund', 422, result.operationId ? { operation_id: result.operationId, status: result.refundStatus } : null);
    }

    return ok({
      message: result.error ?? 'Refund processed successfully',
      refund: {
        id: result.refundId,
        ...(result.operationId ? { operation_id: result.operationId } : {}),
        cancellation_id: cancellationId,
        amount: parsed.data.refund_amount,
        currency: parsed.data.refund_currency,
        method: parsed.data.refund_method,
        status: result.refundStatus,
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
