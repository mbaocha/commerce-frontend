import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { POST } from '@/app/api/internal/bookings/[bookingCode]/confirm/route';
import { connection, db } from '@/libs/DB';
import { bookingsSchema, catalogItemsSchema, organizationsSchema, paymentsSchema } from '@/models/Schema';
import { getBookingByCode } from '@/services/bookings';
import { createServiceBookingDbFixture } from '@/services/serviceBookingDbFixture';

vi.mock('@/services/bookings', { spy: true });

const isolatedDatabase = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && /^dialogcart_test[a-z0-9_]*$/.test(process.env.DB_NAME ?? '')
  && Boolean(process.env.DB_HOST);

function confirm(organizationId: number, bookingCode: string) {
  return POST(new Request(
    `http://localhost/api/internal/bookings/${bookingCode}/confirm?organization_id=${organizationId}`,
    { method: 'POST' },
  ), { params: Promise.resolve({ bookingCode }) });
}

describe.skipIf(!isolatedDatabase)('manual booking confirmation in isolated PostgreSQL', () => {
  const organizations: number[] = [];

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

  async function fixture() {
    const { payload, staff } = await createServiceBookingDbFixture(organizations);
    return {
      organizationId: payload.organizationId,
      customerId: payload.customerId,
      catalogItemId: payload.itemId,
      startsAt: payload.startTime,
      endsAt: payload.expectedEndTime,
      status: 'pending',
      updatedAt: new Date('2025-01-01T12:00:00Z'),
      staffId: staff[0]!.id,
    };
  }

  async function insertNonService(
    { staffId: _staffId, ...booking }: Awaited<ReturnType<typeof fixture>>,
    bookingType: 'room' | 'reservation',
    bookingCode: string,
    alias?: string,
  ) {
    const [item] = await db.insert(catalogItemsSchema).values({
      organizationId: booking.organizationId, type: 'reservation', name: 'Confirmation fixture room',
    }).returning();
    const [row] = await db.insert(bookingsSchema).values({
      ...booking,
      bookingType,
      bookingCode,
      catalogItemId: item!.id,
      roomId: bookingType === 'room' ? item!.id : null,
      meta: alias ? { booking_code: alias } : {},
    }).returning();
    return row!;
  }

  it.each([false, true])('rejects a pending service booking with payment recorded = %s', async (paid) => {
    const values = await fixture();
    const [before] = await db.insert(bookingsSchema).values({
      ...values,
      bookingType: 'service',
      bookingCode: 'SERVICE',
      totalAmount: '60.00',
      paidAmount: paid ? '60.00' : '0.00',
      balanceDue: paid ? '0.00' : '60.00',
    }).returning();
    const bookingId = before!.id;
    const paymentsBefore = paid
      ? await db.insert(paymentsSchema).values({
          organizationId: values.organizationId,
          bookingId,
          amount: '60.00',
          amountMinor: 6000,
          currency: 'GBP',
          paymentMethod: 'cash',
          paymentDate: values.updatedAt,
        }).returning()
      : [];

    const response = await confirm(values.organizationId, 'SERVICE');

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      success: false,
      data: null,
      message: 'Service appointments cannot be confirmed manually.',
    });
    // The full row comparison includes the status, revision timestamp and both appointment endpoints.
    expect(await db.select().from(bookingsSchema).where(eq(bookingsSchema.id, bookingId)))
      .toEqual([before]);
    expect(await db.select().from(paymentsSchema).where(eq(paymentsSchema.organizationId, values.organizationId)))
      .toEqual(paymentsBefore);
  });

  it.each(['room', 'reservation'] as const)('confirms a pending %s through its legacy alias', async (bookingType) => {
    const values = await fixture();
    const booking = await insertNonService(values, bookingType, 'STORED', 'LEGACY');

    const response = await confirm(values.organizationId, 'LEGACY');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      data: { booking: { id: booking.id, booking_code: 'STORED', status: 'confirmed', previous_status: 'pending' } },
      message: 'Booking confirmed successfully',
    });
    const [updated] = await db.select().from(bookingsSchema).where(eq(bookingsSchema.id, booking.id));
    expect(updated).toEqual({ ...booking, status: 'confirmed', updatedAt: expect.any(Date) });
    expect(updated?.updatedAt).not.toEqual(booking.updatedAt);
  });

  it('leaves a service row intact when its legacy alias matches a room code', async () => {
    const values = await fixture();
    const room = await insertNonService(values, 'room', 'SHARED');
    const resolvedRoom = await getBookingByCode(values.organizationId, 'SHARED');
    expect(resolvedRoom?.id).toBe(room.id);
    const [service] = await db.insert(bookingsSchema).values({
      ...values, bookingType: 'service', bookingCode: 'SERVICE', meta: { booking_code: 'SHARED' },
    }).returning();

    // Pin the lookup to the room because both rows match the requested code or alias.
    vi.mocked(getBookingByCode).mockResolvedValueOnce(resolvedRoom);
    const response = await confirm(values.organizationId, 'SHARED');

    expect(response.status).toBe(200);
    expect(await db.select().from(bookingsSchema).where(eq(bookingsSchema.id, service!.id)))
      .toEqual([service]);
    const [updatedRoom] = await db.select().from(bookingsSchema).where(eq(bookingsSchema.id, room.id));
    expect(updatedRoom?.status).toBe('confirmed');
  });
});
