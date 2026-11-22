import { z } from 'zod';

/**
 * Core-facing service appointment reschedule body.
 * Date/time only — staff/service/recipient/customer mutations are rejected.
 */
export const coreBookingRescheduleSchema = z
  .object({
    organization_id: z.coerce.number().int().positive(),
    customer_id: z.coerce.number().int().positive(),
    new_starts_at: z.string().datetime({ offset: true }),
    new_ends_at: z.string().datetime({ offset: true }).optional().nullable(),
    expected_revision: z.string().min(1),
    reason: z.string().trim().max(2000).optional().nullable(),
    /** Advisory / fingerprint binding only — never authoritative. */
    availability_fingerprint: z.string().trim().max(255).optional().nullable(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.new_ends_at) {
      const start = new Date(data.new_starts_at);
      const end = new Date(data.new_ends_at);
      if (!(start < end)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'new_ends_at must be after new_starts_at',
          path: ['new_ends_at'],
        });
      }
    }
  })
  .transform(data => ({
    organizationId: data.organization_id,
    customerId: data.customer_id,
    newStartsAt: new Date(data.new_starts_at),
    newStartsAtIso: data.new_starts_at,
    newEndsAt: data.new_ends_at ? new Date(data.new_ends_at) : null,
    newEndsAtIso: data.new_ends_at ?? null,
    expectedRevision: data.expected_revision,
    reason: data.reason ?? null,
    availabilityFingerprint: data.availability_fingerprint ?? null,
  }));

export type CoreBookingRescheduleInput = z.infer<typeof coreBookingRescheduleSchema>;

export function validateCoreBookingReschedule(data: unknown) {
  return coreBookingRescheduleSchema.safeParse(data);
}
