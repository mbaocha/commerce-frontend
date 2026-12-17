import { z } from 'zod';

const reservationAvailabilitySchema = z
  .object({
    organization_id: z.coerce
      .number({
        invalid_type_error: 'organization_id must be a number',
        required_error: 'organization_id is required',
      })
      .int('organization_id must be an integer')
      .positive('organization_id must be positive'),
    check_in: z
      .string({
        required_error: 'check_in is required',
      })
      .datetime({
        offset: true,
        message: 'check_in must be an ISO-8601 timestamp',
      })
      .transform(value => new Date(value)),
    check_out: z
      .string({
        required_error: 'check_out is required',
      })
      .datetime({
        offset: true,
        message: 'check_out must be an ISO-8601 timestamp',
      })
      .transform(value => new Date(value)),
    guests: z
      .coerce
      .number({
        invalid_type_error: 'guests must be a number',
      })
      .int('guests must be an integer')
      .min(1, 'guests must be at least 1')
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (data.check_in >= data.check_out) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'check_in must be before check_out',
        path: ['check_in'],
      });
    }
  })
  .transform(data => ({
    organizationId: data.organization_id,
    checkIn: data.check_in,
    checkOut: data.check_out,
    guests: data.guests ?? 1,
  }));

export type ReservationAvailabilityInput = z.infer<typeof reservationAvailabilitySchema>;

export function validateReservationAvailabilityParams(data: unknown) {
  return reservationAvailabilitySchema.safeParse(data);
}

const serviceAvailabilitySchema = z
  .object({
    organization_id: z.coerce
      .number({
        invalid_type_error: 'organization_id must be a number',
        required_error: 'organization_id is required',
      })
      .int('organization_id must be an integer')
      .positive('organization_id must be positive'),
    service_id: z.coerce
      .number({
        invalid_type_error: 'service_id must be a number',
        required_error: 'service_id is required',
      })
      .int('service_id must be an integer')
      .positive('service_id must be positive'),
    staff_id: z.coerce.number().int().positive().max(2147483647).optional(),
    date: z
      .string()
      .refine((value) => {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
          return false;
        }
        const date = new Date(`${value}T00:00:00Z`);
        return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
      }, {
        message: 'date must be an ISO date string (YYYY-MM-DD)',
      })
      .optional(),
  })
  .transform(data => ({
    organizationId: data.organization_id,
    serviceId: data.service_id,
    ...(data.staff_id === undefined ? {} : { staffId: data.staff_id }),
    date: data.date ? new Date(`${data.date}T00:00:00.000Z`) : undefined,
    dateString: data.date ?? null,
  }));

export type ServiceAvailabilityInput = z.infer<typeof serviceAvailabilitySchema>;

export function validateServiceAvailabilityParams(data: unknown) {
  return serviceAvailabilitySchema.safeParse(data);
}
