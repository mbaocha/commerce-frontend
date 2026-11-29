import { z } from 'zod';

const coreCancelRequestSchema = z.object({
  organization_id: z.coerce.number().int().positive(),
  customer_id: z.coerce.number().int().positive(),
  cancellation_type: z.enum(['cancelled', 'no_show', 'rescheduled', 'user_initiated']),
  reason: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  expected_revision: z.string().min(1).optional().nullable(),
});

export function validateCoreBookingCancellation(payload: unknown) {
  return coreCancelRequestSchema.transform(data => ({
    organizationId: data.organization_id,
    customerId: data.customer_id,
    cancellationType: data.cancellation_type,
    reason: data.reason,
    notes: data.notes,
    expectedRevision: data.expected_revision,
  })).safeParse(payload);
}
