import { randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { db } from '@/libs/DB';
import {
  availabilitySettingsSchema,
  bookingsSchema,
  catalogItemsSchema,
  customersSchema,
  organizationsSchema,
  staffSchema,
  staffServicesSchema,
} from '@/models/Schema';
import { toProviderRevision } from '@/services/appointments';
import { getRescheduleAvailability } from '@/services/rescheduleAvailability';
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
      userId: `user_avail_${suffix}`,
      businessName: `Avail Test ${suffix}`,
      country: 'GB',
      bookingCodePrefix: `A${suffix.slice(0, 3).toUpperCase()}`,
      nextBookingNumber: 1,
      businessCategoryId: 'salon',
    })
    .returning();

  const [customer] = await db
    .insert(customersSchema)
    .values({
      organizationId: org!.id,
      name: 'Avail Customer',
      email: `avail-${suffix}@example.test`,
      phone: `+1777${String(Date.now()).slice(-7)}`,
    })
    .returning();

  const [customer2] = await db
    .insert(customersSchema)
    .values({
      organizationId: org!.id,
      name: 'Other Customer',
      email: `avail-other-${suffix}@example.test`,
      phone: `+1888${String(Date.now()).slice(-7)}`,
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
      config: { durationMinutes: 60, price: 40 },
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
      booking_rules: { earliestBookingHours: 0, latestBookingHours: 24 * 365 },
      cancellation_rules: { refundType: 'none', cancelBeforeHours: 0, refundPercent: 0 },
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

function futureSlot(hoursFromNow: number, durationMinutes = 60) {
  const startsAt = new Date(Date.now() + hoursFromNow * 60 * 60 * 1000);
  startsAt.setUTCSeconds(0, 0);
  const endsAt = new Date(startsAt.getTime() + durationMinutes * 60 * 1000);
  return { startsAt, endsAt };
}

function localDateFor(startsAt: Date): string {
  return startsAt.toISOString().slice(0, 10);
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

describe.skipIf(!dbConfigured)('getRescheduleAvailability (live DB)', () => {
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

  it('enforces scheduling eligibility for replacement offers', async () => {
    const tenant = await seedFixture();
    try {
      const booking = await insertAppointment({
        ...tenant,
        ...futureSlot(48),
        bookingCode: `AV-${randomUUID().slice(0, 6)}`,
      });
      await db.update(catalogItemsSchema).set({ config: { durationMinutes: 60, completionOperation: 'information' } })
        .where(eq(catalogItemsSchema.id, tenant.serviceId));

      expect(await getRescheduleAvailability({
        organizationId: tenant.organizationId,
        customerId: tenant.customerId,
        bookingCode: booking.bookingCode!,
        date: localDateFor(futureSlot(72).startsAt),
        expectedRevision: toProviderRevision(booking.updatedAt),
      })).toMatchObject({ ok: true, data: { available_slots: [] } });
    } finally {
      await cleanupOrg(tenant.organizationId);
    }
  });

  it('returns slots for owned active appointment without mutating row', async () => {
    const slot = futureSlot(48);
    const booking = await insertAppointment({
      ...fixture,
      ...slot,
      bookingCode: `AV-${randomUUID().slice(0, 6)}`,
    });
    const browseDate = localDateFor(futureSlot(72).startsAt);

    const before = await db.select().from(bookingsSchema).where(eq(bookingsSchema.id, booking.id));

    const result = await getRescheduleAvailability({
      organizationId: fixture.organizationId,
      customerId: fixture.customerId,
      bookingCode: booking.bookingCode!,
      date: browseDate,
      expectedRevision: toProviderRevision(booking.updatedAt),
    });

    const after = await db.select().from(bookingsSchema).where(eq(bookingsSchema.id, booking.id));

    expect(result.ok).toBe(true);

    if (!result.ok) {
      return;
    }

    expect(result.data.target.provider_revision).toBe(toProviderRevision(booking.updatedAt));
    expect(result.data.query.duration_minutes).toBe(60);
    expect(result.data.available_slots.length).toBeGreaterThan(0);
    expect(result.data.available_slots.every(s => s.staff_id === fixture.staffId)).toBe(true);
    expect(after[0]!.startsAt.toISOString()).toBe(before[0]!.startsAt.toISOString());
  });

  it('prefers the original staff, offers an eligible fallback and scopes staff options', async () => {
    const tenant = await seedFixture();
    try {
      const booking = await insertAppointment({ ...tenant, ...futureSlot(48), bookingCode: 'FLEX-AVAILABLE' });
      const [alternate] = await db.insert(staffSchema).values({
        organizationId: tenant.organizationId,
        name: 'Alternate',
        role: 'mechanic',
        isAvailable: true,
      }).returning();
      await db.insert(staffServicesSchema).values({ staffId: alternate!.id, serviceId: tenant.serviceId });
      const start = futureSlot(72).startsAt;
      start.setUTCMinutes(0, 0, 0);
      const target = { startsAt: start, endsAt: new Date(start.getTime() + 3600000) };
      await insertAppointment({ ...tenant, ...target, bookingCode: 'FLEX-BLOCKER' });
      const query = {
        ...tenant,
        bookingCode: booking.bookingCode!,
        date: localDateFor(target.startsAt),
        expectedRevision: toProviderRevision(booking.updatedAt),
        staffAssignment: 'flexible' as const,
      };
      const result = await getRescheduleAvailability({ ...query, includeStaffOptions: true });
      if (!result.ok) {
        throw new Error(result.message);
      }
      const slots = result.data.available_slots;

      expect(new Set(slots.map(slot => slot.starts_at)).size).toBe(slots.length);
      expect(slots.find(slot => slot.starts_at === target.startsAt.toISOString())).toMatchObject({
        staff_id: alternate!.id,
        staff_options: [{ id: alternate!.id, name: 'Alternate' }],
      });
      expect(slots.find(slot => slot.starts_at === target.endsAt.toISOString())).toMatchObject({
        staff_id: tenant.staffId,
        staff_options: [expect.objectContaining({ id: tenant.staffId }), { id: alternate!.id, name: 'Alternate' }],
      });

      const preferred = await getRescheduleAvailability({ ...query, preferredStaffId: tenant.staffId });
      if (!preferred.ok) {
        throw new Error(preferred.message);
      }

      expect(preferred.data.query).toMatchObject({ staff_assignment: 'flexible', preferred_staff_id: tenant.staffId });
      expect(preferred.data.available_slots.some(slot => slot.starts_at === target.startsAt.toISOString())).toBe(false);
      expect(preferred.data.available_slots.every(slot => slot.staff_id === tenant.staffId && !slot.staff_options)).toBe(true);
    } finally {
      await cleanupOrg(tenant.organizationId);
    }
  });

  it.each([
    { originalHours: 24, eligible: false },
    { originalHours: 48, eligible: true },
  ])('browses a distant slot with $originalHours hours of notice on the original', async ({ originalHours, eligible }) => {
    const tenant = await seedFixture({ type: 'allowed_until', rescheduleBeforeHours: 48 });
    vi.setSystemTime(new Date('2031-01-07T10:00:00.000Z'));
    try {
      const booking = await insertAppointment({
        ...tenant,
        ...futureSlot(originalHours),
        bookingCode: `AV-${randomUUID().slice(0, 6)}`,
      });
      const replacement = futureSlot(72);
      const result = await getRescheduleAvailability({
        ...tenant,
        bookingCode: booking.bookingCode!,
        date: localDateFor(replacement.startsAt),
        expectedRevision: toProviderRevision(booking.updatedAt),
      });

      expect(result.ok).toBe(true);

      if (!result.ok) {
        return;
      }
      if (eligible) {
        expect(result.data.available_slots).toContainEqual(expect.objectContaining({
          starts_at: replacement.startsAt.toISOString(),
          ends_at: replacement.endsAt.toISOString(),
        }));
        expect(result.data.available_slots.some(slot => slot.starts_at.endsWith('T23:30:00.000Z'))).toBe(false);
      } else {
        expect(result.data.available_slots).toEqual([]);
      }
    } finally {
      vi.useRealTimers();
      await cleanupOrg(tenant.organizationId);
    }
  });

  it('returns not_found for wrong customer (non-enumerating)', async () => {
    const slot = futureSlot(50);
    const booking = await insertAppointment({
      ...fixture,
      ...slot,
      bookingCode: `NF-${randomUUID().slice(0, 6)}`,
    });

    const result = await getRescheduleAvailability({
      organizationId: fixture.organizationId,
      customerId: fixture.customerId2,
      bookingCode: booking.bookingCode!,
      date: localDateFor(futureSlot(80).startsAt),
      expectedRevision: toProviderRevision(booking.updatedAt),
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.code).toBe('not_found');
    }
  });

  it('rejects stale revision', async () => {
    const slot = futureSlot(52);
    const booking = await insertAppointment({
      ...fixture,
      ...slot,
      bookingCode: `SR-${randomUUID().slice(0, 6)}`,
    });

    const result = await getRescheduleAvailability({
      organizationId: fixture.organizationId,
      customerId: fixture.customerId,
      bookingCode: booking.bookingCode!,
      date: localDateFor(futureSlot(82).startsAt),
      expectedRevision: '2000-01-01T00:00:00.000Z',
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.code).toBe('stale_revision');
    }
  });

  it('rejects cancelled appointment', async () => {
    const slot = futureSlot(54);
    const booking = await insertAppointment({
      ...fixture,
      ...slot,
      bookingCode: `CN-${randomUUID().slice(0, 6)}`,
      status: 'cancelled',
    });

    const result = await getRescheduleAvailability({
      organizationId: fixture.organizationId,
      customerId: fixture.customerId,
      bookingCode: booking.bookingCode!,
      date: localDateFor(futureSlot(84).startsAt),
      expectedRevision: toProviderRevision(booking.updatedAt),
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.code).toBe('not_reschedulable_status');
    }
  });

  it.each(['checked_in', 'completed'])('excludes overlapping slots from a %s booking', async (status) => {
    const start = futureSlot(status === 'checked_in' ? 240 : 288).startsAt;
    start.setUTCHours(10, 0, 0, 0);
    const targetDate = { startsAt: start, endsAt: new Date(start.getTime() + 3600000) };
    const browseDate = localDateFor(targetDate.startsAt);
    const bookingA = await insertAppointment({
      ...fixture,
      startsAt: targetDate.endsAt,
      endsAt: new Date(targetDate.endsAt.getTime() + 3600000),
      bookingCode: `SA-${randomUUID().slice(0, 6)}`,
    });

    await insertAppointment({
      ...fixture,
      customerId: fixture.customerId2,
      status,
      startsAt: targetDate.startsAt,
      endsAt: targetDate.endsAt,
      bookingCode: `SB-${randomUUID().slice(0, 6)}`,
    });

    const result = await getRescheduleAvailability({
      organizationId: fixture.organizationId,
      customerId: fixture.customerId,
      bookingCode: bookingA.bookingCode!,
      date: browseDate,
      expectedRevision: toProviderRevision(bookingA.updatedAt),
    });

    expect(result.ok).toBe(true);

    if (!result.ok) {
      return;
    }
    const blocked = targetDate.startsAt.toISOString();

    expect(result.data.available_slots.some(s => s.starts_at === blocked)).toBe(false);
    expect(result.data.available_slots.some(s => s.starts_at === targetDate.endsAt.toISOString())).toBe(true);
  });
});
