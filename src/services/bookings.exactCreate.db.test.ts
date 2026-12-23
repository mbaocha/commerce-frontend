import { randomUUID } from 'node:crypto';

import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { POST as quoteRoute } from '@/app/api/internal/bookings/exact-create/quote/route';
import { POST } from '@/app/api/internal/bookings/route';
import { clock } from '@/libs/clock';
import { connection, db } from '@/libs/DB';
import { resetInternalAuthForTests, setInternalAuthSecretForTests } from '@/libs/internalAuth';
import {
  availabilitySettingsSchema,
  bookingsSchema,
  cancellationsSchema,
  catalogItemsSchema,
  idempotencyRecordsSchema,
  organizationsSchema,
  paymentsSchema,
  staffLeaveSchema,
  staffSchema,
} from '@/models/Schema';
import { getCanonicalAppointment, toProviderRevision } from '@/services/appointments';
import { createBooking, lookupExactServiceCreate, quoteExactServiceBooking, resolveExactServiceCreate } from '@/services/bookings';
import { cancelAppointmentByCode, getCanonicalCancellationQuote, lookupCancellationOutcome } from '@/services/cancelAppointment';
import * as idempotency from '@/services/idempotency';
import { getOrganizationDetails } from '@/services/organizationDetails';
import { getOrganizationServices } from '@/services/organizationServices';
import { lookupRescheduleOutcome, rescheduleAppointmentByCode } from '@/services/rescheduleAppointment';
import { rescheduleBooking } from '@/services/rescheduleBooking';
import { bindReservationDates } from '@/services/reservationAvailability';
import { findAvailableServiceSlots } from '@/services/serviceAvailability';
import { createServiceBookingDbFixture } from '@/services/serviceBookingDbFixture';
import { lockServiceCatalogue } from '@/services/serviceCategories';
import { expireServiceCheckoutHold, reconcileServiceCheckoutHolds } from '@/services/serviceCheckoutExpiry';
import { getStaffAvailability } from '@/services/staffAvailability';

const isolatedDatabase = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && /^dialogcart_test[a-z0-9_]*$/.test(process.env.DB_NAME ?? '')
  && Boolean(process.env.DB_HOST);

