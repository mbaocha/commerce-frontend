import { randomUUID } from 'node:crypto';

import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { checkInBooking, recordCheckInPayment, recordCheckOutPayment, updateBooking } from '@/app/actions/dashboard';
import { POST as paymentWebhook } from '@/app/api/internal/payments/webhook/route';
import { db } from '@/libs/DB';
import {
  bookingsSchema,
  catalogItemsSchema,
  customersSchema,
  organizationMembersSchema,
  organizationsSchema,
  paymentsSchema,
  webhookEventsSchema,
} from '@/models/Schema';
import { toProviderRevision } from '@/services/appointments';
import { rescheduleAppointmentByCode } from '@/services/rescheduleAppointment';
import { createServiceBookingDbFixture } from '@/services/serviceBookingDbFixture';

const { auth, constructEvent } = vi.hoisted(() => ({ auth: vi.fn(), constructEvent: vi.fn() }));
vi.mock('stripe', () => ({
  default: vi.fn().mockImplementation(() => ({ webhooks: { constructEvent } })),
}));
vi.mock('@clerk/nextjs/server', () => ({ auth }));

const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && /^dialogcart_test[a-z0-9_]*$/.test(process.env.DB_NAME ?? '')
  && process.env.DB_HOST?.startsWith('/') === true;

