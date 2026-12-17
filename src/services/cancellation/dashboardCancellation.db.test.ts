import { randomUUID } from 'node:crypto';

import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GET } from '@/app/api/internal/bookings/id/[bookingId]/cancel/quote/route';
import { POST } from '@/app/api/internal/bookings/id/[bookingId]/cancel/route';
import { db } from '@/libs/DB';
import { bookingsSchema, cancellationsSchema, catalogItemsSchema, idempotencyRecordsSchema, organizationMembersSchema, organizationsSchema } from '@/models/Schema';
import { createBooking } from '@/services/bookings';
import { rescheduleAppointmentByCode } from '@/services/rescheduleAppointment';
import { createServiceBookingDbFixture } from '@/services/serviceBookingDbFixture';

const { auth, audit, notify } = vi.hoisted(() => ({
  auth: vi.fn(),
  audit: vi.fn(async () => {}),
  notify: vi.fn(async () => {}),
}));

vi.mock('@clerk/nextjs/server', () => ({ auth }));
vi.mock('@/services/audit/AuditService', () => ({ createAuditLog: audit }));
vi.mock('@/services/notifications/WhatsAppNotificationService', () => ({ sendCancellationNotification: notify }));

const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && /^dialogcart_test[a-z0-9_]*$/.test(process.env.DB_NAME ?? '')
  && Boolean(process.env.DB_HOST);
const url = 'http://localhost/api/internal/bookings/id/fixture/cancel';
const context = (id: number) => ({ params: Promise.resolve({ bookingId: String(id) }) });

