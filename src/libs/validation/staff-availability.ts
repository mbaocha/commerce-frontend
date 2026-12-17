import { z } from 'zod';

const baseOrganizationId = z.coerce.number({
  invalid_type_error: 'organization_id must be a number',
  required_error: 'organization_id is required',
}).int('organization_id must be an integer').positive('organization_id must be positive');

const timeFormat = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, {
  message: 'Time must be in HH:MM format (24-hour)',
});

export const staffAvailabilityQuerySchema = z
  .object({
    organization_id: baseOrganizationId,
    date: z
      .string({
        required_error: 'date is required',
      })
      .refine((value) => {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
          return false;
        }
        const date = new Date(`${value}T00:00:00Z`);
        return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
      }, {
        message: 'date must be an ISO date string (YYYY-MM-DD)',
      }),
    service_id: z.coerce.number().int().positive().optional(),
    role: z.string().trim().optional(),
    time_from: timeFormat.optional(),
    time_to: timeFormat.optional(),
    duration_minutes: z.coerce.number().int().positive().optional().default(60),
  })
  .transform(data => ({
    organizationId: data.organization_id,
    date: new Date(`${data.date}T00:00:00.000Z`),
    dateString: data.date,
    serviceId: data.service_id,
    role: data.role,
    timeFrom: data.time_from,
    timeTo: data.time_to,
    durationMinutes: data.duration_minutes,
  }));

export type StaffAvailabilityQueryInput = z.infer<typeof staffAvailabilityQuerySchema>;

export function validateStaffAvailabilityQuery(data: unknown) {
  return staffAvailabilityQuerySchema.safeParse(data);
}
