import { randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { checkInBooking, recordCheckInPayment, updateBooking } from '@/app/actions/dashboard';
import { db } from '@/libs/DB';
import {
  bookingsSchema,
  catalogItemsSchema,
  customersSchema,
  organizationMembersSchema,
  organizationsSchema,
  paymentsSchema,
} from '@/models/Schema';
import { toProviderRevision } from '@/services/appointments';
import { rescheduleAppointmentByCode } from '@/services/rescheduleAppointment';
import { createServiceBookingDbFixture } from '@/services/serviceBookingDbFixture';

const { auth } = vi.hoisted(() => ({ auth: vi.fn() }));
vi.mock('@clerk/nextjs/server', () => ({ auth }));

const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && /^dialogcart_test[a-z0-9_]*$/.test(process.env.DB_NAME ?? '')
  && process.env.DB_HOST?.startsWith('/') === true;

describe.skipIf(!isolated)('dashboard service edits in isolated PostgreSQL', () => {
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
