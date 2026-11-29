import { z } from 'zod';

const coreCancelRequestSchema = z.object({
  organization_id: z.coerce.number().int().positive(),
  customer_id: z.coerce.number().int().positive(),
  cancellation_type: z.enum(['cancelled', 'no_show', 'rescheduled', 'user_initiated']),
  reason: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  expected_revision: z.string().min(1).optional().nullable(),
  approved_terms: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  quote_expires_at: z.string().datetime({ precision: 3 }).optional(),
});

export function validateCoreBookingCancellation(payload: unknown) {
  return coreCancelRequestSchema.transform(data => ({
    organizationId: data.organization_id,
    customerId: data.customer_id,
    cancellationType: data.cancellation_type,
    reason: data.reason,
    notes: data.notes,
    expectedRevision: data.expected_revision,
    approvedTerms: data.approved_terms,
    quoteExpiresAt: data.quote_expires_at,
  })).safeParse(payload);
}