describe.skipIf(!isolated)('dashboard service edits and payments in isolated PostgreSQL', () => {
  const organizations: number[] = [];
  const actor = 'edit-operator-fixture';
  const checkoutEvidence = {
    service_checkout: true,
    checkout_issuance_started: true,
    payment_reference: { checkout_session_id: 'cs_fixture', stripe_account: 'acct_fixture' },
  };

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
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
    await db.insert(organizationMembersSchema).values({ organizationId, clerkUserId: actor });
    auth.mockResolvedValue({ userId: actor, orgId: clerkOrgId });
    return fixture;
  }

  async function reviewedBooking() {
    const { payload, staff } = await tenant();
    const [booking] = await db.insert(bookingsSchema).values({
      organizationId: payload.organizationId,
      customerId: payload.customerId,
      catalogItemId: payload.itemId,
      staffId: staff[0]!.id,
      bookingType: 'service',
      bookingCode: randomUUID(),
      status: 'pending',
      startsAt: payload.startTime,
      endsAt: payload.expectedEndTime,
      totalAmount: '60.00',
      balanceDue: '60.00',
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    }).returning();
    return { booking: booking!, expectedRevision: toProviderRevision(booking!.updatedAt) };
  }

  async function records(booking: typeof bookingsSchema.$inferSelect) {
    const [row] = await db.select().from(bookingsSchema).where(eq(bookingsSchema.id, booking.id));
    return {
      booking: row,
      customers: await db.select().from(customersSchema)
        .where(eq(customersSchema.organizationId, booking.organizationId)).orderBy(customersSchema.id),
      catalog: await db.select().from(catalogItemsSchema)
        .where(eq(catalogItemsSchema.organizationId, booking.organizationId)).orderBy(catalogItemsSchema.id),
      payments: await db.select().from(paymentsSchema)
        .where(eq(paymentsSchema.organizationId, booking.organizationId)).orderBy(paymentsSchema.id),
    };
  }

  const relatedEdits = {
    customerName: 'Edited Contact',
    serviceName: 'New catalog service',
    amountPaid: 20,
    adminNotes: 'Edited note',
    time: '09:00',
  };

  it.each(['status', 'reschedule', 'payment'] as const)('rejects a revision superseded by a %s change', async (change) => {
    const { booking, expectedRevision } = await reviewedBooking();

    if (change === 'status') {
      await expect(checkInBooking(booking.id, { adults: 1, children: 0 }))
        .resolves.toMatchObject({ success: true });
    } else if (change === 'reschedule') {
      await expect(rescheduleAppointmentByCode({
        organizationId: booking.organizationId,
        customerId: booking.customerId,
        bookingCode: booking.bookingCode!,
        newStartsAt: new Date(booking.startsAt.getTime() + 60 * 60 * 1000),
        expectedRevision,
        idempotencyKey: randomUUID(),
      })).resolves.toMatchObject({ ok: true });
    } else {
      await expect(recordCheckInPayment(booking.id, 10, 'cash'))
        .resolves.toMatchObject({ success: true });
    }

    const winning = await records(booking);
    expect(toProviderRevision(winning.booking!.updatedAt)).not.toBe(expectedRevision);
    await expect(updateBooking(booking.id, { ...relatedEdits, expectedRevision }))
      .resolves.toMatchObject({ success: false, stale: true });
    expect(await records(booking)).toEqual(winning);
  });

  it('rejects a wrong active tenant without changing records in either tenant', async () => {
    const { booking, expectedRevision } = await reviewedBooking();
    const { booking: otherBooking } = await reviewedBooking();
    const targetBefore = await records(booking);
    const activeBefore = await records(otherBooking);
    await expect(updateBooking(booking.id, { ...relatedEdits, expectedRevision }))
      .resolves.toMatchObject({ success: false, error: 'Booking not found' });
    expect(await records(booking)).toEqual(targetBefore);
    expect(await records(otherBooking)).toEqual(activeBefore);
  });

  it('serializes dashboard payment with signed credit and keeps both payments', async () => {
    const { booking } = await reviewedBooking();
    const eventId = `evt_${randomUUID()}`;
    const intentId = `pi_${randomUUID()}`;
    constructEvent.mockReturnValue({
      id: eventId, type: 'payment_intent.succeeded', created: Math.floor(Date.now() / 1000),
      data: { object: {
        id: intentId, status: 'succeeded', currency: 'usd', amount_received: 1500,
        metadata: { booking_type: 'service', booking_id: String(booking.id) },
      } },
    });
    let manual: ReturnType<typeof recordCheckInPayment> | undefined;
    let signed: Promise<Response> | undefined;
    try {
      try {
        await db.transaction(async (tx) => {
          await tx.select({ id: bookingsSchema.id }).from(bookingsSchema)
            .where(eq(bookingsSchema.id, booking.id)).for('update');
          manual = recordCheckInPayment(booking.id, 10, 'cash', null, 'manual_booking');
          const dashboardPid = await vi.waitFor(async () => {
            await tx.execute(sql`SELECT pg_stat_clear_snapshot()`);
            const { rows } = await tx.execute<{ pid: number }>(sql`
              SELECT pid FROM pg_stat_activity
              WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))
                AND query ILIKE 'SELECT id FROM bookings%FOR UPDATE'
            `);
            expect(rows).toHaveLength(1);
            return rows[0]!.pid;
          }, { timeout: 1000 });

          signed = paymentWebhook(new Request('http://localhost/api/internal/payments/webhook', {
            method: 'POST', headers: { 'stripe-signature': 'sig_fixture' }, body: '{}',
          }));
          await vi.waitFor(async () => {
            await tx.execute(sql`SELECT pg_stat_clear_snapshot()`);
            const { rows } = await tx.execute(sql`
              SELECT EXISTS (
                SELECT 1 FROM pg_stat_activity
                WHERE ${dashboardPid}::integer = ANY(pg_blocking_pids(pid))
                  AND query ILIKE '%from "bookings"%for update%'
              ) AS waiting
            `);
            expect(rows[0]?.waiting).toBe(true);
          }, { timeout: 1000 });
        });
      } finally {
        await Promise.allSettled([manual, signed]);
      }

      expect(await manual).toMatchObject({ success: true, data: { paidAmount: 10, balanceDue: 50 } });
      const response = await signed!;
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ data: { received: true, duplicate: false } });
      const after = await records(booking);
      expect(after.booking).toMatchObject({
        paidAmount: '25.00', balanceDue: '35.00', status: 'confirmed',
        startsAt: booking.startsAt, endsAt: booking.endsAt,
      });
      expect(after.payments).toEqual([
        expect.objectContaining({ amount: '10.00', createdBy: actor, raw: { source: 'manual_booking' } }),
        expect.objectContaining({ amount: '15.00', stripePaymentIntentId: intentId }),
      ]);
    } finally {
      await db.delete(webhookEventsSchema).where(eq(webhookEventsSchema.stripeEventId, eventId));
    }
  });

  it('adds the manual payment to the credit committed while the dashboard waits for the booking lock', async () => {
    const { booking } = await reviewedBooking();
    const creditedAt = new Date(booking.updatedAt.getTime() + 1000);
    const competingReference = 'competing-credit';
    let manual: ReturnType<typeof recordCheckInPayment> | undefined;

    try {
      await db.transaction(async (tx) => {
        // Keep the booking pending so the manual payment is still eligible after commit.
        await tx.update(bookingsSchema).set({
          paidAmount: '15.00', balanceDue: '45.00', updatedAt: creditedAt,
        }).where(eq(bookingsSchema.id, booking.id));
        await tx.insert(paymentsSchema).values({
          organizationId: booking.organizationId,
          bookingType: 'service',
          bookingId: booking.id,
          amount: '15.00',
          amountMinor: 1500,
          paymentDate: creditedAt,
          reference: competingReference,
        });

        manual = recordCheckInPayment(booking.id, 10, 'cash', null, 'manual_booking');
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
      await Promise.allSettled([manual]);
    }

    expect(await manual).toMatchObject({ success: true, data: { paidAmount: 25, balanceDue: 35 } });
    const after = await records(booking);
    expect(after.booking).toMatchObject({
      paidAmount: '25.00', balanceDue: '35.00', status: 'pending',
      startsAt: booking.startsAt, endsAt: booking.endsAt,
    });
    expect(after.booking!.updatedAt.getTime()).toBeGreaterThan(creditedAt.getTime());
    expect(after.payments).toEqual([
      expect.objectContaining({ amount: '15.00', reference: competingReference }),
      expect.objectContaining({ amount: '10.00', createdBy: actor, raw: { source: 'manual_booking' } }),
    ]);
  });

  it('rejects a stale or unreviewed drawer payment and validates explicit manual amounts', async () => {
    const { booking, expectedRevision } = await reviewedBooking();
    await db.update(bookingsSchema).set({ status: 'checked_in' }).where(eq(bookingsSchema.id, booking.id));
    await expect(recordCheckOutPayment(booking.id, 10, 'cash', null, 'booking_edit_payment', expectedRevision))
      .resolves.toMatchObject({ success: true, data: { paidAmount: 10, balanceDue: 50 } });

    const winning = await records(booking);
    expect(winning.booking!.updatedAt.getTime()).toBeGreaterThan(booking.updatedAt.getTime());
    expect(winning.booking).toMatchObject({ startsAt: booking.startsAt, endsAt: booking.endsAt });
    expect(winning.payments).toEqual([expect.objectContaining({
      amount: '10.00', amountMinor: 1000, paymentMethod: 'cash',
      createdBy: actor, updatedBy: actor, raw: { source: 'booking_edit_payment' },
    })]);
    await expect(recordCheckOutPayment(booking.id, 10, 'cash', null, 'booking_edit_payment', expectedRevision))
      .resolves.toMatchObject({ success: false, stale: true });
    await expect(recordCheckOutPayment(booking.id, 10, 'cash', null, 'booking_edit_payment'))
      .resolves.toMatchObject({ success: false, stale: true });
    await expect(recordCheckInPayment(booking.id, 55, 'cash', null, 'manual_booking'))
      .resolves.toMatchObject({ success: false, error: 'Payment amount cannot exceed balance due of 50.00' });
    expect(await records(booking)).toEqual(winning);
  });

  it('rejects cancelled and wrong-tenant payments without changing booking or payment records', async () => {
    const { booking } = await reviewedBooking();
    await db.update(bookingsSchema).set({ status: 'cancelled' }).where(eq(bookingsSchema.id, booking.id));
    const before = await records(booking);
    await expect(recordCheckInPayment(booking.id, 10, 'cash', null, 'manual_booking'))
      .resolves.toMatchObject({ success: false, error: 'Payment can only be recorded for upcoming or checked-in bookings' });
    await tenant();
    await expect(recordCheckInPayment(booking.id, 10, 'cash', null, 'manual_booking'))
      .resolves.toMatchObject({ success: false, error: 'Booking not found' });
    await expect(recordCheckOutPayment(booking.id, 10, 'cash'))
      .resolves.toMatchObject({ success: false, error: 'Booking not found' });
    expect(await records(booking)).toEqual(before);
  });

  it.each([recordCheckInPayment, recordCheckOutPayment])('rolls back booking credit when %p cannot insert payment evidence', async (recordPayment) => {
    const { booking } = await reviewedBooking();
    await db.update(bookingsSchema).set({ status: 'checked_in' }).where(eq(bookingsSchema.id, booking.id));
    const before = await records(booking);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    // PostgreSQL rejects the overlong payment_method after the booking credit.
    await expect(recordPayment(booking.id, 10, 'x'.repeat(51)))
      .resolves.toMatchObject({ success: false, error: 'Failed to record payment' });
    const error = log.mock.calls[0]?.[1];
    expect(error?.cause ?? error).toMatchObject({ code: '22001' });
    expect(await records(booking)).toEqual(before);
  });

  it('rolls back earlier customer and catalog writes when PostgreSQL rejects an overlap', async () => {
    const { booking, expectedRevision } = await reviewedBooking();
    await db.insert(bookingsSchema).values({
      organizationId: booking.organizationId,
      customerId: booking.customerId,
      catalogItemId: booking.catalogItemId,
      staffId: booking.staffId,
      bookingType: 'service',
      status: 'pending',
      startsAt: new Date(booking.startsAt.getTime() + 60 * 60 * 1000),
      endsAt: new Date(booking.endsAt.getTime() + 60 * 60 * 1000),
    });
    const before = await records(booking);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(updateBooking(booking.id, { ...relatedEdits, time: '10:00', expectedRevision }))
      .resolves.toMatchObject({ success: false, error: 'Failed to update booking' });
    const error = log.mock.calls[0]?.[1];
    expect(error?.cause ?? error).toMatchObject({ code: '23P01' });
    expect(await records(booking)).toEqual(before);
  });

  it('preserves both instants and checkout evidence issued since the reviewed read', async () => {
    const { booking, expectedRevision } = await reviewedBooking();
    await db.update(bookingsSchema).set({ meta: checkoutEvidence }).where(eq(bookingsSchema.id, booking.id));
    const before = await records(booking);
    await expect(updateBooking(booking.id, { expectedRevision, time: '09:00', adminNotes: 'Updated note' }))
      .resolves.toMatchObject({ success: true });
    const after = await records(booking);
    expect(after.booking!.updatedAt.getTime()).toBeGreaterThan(booking.updatedAt.getTime());
    expect(after).toEqual({
      ...before,
      booking: { ...before.booking, notes: 'Updated note', updatedBy: actor, updatedAt: after.booking!.updatedAt },
    });
  });

  it('commits related records, the balance and payment evidence for a valid edit', async () => {
    const { booking, expectedRevision } = await reviewedBooking();
    await db.update(bookingsSchema).set({ meta: checkoutEvidence }).where(eq(bookingsSchema.id, booking.id));
    await expect(updateBooking(booking.id, {
      ...relatedEdits,
      expectedRevision,
      extras: [{ extraId: 12, name: 'Extra', price: 5, quantity: 1, chargeType: 'one_time' }],
    })).resolves.toMatchObject({ success: true, data: { totalAmount: 60, paidAmount: 20, balanceDue: 40 } });

    const after = await records(booking);
    expect(after.customers).toEqual([expect.objectContaining({ id: booking.customerId, name: 'Edited Contact' })]);
    const catalogItem = after.catalog.find(item => item.name === relatedEdits.serviceName);
    expect(catalogItem).toBeDefined();
    expect(after.booking).toMatchObject({
      customerId: booking.customerId, catalogItemId: catalogItem!.id,
      totalAmount: '60.00', paidAmount: '20.00', balanceDue: '40.00',
      notes: relatedEdits.adminNotes,
      meta: { ...checkoutEvidence, addons: [{ id: 12, name: 'Extra', price: 5, quantity: 1 }] },
    });
    expect(after.payments).toEqual([expect.objectContaining({
      bookingId: booking.id, amount: '20.00', amountMinor: 2000, status: 'succeeded',
      paymentMethod: 'cash', raw: { source: 'booking_edit' },
    })]);
  });
});
