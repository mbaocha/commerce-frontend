import { z } from 'zod';

export const bookingSearchSchema = z.object({
  organization_id: z.coerce.number().int().positive(),
  // Customer search - at least one optional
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
  // Pagination
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
  // Sorting
  sort_by: z.enum(['starts_at', 'created_at', 'booking_code']).default('starts_at'),
  sort_order: z.enum(['asc', 'desc']).default('desc'),
  // Special filters
  upcoming_only: z.coerce.boolean().optional(),
  has_balance_due: z.coerce.boolean().optional(), // Only bookings with balance_due > 0
});
// Note: All filters are optional - can search all bookings for organization if no filters provided

export type BookingSearchInput = z.infer<typeof bookingSearchSchema>;
