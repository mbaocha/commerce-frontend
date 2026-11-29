import { z } from 'zod';

import { ACTIVE_CANCELLABLE_STATUSES } from '@/types/appointment';

export const bookingSearchSchema = z.object({
  organization_id: z.coerce.number().int().positive(),
  // Customer search - Core requires customer_id; still optional for other internal callers
  customer_id: z.coerce.number().int().positive().optional(),
  customer_phone: z.string().min(1).max(50).optional(),
  customer_email: z.string().email().max(255).optional(),
  // Date filters
  date_from: z.string().optional(), // ISO datetime or YYYY-MM-DD
  date_to: z.string().optional(), // ISO datetime or YYYY-MM-DD
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), // YYYY-MM-DD format
  // Status filters
  status: z.enum(['upcoming', 'completed', 'cancelled', 'no-show', 'pending', 'confirmed']).optional(),
  status_in: z.string().optional(), // Comma-separated list of statuses
  // Booking type
  booking_type: z.enum(['service', 'reservation']).optional(),
  appointment_ids: z.string().max(800).regex(/^\d+(,\d+)*$/)
    .transform(value => value.split(',').map(Number))
    .pipe(z.array(z.number().int().positive().max(2147483647)).max(50)).optional(),
  include_inquiry_facts: z.literal('true').optional(),
  routine_appointments: z.literal('true').optional(),
  // Pagination
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
  // Sorting
  sort_by: z.enum(['starts_at', 'created_at', 'booking_code']).default('starts_at'),
  sort_order: z.enum(['asc', 'desc']).default('asc'),
  /**
   * When true: starts_at >= now AND status IN pending|confirmed|upcoming.
   * Prefer explicit date_from + status_in for Core.
   */
  upcoming_only: z.coerce.boolean().optional(),
  has_balance_due: z.coerce.boolean().optional(),
  /** When true (Core), customer_id is required. */
  require_customer_id: z.coerce.boolean().optional(),
}).superRefine((data, ctx) => {
  if ((data.require_customer_id || data.appointment_ids || data.include_inquiry_facts || data.routine_appointments) && !data.customer_id) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'customer_id is required.',
      path: ['customer_id'],
    });
  }
});

export type BookingSearchInput = z.infer<typeof bookingSearchSchema>;

/** Documented Core defaults for active future appointments. */
export const CORE_ACTIVE_STATUS_IN = ACTIVE_CANCELLABLE_STATUSES.join(',');
