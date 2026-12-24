import { z } from 'zod';

import { resolveBookingSubjectInput } from '@/libs/validation/bookedFor';
import type { BookingSubjectSnapshot } from '@/types/bookedFor';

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
    booked_for: z.unknown().optional(),
    booking_subject: z.unknown().optional(),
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
    if (data.booked_for !== undefined && data.booked_for !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'booked_for is not supported for room or reservation bookings',
        path: ['booked_for'],
      });
    }
    if (data.booking_subject !== undefined && data.booking_subject !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'booking_subject is not supported for room or reservation bookings',
        path: ['booking_subject'],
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
    bookedFor: null as null,
  }));

const serviceBookingSchema = z
  .object({
    organization_id: positiveInt,
    customer_id: positiveInt,
    booking_type: z.literal('service'),
    contact_phone: z.string().regex(/^\+\d{7,15}$/).optional(),
    item_id: positiveInt,
    staff_id: positiveInt.optional(),
    start_time: z
      .string()
      .datetime({ offset: true, message: 'start_time must be an ISO-8601 timestamp with timezone' }),
    end_time: z
      .string()
      .datetime({ offset: true, message: 'end_time must be an ISO-8601 timestamp with timezone' })
      .optional(),
    expected_end_time: z.string().datetime({ offset: true }).optional(),
    financial_fingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    // ADR-012 5C.4: the files held for this attempt under `operation_key`.
    operation_key: z.string().min(1).max(255).optional(),
    attachments: z.array(z.object({
      attachment: z.string().uuid().regex(/^[a-f0-9-]+$/),
      revision: z.number().int().positive().safe(),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      requirement: z.string().min(1).max(64),
      requirement_revision: z.string().regex(/^[a-f0-9]{64}$/),
    }).strict()).min(1).max(10).optional(),
    addons: addonsSchema,
    booked_for: z.unknown().optional(),
    booking_subject: z.unknown().optional(),
  })
  .superRefine((data, ctx) => {
    if (!!data.attachments !== !!data.operation_key || (data.attachments && !data.expected_end_time)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'attachments and operation_key are required together, on an exact booking',
        path: ['attachments'],
      });
    }

    if (data.expected_end_time && (
      data.end_time !== undefined || new Date(data.expected_end_time) <= new Date(data.start_time)
    )) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'expected_end_time must follow start_time and cannot be combined with end_time',
        path: ['expected_end_time'],
      });
    }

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

    const resolved = resolveBookingSubjectInput({
      bookingSubject: data.booking_subject,
      bookedFor: data.booked_for,
    });
    if (!resolved.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: resolved.error,
        path: data.booking_subject !== undefined ? ['booking_subject'] : ['booked_for'],
      });
    }
  })
  .transform((data) => {
    const resolved = resolveBookingSubjectInput({
      bookingSubject: data.booking_subject,
      bookedFor: data.booked_for,
    });
    const bookedFor: BookingSubjectSnapshot | null = resolved.ok ? resolved.value : null;

    return {
      type: 'service' as const,
      ...(data.contact_phone ? { contactPhone: data.contact_phone } : {}),
      organizationId: data.organization_id,
      customerId: data.customer_id,
      itemId: data.item_id,
      staffId: data.staff_id ?? null,
      startTime: new Date(data.start_time),
      windowEndTime: data.end_time ? new Date(data.end_time) : null,
      ...(data.expected_end_time ? { expectedEndTime: new Date(data.expected_end_time) } : {}),
      ...(data.attachments ? { operationKey: data.operation_key!, attachments: data.attachments } : {}),
      addons: data.addons,
      bookedFor,
      ...(data.financial_fingerprint ? { financialFingerprint: data.financial_fingerprint } : {}),
    };
  });

const bookingSchema = z.union([roomBookingSchema, serviceBookingSchema]);

export type BookingPayload = z.infer<typeof bookingSchema>;

export function validateBookingPayload(data: unknown) {
  return bookingSchema.safeParse(data);
}
