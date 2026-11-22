import { z } from 'zod';

export const bookingRescheduleSchema = z
  .object({
    updates: z.object({
      starts_at: z.string().datetime({ offset: true }).optional().transform(value => value ? new Date(value) : undefined),
      ends_at: z.string().datetime({ offset: true }).optional().transform(value => value ? new Date(value) : undefined),
      staff_id: z.coerce.number().int().positive().optional(),
      notes: z.string().trim().optional(),
    }).refine(
      data => data.starts_at || data.ends_at || data.staff_id !== undefined || data.notes,
      {
        message: 'At least one field must be provided in updates',
        path: ['updates'],
      }
    ),
  })
  .superRefine((data, ctx) => {
    if (data.updates.starts_at && data.updates.ends_at) {
      if (data.updates.starts_at >= data.updates.ends_at) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'starts_at must be before ends_at',
          path: ['updates', 'starts_at'],
        });
      }
    }
  })
  .transform(data => ({
    updates: {
      startsAt: data.updates.starts_at,
      endsAt: data.updates.ends_at,
      staffId: data.updates.staff_id,
      notes: data.updates.notes,
    },
  }));

export type BookingRescheduleInput = z.infer<typeof bookingRescheduleSchema>;

export function validateBookingReschedule(data: unknown) {
  return bookingRescheduleSchema.safeParse(data);
}

