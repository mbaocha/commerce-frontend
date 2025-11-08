import { z } from 'zod';

const rawCancellationSchema = z.object({
  organization_id: z.coerce
    .number({
      invalid_type_error: 'organization_id must be a number',
      required_error: 'organization_id is required',
    })
    .int('organization_id must be an integer')
    .positive('organization_id must be positive'),
  cancellation_type: z
    .string({
      required_error: 'cancellation_type is required',
    })
    .trim()
    .min(1, 'cancellation_type cannot be empty'),
  reason: z
    .string()
    .trim()
    .min(1, 'reason cannot be empty')
    .optional(),
  notes: z
    .string()
    .trim()
    .min(1, 'notes cannot be empty')
    .optional(),
});

const cancellationSchema = rawCancellationSchema.transform(data => ({
  organizationId: data.organization_id,
  cancellationType: data.cancellation_type,
  reason: data.reason,
  notes: data.notes,
}));

export type CancelBookingInput = z.infer<typeof cancellationSchema>;

export function validateCancellationPayload(data: unknown) {
  return cancellationSchema.safeParse(data);
}
