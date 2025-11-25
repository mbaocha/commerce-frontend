import { z } from 'zod';

export const bookingSearchSchema = z.object({
  organization_id: z.coerce.number().int().positive(),
  // Customer search - at least one optional
  customer_id: z.coerce.number().int().positive().optional(),
  customer_phone: z.string().min(1).max(50).optional(),
  customer_email: z.string().email().max(255).optional(),
  // Date filters
  date_from: z.string().datetime().optional(),
  date_to: z.string().datetime().optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), // YYYY-MM-DD format
  // Status filters
  status: z.enum(['upcoming', 'completed', 'cancelled', 'no-show', 'pending', 'confirmed']).optional(),
  status_in: z.string().optional(), // Comma-separated list of statuses
  // Booking type
  booking_type: z.enum(['service', 'room']).optional(),
  // Pagination
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
  // Sorting
  sort_by: z.enum(['starts_at', 'created_at', 'booking_code']).default('starts_at'),
  sort_order: z.enum(['asc', 'desc']).default('desc'),
  // Special filters
  upcoming_only: z.coerce.boolean().optional(),
  has_balance_due: z.coerce.boolean().optional(), // Only bookings with balance_due > 0
}).refine(
  (data) => {
    // At least one filter must be provided (customer, date, or status)
    return (
      data.customer_id !== undefined ||
      data.customer_phone !== undefined ||
      data.customer_email !== undefined ||
      data.date_from !== undefined ||
      data.date_to !== undefined ||
      data.date !== undefined ||
      data.status !== undefined ||
      data.status_in !== undefined ||
      data.upcoming_only !== undefined ||
      data.has_balance_due !== undefined
    );
  },
  {
    message: 'At least one search filter must be provided (customer, date, status, or upcoming_only)',
  },
);

export type BookingSearchInput = z.infer<typeof bookingSearchSchema>;

