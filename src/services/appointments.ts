import { createHash } from 'node:crypto';

import { and, eq, sql } from 'drizzle-orm';

import { db } from '@/libs/DB';
import {
  bookingsSchema,
  catalogItemsSchema,
  organizationsSchema,
} from '@/models/Schema';
import type { CanonicalAppointment } from '@/types/appointment';
import { getOrganizationTimezone } from '@/utils/whatsapp-formatting';

export type OwnedBookingRow = {
  id: number;
  organizationId: number;
  customerId: number;
  catalogItemId: number;
  bookingType: string;
  status: string;
  startsAt: Date;
  endsAt: Date;
  totalAmount: string;
  paidAmount: string;
  balanceDue: string;
  bookingCode: string | null;
  meta: Record<string, unknown> | null;
  updatedAt: Date;
  staffId: number | null;
  itemName: string;
  itemCanonicalKey: string | null;
  organizationCountry: string | null;
};

/**
 * Resolve booking strictly by public booking_code (never by numeric id shape)
 * scoped to organization + customer. Non-enumerating: callers should map null → same 404.
 */
export async function findOwnedBookingByCode(params: {
  organizationId: number;
  customerId: number;
  bookingCode: string;
  client?: typeof db;
}): Promise<OwnedBookingRow | null> {
  const client = params.client ?? db;
  const rows = await client
    .select({
      id: bookingsSchema.id,
      organizationId: bookingsSchema.organizationId,
      customerId: bookingsSchema.customerId,
      catalogItemId: bookingsSchema.catalogItemId,
      bookingType: bookingsSchema.bookingType,
      status: bookingsSchema.status,
      startsAt: bookingsSchema.startsAt,
      endsAt: bookingsSchema.endsAt,
      totalAmount: bookingsSchema.totalAmount,
      paidAmount: bookingsSchema.paidAmount,
      balanceDue: bookingsSchema.balanceDue,
      bookingCode: bookingsSchema.bookingCode,
      meta: bookingsSchema.meta,
      updatedAt: bookingsSchema.updatedAt,
      staffId: bookingsSchema.staffId,
      itemName: catalogItemsSchema.name,
      itemCanonicalKey: catalogItemsSchema.canonicalKey,
      organizationCountry: organizationsSchema.country,
    })
    .from(bookingsSchema)
    .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
    .innerJoin(organizationsSchema, eq(bookingsSchema.organizationId, organizationsSchema.id))
    .where(
      and(
        eq(bookingsSchema.organizationId, params.organizationId),
        eq(bookingsSchema.customerId, params.customerId),
        // Public code only — digit-only codes are still codes, not database IDs.
        sql`(bookings.booking_code = ${params.bookingCode} OR bookings.meta ->> 'booking_code' = ${params.bookingCode})`,
      ),
    )
    .limit(1);

  const row = rows[0];
  if (!row) {
    return null;
  }

  return {
    ...row,
    meta: (row.meta ?? {}) as Record<string, unknown>,
  };
}

export function toProviderRevision(updatedAt: Date): string {
  return updatedAt.toISOString();
}

export async function toCanonicalAppointment(row: OwnedBookingRow): Promise<CanonicalAppointment> {
  const code
    = row.bookingCode
    || (typeof row.meta?.booking_code === 'string' ? row.meta.booking_code : '')
    || '';

  const timezone = await getOrganizationTimezone(row.organizationId);

  return {
    appointment_id: row.id,
    booking_code: code,
    organization_id: row.organizationId,
    customer_id: row.customerId,
    booking_type: row.bookingType,
    status: row.status,
    starts_at: row.startsAt.toISOString(),
    ends_at: row.endsAt.toISOString(),
    timezone,
    item: {
      id: row.catalogItemId,
      name: row.itemName,
      canonical_key: row.itemCanonicalKey,
    },
    provider_revision: toProviderRevision(row.updatedAt),
  };
}

export async function getCanonicalAppointment(params: {
  organizationId: number;
  customerId: number;
  bookingCode: string;
}): Promise<CanonicalAppointment | null> {
  const row = await findOwnedBookingByCode(params);
  if (!row) {
    return null;
  }
  return toCanonicalAppointment(row);
}

export function fingerprintCancelRequest(input: {
  organizationId: number;
  customerId: number;
  bookingCode: string;
  cancellationType: string;
  reason?: string | null;
  notes?: string | null;
  expectedRevision?: string | null;
}): string {
  const payload = JSON.stringify({
    organization_id: input.organizationId,
    customer_id: input.customerId,
    booking_code: input.bookingCode,
    cancellation_type: input.cancellationType,
    reason: input.reason ?? null,
    notes: input.notes ?? null,
    expected_revision: input.expectedRevision ?? null,
  });
  return createHash('sha256').update(payload).digest('hex');
}

export function fingerprintRescheduleRequest(input: {
  organizationId: number;
  customerId: number;
  bookingCode: string;
  newStartsAt: string;
  newEndsAt: string;
  expectedRevision: string;
  reason?: string | null;
  availabilityFingerprint?: string | null;
}): string {
  const payload = JSON.stringify({
    organization_id: input.organizationId,
    customer_id: input.customerId,
    booking_code: input.bookingCode,
    new_starts_at: input.newStartsAt,
    new_ends_at: input.newEndsAt,
    expected_revision: input.expectedRevision,
    reason: input.reason ?? null,
    availability_fingerprint: input.availabilityFingerprint ?? null,
  });
  return createHash('sha256').update(payload).digest('hex');
}

export function fingerprintRescheduleAvailabilitySlot(input: {
  organizationId: number;
  customerId: number;
  appointmentId: number;
  bookingCode: string;
  providerRevision: string;
  serviceId: number;
  staffId: number;
  durationMinutes: number;
  date: string;
  startsAt: string;
  endsAt: string;
}): string {
  const payload = JSON.stringify({
    organization_id: input.organizationId,
    customer_id: input.customerId,
    appointment_id: input.appointmentId,
    booking_code: input.bookingCode,
    provider_revision: input.providerRevision,
    service_id: input.serviceId,
    staff_id: input.staffId,
    duration_minutes: input.durationMinutes,
    date: input.date,
    starts_at: input.startsAt,
    ends_at: input.endsAt,
  });
  return createHash('sha256').update(payload).digest('hex');
}

export function fingerprintRescheduleAvailabilityResponse(input: {
  organizationId: number;
  customerId: number;
  appointmentId: number;
  bookingCode: string;
  providerRevision: string;
  serviceId: number;
  staffId: number;
  durationMinutes: number;
  date: string;
  expectedRevision: string;
  slotFingerprints: string[];
}): string {
  const payload = JSON.stringify({
    organization_id: input.organizationId,
    customer_id: input.customerId,
    appointment_id: input.appointmentId,
    booking_code: input.bookingCode,
    provider_revision: input.providerRevision,
    service_id: input.serviceId,
    staff_id: input.staffId,
    duration_minutes: input.durationMinutes,
    date: input.date,
    expected_revision: input.expectedRevision,
    slot_fingerprints: [...input.slotFingerprints].sort(),
  });
  return createHash('sha256').update(payload).digest('hex');
}
