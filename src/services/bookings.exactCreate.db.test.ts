import { randomUUID } from 'node:crypto';

import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { connection, db } from '@/libs/DB';
import {
  availabilitySettingsSchema,
  bookingsSchema,
  catalogItemsSchema,
  customersSchema,
  idempotencyRecordsSchema,
  organizationsSchema,
  staffSchema,
  staffServicesSchema,
} from '@/models/Schema';
import { createBooking } from '@/services/bookings';
import * as idempotency from '@/services/idempotency';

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

  async function fixture(fee = 0) {
    const suffix = randomUUID();
    const [organization] = await db.insert(organizationsSchema).values({
      userId: `exact-create-${suffix}`, businessName: 'Exact create fixture',
      bookingCodePrefix: suffix.slice(0, 8),
    }).returning();
    const organizationId = organization!.id;
    organizations.push(organizationId);

    const [customer] = await db.insert(customersSchema).values({
      organizationId, name: 'Exact create fixture customer',
    }).returning();
    const [service] = await db.insert(catalogItemsSchema).values({
      organizationId, type: 'service', name: 'Exact create fixture service',
      config: { durationMinutes: 30, price: 60, reservationFee: fee },
    }).returning();
    const staff = await db.insert(staffSchema).values(['Staff A', 'Staff B'].map(name => ({
      organizationId, name, role: 'stylist', isAvailable: true, workStartTime: '08:00', workEndTime: '18:00',
    }))).returning();
    await db.insert(staffServicesSchema).values(staff.map(member => ({
      staffId: member.id, serviceId: service!.id,
    })));
    const start = new Date();
    start.setUTCDate(start.getUTCDate() + 7);
    start.setUTCHours(9, 0, 0, 0);
    await db.insert(availabilitySettingsSchema).values({
      id: randomUUID(),
      organizationId,
      config: {
        business_hours: [{
          dayOfWeek: start.getUTCDay(), isOpen: true, startTime: '08:00', endTime: '18:00',
        }],
        booking_rules: { earliestBookingHours: 0, latestBookingHours: 24 * 14 },
        cancellation_rules: { refundType: 'none', cancelBeforeHours: 0, refundPercent: 0 },
        rescheduling_policy: { type: 'always' },
      },
    });

    const payload = {
      type: 'service' as const, organizationId, customerId: customer!.id, itemId: service!.id,
      staffId: null as number | null, startTime: start,
      expectedEndTime: new Date(start.getTime() + 30 * 60000),
      windowEndTime: null, addons: [], bookedFor: null,
    };
    return { payload, staff, options: { idempotencyKey: randomUUID() } };
  }

  function bookings(organizationId: number) {
    return db.select().from(bookingsSchema).where(eq(bookingsSchema.organizationId, organizationId));
  }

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
      createBooking(payload, options), createBooking(payload, options),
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
      createBooking(strict, options), createBooking(strict, { idempotencyKey: randomUUID() }),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results).toContainEqual({
      status: 'rejected', reason: expect.objectContaining({ code: 'BOOKING_CONFLICT' }),
    });
    expect(await bookings(payload.organizationId)).toEqual([expect.objectContaining({
      staffId: strict.staffId, startsAt: payload.startTime, endsAt: payload.expectedEndTime,
    })]);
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

  it('replays the original hold after expiry and cancellation', async () => {
    const { payload, options } = await fixture(5);
    const first = await createBooking(payload, options);
    expect(first.booking.status).toBe('pending');
    await db.update(bookingsSchema)
      .set({ meta: { hold_expires_at: '2000-01-01T00:00:00Z' } })
      .where(eq(bookingsSchema.id, first.booking.id));
    expect(await createBooking(payload, options)).toEqual(first);
    await db.update(bookingsSchema).set({ status: 'cancelled' })
      .where(eq(bookingsSchema.id, first.booking.id));
    expect(await createBooking(payload, options)).toEqual(first);
    expect(await bookings(payload.organizationId)).toHaveLength(1);
  });

  it('rolls back insertion if receipt completion fails', async () => {
    const { payload, options } = await fixture();
    const complete = vi.spyOn(idempotency, 'completeIdempotencyKey')
      .mockRejectedValueOnce(new Error('injected completion failure'));
    try {
      await expect(createBooking(payload, options)).rejects.toThrow('injected completion failure');
      expect(await bookings(payload.organizationId)).toHaveLength(0);
      expect(await db.select().from(idempotencyRecordsSchema)
        .where(eq(idempotencyRecordsSchema.organizationId, payload.organizationId))).toHaveLength(0);
    } finally {
      complete.mockRestore();
    }
    await createBooking(payload, options);
    expect(await bookings(payload.organizationId)).toHaveLength(1);
  });

  it('isolates the same key by tenant and rejects a foreign customer before replay', async () => {
    const first = await fixture();
    const second = await fixture();
    const a = await createBooking(first.payload, first.options);
    const b = await createBooking(second.payload, first.options);
    expect(a.booking.id).not.toBe(b.booking.id);
    await expect(createBooking({
      ...first.payload, customerId: second.payload.customerId,
    }, first.options)).rejects.toMatchObject({ code: 'BOOKING_CUSTOMER_NOT_FOUND' });
    expect(await bookings(first.payload.organizationId)).toHaveLength(1);
    expect(await bookings(second.payload.organizationId)).toHaveLength(1);
  });
});