describe.skipIf(!isolatedDatabase)('exact service create in isolated PostgreSQL', () => {
  const organizations: number[] = [];

  beforeAll(async () => {
    const { rows } = await db.execute(sql`
      SELECT pg_get_constraintdef(oid) AS definition
      FROM pg_constraint
      WHERE conrelid = 'idempotency_records'::regclass
        AND conname = 'idempotency_records_scope_unique'
    `);

    expect(rows).toEqual([{ definition: 'UNIQUE (organization_id, operation, idempotency_key)' }]);
  });

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.mocked(console.warn).mockRestore();
    resetInternalAuthForTests();
  });

  afterAll(async () => {
    try {
      for (const id of organizations) {
        await db.delete(bookingsSchema).where(eq(bookingsSchema.organizationId, id));
        await db.delete(organizationsSchema).where(eq(organizationsSchema.id, id));
      }
    } finally {
      await connection.end();
    }
  });

  const fixture = (fee = 0) => createServiceBookingDbFixture(organizations, fee);

  function bookings(organizationId: number) {
    return db.select().from(bookingsSchema).where(eq(bookingsSchema.organizationId, organizationId));
  }

  it('keeps booking contact on a paid checkout hold and replays the original despite a changed number', async () => {
    const { payload, options } = await fixture(5);
    const created = await createBooking({ ...payload, contactPhone: '+447700900003' }, options);

    expect(await createBooking({ ...payload, contactPhone: '+447700900004' }, options)).toEqual(created);
    expect(await bookings(payload.organizationId)).toMatchObject([{
      customerId: payload.customerId,
      meta: { service_checkout: true, contact_phone: '+447700900003' },
    }]);
  });

  it('projects the declared completion operation without defaulting malformed data', async () => {
    const { payload: { organizationId, itemId } } = await fixture();
    const read = async () => (await getOrganizationServices(organizationId, { includeRetired: true }))
      .services.find(service => service.id === itemId);

    expect(await read()).not.toHaveProperty('completion_operation');

    for (const config of [{ completionOperation: 'information' }, { completionOperation: 'unsupported' }, []]) {
      await db.update(catalogItemsSchema).set({ config: sql`${JSON.stringify(config)}::jsonb` })
        .where(eq(catalogItemsSchema.id, itemId));

      expect(await read()).toHaveProperty('completion_operation', Array.isArray(config) ? null : config.completionOperation);
    }
    await db.update(catalogItemsSchema).set({ isActive: false }).where(eq(catalogItemsSchema.id, itemId));

    expect(await read()).toBeUndefined();
  });

  it.each([
    ['information', true],
    ['unsupported', true],
    [null, true],
    ['appointment', false],
  ] as const)('enforces scheduling eligibility for %s (active %s)', async (completionOperation, isActive) => {
    const { payload, options } = await fixture();
    const { organizationId, itemId: serviceId, startTime: date } = payload;
    const dateString = date.toISOString().slice(0, 10);
    await db.update(catalogItemsSchema).set({ isActive, config: { durationMinutes: 30, completionOperation } })
      .where(eq(catalogItemsSchema.id, serviceId));

    expect(await findAvailableServiceSlots({ organizationId, serviceId, dateString, date: undefined }))
      .toHaveProperty('violation');
    expect(await getStaffAvailability({
      organizationId,
      serviceId,
      dateString,
      date,
      durationMinutes: 30,
      timeFrom: undefined,
      timeTo: undefined,
      role: undefined,
    })).toMatchObject({ total_available: 0, staff: [] });
    await expect(quoteExactServiceBooking(payload)).rejects.toMatchObject({ code: 'BOOKING_CONFLICT' });
    await expect(createBooking(payload, options)).rejects.toMatchObject({ code: 'BOOKING_CONFLICT' });
    await expect(createBooking({ ...payload, expectedEndTime: undefined }, {}))
      .rejects.toMatchObject({ code: 'SERVICE_NOT_FOUND' });
    expect(await bookings(organizationId)).toEqual([]);
  });

  it('rejects foreign service scheduling and rechecks a concurrent change before legacy insertion', async () => {
    const { payload, options } = await fixture();
    const { payload: other } = await fixture();
    const { organizationId, itemId } = payload;
    const foreign = { ...payload, itemId: other.itemId };

    expect(await findAvailableServiceSlots({
      organizationId,
      serviceId: other.itemId,
      dateString: payload.startTime.toISOString().slice(0, 10),
      date: undefined,
    })).toHaveProperty('violation');
    await expect(createBooking(foreign, options)).rejects.toMatchObject({ code: 'BOOKING_CONFLICT' });

    let result: Promise<unknown> | undefined;
    try {
      await db.transaction(async (tx) => {
        await tx.update(catalogItemsSchema).set({ config: { durationMinutes: 30, completionOperation: 'information' } })
          .where(eq(catalogItemsSchema.id, itemId));
        result = createBooking({ ...payload, expectedEndTime: undefined }, {}).catch(error => error);
        await vi.waitFor(async () => {
          await tx.execute(sql`SELECT pg_stat_clear_snapshot()`);
          const { rows } = await tx.execute(sql`
            SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS blocked
          `);

          expect(rows[0]?.blocked).toBe(true);
        });
      });
    } finally {
      await result;
    }

    expect(await result).toMatchObject({ code: 'BOOKING_CONFLICT' });
    expect(await bookings(organizationId)).toEqual([]);
    expect(await bookings(other.organizationId)).toEqual([]);
  });

  it.each([true, false])('waits for catalogue writer locks before taking the service row (exact %s)', async (exact) => {
    const { payload, options } = await fixture();
    const { organizationId, itemId } = payload;
    let result: Promise<unknown> | undefined;
    try {
      await db.transaction(async (tx) => {
        await lockServiceCatalogue(tx, organizationId);
        result = createBooking(exact ? payload : { ...payload, expectedEndTime: undefined }, options)
          .catch(error => error);
        await vi.waitFor(async () => {
          await tx.execute(sql`SELECT pg_stat_clear_snapshot()`);
          const { rows } = await tx.execute(sql`
            SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS blocked
          `);

          expect(rows[0]?.blocked).toBe(true);
        });
        // No create may already hold a conflicting service lock.
        await tx.execute(sql`SELECT id FROM catalog_items WHERE id = ${itemId} FOR UPDATE NOWAIT`);
        await tx.update(catalogItemsSchema).set({ config: { durationMinutes: 30, completionOperation: 'information' } })
          .where(eq(catalogItemsSchema.id, itemId));
      });
    } finally {
      await result;
    }

    expect(await result).toMatchObject({ code: 'BOOKING_CONFLICT' });
    expect(await bookings(organizationId)).toEqual([]);
  });

  it('rechecks scheduling eligibility on move while preserving the original receipt', async () => {
    const { payload, options } = await fixture();
    const { organizationId, customerId, itemId, expectedEndTime } = payload;
    const change = (completionOperation: string) => db.update(catalogItemsSchema)
      .set({ config: { durationMinutes: 30, price: 60, completionOperation } }).where(eq(catalogItemsSchema.id, itemId));
    await change('appointment');
    const created = await createBooking(payload, options);
    const [before] = await bookings(organizationId);
    await change('information');

    expect(await createBooking(payload, options)).toEqual(created);
    expect(await rescheduleBooking(organizationId, created.booking.booking_code, {
      bookingId: before!.id,
      customerId,
      bookingType: 'service',
      expectedRevision: toProviderRevision(before!.updatedAt),
    }, { startsAt: expectedEndTime, endsAt: new Date(expectedEndTime.getTime() + 1800000) }))
      .toMatchObject({ success: false, error: { type: 'conflict' } });
    expect(await bookings(organizationId)).toEqual([before]);
  });

  it.each([0, 15])('quotes and books exact terms with an upfront fee of %s', async (fee) => {
    const { payload, options } = await fixture(fee);
    await db.update(organizationsSchema).set({ country: 'US', timezone: 'UTC' })
      .where(eq(organizationsSchema.id, payload.organizationId));
    const [addon] = await db.insert(catalogItemsSchema).values({
      organizationId: payload.organizationId,
      type: 'reservation',
      canonicalKey: 'extra',
      name: 'Fixture add-on',
      config: { price: 7.5 },
    }).returning();
    const draft = { ...payload, addons: [{ id: addon!.id, quantity: 2 }] };
    setInternalAuthSecretForTests('fixture-secret');
    const body = {
      organization_id: draft.organizationId,
      customer_id: draft.customerId,
      item_id: draft.itemId,
      booking_type: 'service',
      addons: draft.addons,
      start_time: draft.startTime.toISOString(),
      expected_end_time: draft.expectedEndTime.toISOString(),
    };
    const request = (authenticated: boolean, data = body) => new Request('http://fixture.invalid', {
      method: 'POST',
      body: JSON.stringify(data),
      headers: authenticated
        ? {
            'x-internal-service-key': 'fixture-secret',
          }
        : {},
    });

    expect((await quoteRoute(request(false))).status).toBe(401);
    expect((await quoteRoute(request(true, { ...body, customer_id: 2147483647 }))).status).toBe(404);

    const response = await quoteRoute(request(true));

    expect(response.status).toBe(200);

    const terms = (await response.json()).data.terms;

    expect(terms).toEqual({
      total_amount: 75,
      upfront_amount: fee,
      remaining_balance: 75 - fee,
      currency: 'USD',
      payment_required: fee > 0,
      fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(await bookings(payload.organizationId)).toEqual([]);

    const approved = { ...draft, financialFingerprint: terms.fingerprint };
    const created = await createBooking(approved, options);

    expect(created.booking).toMatchObject({
      total_amount: 75,
      status: fee ? 'pending' : 'confirmed',
      payment: { amount_due: fee, currency: 'USD', required: fee > 0 },
    });

    await db.update(catalogItemsSchema).set({ config: { durationMinutes: 30, price: 900, currency: 'EUR' } })
      .where(eq(catalogItemsSchema.id, payload.itemId));

    expect(await createBooking(approved, options)).toEqual(created);
    expect(await lookupExactServiceCreate(approved, options.idempotencyKey)).toMatchObject({
      status: 'succeeded',
      booking: { id: created.booking.id, payment: { currency: 'USD' } },
    });
    expect(await lookupExactServiceCreate(draft, options.idempotencyKey)).toBeNull();
    expect(await bookings(payload.organizationId)).toHaveLength(1);
  });

  it.each([{ price: 65, reservationFee: 5 }, { price: 60, reservationFee: 0 }, { price: 60, reservationFee: 5, currency: 'EUR' }])(
    'rejects stale exact terms before booking work: %j',
    async (config) => {
      const { payload, options } = await fixture(5);
      const before = await quoteExactServiceBooking(payload);
      await db.update(catalogItemsSchema).set({
        config: { durationMinutes: 30, ...config },
      }).where(eq(catalogItemsSchema.id, payload.itemId));
      const stale = { ...payload, financialFingerprint: before.fingerprint };

      await expect(createBooking(stale, options)).rejects.toMatchObject({ code: 'BOOKING_FINANCIAL_TERMS_CHANGED' });
      expect(await lookupExactServiceCreate(stale, options.idempotencyKey)).toMatchObject({
        status: 'failed',
        code: 'BOOKING_FINANCIAL_TERMS_CHANGED',
      });
      expect(await bookings(payload.organizationId)).toEqual([]);

      const updated = await quoteExactServiceBooking(payload);

      expect(updated.fingerprint).not.toBe(before.fingerprint);

      const result = await createBooking({ ...payload, financialFingerprint: updated.fingerprint }, {
        idempotencyKey: randomUUID(),
      });

      expect(result.booking.total_amount).toBe(config.price);
    },
  );

  it('serializes quote validation and code allocation for separate staff bookings', async () => {
    const { payload, staff } = await fixture(5);
    const drafts = staff.map(member => ({ ...payload, staffId: member.id }));
    const approved = await Promise.all(drafts.map(async draft => ({
      ...draft,
      financialFingerprint: (await quoteExactServiceBooking(draft)).fingerprint,
    })));
    const created = await Promise.all(approved.map(draft =>
      createBooking(draft, { idempotencyKey: randomUUID() }),
    ));

    expect(new Set(created.map(result => result.booking.booking_code)).size).toBe(2);
    expect(await bookings(payload.organizationId)).toHaveLength(2);
  });

  it('applies requested staff eligibility before counting covered dates', async () => {
    const { payload, staff } = await fixture();
    const otherTenant = await fixture();
    const organizationId = payload.organizationId;
    await db.update(organizationsSchema).set({ timezone: 'UTC' })
      .where(eq(organizationsSchema.id, organizationId));
    const [settings] = await db.select({ config: availabilitySettingsSchema.config })
      .from(availabilitySettingsSchema).where(eq(availabilitySettingsSchema.organizationId, organizationId));
    if (!settings) {
      throw new Error('Availability settings fixture is missing');
    }
    await db.update(availabilitySettingsSchema).set({
      config: {
        ...settings.config,
        business_hours: Array.from({ length: 7 }, (_, dayOfWeek) => ({
          dayOfWeek,
          isOpen: true,
          startTime: '08:00',
          endTime: '18:00',
        })),
      },
    }).where(eq(availabilitySettingsSchema.organizationId, organizationId));
    await db.insert(staffLeaveSchema).values({
      staffId: staff[1]!.id,
      startDate: '2026-12-01',
      endDate: '2026-12-03',
    });
    const [unlinked] = await db.insert(staffSchema).values({
      organizationId,
      name: 'Unlinked',
      role: 'stylist',
      isAvailable: true,
    }).returning();
    const now = vi.spyOn(clock, 'now').mockReturnValue(new Date('2026-12-01T00:00:00Z'));
    try {
      const criteria = { organizationId, serviceId: payload.itemId, date: undefined, dateString: null };
      const open = await findAvailableServiceSlots(criteria);
      if (!('data' in open)) {
        throw new Error(open.violation.message);
      }

      expect([...new Set(open.data.available_slots.map(slot => slot.start_time.slice(0, 10)))]).toEqual([
        '2026-12-01',
        '2026-12-02',
        '2026-12-03',
      ]);
      expect(new Set(open.data.available_slots.map(slot => slot.staff.id))).toEqual(new Set([staff[0]!.id]));

      const selected = await findAvailableServiceSlots({ ...criteria, staffId: staff[1]!.id });
      if (!('data' in selected)) {
        throw new Error(selected.violation.message);
      }

      expect(selected.data.available_slots[0]?.start_time.slice(0, 10)).toBe('2026-12-04');
      expect(new Set(selected.data.available_slots.map(slot => slot.staff.id))).toEqual(new Set([staff[1]!.id]));

      for (const staffId of [unlinked!.id, otherTenant.staff[0]!.id]) {
        const result = await findAvailableServiceSlots({ ...criteria, staffId });
        if (!('data' in result)) {
          throw new Error(result.violation.message);
        }

        expect(result.data.available_slots).toEqual([]);
      }
    } finally {
      now.mockRestore();
    }
  });

  it('offers and creates the same organization-local service intervals', async () => {
    const { payload, staff, options } = await fixture();
    await db.update(organizationsSchema).set({ country: 'JP', timezone: 'Asia/Tokyo' })
      .where(eq(organizationsSchema.id, payload.organizationId));
    const zone = await getOrganizationDetails(payload.organizationId);

    expect(zone?.organization.timezone).toBe('Asia/Tokyo');

    const date = payload.startTime.toISOString().slice(0, 10);
    const offers = await findAvailableServiceSlots({
      organizationId: payload.organizationId,
      serviceId: payload.itemId,
      dateString: date,
      date: undefined,
    });

    expect('data' in offers).toBe(true);

    if (!('data' in offers)) {
      throw new Error(offers.violation.message);
    }
    const offer = offers.data.available_slots.find(row => row.staff.id === staff[0]!.id);

    expect(offer?.start_time).toBe(new Date(Date.parse(`${date}T00:00:00Z`) - 3600000).toISOString());

    const start = new Date(offer!.start_time);
    const end = new Date(offer!.end_time);
    const exact = await createBooking({
      ...payload,
      staffId: staff[0]!.id,
      startTime: start,
      expectedEndTime: end,
    }, options);

    expect(exact.booking).toMatchObject({ starts_at: offer!.start_time, ends_at: offer!.end_time });

    const direct = await createBooking({
      ...payload,
      staffId: staff[1]!.id,
      startTime: start,
      expectedEndTime: undefined,
    }, {});

    expect(direct.booking).toMatchObject({ starts_at: offer!.start_time, ends_at: offer!.end_time });

    const window = await createBooking({
      ...payload,
      staffId: staff[0]!.id,
      startTime: start,
      windowEndTime: new Date(start.getTime() + 3600000),
      expectedEndTime: undefined,
    }, {});

    expect(window.booking).toMatchObject({ starts_at: offer!.end_time });

    const staffAvailability = await getStaffAvailability({
      organizationId: payload.organizationId,
      serviceId: payload.itemId,
      date: new Date(`${date}T00:00:00Z`),
      dateString: date,
      durationMinutes: 30,
      timeFrom: undefined,
      timeTo: undefined,
      role: undefined,
    }, true);

    expect(staffAvailability.staff.find(member => member.id === staff[0]!.id)?.availability.booked_slots[0])
      .toMatchObject({
        start_time: '08:00',
        end_time: '08:30',
        booking_code: exact.booking.booking_code,
        service_name: 'Exact create fixture service',
      });
  });

  it('binds room calendar dates and preserves explicit offset-bearing values', async () => {
    const { payload } = await fixture();
    await db.update(organizationsSchema).set({ timezone: 'Asia/Tokyo' })
      .where(eq(organizationsSchema.id, payload.organizationId));
    const dates = await bindReservationDates({
      organization_id: payload.organizationId,
      check_in: '2026-09-12',
      check_out: '2026-09-13T11:00:00+09:00',
    });

    expect(dates.check_in).toBe('2026-09-12T05:00:00.000Z');
    expect(dates.check_out).toBe('2026-09-13T11:00:00+09:00');
  });

  it('uses identical reservation search and create instants', async () => {
    const { payload } = await fixture();
    const organizationId = payload.organizationId;
    await db.update(organizationsSchema).set({ timezone: 'Asia/Tokyo' })
      .where(eq(organizationsSchema.id, organizationId));
    const [room] = await db.insert(catalogItemsSchema).values({
      organizationId,
      type: 'reservation',
      canonicalKey: 'room',
      name: 'Room',
      config: { inventoryCount: 1, pricePerNight: 50 },
    }).returning();
    const day = payload.startTime.toISOString().slice(0, 10);
    const nextDay = new Date(payload.startTime.getTime() + 86400000).toISOString().slice(0, 10);
    const dates = await bindReservationDates({ organization_id: organizationId, check_in: day, check_out: nextDay });
    const result = await createBooking({
      type: 'reservation',
      bookingKind: 'reservation',
      organizationId,
      customerId: payload.customerId,
      itemId: room!.id,
      checkIn: new Date(dates.check_in),
      checkOut: new Date(dates.check_out),
      guests: 1,
      extras: [],
      bookedFor: null,
    }, {});

    expect(result.booking).toMatchObject({
      starts_at: `${day}T05:00:00.000Z`,
      ends_at: `${nextDay}T02:00:00.000Z`,
    });
    await expect(createBooking({
      type: 'reservation',
      bookingKind: 'reservation',
      organizationId,
      customerId: payload.customerId,
      itemId: room!.id,
      checkIn: new Date(dates.check_in),
      checkOut: new Date(dates.check_out),
      guests: 1,
      extras: [],
      bookedFor: null,
    }, {})).rejects.toMatchObject({ code: 'BOOKING_CONFLICT' });
  });

  it('checks a legacy reschedule against local schedules and keeps its absolute input', async () => {
    const { payload, staff, options } = await fixture();
    await db.update(organizationsSchema).set({ timezone: 'Asia/Tokyo' })
      .where(eq(organizationsSchema.id, payload.organizationId));
    const start = new Date(payload.startTime.getTime() - 9 * 3600000);
    const end = new Date(start.getTime() + 30 * 60000);
    const original = await createBooking({
      ...payload,
      staffId: staff[0]!.id,
      startTime: start,
      expectedEndTime: end,
    }, options);
    const [unassigned] = await db.insert(staffSchema).values({
      organizationId: payload.organizationId,
      name: 'Unassigned',
      role: 'stylist',
      isAvailable: true,
    }).returning();
    const { organizationId, customerId } = payload;
    const bookingCode = original.booking.booking_code;
    const [before] = await bookings(organizationId);
    const movedEnd = new Date(end.getTime() + 30 * 60000);

    const scope = {
      bookingId: before!.id,
      customerId,
      bookingType: 'service',
      expectedRevision: toProviderRevision(before!.updatedAt),
    } as const;
    const reschedule = (updates: Parameters<typeof rescheduleBooking>[3]) =>
      rescheduleBooking(organizationId, bookingCode, scope, updates);

    expect(await rescheduleBooking(organizationId, bookingCode, { ...scope, customerId: customerId + 1 }, { startsAt: end, endsAt: movedEnd })).toEqual({
      success: false,
      error: { type: 'booking_not_found' },
    });
    expect(await reschedule({ staffId: unassigned!.id })).toMatchObject({ success: false, error: { type: 'conflict' } });
    expect(await reschedule({ endsAt: new Date(end.getTime() + 60000) })).toMatchObject({ success: false, error: { type: 'conflict' } });
    expect(await bookings(organizationId)).toEqual([before]);

    const moved = await reschedule({ startsAt: end, endsAt: movedEnd });

    expect(moved).toMatchObject({ success: true, data: { booking: { starts_at: end, ends_at: movedEnd } } });

    const [saved] = await bookings(organizationId);

    expect(saved).toMatchObject({ startsAt: end, endsAt: movedEnd, staffId: staff[0]!.id });
    expect(saved!.endsAt.getTime() - saved!.startsAt.getTime()).toBe(end.getTime() - start.getTime());
    expect(saved!.updatedAt.getTime()).toBeGreaterThan(before!.updatedAt.getTime());
  });

  it('serializes cancellation against a canonical move on the approved booking revision', async () => {
    const { payload, staff, options } = await fixture();
    const { organizationId, customerId } = payload;
    await db.update(organizationsSchema).set({ timezone: 'UTC' }).where(eq(organizationsSchema.id, organizationId));
    const { booking } = await createBooking({ ...payload, staffId: staff[0]!.id }, options);
    const scope = { organizationId, customerId, bookingCode: booking.booking_code };
    const approved = await getCanonicalCancellationQuote(scope);
    if (!approved.ok) {
      throw new Error(approved.message);
    }
    const expectedRevision = approved.quote.provider_revision;
    const newStartsAt = new Date(payload.startTime.getTime() + 3600000);
    let written!: (pid: number) => void;
    let release!: () => void;
    const reached = new Promise<number>((resolve) => {
      written = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      release = resolve;
    });
    const complete = idempotency.completeIdempotencyKey;
    const delay = vi.spyOn(idempotency, 'completeIdempotencyKey').mockImplementationOnce(async (...args) => {
      const { rows } = await args[0].execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      written(rows[0]!.pid);
      await resume;
      await complete(...args);
    });
    const move = rescheduleAppointmentByCode({ ...scope, newStartsAt, expectedRevision, idempotencyKey: randomUUID() });
    let cancel: ReturnType<typeof cancelAppointmentByCode> | undefined;
    try {
      const pid = await Promise.race([reached, move.then((result) => {
        throw new Error(JSON.stringify(result));
      })]);
      cancel = cancelAppointmentByCode({
        ...scope,
        expectedRevision,
        approvedTerms: approved.quote.quote_id,
        quoteExpiresAt: approved.quote.expires_at,
        cancellationType: 'cancelled',
        idempotencyKey: randomUUID(),
      });
      await vi.waitFor(async () => {
        const { rows } = await db.execute<{ blocked: boolean }>(sql`
          SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE ${pid}::integer = ANY(pg_blocking_pids(pid))) AS blocked
        `);

        expect(rows[0]?.blocked).toBe(true);
      });
    } finally {
      release();
      delay.mockRestore();
    }

    expect(await move).toMatchObject({ ok: true });
    expect(await cancel).toMatchObject({ ok: false, code: 'stale_revision' });
    expect(await bookings(organizationId)).toMatchObject([{ status: 'confirmed', startsAt: newStartsAt }]);
    expect(await db.select().from(cancellationsSchema).where(eq(cancellationsSchema.organizationId, organizationId)))
      .toHaveLength(0);
  });

  it('waits for a canonical move before applying the legacy revision guard', async () => {
    const { payload, staff, options } = await fixture();
    const { organizationId, customerId } = payload;
    await db.update(organizationsSchema).set({ timezone: 'UTC' })
      .where(eq(organizationsSchema.id, organizationId));
    const { booking } = await createBooking({ ...payload, staffId: staff[0]!.id }, options);
    const bookingCode = booking.booking_code;
    const [before] = await bookings(organizationId);
    const canonicalStart = new Date(before!.startsAt.getTime() + 3600000);
    const canonicalEnd = new Date(before!.endsAt.getTime() + 3600000);
    let markWritten!: (pid: number) => void;
    let resume!: () => void;
    const written = new Promise<number>((resolve) => {
      markWritten = resolve;
    });
    const release = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const complete = idempotency.completeIdempotencyKey;
    const delayed = vi.spyOn(idempotency, 'completeIdempotencyKey').mockImplementationOnce(async (...args) => {
      const { rows } = await args[0].execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      markWritten(rows[0]!.pid);
      await release;
      await complete(...args);
    });

    const canonical = rescheduleAppointmentByCode({
      organizationId,
      customerId,
      bookingCode,
      newStartsAt: canonicalStart,
      expectedRevision: toProviderRevision(before!.updatedAt),
      idempotencyKey: randomUUID(),
    });
    let legacy: ReturnType<typeof rescheduleBooking> | undefined;
    try {
      const canonicalPid = await Promise.race([
        written,
        canonical.then((result) => {
          throw new Error(`Canonical move did not reach its commit gate: ${JSON.stringify(result)}`);
        }),
      ]);
      legacy = rescheduleBooking(organizationId, bookingCode, {
        bookingId: before!.id,
        customerId,
        bookingType: 'service',
        expectedRevision: toProviderRevision(before!.updatedAt),
      }, {
        startsAt: new Date(canonicalStart.getTime() + 3600000),
        endsAt: new Date(canonicalEnd.getTime() + 3600000),
        staffId: staff[1]!.id,
        notes: 'Stale legacy change',
      });
      await vi.waitFor(async () => {
        const { rows } = await db.execute(sql`
          SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity
            WHERE ${canonicalPid}::integer = ANY(pg_blocking_pids(pid))
              AND query ILIKE 'SELECT id FROM bookings%FOR UPDATE'
          ) AS waiting
        `);

        expect(rows[0]?.waiting).toBe(true);
      }, { timeout: 1500 });
    } finally {
      resume();
      await Promise.allSettled([canonical, legacy]);
      delayed.mockRestore();
    }

    const winner = await canonical;

    expect(winner.ok).toBe(true);

    if (!winner.ok) {
      throw new Error(winner.message);
    }

    expect(await legacy).toMatchObject({
      success: false,
      error: { type: 'conflict', message: 'The booking changed or the requested time is no longer available.' },
    });
    expect(await bookings(organizationId)).toEqual([{
      ...before,
      startsAt: canonicalStart,
      endsAt: canonicalEnd,
      updatedAt: new Date(winner.data.provider_revision),
    }]);
  });

  it('uses numeric-string horizons for both offer search and bounded direct booking', async () => {
    const { payload } = await fixture();
    await db.execute(sql`UPDATE availability_settings
      SET config = jsonb_set(config, '{booking_rules,latestBookingHours}', '"192"'::jsonb)
      WHERE organization_id = ${payload.organizationId}`);
    const date = payload.startTime.toISOString().slice(0, 10);
    const offers = await findAvailableServiceSlots({
      organizationId: payload.organizationId,
      date: undefined,
      dateString: date,
      serviceId: payload.itemId,
    });

    expect(offers).toHaveProperty('data.available_slots');

    const booking = await createBooking({
      ...payload,
      expectedEndTime: undefined,
      windowEndTime: new Date('2099-01-01T00:00:00Z'),
    }, {});

    expect(booking.booking.starts_at).toBe(payload.startTime.toISOString());

    const farStart = new Date('2099-01-01T09:00:00Z');
    const farDate = farStart.toISOString().slice(0, 10);
    const future = await findAvailableServiceSlots({
      organizationId: payload.organizationId,
      date: undefined,
      dateString: farDate,
      serviceId: payload.itemId,
    });

    expect('violation' in future || future.data.available_slots.length === 0).toBe(true);
    await expect(createBooking({
      ...payload,
      startTime: farStart,
      expectedEndTime: undefined,
      windowEndTime: new Date('9998-01-01T00:00:00Z'),
    }, {})).rejects.toMatchObject({ code: 'BOOKING_CONFLICT' });
  });

  it('recovers a lost response without assigning the other available staff member', async () => {
    const { payload, options } = await fixture();
    // Do not use the first response. Read the committed identity independently.
    await createBooking(payload, options);
    const [original] = await bookings(payload.organizationId);

    expect((await createBooking(payload, options)).booking.id).toBe(original!.id);
    expect(await bookings(payload.organizationId)).toHaveLength(1);

    const receipts = await db.select().from(idempotencyRecordsSchema).where(and(
      eq(idempotencyRecordsSchema.organizationId, payload.organizationId),
      eq(idempotencyRecordsSchema.operation, 'booking.create_exact'),
    ));

    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ status: 'completed' });
  });

  it('serializes same-key requests while rejecting a different required staff', async () => {
    const { payload, options, staff } = await fixture();
    const [first, second] = await Promise.all([
      createBooking(payload, options),
      createBooking(payload, options),
    ]);

    expect(first).toEqual(second);
    await expect(createBooking({ ...payload, staffId: staff[1]!.id }, options))
      .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await bookings(payload.organizationId)).toHaveLength(1);
  });

  it('serializes different keys competing for the same strict staff interval', async () => {
    const { payload, options, staff } = await fixture();
    const strict = { ...payload, staffId: staff[0]!.id };
    const results = await Promise.allSettled([
      createBooking(strict, options),
      createBooking(strict, { idempotencyKey: randomUUID() }),
    ]);

    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results).toContainEqual({
      status: 'rejected',
      reason: expect.objectContaining({ code: 'BOOKING_CONFLICT' }),
    });
    expect(await bookings(payload.organizationId)).toEqual([expect.objectContaining({
      staffId: strict.staffId,
      startsAt: payload.startTime,
      endsAt: payload.expectedEndTime,
    })]);
  });

  it('allows concurrent adjacent intervals for the same staff member', async () => {
    const { payload, options, staff } = await fixture();
    const strict = { ...payload, staffId: staff[0]!.id };
    const nextEnd = new Date(strict.expectedEndTime.getTime() + 30 * 60000);
    const [first, second] = await Promise.all([
      createBooking(strict, options),
      createBooking({ ...strict, startTime: strict.expectedEndTime, expectedEndTime: nextEnd }, {
        idempotencyKey: randomUUID(),
      }),
    ]);

    expect(first.booking.ends_at).toBe(second.booking.starts_at);
    expect(await bookings(payload.organizationId)).toHaveLength(2);
  });

  it('releases a proven unpaid expired hold to exactly one concurrent replacement', async () => {
    const { payload, staff, options } = await fixture(5);
    const strict = { ...payload, staffId: staff[0]!.id };
    const first = await createBooking(strict, options);
    const [original] = await bookings(payload.organizationId);
    const meta = { ...original!.meta, hold_expires_at: '2000-01-01T00:00:00Z' };
    await db.update(bookingsSchema).set({ meta }).where(eq(bookingsSchema.id, first.booking.id));
    // Other suites can insert eligible holds after this booking's ID.
    const hold = { ...original!, meta };
    const expirations = await Promise.all([expireServiceCheckoutHold(hold), expireServiceCheckoutHold(hold)]);

    expect(expirations.filter(Boolean)).toHaveLength(1);

    const [expired] = await bookings(payload.organizationId);

    expect(expired).toMatchObject({ id: first.booking.id, status: 'expired' });
    expect(await expireServiceCheckoutHold({ ...expired!, meta })).toBe(false);

    const results = await Promise.allSettled([
      createBooking(strict, { idempotencyKey: randomUUID() }),
      createBooking(strict, { idempotencyKey: randomUUID() }),
    ]);

    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results).toContainEqual({
      status: 'rejected',
      reason: expect.objectContaining({ code: 'BOOKING_CONFLICT' }),
    });
    expect(await bookings(payload.organizationId)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: first.booking.id,
        status: 'expired',
        staffId: strict.staffId,
        startsAt: original!.startsAt,
        endsAt: original!.endsAt,
        bookingCode: original!.bookingCode,
        meta,
      }),
      expect.objectContaining({ status: 'pending', staffId: strict.staffId }),
    ]));
  });

  const checkoutDeadlines = [
    { name: 'elapsed ISO deadline', deadline: '2000-01-01T00:00:00Z', aged: false, expires: true },
    { name: 'future ISO deadline', deadline: '2099-01-01T00:00:00Z', aged: true, expires: false },
    { name: 'missing deadline', aged: true, expires: true },
    { name: 'invalid deadline', deadline: 'invalid', aged: true, expires: true },
    ...['infinity', '-infinity'].flatMap(deadline => [
      { name: `aged ${deadline}`, deadline, aged: true, expires: true },
      { name: `fresh ${deadline}`, deadline, aged: false, expires: false },
    ]),
    { name: 'legacy hold', deadline: 'infinity', aged: true, expires: false, legacy: true },
    { name: 'unresolved checkout', deadline: 'infinity', aged: true, expires: false, unresolved: true },
  ];

  it.each((['sweep', 'browse'] as const).flatMap(entryPoint =>
    checkoutDeadlines.map(testCase => ({ ...testCase, entryPoint })),
  ))('reconciles $name through $entryPoint', async ({ entryPoint, deadline, aged, expires, legacy, unresolved }) => {
    const { payload, options, staff } = await fixture(5);
    const strict = { ...payload, staffId: staff[0]!.id };
    const first = await createBooking(strict, options);
    const id = first.booking.id;
    const [original] = await bookings(payload.organizationId);

    expect(original?.status).toBe('pending');

    const meta = {
      ...(legacy ? {} : { service_checkout: true }),
      ...(deadline === undefined ? {} : { hold_expires_at: deadline }),
      ...(unresolved ? { checkout_issuance_started: true } : {}),
    };
    await db.update(bookingsSchema)
      .set({ meta, createdAt: aged ? new Date('2000-01-01T00:00:00Z') : new Date() })
      .where(eq(bookingsSchema.id, id));
    await db.update(staffSchema).set({ isAvailable: false }).where(eq(staffSchema.id, staff[1]!.id));

    if (entryPoint === 'sweep') {
      expect(await reconcileServiceCheckoutHolds({ afterId: id - 1, limit: 1 })).toMatchObject({
        processed: expires || unresolved ? 1 : 0,
        expired: expires ? 1 : 0,
        skipped: unresolved ? 1 : 0,
        failed: 0,
        skipReasons: unresolved ? { checkout_reference_missing: 1 } : {},
      });
    }

    const offers = await findAvailableServiceSlots({
      organizationId: strict.organizationId,
      serviceId: strict.itemId,
      dateString: strict.startTime.toISOString().slice(0, 10),
      date: undefined,
    });
    if (!('data' in offers)) {
      throw new Error(offers.violation.message);
    }

    expect(offers.data.available_slots.some(slot =>
      new Date(slot.start_time) < strict.expectedEndTime && strict.startTime < new Date(slot.end_time),
    )).toBe(expires);
    expect(await bookings(payload.organizationId)).toEqual([
      expect.objectContaining({
        id,
        status: expires ? 'expired' : 'pending',
        staffId: strict.staffId,
        startsAt: original!.startsAt,
        endsAt: original!.endsAt,
        bookingCode: original!.bookingCode,
        meta,
      }),
    ]);
  });

  it('preserves a payment confirmation committed while reconciliation holds a stale snapshot', async () => {
    const { payload, options } = await fixture(5);
    const first = await createBooking(payload, options);
    const [original] = await bookings(payload.organizationId);
    const id = first.booking.id;
    const meta = { ...original!.meta, hold_expires_at: '2000-01-01T00:00:00Z' };
    await db.update(bookingsSchema).set({ meta }).where(eq(bookingsSchema.id, id));

    let markUpdate = () => {};
    const updateAttempted = new Promise<void>((resolve) => {
      markUpdate = resolve;
    });
    const update = db.update.bind(db);
    const observe = vi.spyOn(db, 'update').mockImplementation((...args) => {
      markUpdate();
      return update(...args);
    });
    let sweep: ReturnType<typeof reconcileServiceCheckoutHolds> | undefined;
    try {
      await db.transaction(async (tx) => {
        await tx.update(bookingsSchema).set({
          status: 'confirmed',
          paidAmount: '5.00',
          balanceDue: sql`${bookingsSchema.totalAmount} - 5.00`,
        })
          .where(eq(bookingsSchema.id, id));
        sweep = reconcileServiceCheckoutHolds({ afterId: id - 1, limit: 1 });
        await Promise.race([updateAttempted, sweep]);
      });

      expect(await sweep).toMatchObject({ processed: 1, expired: 0, skipped: 1, failed: 0 });
      expect(await bookings(payload.organizationId)).toEqual([
        expect.objectContaining({ id, status: 'confirmed' }),
      ]);
    } finally {
      observe.mockRestore();
    }
  });

  it.each(['checked_in', 'completed'])('hides %s intervals from offers and replays the HTTP 409 conflict', async (status) => {
    const { payload, options, staff } = await fixture(5);
    const strict = { ...payload, staffId: staff[0]!.id };
    const original = await createBooking(strict, options);
    await db.update(bookingsSchema)
      .set({ status })
      .where(eq(bookingsSchema.id, original.booking.id));

    await db.update(staffSchema).set({ isAvailable: false }).where(eq(staffSchema.id, staff[1]!.id));
    const date = strict.startTime.toISOString().slice(0, 10);
    const offers = await findAvailableServiceSlots({
      organizationId: strict.organizationId,
      serviceId: strict.itemId,
      dateString: date,
      date: undefined,
    });
    if (!('data' in offers)) {
      throw new Error(offers.violation.message);
    }

    expect(offers.data.available_slots.some(slot =>
      new Date(slot.start_time) < strict.expectedEndTime && strict.startTime < new Date(slot.end_time),
    )).toBe(false);
    expect(offers.data.available_slots).toContainEqual(
      expect.objectContaining({ start_time: strict.expectedEndTime.toISOString() }),
    );

    const staffAvailability = await getStaffAvailability({
      organizationId: strict.organizationId,
      serviceId: strict.itemId,
      date: new Date(`${date}T00:00:00Z`),
      dateString: date,
      durationMinutes: 30,
      timeFrom: undefined,
      timeTo: undefined,
      role: undefined,
    });

    expect(staffAvailability.staff).toHaveLength(1);
    expect(staffAvailability.staff[0]!.availability.booked_slots).toEqual([]);
    expect(staffAvailability.staff[0]!.availability.available_slots).not.toContainEqual(
      expect.objectContaining({ start_time: '09:00' }),
    );
    expect(staffAvailability.staff[0]!.availability.available_slots).toContainEqual(
      expect.objectContaining({ start_time: '09:30' }),
    );

    const key = randomUUID();
    setInternalAuthSecretForTests('isolated-exact-create');
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const response = await POST(new Request('http://localhost/api/internal/bookings', {
          method: 'POST',
          headers: { 'x-internal-service-key': 'isolated-exact-create', 'Idempotency-Key': key },
          body: JSON.stringify({
            booking_type: 'service',
            organization_id: strict.organizationId,
            customer_id: strict.customerId,
            item_id: strict.itemId,
            staff_id: strict.staffId,
            start_time: strict.startTime.toISOString(),
            expected_end_time: strict.expectedEndTime.toISOString(),
          }),
        }));

        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ error: { code: 'BOOKING_CONFLICT' } });
      }
    } finally {
      resetInternalAuthForTests();
    }

    expect(await lookupExactServiceCreate(strict, key)).toEqual({
      status: 'failed',
      code: 'BOOKING_CONFLICT',
    });
    expect(await bookings(payload.organizationId)).toHaveLength(1);
  });

  it('allows concurrent distinct keys to book different eligible staff', async () => {
    const { payload, options, staff } = await fixture();
    const results = await Promise.all([
      createBooking({ ...payload, staffId: staff[0]!.id }, options),
      createBooking({ ...payload, staffId: staff[1]!.id }, { idempotencyKey: randomUUID() }),
    ]);

    expect(results[0]!.booking.id).not.toBe(results[1]!.booking.id);
    expect((await bookings(payload.organizationId)).map(booking => booking.staffId).sort())
      .toEqual(staff.map(member => member.id).sort());
  });

  it('releases a cancelled slot while preserving active hold protection and replay', async () => {
    const { payload, options, staff } = await fixture(5);
    const strict = { ...payload, staffId: staff[0]!.id };
    const first = await createBooking(strict, options);

    expect(first.booking.status).toBe('pending');
    await expect(createBooking(strict, { idempotencyKey: randomUUID() }))
      .rejects.toMatchObject({ code: 'BOOKING_CONFLICT' });

    const [original] = await bookings(payload.organizationId);
    const meta = { hold_expires_at: '2000-01-01T00:00:00Z' };
    await db.update(bookingsSchema)
      .set({ meta })
      .where(eq(bookingsSchema.id, first.booking.id));

    expect(await createBooking(strict, options)).toEqual(first);

    await db.update(bookingsSchema).set({ status: 'cancelled' })
      .where(eq(bookingsSchema.id, first.booking.id));

    expect(await createBooking(strict, options)).toEqual(first);

    const replacement = await createBooking(strict, { idempotencyKey: randomUUID() });

    expect(replacement.booking.id).not.toBe(first.booking.id);
    expect(await bookings(payload.organizationId)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: first.booking.id,
        status: 'cancelled',
        staffId: strict.staffId,
        startsAt: original!.startsAt,
        endsAt: original!.endsAt,
        bookingCode: original!.bookingCode,
        meta,
      }),
      expect.objectContaining({ id: replacement.booking.id, status: 'pending', staffId: strict.staffId }),
    ]));
    expect(await bookings(payload.organizationId)).toHaveLength(2);
  });

  it('cannot see a receipt while the original create is still in flight', async () => {
    const { payload, options } = await fixture();
    let entered!: () => void;
    let resume!: () => void;
    const reached = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const release = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const complete = idempotency.completeIdempotencyKey;
    const delayed = vi.spyOn(idempotency, 'completeIdempotencyKey').mockImplementationOnce(async (...args) => {
      entered();
      await release;
      await complete(...args);
    });
    const original = createBooking(payload, options);
    try {
      await Promise.race([reached, original]);

      expect(await lookupExactServiceCreate(payload, options.idempotencyKey)).toBeNull();
      expect(await resolveExactServiceCreate(payload, options.idempotencyKey)).toBeNull();
    } finally {
      resume();
      delayed.mockRestore();
      await original;
    }

    expect(await resolveExactServiceCreate(payload, options.idempotencyKey))
      .toMatchObject({ status: 'succeeded' });
    expect(await bookings(payload.organizationId)).toHaveLength(1);
  });

  it('looks up a committed receipt and returns the current expired hold', async () => {
    const { payload, options } = await fixture(5);
    const key = options.idempotencyKey;

    expect(await lookupExactServiceCreate(payload, key)).toBeNull();

    const first = await createBooking(payload, options);
    const [current] = await bookings(payload.organizationId);
    await db.update(bookingsSchema)
      .set({ meta: { ...(current!.meta ?? {}), hold_expires_at: '2000-01-01T00:00:00Z' } })
      .where(eq(bookingsSchema.id, first.booking.id));

    expect(await resolveExactServiceCreate(payload, key)).toMatchObject({
      status: 'succeeded',
      current_status: 'pending',
      booking: {
        id: first.booking.id,
        booking_code: first.booking.booking_code,
        status: 'pending',
        lifecycle_status: 'expired',
        next_action: { type: 'none', expires_at: null },
      },
    });
    expect(await lookupExactServiceCreate({ ...payload, customerId: payload.customerId + 1 }, key))
      .toBeNull();
  });

  it('projects later persisted states without changing the create receipt or payment evidence', async () => {
    const { payload, options } = await fixture(5);
    const first = await createBooking(payload, options);

    expect(first.booking).toMatchObject({
      status: 'pending',
      lifecycle_status: 'reserved_pending_payment',
      payment: { required: true, status: 'pending', amount_due: 5 },
      next_action: { type: 'pay' },
    });

    const { organizationId } = payload;
    const bookingScope = eq(bookingsSchema.id, first.booking.id);
    const receipts = () => db.select().from(idempotencyRecordsSchema)
      .where(eq(idempotencyRecordsSchema.organizationId, organizationId));
    const payments = () => db.select().from(paymentsSchema).where(eq(paymentsSchema.organizationId, organizationId));
    const originalReceipt = await receipts();
    const originalPayments = await payments();
    const [row] = await bookings(organizationId);

    for (const [status, lifecycle, paidAmount] of [
      ['confirmed', 'confirmed', 5],
      ['confirmed', 'confirmed', 2],
      ['expired', 'expired', 0],
      ['cancelled', 'cancelled', 0],
      ['checked_in', 'checked_in', 5],
      ['no_show', 'no_show', 5],
      ['no-show', 'no_show', 5],
      ['completed', 'completed', 5],
      ['checked_out', 'checked_out', 5],
    ] as const) {
      await db.update(bookingsSchema).set({
        status,
        paidAmount: paidAmount.toFixed(2),
        balanceDue: (Number(row!.totalAmount) - paidAmount).toFixed(2),
      }).where(bookingScope);
      const current = await bookings(organizationId);
      const recovered = await lookupExactServiceCreate(payload, options.idempotencyKey);

      expect(recovered).toMatchObject({
        status: 'succeeded',
        current_status: status,
        booking: {
          status,
          lifecycle_status: lifecycle,
          reservation_fee: 5,
          starts_at: row!.startsAt.toISOString(),
          ends_at: row!.endsAt.toISOString(),
          payment: { required: true, status: paidAmount >= 5 ? 'paid' : 'pending', amount_due: 0 },
          next_action: { type: 'none', expires_at: null },
        },
      });

      if (recovered?.status !== 'succeeded') {
        throw new Error('Expected a completed create outcome');
      }

      expect(await getCanonicalAppointment({
        organizationId,
        customerId: payload.customerId,
        bookingCode: first.booking.booking_code,
      })).toMatchObject({
        appointment_id: recovered.booking.id,
        booking_code: recovered.booking.booking_code,
        status: recovered.current_status,
        starts_at: recovered.booking.starts_at,
        ends_at: recovered.booking.ends_at,
        paid_amount: paidAmount.toFixed(2),
        reservation_fee: recovered.booking.reservation_fee,
      });
      expect(await bookings(organizationId)).toEqual(current);
    }

    expect(await receipts()).toEqual(originalReceipt);
    expect(await payments()).toEqual(originalPayments);
  });

  it('recovers all three committed outcomes after an exact create, move and cancellation', async () => {
    const { payload, staff, options } = await fixture();
    const { organizationId, customerId } = payload;
    await db.update(organizationsSchema).set({ timezone: 'UTC' })
      .where(eq(organizationsSchema.id, organizationId));
    const createRequest = { ...payload, staffId: staff[0]!.id };
    const { booking } = await createBooking(createRequest, options);

    expect(booking.status).toBe('confirmed');

    const [created] = await bookings(organizationId);
    const rescheduleRequest = {
      organizationId,
      customerId,
      bookingCode: booking.booking_code,
      newStartsAt: new Date(payload.startTime.getTime() + 3600000),
      newEndsAt: new Date(payload.expectedEndTime.getTime() + 3600000),
      expectedRevision: toProviderRevision(created!.updatedAt),
      idempotencyKey: randomUUID(),
    };
    const moved = await rescheduleAppointmentByCode(rescheduleRequest);
    if (!moved.ok) {
      throw new Error(`Expected a committed reschedule: ${moved.code}`);
    }
    const movedEndpoints = {
      starts_at: rescheduleRequest.newStartsAt.toISOString(),
      ends_at: rescheduleRequest.newEndsAt.toISOString(),
    };

    expect(moved.data.previous).toMatchObject({
      appointment_id: booking.id,
      status: 'confirmed',
      starts_at: payload.startTime.toISOString(),
      ends_at: payload.expectedEndTime.toISOString(),
      provider_revision: rescheduleRequest.expectedRevision,
    });
    expect(moved.data.appointment).toMatchObject({
      ...movedEndpoints,
      appointment_id: booking.id,
      status: 'confirmed',
      provider_revision: moved.data.provider_revision,
    });

    const cancellationScope = { organizationId, customerId, bookingCode: booking.booking_code };
    const cancellationQuote = await getCanonicalCancellationQuote(cancellationScope);
    if (!cancellationQuote.ok) {
      throw new Error(cancellationQuote.message);
    }
    const cancelRequest = {
      ...cancellationScope,
      approvedTerms: cancellationQuote.quote.quote_id,
      quoteExpiresAt: cancellationQuote.quote.expires_at,
      cancellationType: 'user_initiated' as const,
      reason: 'Fixture cancellation after move',
      expectedRevision: moved.data.provider_revision,
      idempotencyKey: randomUUID(),
    };

    expect(await cancelAppointmentByCode(cancelRequest)).toMatchObject({ ok: true });

    const receipts = () => db.select().from(idempotencyRecordsSchema)
      .where(eq(idempotencyRecordsSchema.organizationId, organizationId))
      .orderBy(idempotencyRecordsSchema.id);
    const history = () => db.select().from(cancellationsSchema)
      .where(eq(cancellationsSchema.organizationId, organizationId))
      .orderBy(cancellationsSchema.id);
    const payments = () => db.select().from(paymentsSchema)
      .where(eq(paymentsSchema.organizationId, organizationId))
      .orderBy(paymentsSchema.id);
    const savedBookings = await bookings(organizationId);
    const savedReceipts = await receipts();
    const savedHistory = await history();
    const savedPayments = await payments();

    expect(savedBookings).toMatchObject([{
      id: booking.id,
      status: 'cancelled',
      startsAt: rescheduleRequest.newStartsAt,
      endsAt: rescheduleRequest.newEndsAt,
    }]);
    expect(savedReceipts).toHaveLength(3);

    const cancellationReceipt = savedReceipts.find(row => row.idempotencyKey === cancelRequest.idempotencyKey);
    const [cancellation] = savedHistory;

    expect(savedHistory).toMatchObject([{
      bookingId: booking.id,
      bookingType: 'service',
      cancellationType: 'cancelled',
      reason: cancelRequest.reason,
    }]);
    expect(cancellationReceipt).toMatchObject({
      operation: 'booking.cancel',
      status: 'completed',
      response: {
        appointment_id: booking.id,
        cancellation_id: cancellation!.id,
        status: 'cancelled',
        cancelled_at: cancellation!.cancelledAt.toISOString(),
        provider_revision: toProviderRevision(savedBookings[0]!.updatedAt),
      },
    });

    const current = { ...movedEndpoints, status: 'cancelled' };

    expect(await lookupExactServiceCreate(createRequest, options.idempotencyKey)).toMatchObject({
      status: 'succeeded',
      current_status: 'cancelled',
      booking: { ...current, id: booking.id, lifecycle_status: 'cancelled', next_action: { type: 'none' } },
    });

    const currentAppointment = { ...current, appointment_id: booking.id };

    expect(await lookupRescheduleOutcome(rescheduleRequest)).toEqual({
      status: 'completed',
      receipt: { ...moved.data, replayed: true },
      current_appointment: expect.objectContaining(currentAppointment),
    });
    expect(await lookupCancellationOutcome(cancelRequest)).toEqual({
      status: 'completed',
      replayed: true,
      cancellation: cancellationReceipt!.response,
      current_appointment: expect.objectContaining(currentAppointment),
    });

    expect(await bookings(organizationId)).toEqual(savedBookings);
    expect(await receipts()).toEqual(savedReceipts);
    expect(await history()).toEqual(savedHistory);
    expect(await payments()).toEqual(savedPayments);
  });

  it('rolls back insertion and permanently seals the failed key if receipt completion fails', async () => {
    const { payload, options } = await fixture();
    const complete = vi.spyOn(idempotency, 'completeIdempotencyKey')
      .mockRejectedValueOnce(new Error('injected completion failure'));
    try {
      await expect(createBooking(payload, options)).rejects.toThrow('injected completion failure');
      expect(await bookings(payload.organizationId)).toHaveLength(0);
      expect(await db.select().from(idempotencyRecordsSchema)
        .where(eq(idempotencyRecordsSchema.organizationId, payload.organizationId)))
        .toMatchObject([{ status: 'failed', response: { terminal: true, code: 'INTERNAL_ERROR' } }]);
    } finally {
      complete.mockRestore();
    }

    await expect(createBooking(payload, options)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(await bookings(payload.organizationId)).toHaveLength(0);

    await createBooking(payload, { ...options, idempotencyKey: 'new-approved-attempt' });

    expect(await bookings(payload.organizationId)).toHaveLength(1);
  });

  it('serializes a seal racing creation and preserves the winning receipt', async () => {
    const { payload, options } = await fixture();
    const key = options.idempotencyKey;
    const [seal, create] = await Promise.allSettled([
      resolveExactServiceCreate(payload, key),
      createBooking(payload, options),
    ]);

    expect(seal.status).toBe('fulfilled');

    const outcome = await resolveExactServiceCreate(payload, key);

    expect(seal).toEqual({ status: 'fulfilled', value: outcome });

    if (create.status === 'fulfilled') {
      expect(outcome).toMatchObject({ status: 'succeeded', booking: { id: create.value.booking.id } });
      expect(await bookings(payload.organizationId)).toHaveLength(1);
    } else {
      expect(create.reason).toMatchObject({ code: 'INTERNAL_ERROR' });
      expect(outcome).toMatchObject({ status: 'failed' });
      expect(await bookings(payload.organizationId)).toHaveLength(0);
    }
  });

  it('can seal after an aborted claim and blocks late, repeated and mismatched creates', async () => {
    const { payload, options, staff } = await fixture();
    const key = options.idempotencyKey;
    const fail = vi.spyOn(idempotency, 'failIdempotencyKey')
      .mockRejectedValueOnce(new Error('injected transaction rollback'));
    try {
      await expect(resolveExactServiceCreate(payload, key)).rejects.toThrow('injected transaction rollback');
    } finally {
      fail.mockRestore();
    }

    expect(await lookupExactServiceCreate(payload, key)).toBeNull();

    const sealed = await resolveExactServiceCreate(payload, key);

    expect(sealed).toEqual({ status: 'failed', code: 'INTERNAL_ERROR' });
    expect(await resolveExactServiceCreate(payload, key)).toEqual(sealed);

    const mismatched = { ...payload, staffId: staff[0]!.id };

    expect(await resolveExactServiceCreate(mismatched, key)).toBeNull();
    await expect(createBooking(mismatched, options)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(createBooking(payload, options)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(await bookings(payload.organizationId)).toHaveLength(0);
  });

  it('scopes keys by tenant and rejects a changed customer before replay', async () => {
    const first = await fixture();
    const second = await fixture();
    const a = await createBooking(first.payload, first.options);
    const b = await createBooking(second.payload, first.options);

    expect(a.booking.id).not.toBe(b.booking.id);

    const foreignCustomer = { ...first.payload, customerId: second.payload.customerId };
    const receipts = () => db.select().from(idempotencyRecordsSchema)
      .where(eq(idempotencyRecordsSchema.organizationId, first.payload.organizationId));
    const before = await receipts();

    await expect(createBooking(foreignCustomer, first.options))
      .rejects.toMatchObject({ code: 'BOOKING_CUSTOMER_NOT_FOUND' });

    const freshKey = randomUUID();

    await expect(createBooking(foreignCustomer, { idempotencyKey: freshKey }))
      .rejects.toMatchObject({ code: 'BOOKING_CUSTOMER_NOT_FOUND' });
    expect(await resolveExactServiceCreate(foreignCustomer, freshKey)).toBeNull();

    const unauthorized = [
      { payload: { ...first.payload, itemId: second.payload.itemId }, code: 'BOOKING_CONFLICT' },
      { payload: { ...first.payload, staffId: second.staff[0]!.id }, code: 'NO_STAFF_AVAILABLE' },
      { payload: { ...first.payload, addons: [{ id: second.payload.itemId, quantity: 1 }] }, code: 'ADDON_INVALID' },
    ];
    for (const attempt of unauthorized) {
      const idempotencyKey = randomUUID();

      await expect(createBooking(attempt.payload, { idempotencyKey })).rejects.toMatchObject({ code: attempt.code });
      expect(await resolveExactServiceCreate(attempt.payload, idempotencyKey)).toBeNull();
    }

    expect(await receipts()).toEqual(before);
    expect(await bookings(first.payload.organizationId)).toHaveLength(1);
    expect(await bookings(second.payload.organizationId)).toHaveLength(1);
  });
});