describe.skipIf(!isolated)('dashboard cancellation in isolated PostgreSQL', () => {
  const organizations: number[] = [];
  const actor = 'operator-fixture';

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    audit.mockClear();
    notify.mockClear();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const id of organizations.splice(0)) {
      await db.delete(organizationsSchema).where(eq(organizationsSchema.id, id));
    }
  });

  async function tenant() {
    const fixture = await createServiceBookingDbFixture(organizations);
    const { organizationId } = fixture.payload;
    const clerkOrgId = `org_${randomUUID()}`;
    await db.update(organizationsSchema).set({ clerkOrgId, businessCategoryId: 'salon', timezone: 'UTC' })
      .where(eq(organizationsSchema.id, organizationId));
    await db.insert(organizationMembersSchema).values([
      { organizationId, clerkUserId: actor },
      { organizationId, clerkUserId: 'other-operator' },
    ]);
    return { ...fixture, clerkOrgId };
  }

  async function reviewedBooking() {
    const fixture = await tenant();
    const { payload, clerkOrgId, staff } = fixture;
    auth.mockResolvedValue({ userId: actor, orgId: clerkOrgId });
    const [booking] = await db.insert(bookingsSchema).values({
      organizationId: payload.organizationId,
      customerId: payload.customerId,
      catalogItemId: payload.itemId,
      staffId: staff[0]!.id,
      bookingType: 'service',
      bookingCode: randomUUID(),
      status: 'confirmed',
      startsAt: payload.startTime,
      endsAt: payload.expectedEndTime,
      totalAmount: '60.00',
      balanceDue: '60.00',
    }).returning();
    const quote = await GET(new Request(url), context(booking!.id));

    expect(quote.status).toBe(200);

    const { data } = await quote.json();

    expect(data).toMatchObject({ can_cancel: true, provider_revision: booking!.updatedAt.toISOString() });

    return {
      fixture,
      booking: booking!,
      body: { cancellation_type: 'user_initiated', expected_revision: data.provider_revision },
      key: randomUUID(),
      reschedule: {
        organizationId: payload.organizationId,
        customerId: payload.customerId,
        bookingCode: booking!.bookingCode!,
        newStartsAt: new Date(payload.startTime.getTime() + 60 * 60 * 1000),
        expectedRevision: data.provider_revision,
        idempotencyKey: randomUUID(),
      },
    };
  }

  function cancel(id: number, key: string, body: object) {
    return POST(new Request(url, {
      method: 'POST',
      headers: { 'Idempotency-Key': key },
      body: JSON.stringify(body),
    }), context(id));
  }

  async function storedBooking(id: number) {
    const [row] = await db.select().from(bookingsSchema).where(eq(bookingsSchema.id, id));
    return row;
  }

  function history(id: number) {
    return db.select().from(cancellationsSchema).where(eq(cancellationsSchema.bookingId, id));
  }

  it('leaves the row and history intact for a wrong active tenant or a revision superseded by canonical reschedule', async () => {
    const { booking, fixture, body, key, reschedule } = await reviewedBooking();
    const otherTenant = await tenant();
    auth.mockResolvedValue({ userId: actor, orgId: otherTenant.clerkOrgId });
    const wrongTenant = await cancel(booking.id, key, body);

    expect(wrongTenant.status).toBe(404);
    expect(await storedBooking(booking.id)).toEqual(booking);
    expect(await history(booking.id)).toEqual([]);
    expect(await db.select().from(idempotencyRecordsSchema)
      .where(eq(idempotencyRecordsSchema.organizationId, otherTenant.payload.organizationId))).toEqual([]);

    auth.mockResolvedValue({ userId: actor, orgId: fixture.clerkOrgId });
    const unreviewed = await cancel(booking.id, key, { cancellation_type: 'cancelled' });

    expect(unreviewed.status).toBe(422);
    expect(await unreviewed.json()).toMatchObject({ data: { code: 'review_required' } });
    expect(await storedBooking(booking.id)).toEqual(booking);
    expect(await history(booking.id)).toEqual([]);

    const nextRevision = new Date(booking.updatedAt.getTime() + 1);
    vi.setSystemTime(booking.updatedAt);
    try {
      expect(await rescheduleAppointmentByCode(reschedule)).toMatchObject({
        ok: true,
        data: { provider_revision: nextRevision.toISOString() },
      });
    } finally {
      vi.useRealTimers();
    }
    const moved = await storedBooking(booking.id);

    expect(moved).toMatchObject({
      startsAt: reschedule.newStartsAt,
      status: 'confirmed',
      updatedAt: nextRevision,
    });

    let pending: Promise<Response> | undefined;
    try {
      await db.transaction(async (tx) => {
        await tx.select({ id: bookingsSchema.id }).from(bookingsSchema)
          .where(eq(bookingsSchema.id, booking.id)).for('update');
        pending = cancel(booking.id, key, body);
        await vi.waitFor(async () => {
          await tx.execute(sql`SELECT pg_stat_clear_snapshot()`);
          const { rows } = await tx.execute(sql`
            SELECT EXISTS (
              SELECT 1 FROM pg_stat_activity
              WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))
                AND query ILIKE 'SELECT id FROM bookings%FOR UPDATE'
            ) AS waiting
          `);

          expect(rows[0]?.waiting).toBe(true);
        }, { timeout: 1000 });
      });
    } finally {
      await pending;
    }
    const stale = await pending!;

    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ data: { code: 'stale_revision' } });
    expect(await storedBooking(booking.id)).toEqual(moved);
    expect(await history(booking.id)).toEqual([]);
    expect(audit).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('replays the original cancellation once, rejects changed requests and releases the interval', async () => {
    const { booking, fixture, body, key, reschedule } = await reviewedBooking();
    const omittedBody = { cancellation_type: body.cancellation_type };
    let originalRequest: Promise<Response> | undefined;
    let concurrentRetry: Promise<Response> | undefined;
    try {
      await db.transaction(async (tx) => {
        await tx.select({ id: bookingsSchema.id }).from(bookingsSchema)
          .where(eq(bookingsSchema.id, booking.id)).for('update');

        const waitForQueuedCancellations = (count: number) => vi.waitFor(async () => {
          await tx.execute(sql`SELECT pg_stat_clear_snapshot()`);
          const { rows } = await tx.execute(sql`
            SELECT count(*)::integer AS waiting
            FROM pg_stat_activity
            WHERE query ILIKE 'SELECT id FROM bookings%FOR UPDATE'
              AND (
                pg_backend_pid() = ANY(pg_blocking_pids(pid))
                OR EXISTS (
                  SELECT 1 FROM unnest(pg_blocking_pids(pid)) AS blocker(pid)
                  WHERE pg_backend_pid() = ANY(pg_blocking_pids(blocker.pid))
                )
              )
          `);

          expect(rows[0]?.waiting).toBe(count);
        }, { timeout: 1000 });

        // The reviewed POST holds the uncommitted receipt while both requests queue for the booking.
        originalRequest = cancel(booking.id, key, body);
        await waitForQueuedCancellations(1);
        concurrentRetry = cancel(booking.id, key, omittedBody);
        await waitForQueuedCancellations(2);
      });
    } finally {
      await Promise.allSettled([originalRequest, concurrentRetry]);
    }
    const first = await originalRequest!;

    expect(first.status).toBe(200);

    const concurrentOmission = await concurrentRetry!;

    expect(concurrentOmission.status).toBe(409);
    expect(await concurrentOmission.json()).toMatchObject({ data: { code: 'idempotency_conflict' } });

    const original = await first.json();
    const cancelled = await storedBooking(booking.id);
    const records = await history(booking.id);

    expect(records).toHaveLength(1);
    expect(cancelled).toMatchObject({ status: 'cancelled', startsAt: booking.startsAt, endsAt: booking.endsAt });
    expect(original).toMatchObject({
      success: true,
      data: { cancellation: { id: records[0]!.id, cancelled_at: records[0]!.cancelledAt.toISOString() } },
    });

    expect(await rescheduleAppointmentByCode(reschedule)).toMatchObject({
      ok: false,
      status: 409,
      code: 'stale_revision',
    });

    const retry = await cancel(booking.id, key, { ...body, cancellation_type: 'cancelled', notes: null });

    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual(original);

    const changed = await cancel(booking.id, key, { ...body, reason: 'different reason' });

    expect(changed.status).toBe(409);
    expect(await changed.json()).toMatchObject({ data: { code: 'idempotency_conflict' } });

    const omittedRevision = await cancel(booking.id, key, omittedBody);

    expect(omittedRevision.status).toBe(409);
    expect(await omittedRevision.json()).toMatchObject({ data: { code: 'idempotency_conflict' } });

    const changedBooking = await cancel(booking.id + 1, key, body);

    expect(changedBooking.status).toBe(409);
    expect(await changedBooking.json()).toMatchObject({ data: { code: 'idempotency_conflict' } });

    auth.mockResolvedValue({ userId: 'other-operator', orgId: fixture.clerkOrgId });
    const otherActor = await cancel(booking.id, key, body);

    expect(otherActor.status).toBe(409);
    expect(await otherActor.json()).toMatchObject({ data: { code: 'idempotency_conflict' } });
    expect(await storedBooking(booking.id)).toEqual(cancelled);
    expect(await history(booking.id)).toEqual(records);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);

    const replacement = await createBooking({ ...fixture.payload, staffId: booking.staffId }, fixture.options);

    expect(replacement.booking.id).not.toBe(booking.id);
    expect(await storedBooking(replacement.booking.id)).toMatchObject({
      staffId: booking.staffId,
      startsAt: booking.startsAt,
      endsAt: booking.endsAt,
    });
  });

  it('keeps the existing room cancellation contract', async () => {
    const { payload, clerkOrgId } = await tenant();
    auth.mockResolvedValue({ userId: actor, orgId: clerkOrgId });
    const [room] = await db.insert(catalogItemsSchema).values({
      organizationId: payload.organizationId,
      type: 'reservation',
      name: 'Room fixture',
    }).returning();
    const [booking] = await db.insert(bookingsSchema).values({
      organizationId: payload.organizationId,
      customerId: payload.customerId,
      catalogItemId: room!.id,
      roomId: room!.id,
      bookingType: 'room',
      status: 'confirmed',
      startsAt: payload.startTime,
      endsAt: payload.expectedEndTime,
      totalAmount: '60.00',
      balanceDue: '60.00',
    }).returning();
    const bookingContext = context(booking!.id);
    const quote = await GET(new Request(url), bookingContext);

    expect(quote.status).toBe(200);

    const { data } = await quote.json();

    expect(data).toMatchObject({ can_cancel: true, automatic_refund: false });
    expect(data).not.toHaveProperty('provider_revision');

    const response = await POST(new Request(url, {
      method: 'POST',
      body: JSON.stringify({ cancellation_type: 'cancelled' }),
    }), bookingContext);

    expect(response.status).toBe(200);
    expect(await storedBooking(booking!.id)).toMatchObject({ status: 'cancelled' });
    expect(await history(booking!.id)).toHaveLength(1);
  });
});
