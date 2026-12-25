import { randomUUID } from 'node:crypto';

import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { db } from '@/libs/DB';
import {
  availabilitySettingsSchema,
  bookingsSchema,
  cancellationsSchema,
  catalogItemsSchema,
  customersSchema,
  idempotencyRecordsSchema,
  organizationsSchema,
  paymentsSchema,
  staffSchema,
  staffServicesSchema,
} from '@/models/Schema';
import { getCanonicalAppointment, toProviderRevision } from '@/services/appointments';
import { createBooking } from '@/services/bookings';
import { searchBookings } from '@/services/bookingSearch';
import * as idempotency from '@/services/idempotency';
import { lookupRescheduleOutcome, rescheduleAppointmentByCode } from '@/services/rescheduleAppointment';
import { RESCHEDULE_CORE_SAFE } from '@/services/rescheduleBooking.phase-c.md';
import type { AvailabilityConfig } from '@/types/AvailabilitySettings';

const dbConfigured = Boolean(process.env.DB_HOST || process.env.DATABASE_URL);

type Fixture = {
  organizationId: number;
  customerId: number;
  customerId2: number;
  staffId: number;
  serviceId: number;
};

async function seedFixture(
  reschedulingPolicy: AvailabilityConfig['rescheduling_policy'] = { type: 'always' },
): Promise<Fixture> {
  const suffix = randomUUID().slice(0, 8);
  const [org] = await db
    .insert(organizationsSchema)
    .values({
      userId: `user_resched_${suffix}`,
      businessName: `Reschedule Test ${suffix}`,
      country: 'GB',
      bookingCodePrefix: `R${suffix.slice(0, 3).toUpperCase()}`,
      nextBookingNumber: 1,
      businessCategoryId: 'salon',
    })
    .returning();

  const [customer] = await db
    .insert(customersSchema)
    .values({
      organizationId: org!.id,
      name: 'Reschedule Customer',
      email: `resched-${suffix}@example.test`,
      phone: `+1555${String(Date.now()).slice(-7)}`,
    })
    .returning();

  const [customer2] = await db
    .insert(customersSchema)
    .values({
      organizationId: org!.id,
      name: 'Other Customer',
      email: `other-${suffix}@example.test`,
      phone: `+1666${String(Date.now()).slice(-7)}`,
    })
    .returning();

  const [staff] = await db
    .insert(staffSchema)
    .values({
      organizationId: org!.id,
      name: 'Staff One',
      role: 'stylist',
      workStartTime: '00:00',
      workEndTime: '23:59',
      isAvailable: true,
    })
    .returning();

  const [service] = await db
    .insert(catalogItemsSchema)
    .values({
      organizationId: org!.id,
      type: 'service',
      name: `Cut ${suffix}`,
      config: {
        durationMinutes: 60,
        price: 40,
        currency: 'GBP',
      },
      isActive: true,
    })
    .returning();

  await db.insert(staffServicesSchema).values({
    staffId: staff!.id,
    serviceId: service!.id,
  });

  await db.insert(availabilitySettingsSchema).values({
    id: randomUUID(),
    organizationId: org!.id,
    config: {
      business_hours: [0, 1, 2, 3, 4, 5, 6].map(dayOfWeek => ({
        dayOfWeek,
        isOpen: true,
        startTime: '00:00',
        endTime: '23:59',
      })),
      booking_rules: {
        earliestBookingHours: 0,
        latestBookingHours: 24 * 365,
      },
      cancellation_rules: {
        refundType: 'none',
        cancelBeforeHours: 0,
        refundPercent: 0,
      },
      rescheduling_policy: reschedulingPolicy,
    },
  });

  return {
    organizationId: org!.id,
    customerId: customer!.id,
    customerId2: customer2!.id,
    staffId: staff!.id,
    serviceId: service!.id,
  };
}

async function cleanupOrg(organizationId: number) {
  await db.delete(organizationsSchema).where(eq(organizationsSchema.id, organizationId));
}

async function insertAppointment(params: {
  organizationId: number;
  customerId: number;
  serviceId: number;
  staffId: number;
  startsAt: Date;
  endsAt: Date;
  bookingCode: string;
  status?: string;
}) {
  const [row] = await db
    .insert(bookingsSchema)
    .values({
      organizationId: params.organizationId,
      customerId: params.customerId,
      catalogItemId: params.serviceId,
      bookingType: 'service',
      status: params.status ?? 'confirmed',
      startsAt: params.startsAt,
      endsAt: params.endsAt,
      totalAmount: '40.00',
      paidAmount: '0.00',
      balanceDue: '40.00',
      staffId: params.staffId,
      bookingCode: params.bookingCode,
      meta: { booking_code: params.bookingCode },
    })
    .returning();
  return row!;
}

function futureSlot(hoursFromNow: number, durationMinutes = 60) {
  const startsAt = new Date(Date.now() + hoursFromNow * 60 * 60 * 1000);
  // Align to minute boundary for cleaner assertions
  startsAt.setUTCSeconds(0, 0);
  const endsAt = new Date(startsAt.getTime() + durationMinutes * 60 * 1000);
  return { startsAt, endsAt };
}

