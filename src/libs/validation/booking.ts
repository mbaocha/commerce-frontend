import { z } from 'zod';

const positiveInt = z.coerce
  .number()
  .int('must be an integer')
  .positive('must be positive');

const extrasSchema = z
  .array(
    z.object({
      id: positiveInt,
      quantity: z.coerce.number().int().positive().optional(),
    }),
  )
  .optional()
  .transform(extras => extras ?? []);

const addonsSchema = z
  .array(
    z.object({
      id: positiveInt,
      quantity: z.coerce.number().int().positive().optional(),
    }),
  )
  .optional()
  .transform(addons => addons ?? []);

const roomBookingSchema = z
  .object({
    organization_id: positiveInt,
    customer_id: positiveInt,
    // Domain is reservation; 'room' accepted as legacy alias for compatibility.
    booking_type: z.union([z.literal('room'), z.literal('reservation')]),
    item_id: positiveInt,
    check_in: z
      .string()
      .datetime({ offset: true, message: 'check_in must be an ISO-8601 timestamp with timezone' }),
    check_out: z
      .string()
      .datetime({ offset: true, message: 'check_out must be an ISO-8601 timestamp with timezone' }),
    guests: z.coerce.number().int().min(1).optional(),
    extras: extrasSchema,
  })
  .superRefine((data, ctx) => {
    const checkIn = new Date(data.check_in);
    const checkOut = new Date(data.check_out);
    if (checkIn >= checkOut) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'check_in must be before check_out',
        path: ['check_in'],
      });
    }
  })
  .transform(data => ({
    type: 'reservation' as const, // domain vocabulary
    bookingKind: data.booking_type,
    organizationId: data.organization_id,
    customerId: data.customer_id,
    itemId: data.item_id,
    checkIn: new Date(data.check_in),
    checkOut: new Date(data.check_out),
    guests: data.guests ?? 1,
    extras: data.extras,
  }));

const serviceBookingSchema = z
  .object({
    organization_id: positiveInt,
    customer_id: positiveInt,
    booking_type: z.literal('service'),
    item_id: positiveInt,
    staff_id: positiveInt.optional(),
    start_time: z
      .string()
      .datetime({ offset: true, message: 'start_time must be an ISO-8601 timestamp with timezone' }),
    end_time: z
      .string()
      .datetime({ offset: true, message: 'end_time must be an ISO-8601 timestamp with timezone' })
      .optional(),
    addons: addonsSchema,
  })
  .superRefine((data, ctx) => {
    if (data.end_time) {
      const start = new Date(data.start_time);
      const end = new Date(data.end_time);
      if (end < start) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'end_time cannot be before start_time',
          path: ['end_time'],
        });
      }
    }
  })
  .transform(data => ({
    type: 'service' as const,
    organizationId: data.organization_id,
    customerId: data.customer_id,
    itemId: data.item_id,
    staffId: data.staff_id ?? null,
    startTime: new Date(data.start_time),
    windowEndTime: data.end_time ? new Date(data.end_time) : null,
    addons: data.addons,
  }));

const bookingSchema = z.union([roomBookingSchema, serviceBookingSchema]);

export type BookingPayload = z.infer<typeof bookingSchema>;

export function validateBookingPayload(data: unknown) {
  return bookingSchema.safeParse(data);
}
