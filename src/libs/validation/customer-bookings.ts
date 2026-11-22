import { z } from 'zod';

const baseOrganizationId = z.coerce.number({
  invalid_type_error: 'organization_id must be a number',
  required_error: 'organization_id is required',
}).int('organization_id must be an integer').positive('organization_id must be positive');

const optionalPhone = z
  .string()
  .trim()
  .min(1, 'phone cannot be empty')
  .optional()
  .transform(value => (value && value.length > 0 ? value : undefined));

const optionalEmail = z
  .string()
  .trim()
  .email('email must be valid')
  .optional()
  .transform(value => (value && value.length > 0 ? value.toLowerCase() : undefined));

export const customerBookingsQuerySchema = z
  .object({
    organization_id: baseOrganizationId,
    customer_id: z.coerce.number().int().positive().optional(),
    customer_phone: optionalPhone,
    customer_email: optionalEmail,
    upcoming_only: z
      .string()
      .optional()
      .transform(value => value === 'true' || value === '1'),
    status: z.enum(['upcoming', 'completed', 'cancelled', 'no-show']).optional(),
    booking_type: z.enum(['service', 'reservation']).optional(),
    date_from: z.string().datetime({ offset: true }).optional().transform(value => value ? new Date(value) : undefined),
    date_to: z.string().datetime({ offset: true }).optional().transform(value => value ? new Date(value) : undefined),
    limit: z.coerce.number().int().positive().max(100).optional().default(20),
    offset: z.coerce.number().int().nonnegative().optional().default(0),
  })
  .superRefine((data, ctx) => {
    // Either customer_id OR customer_phone/customer_email must be provided
    if (!data.customer_id && !data.customer_phone && !data.customer_email) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Either customer_id, customer_phone, or customer_email is required.',
        path: ['customer_id'],
      });
    }
  })
  .transform(data => ({
    organizationId: data.organization_id,
    customerId: data.customer_id,
    customerPhone: data.customer_phone,
    customerEmail: data.customer_email,
    upcomingOnly: data.upcoming_only ?? false,
    status: data.status,
    bookingType: data.booking_type,
    dateFrom: data.date_from,
    dateTo: data.date_to,
    limit: data.limit,
    offset: data.offset,
  }));

export type CustomerBookingsQueryInput = z.infer<typeof customerBookingsQuerySchema>;

export function validateCustomerBookingsQuery(data: unknown) {
  return customerBookingsQuerySchema.safeParse(data);
}