describe.skipIf(!dbConfigured)('rescheduleAppointmentByCode (live DB)', () => {
  let fixture: Fixture;

  beforeAll(async () => {
    fixture = await seedFixture();
  }, 60_000);

  // Slots are offsets from now, and an interval may not cross local midnight:
  // pin the clock so results do not depend on the time of day of the run.
  beforeEach(() => {
    const pinned = new Date(Date.now() + 24 * 60 * 60 * 1000);
    pinned.setUTCHours(10, 0, 0, 0);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(pinned);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    if (fixture?.organizationId) {
      await cleanupOrg(fixture.organizationId);
    }
  });

  it('successfully reschedules date/time only and preserves identity fields', async () => {
    const original = futureSlot(48);
    const booking = await insertAppointment({
      ...fixture,
      ...original,
      bookingCode: `RS-${randomUUID().slice(0, 6)}`,
    });

    const target = futureSlot(72);
    const result = await rescheduleAppointmentByCode({
      organizationId: fixture.organizationId,
      customerId: fixture.customerId,
      bookingCode: booking.bookingCode!,
      newStartsAt: target.startsAt,
      expectedRevision: toProviderRevision(booking.updatedAt),
      idempotencyKey: `ok-${randomUUID()}`,
    });

    expect(result.ok).toBe(true);

    if (!result.ok) {
      return;
    }

    expect(result.data.appointment.appointment_id).toBe(booking.id);
    expect(result.data.appointment.booking_code).toBe(booking.bookingCode);
    expect(result.data.appointment.item.id).toBe(fixture.serviceId);
    expect(result.data.appointment.staff_id).toBe(fixture.staffId);
    expect(result.data.previous.staff_id).toBe(fixture.staffId);
    expect(result.data.appointment.starts_at).toBe(target.startsAt.toISOString());
    expect(result.data.appointment.ends_at).toBe(target.endsAt.toISOString());
    expect(result.data.previous.starts_at).toBe(original.startsAt.toISOString());
    expect(result.data.side_effects.refund_executed).toBe(false);
    expect(result.data.replayed).toBe(false);

    const [row] = await db
      .select()
      .from(bookingsSchema)
      .where(eq(bookingsSchema.id, booking.id))
      .limit(1);

    expect(row!.staffId).toBe(fixture.staffId);
    expect(row!.catalogItemId).toBe(fixture.serviceId);
    expect(row!.endsAt.getTime() - row!.startsAt.getTime()).toBe(60 * 60 * 1000);

    const fetched = await getCanonicalAppointment({
      organizationId: fixture.organizationId,
      customerId: fixture.customerId,
      bookingCode: booking.bookingCode!,
    });

    expect(fetched?.starts_at).toBe(target.startsAt.toISOString());
    expect(fetched?.staff_id).toBe(fixture.staffId);

    const search = await searchBookings({
      organization_id: fixture.organizationId,
      customer_id: fixture.customerId,
      status_in: 'pending,confirmed,upcoming',
      sort_by: 'starts_at',
      sort_order: 'asc',
      limit: 50,
      offset: 0,
    });
    const found = search.appointments.find(a => a.appointment_id === booking.id);

    expect(found?.starts_at).toBe(target.startsAt.toISOString());

    const cancellationCount = await db
      .select({ id: cancellationsSchema.id })
      .from(cancellationsSchema)
      .where(
        and(
          eq(cancellationsSchema.organizationId, fixture.organizationId),
          eq(cancellationsSchema.bookingId, booking.id),
        ),
      );

    expect(cancellationCount).toHaveLength(0);

    const bookingCount = await db.execute(sql`
      SELECT COUNT(*)::int AS c FROM bookings
      WHERE organization_id = ${fixture.organizationId}
        AND booking_code = ${booking.bookingCode}
    `);

    expect(Number((bookingCount.rows?.[0] as { c: number })?.c ?? 0)).toBe(1);
  });

  it('rolls back the in-place move and receipt if recording the outcome fails', async () => {
    const booking = await insertAppointment({
      ...fixture,
      ...futureSlot(49),
      bookingCode: `RS-${randomUUID().slice(0, 6)}`,
    });
    const target = futureSlot(73);
    const request = {
      organizationId: fixture.organizationId,
      customerId: fixture.customerId,
      bookingCode: booking.bookingCode!,
      newStartsAt: target.startsAt,
      expectedRevision: toProviderRevision(booking.updatedAt),
      idempotencyKey: randomUUID(),
    };
    const [payment] = await db.insert(paymentsSchema).values({
      organizationId: fixture.organizationId,
      bookingType: 'service',
      bookingId: booking.id,
      amount: '5.00',
      currency: 'GBP',
      paymentMethod: 'cash',
      paymentDate: new Date(),
      status: 'succeeded',
    }).returning();
    const fault = vi.spyOn(idempotency, 'completeIdempotencyKey').mockRejectedValueOnce(new Error('forced receipt failure'));
    try {
      await expect(rescheduleAppointmentByCode(request)).rejects.toThrow('forced receipt failure');
    } finally {
      fault.mockRestore();
    }
    const stored = () => db.select().from(bookingsSchema).where(eq(bookingsSchema.id, booking.id));

    expect(await stored()).toEqual([booking]);
    expect(await db.select().from(paymentsSchema).where(eq(paymentsSchema.bookingId, booking.id))).toEqual([payment]);
    expect(await db.select().from(idempotencyRecordsSchema).where(and(
      eq(idempotencyRecordsSchema.organizationId, fixture.organizationId),
      eq(idempotencyRecordsSchema.idempotencyKey, request.idempotencyKey),
    ))).toEqual([]);

    await expect(rescheduleAppointmentByCode(request)).resolves.toMatchObject({ ok: true });
    expect(await stored()).toMatchObject([{
      id: booking.id,
      bookingCode: booking.bookingCode,
      catalogItemId: booking.catalogItemId,
      staffId: booking.staffId,
      totalAmount: booking.totalAmount,
      startsAt: target.startsAt,
      endsAt: target.endsAt,
    }]);
    expect(await db.select().from(paymentsSchema).where(eq(paymentsSchema.bookingId, booking.id))).toEqual([payment]);

    await db.delete(paymentsSchema).where(eq(paymentsSchema.bookingId, booking.id));
    await db.delete(bookingsSchema).where(eq(bookingsSchema.id, booking.id));
  });

  it('freezes explicit preference and falls back only for staff-neutral flex moves', async () => {
    const tenant = await seedFixture();
    try {
      const [alternate] = await db.insert(staffSchema).values({
        organizationId: tenant.organizationId,
        name: 'Alternate',
        role: 'mechanic',
        isAvailable: true,
      }).returning();
      await db.insert(staffServicesSchema).values({ staffId: alternate!.id, serviceId: tenant.serviceId });
      const booking = await insertAppointment({ ...tenant, ...futureSlot(48), bookingCode: 'FLEX-MOVE' });
      const target = futureSlot(72);
      await insertAppointment({ ...tenant, ...target, bookingCode: 'FLEX-BLOCKER' });
      const request = {
        organizationId: tenant.organizationId,
        customerId: tenant.customerId,
        bookingCode: booking.bookingCode!,
        expectedRevision: toProviderRevision(booking.updatedAt),
        newStartsAt: target.startsAt,
        newEndsAt: target.endsAt,
        staffAssignment: 'flexible' as const,
        idempotencyKey: randomUUID(),
      };

      await expect(rescheduleAppointmentByCode({ ...request, preferredStaffId: tenant.staffId }))
        .resolves.toMatchObject({ ok: false, code: 'replacement_unavailable' });
      expect(await db.select().from(bookingsSchema).where(eq(bookingsSchema.id, booking.id))).toEqual([booking]);
      await expect(rescheduleAppointmentByCode(request)).resolves.toMatchObject({ ok: false, code: 'idempotency_conflict' });

      const move = { ...request, idempotencyKey: randomUUID() };
      const result = await rescheduleAppointmentByCode(move);
      if (!result.ok) {
        throw new Error(result.message);
      }

      expect(result.data.appointment.staff_id).toBe(alternate!.id);
      expect(result.data.previous.staff_id).toBe(tenant.staffId);
      await expect(lookupRescheduleOutcome(move)).resolves.toMatchObject({
        status: 'completed',
        receipt: { appointment: { staff_id: alternate!.id } },
      });
      await expect(lookupRescheduleOutcome({ ...move, preferredStaffId: alternate!.id }))
        .resolves.toEqual({ status: 'conflict' });

      const receiptScope = and(
        eq(idempotencyRecordsSchema.organizationId, tenant.organizationId),
        eq(idempotencyRecordsSchema.idempotencyKey, move.idempotencyKey),
      );
      await db.update(idempotencyRecordsSchema).set({
        response: { ...result.data, appointment: { ...result.data.appointment, staff_id: tenant.staffId } },
      }).where(receiptScope);

      await expect(rescheduleAppointmentByCode(move)).resolves.toMatchObject({ ok: false, code: 'idempotency_conflict' });
      await expect(lookupRescheduleOutcome(move)).resolves.toEqual({ status: 'conflict' });

      await db.update(idempotencyRecordsSchema).set({ response: result.data }).where(receiptScope);
      const later = futureSlot(96);

      await expect(rescheduleAppointmentByCode({
        ...move,
        expectedRevision: result.data.provider_revision,
        idempotencyKey: randomUUID(),
        preferredStaffId: tenant.staffId,
        newStartsAt: later.startsAt,
        newEndsAt: later.endsAt,
      })).resolves.toMatchObject({ ok: true, data: { appointment: { staff_id: tenant.staffId } } });
      await expect(rescheduleAppointmentByCode(move)).resolves.toMatchObject({
        ok: true,
        data: { replayed: true, appointment: { staff_id: alternate!.id } },
      });
      await expect(lookupRescheduleOutcome(move)).resolves.toMatchObject({
        status: 'completed',
        receipt: { appointment: { starts_at: target.startsAt.toISOString() } },
        current_appointment: { starts_at: later.startsAt.toISOString(), staff_id: tenant.staffId },
      });
    } finally {
      await cleanupOrg(tenant.organizationId);
    }
  });

  it('rejects foreign customer without mutating', async () => {
    const slot = futureSlot(50);
    const booking = await insertAppointment({
      ...fixture,
      ...slot,
      bookingCode: `FX-${randomUUID().slice(0, 6)}`,
    });

    const target = futureSlot(80);
    const result = await rescheduleAppointmentByCode({
      organizationId: fixture.organizationId,
      customerId: fixture.customerId2,
      bookingCode: booking.bookingCode!,
      newStartsAt: target.startsAt,
      expectedRevision: toProviderRevision(booking.updatedAt),
      idempotencyKey: `fx-${randomUUID()}`,
    });

    expect(result.ok).toBe(false);

    if (result.ok) {
      return;
    }

    expect(result.code).toBe('not_found');

    const [row] = await db.select().from(bookingsSchema).where(eq(bookingsSchema.id, booking.id));

    expect(row!.startsAt.toISOString()).toBe(slot.startsAt.toISOString());
  });

  it('rejects stale revision', async () => {
    const slot = futureSlot(52);
    const booking = await insertAppointment({
      ...fixture,
      ...slot,
      bookingCode: `ST-${randomUUID().slice(0, 6)}`,
    });

    const result = await rescheduleAppointmentByCode({
      organizationId: fixture.organizationId,
      customerId: fixture.customerId,
      bookingCode: booking.bookingCode!,
      newStartsAt: futureSlot(90).startsAt,
      expectedRevision: '2000-01-01T00:00:00.000Z',
      idempotencyKey: `stale-${randomUUID()}`,
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.code).toBe('stale_revision');
    }
    const [row] = await db.select().from(bookingsSchema).where(eq(bookingsSchema.id, booking.id));

    expect(row).toMatchObject(slot);
  });

  it('rejects cancelled appointments', async () => {
    const slot = futureSlot(54);
    const booking = await insertAppointment({
      ...fixture,
      ...slot,
      bookingCode: `CN-${randomUUID().slice(0, 6)}`,
      status: 'cancelled',
    });

    const result = await rescheduleAppointmentByCode({
      organizationId: fixture.organizationId,
      customerId: fixture.customerId,
      bookingCode: booking.bookingCode!,
      newStartsAt: futureSlot(92).startsAt,
      expectedRevision: toProviderRevision(booking.updatedAt),
      idempotencyKey: `cn-${randomUUID()}`,
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.code).toBe('not_reschedulable_status');
    }
  });

  it('rejects completed appointments', async () => {
    const slot = futureSlot(55);
    const booking = await insertAppointment({
      ...fixture,
      ...slot,
      bookingCode: `CP-${randomUUID().slice(0, 6)}`,
      status: 'completed',
    });

    const result = await rescheduleAppointmentByCode({
      organizationId: fixture.organizationId,
      customerId: fixture.customerId,
      bookingCode: booking.bookingCode!,
      newStartsAt: futureSlot(93).startsAt,
      expectedRevision: toProviderRevision(booking.updatedAt),
      idempotencyKey: `cp-${randomUUID()}`,
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.code).toBe('not_reschedulable_status');
    }
  });

  it('allows self-overlap and blocks overlap with a completed booking', async () => {
    const a = futureSlot(100);
    const bookingA = await insertAppointment({
      ...fixture,
      ...a,
      bookingCode: `A-${randomUUID().slice(0, 6)}`,
    });

    // Move 15 minutes later — overlaps original window; must succeed via self-exclusion
    const selfMoveStart = new Date(a.startsAt.getTime() + 15 * 60 * 1000);
    const selfResult = await rescheduleAppointmentByCode({
      organizationId: fixture.organizationId,
      customerId: fixture.customerId,
      bookingCode: bookingA.bookingCode!,
      newStartsAt: selfMoveStart,
      expectedRevision: toProviderRevision(bookingA.updatedAt),
      idempotencyKey: `self-${randomUUID()}`,
    });

    expect(selfResult.ok).toBe(true);

    const bStart = new Date(selfMoveStart.getTime() + 3 * 60 * 60 * 1000);
    const bookingB = await insertAppointment({
      ...fixture,
      customerId: fixture.customerId2,
      status: 'completed',
      startsAt: bStart,
      endsAt: new Date(bStart.getTime() + 60 * 60 * 1000),
      bookingCode: `B-${randomUUID().slice(0, 6)}`,
    });

    const [freshA] = await db.select().from(bookingsSchema).where(eq(bookingsSchema.id, bookingA.id));
    const overlapResult = await rescheduleAppointmentByCode({
      organizationId: fixture.organizationId,
      customerId: fixture.customerId,
      bookingCode: bookingA.bookingCode!,
      newStartsAt: bookingB.startsAt,
      expectedRevision: toProviderRevision(freshA!.updatedAt),
      idempotencyKey: `ov-${randomUUID()}`,
    });

    expect(overlapResult.ok).toBe(false);

    if (!overlapResult.ok) {
      expect(overlapResult).toMatchObject({
        status: 409,
        code: 'replacement_unavailable',
        message: 'Requested time slot is not available.',
      });
    }
  });

  it('replays identical idempotent success and conflicts on fingerprint change', async () => {
    const slot = futureSlot(110);
    const booking = await insertAppointment({
      ...fixture,
      ...slot,
      bookingCode: `ID-${randomUUID().slice(0, 6)}`,
    });
    const target = futureSlot(130);
    const key = `idem-${randomUUID()}`;

    const first = await rescheduleAppointmentByCode({
      organizationId: fixture.organizationId,
      customerId: fixture.customerId,
      bookingCode: booking.bookingCode!,
      newStartsAt: target.startsAt,
      expectedRevision: toProviderRevision(booking.updatedAt),
      idempotencyKey: key,
      reason: 'first',
    });

    expect(first.ok).toBe(true);

    const replay = await rescheduleAppointmentByCode({
      organizationId: fixture.organizationId,
      customerId: fixture.customerId,
      bookingCode: booking.bookingCode!,
      newStartsAt: target.startsAt,
      expectedRevision: toProviderRevision(booking.updatedAt),
      idempotencyKey: key,
      reason: 'first',
    });

    expect(replay.ok).toBe(true);

    if (replay.ok) {
      expect(replay.data.replayed).toBe(true);
      expect(replay.data.appointment.starts_at).toBe(target.startsAt.toISOString());
    }

    const conflict = await rescheduleAppointmentByCode({
      organizationId: fixture.organizationId,
      customerId: fixture.customerId,
      bookingCode: booking.bookingCode!,
      newStartsAt: futureSlot(140).startsAt,
      expectedRevision: toProviderRevision(booking.updatedAt),
      idempotencyKey: key,
      reason: 'different',
    });

    expect(conflict.ok).toBe(false);

    if (!conflict.ok) {
      expect(conflict.code).toBe('idempotency_conflict');
    }
  });

  it('timeout-after-commit style retry returns stored success (replay)', async () => {
    const slot = futureSlot(150);
    const booking = await insertAppointment({
      ...fixture,
      ...slot,
      bookingCode: `TO-${randomUUID().slice(0, 6)}`,
    });
    // Keep the replacement within staff hours regardless of the host run time.
    const { startsAt } = futureSlot(163);
    startsAt.setUTCHours(12, 0, 0, 0);
    const target = { startsAt, endsAt: new Date(startsAt.getTime() + 60 * 60 * 1000) };
    const key = `timeout-${randomUUID()}`;

    const committed = await rescheduleAppointmentByCode({
      organizationId: fixture.organizationId,
      customerId: fixture.customerId,
      bookingCode: booking.bookingCode!,
      newStartsAt: target.startsAt,
      expectedRevision: toProviderRevision(booking.updatedAt),
      idempotencyKey: key,
    });

    expect(committed.ok).toBe(true);

    const lookup = {
      organizationId: fixture.organizationId,
      customerId: fixture.customerId,
      bookingCode: booking.bookingCode!,
      newStartsAt: target.startsAt,
      expectedRevision: toProviderRevision(booking.updatedAt),
      idempotencyKey: key,
      newEndsAt: target.endsAt,
    };

    expect(await lookupRescheduleOutcome(lookup)).toMatchObject({
      status: 'completed',
      receipt: {
        operation_id: key,
        replayed: true,
        appointment: { staff_id: fixture.staffId, starts_at: target.startsAt.toISOString() },
      },
    });
    expect(await lookupRescheduleOutcome({ ...lookup, customerId: fixture.customerId + 1 }))
      .toEqual({ status: 'conflict' });
    expect(await lookupRescheduleOutcome({ ...lookup, bookingCode: 'OTHER-CODE' }))
      .toEqual({ status: 'conflict' });
    expect(await lookupRescheduleOutcome({ ...lookup, expectedRevision: 'changed' }))
      .toEqual({ status: 'conflict' });
    expect(await lookupRescheduleOutcome({ ...lookup, idempotencyKey: 'absent' }))
      .toEqual({ status: 'uncommitted' });

    const retried = await rescheduleAppointmentByCode(lookup);

    expect(retried.ok).toBe(true);

    if (retried.ok) {
      expect(retried.data.replayed).toBe(true);
    }

    if (!committed.ok) {
      throw new Error('Expected a committed reschedule');
    }
    const records = idempotencyRecordsSchema;
    const receiptScope = and(eq(records.organizationId, fixture.organizationId), eq(records.operation, 'booking.reschedule'), eq(records.idempotencyKey, key));
    const stored = () => db.select().from(records).where(receiptScope);
    const [original] = await stored();
    const revision = new Date(Date.parse(committed.data.provider_revision) + 1000);
    const bookingScope = eq(bookingsSchema.id, booking.id);
    await db.update(bookingsSchema).set({
      status: 'cancelled',
      updatedAt: revision,
      paidAmount: '5.00',
      balanceDue: '35.00',
    }).where(bookingScope);
    const related = { organizationId: fixture.organizationId, bookingType: 'service', bookingId: booking.id };
    const historyScope = and(eq(cancellationsSchema.organizationId, related.organizationId), eq(cancellationsSchema.bookingId, related.bookingId), eq(cancellationsSchema.bookingType, related.bookingType));
    const paymentScope = and(eq(paymentsSchema.organizationId, related.organizationId), eq(paymentsSchema.bookingId, related.bookingId), eq(paymentsSchema.bookingType, related.bookingType));
    const [cancellation] = await db.insert(cancellationsSchema).values({
      ...related,
      cancellationType: 'cancelled',
      cancelledAt: revision,
    }).returning();
    const [payment] = await db.insert(paymentsSchema).values({
      ...related,
      amount: '5.00',
      amountMinor: 500,
      currency: 'GBP',
      paymentDate: revision,
    }).returning();

    const recovered = await lookupRescheduleOutcome(lookup);

    expect(recovered).toEqual({
      status: 'completed',
      receipt: { ...committed.data, replayed: true },
      current_appointment: expect.objectContaining({
        appointment_id: booking.id,
        status: 'cancelled',
        starts_at: target.startsAt.toISOString(),
        ends_at: target.endsAt.toISOString(),
        provider_revision: revision.toISOString(),
      }),
    });

    if (recovered.status !== 'completed') {
      throw new Error('Expected a completed reschedule outcome');
    }

    expect(await getCanonicalAppointment(lookup)).toMatchObject(recovered.current_appointment);
    expect(await db.select().from(cancellationsSchema).where(historyScope)).toEqual([cancellation]);
    expect(await db.select().from(paymentsSchema).where(paymentScope)).toEqual([payment]);
    expect(await stored()).toEqual([original]);

    for (const snapshot of ['previous', 'appointment'] as const) {
      await db.update(records).set({
        response: { ...committed.data, [snapshot]: { ...committed.data[snapshot], appointment_id: booking.id + 1 } },
      }).where(receiptScope);

      expect(await lookupRescheduleOutcome(lookup)).toEqual({ status: 'conflict' });
    }
    await db.update(records).set({ response: original!.response }).where(receiptScope);
    await db.update(bookingsSchema).set({ customerId: fixture.customerId2 })
      .where(eq(bookingsSchema.id, booking.id));

    expect(await lookupRescheduleOutcome(lookup)).toEqual({ status: 'conflict' });
  });

  it.each([
    {
      scenario: 'rejects a distant replacement when notice on the original is insufficient',
      originalHours: 24,
      replacementHours: 72,
      error: {
        status: 422,
        code: 'min_reschedule_notice',
        message: 'Rescheduling requires at least 48 hours notice.',
      },
    },
    {
      scenario: 'allows a valid replacement at the exact original notice cutoff',
      originalHours: 48,
      replacementHours: 24,
    },
    {
      scenario: 'rejects a replacement outside working hours for an eligible original',
      originalHours: 48,
      replacementHours: 85.5,
      error: {
        status: 409,
        code: 'replacement_unavailable',
        message: 'Requested interval is outside the available staff schedule.',
      },
    },
  ])('$scenario', async ({ originalHours, replacementHours, error }) => {
    const tenant = await seedFixture({ type: 'allowed_until', rescheduleBeforeHours: 48 });
    vi.setSystemTime(new Date('2031-01-07T10:00:00.000Z'));
    try {
      const original = futureSlot(originalHours);
      const replacement = futureSlot(replacementHours);
      const booking = await insertAppointment({
        ...tenant,
        ...original,
        bookingCode: `MN-${randomUUID().slice(0, 6)}`,
      });

      const result = await rescheduleAppointmentByCode({
        ...tenant,
        bookingCode: booking.bookingCode!,
        newStartsAt: replacement.startsAt,
        newEndsAt: replacement.endsAt,
        expectedRevision: toProviderRevision(booking.updatedAt),
        idempotencyKey: `mn-${randomUUID()}`,
      });

      const [row] = await db.select().from(bookingsSchema).where(eq(bookingsSchema.id, booking.id));
      if (error) {
        expect(result).toEqual({ ok: false, ...error });
        expect(row).toMatchObject(original);
      } else {
        expect(result).toMatchObject({ ok: true, status: 200 });
        expect(row).toMatchObject(replacement);
      }
    } finally {
      vi.useRealTimers();
      await cleanupOrg(tenant.organizationId);
    }
  });

  it('rejects business-hours violation', async () => {
    await db
      .update(availabilitySettingsSchema)
      .set({
        config: {
          business_hours: [0, 1, 2, 3, 4, 5, 6].map(dayOfWeek => ({
            dayOfWeek,
            isOpen: true,
            startTime: '09:00',
            endTime: '10:00',
          })),
          booking_rules: { earliestBookingHours: 0, latestBookingHours: 24 * 365 },
          cancellation_rules: { refundType: 'none', cancelBeforeHours: 0, refundPercent: 0 },
          rescheduling_policy: { type: 'always' },
        },
      })
      .where(eq(availabilitySettingsSchema.organizationId, fixture.organizationId));

    // Place booking inside open hours in UTC morning — then try move far outside
    const start = new Date();
    start.setUTCDate(start.getUTCDate() + 10);
    start.setUTCHours(9, 0, 0, 0);
    const booking = await insertAppointment({
      ...fixture,
      startsAt: start,
      endsAt: new Date(start.getTime() + 60 * 60 * 1000),
      bookingCode: `BH-${randomUUID().slice(0, 6)}`,
    });

    const bad = new Date(start);
    bad.setUTCHours(15, 0, 0, 0);
    const result = await rescheduleAppointmentByCode({
      organizationId: fixture.organizationId,
      customerId: fixture.customerId,
      bookingCode: booking.bookingCode!,
      newStartsAt: bad,
      expectedRevision: toProviderRevision(booking.updatedAt),
      idempotencyKey: `bh-${randomUUID()}`,
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.code).toBe('replacement_unavailable');
    }

    await db
      .update(availabilitySettingsSchema)
      .set({
        config: {
          business_hours: [0, 1, 2, 3, 4, 5, 6].map(dayOfWeek => ({
            dayOfWeek,
            isOpen: true,
            startTime: '00:00',
            endTime: '23:59',
          })),
          booking_rules: { earliestBookingHours: 0, latestBookingHours: 24 * 365 },
          cancellation_rules: { refundType: 'none', cancelBeforeHours: 0, refundPercent: 0 },
          rescheduling_policy: { type: 'always' },
        },
      })
      .where(eq(availabilitySettingsSchema.organizationId, fixture.organizationId));
  });

  it('two concurrent reschedules into the same empty window: exactly one wins', async () => {
    const a = futureSlot(180);
    const b = futureSlot(185);
    const bookingA = await insertAppointment({
      ...fixture,
      ...a,
      bookingCode: `C1-${randomUUID().slice(0, 6)}`,
    });
    const bookingB = await insertAppointment({
      ...fixture,
      customerId: fixture.customerId2,
      ...b,
      bookingCode: `C2-${randomUUID().slice(0, 6)}`,
    });

    const empty = futureSlot(190);

    const [r1, r2] = await Promise.all([
      rescheduleAppointmentByCode({
        organizationId: fixture.organizationId,
        customerId: fixture.customerId,
        bookingCode: bookingA.bookingCode!,
        newStartsAt: empty.startsAt,
        expectedRevision: toProviderRevision(bookingA.updatedAt),
        idempotencyKey: `race-a-${randomUUID()}`,
      }),
      rescheduleAppointmentByCode({
        organizationId: fixture.organizationId,
        customerId: fixture.customerId2,
        bookingCode: bookingB.bookingCode!,
        newStartsAt: empty.startsAt,
        expectedRevision: toProviderRevision(bookingB.updatedAt),
        idempotencyKey: `race-b-${randomUUID()}`,
      }),
    ]);

    const successes = [r1, r2].filter(r => r.ok);
    const failures = [r1, r2].filter(r => !r.ok);

    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);

    if (!failures[0]!.ok) {
      expect(['replacement_unavailable', 'lock_timeout']).toContain(failures[0]!.code);
    }

    const occupants = await db
      .select()
      .from(bookingsSchema)
      .where(
        and(
          eq(bookingsSchema.organizationId, fixture.organizationId),
          eq(bookingsSchema.staffId, fixture.staffId),
          eq(bookingsSchema.startsAt, empty.startsAt),
        ),
      );

    expect(occupants).toHaveLength(1);
  });

  it('serializes flexible moves that share a replacement and preserves the losing booking', async () => {
    const tenant = await seedFixture();
    try {
      const [sourceB, shared] = await db.insert(staffSchema).values(['Second source', 'Shared replacement'].map(name => ({
        organizationId: tenant.organizationId,
        name,
        role: 'mechanic',
        isAvailable: true,
      }))).returning();
      await db.insert(staffServicesSchema).values([sourceB!, shared!].map(member => ({
        staffId: member.id,
        serviceId: tenant.serviceId,
      })));
      const target = futureSlot(72);
      const original = futureSlot(48);
      const bookings = await Promise.all([tenant.staffId, sourceB!.id].map(async (staffId, index) => {
        await insertAppointment({ ...tenant, staffId, ...target, bookingCode: `FLEX-OCCUPIED-${index}` });
        return insertAppointment({ ...tenant, staffId, ...original, bookingCode: `FLEX-RACE-${index}` });
      }));
      const results = await Promise.all(bookings.map(booking => rescheduleAppointmentByCode({
        ...tenant,
        bookingCode: booking.bookingCode!,
        expectedRevision: toProviderRevision(booking.updatedAt),
        staffAssignment: 'flexible',
        newStartsAt: target.startsAt,
        newEndsAt: target.endsAt,
        idempotencyKey: randomUUID(),
      })));

      expect(results.filter(result => result.ok)).toEqual([expect.objectContaining({
        data: expect.objectContaining({ appointment: expect.objectContaining({ staff_id: shared!.id }) }),
      })]);

      const losingIndex = results.findIndex(result => !result.ok);
      const losingBooking = bookings[losingIndex]!;

      expect(results[losingIndex]).toMatchObject({ ok: false, code: 'replacement_unavailable' });
      expect(await db.select().from(bookingsSchema).where(eq(bookingsSchema.id, losingBooking.id))).toEqual([losingBooking]);
    } finally {
      await cleanupOrg(tenant.organizationId);
    }
  });

  it('create vs reschedule racing for empty window: exactly one wins', async () => {
    const existing = futureSlot(210);
    const booking = await insertAppointment({
      ...fixture,
      ...existing,
      bookingCode: `CR-${randomUUID().slice(0, 6)}`,
    });
    const empty = futureSlot(220);

    const [created, rescheduled] = await Promise.all([
      createBooking(
        {
          type: 'service',
          organizationId: fixture.organizationId,
          customerId: fixture.customerId2,
          itemId: fixture.serviceId,
          staffId: fixture.staffId,
          startTime: empty.startsAt,
          windowEndTime: empty.startsAt,
          addons: [],
          bookedFor: null,
        },
        { holdMinutes: 15 },
      ).then(
        value => ({ ok: true as const, value }),
        error => ({ ok: false as const, error }),
      ),
      rescheduleAppointmentByCode({
        organizationId: fixture.organizationId,
        customerId: fixture.customerId,
        bookingCode: booking.bookingCode!,
        newStartsAt: empty.startsAt,
        expectedRevision: toProviderRevision(booking.updatedAt),
        idempotencyKey: `cr-${randomUUID()}`,
      }),
    ]);

    const createWon = created.ok;
    const rescheduleWon = rescheduled.ok;

    expect(Number(createWon) + Number(rescheduleWon)).toBe(1);

    const occupants = await db.execute(sql`
      SELECT COUNT(*)::int AS c FROM bookings
      WHERE organization_id = ${fixture.organizationId}
        AND staff_id = ${fixture.staffId}
        AND booking_type = 'service'
        AND status IN ('pending', 'confirmed', 'upcoming')
        AND starts_at < ${empty.endsAt}
        AND ends_at > ${empty.startsAt}
    `);

    expect(Number((occupants.rows?.[0] as { c: number })?.c ?? 0)).toBe(1);
  });

  it('two concurrent reschedules of same appointment to different windows: exactly one wins', async () => {
    // Keep all three windows distinct and within staffed hours at any host run time.
    const { startsAt } = futureSlot(500);
    startsAt.setUTCHours(10, 0, 0, 0);
    const slot = { startsAt, endsAt: new Date(startsAt.getTime() + 60 * 60 * 1000) };
    const booking = await insertAppointment({
      ...fixture,
      ...slot,
      bookingCode: `SM-${randomUUID().slice(0, 6)}`,
    });
    const t1 = new Date(startsAt);
    t1.setUTCHours(12);
    const t2 = new Date(startsAt);
    t2.setUTCHours(14);

    const [r1, r2] = await Promise.all([
      rescheduleAppointmentByCode({
        organizationId: fixture.organizationId,
        customerId: fixture.customerId,
        bookingCode: booking.bookingCode!,
        newStartsAt: t1,
        expectedRevision: toProviderRevision(booking.updatedAt),
        idempotencyKey: `sm1-${randomUUID()}`,
      }),
      rescheduleAppointmentByCode({
        organizationId: fixture.organizationId,
        customerId: fixture.customerId,
        bookingCode: booking.bookingCode!,
        newStartsAt: t2,
        expectedRevision: toProviderRevision(booking.updatedAt),
        idempotencyKey: `sm2-${randomUUID()}`,
      }),
    ]);

    const successes = [r1, r2].filter(r => r.ok);

    expect(successes).toHaveLength(1);

    const failures = [r1, r2].filter(r => !r.ok);

    expect(failures).toHaveLength(1);

    if (!failures[0]!.ok) {
      expect(['stale_revision', 'concurrent_modification', 'lock_timeout', 'idempotency_in_progress']).toContain(
        failures[0]!.code,
      );
    }

    const [row] = await db.select().from(bookingsSchema).where(eq(bookingsSchema.id, booking.id));
    const startIso = row!.startsAt.toISOString();

    expect([t1.toISOString(), t2.toISOString()]).toContain(startIso);
  });

  it('marks Core POST reschedule as safe after concurrency coverage', () => {
    expect(RESCHEDULE_CORE_SAFE).toBe(true);
  });
});
