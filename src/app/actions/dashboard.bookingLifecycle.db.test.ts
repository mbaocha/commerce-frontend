import { randomUUID } from 'node:crypto';

import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { checkInBooking, checkOutBooking, createManualBooking, exportReportsData, getBookingPayments, getBookingRefundTotals, getDashboardData, getLatestPayments, getPaymentCounts, getPaymentStatistics, getPaymentsWithFilters, getReportsData, recordCheckInPayment, recordCheckOutPayment, reversePayment, revertNoShow, updateBooking } from '@/app/actions/dashboard';
import { getRefundQueue, searchBookingsAction } from '@/app/actions/payments-dashboard';
import { POST as paymentWebhook } from '@/app/api/internal/payments/webhook/route';
import { db } from '@/libs/DB';
import {
  auditLogsSchema,
  availabilitySettingsSchema,
  bookingsSchema,
  cancellationsSchema,
  catalogItemsSchema,
  customersSchema,
  organizationMembersSchema,
  organizationsSchema,
  paymentsSchema,
  staffSchema,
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

  it('groups the stored business-day balances using consistent persisted currency evidence', async () => {
    const { payload } = await tenant();
    const { organizationId, customerId, itemId: catalogItemId } = payload;
    await db.update(organizationsSchema).set({ timezone: 'America/Los_Angeles' })
      .where(eq(organizationsSchema.id, organizationId));
    const cohort = [
      { status: 'cancelled', balanceDue: '45.00', meta: { approved_service_currency: 'GBP' } },
      { balanceDue: '35.00', meta: { approved_service_currency: 'USD', last_payment_event: { currency: 'usd' } } },
      { balanceDue: '15.00' },
      { balanceDue: '12.00', meta: { approved_service_currency: 'GBP', checkout_issuance: { currency: 'USD' } } },
      { balanceDue: '20.00', meta: { approved_service_currency: 'ZZZ' } },
      { balanceDue: '7.00', startsAt: new Date('2026-12-07T08:00:00Z'), endsAt: new Date('2026-12-07T09:00:00Z') },
    ];
    await db.insert(bookingsSchema).values(cohort.map(row => ({
      organizationId,
      customerId,
      catalogItemId,
      bookingType: 'service' as const,
      status: 'pending',
      totalAmount: '70.00',
      paidAmount: (70 - Number(row.balanceDue)).toFixed(2),
      startsAt: new Date('2026-12-06T07:00:00Z'),
      endsAt: new Date('2026-12-06T08:00:00Z'),
      ...row,
    })));
    const readBookings = () => db.select().from(bookingsSchema)
      .where(eq(bookingsSchema.organizationId, organizationId)).orderBy(bookingsSchema.id);
    const before = await readBookings();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-07T07:59:59Z'));

      expect((await getDashboardData()).data?.stats).toMatchObject({
        outstandingBalancesAmount: 127,
        outstandingBalancesCount: 5,
        storedBalancesByCurrency: [
          { currency: 'GBP', amountMinor: '4500' },
          { currency: 'USD', amountMinor: '3500' },
        ],
        storedBalancesUnknownCount: 3,
      });
      expect(await readBookings()).toEqual(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it('omits the checkout return reference from the browser copy and keeps the stored row', async () => {
    const { booking } = await reviewedBooking();
    const meta = {
      approved_service_currency: 'USD',
      checkout_issuance: {
        currency: 'USD',
        returnUrl: 'https://commerce.test/checkout-return.html?r=secret',
        origin: { reference: 'secret' },
      },
    };
    await db.update(bookingsSchema).set({ startsAt: new Date(Date.now() + 86_400_000), endsAt: new Date(Date.now() + 90_000_000), meta })
      .where(eq(bookingsSchema.id, booking.id));

    const copy = (await getDashboardData()).data?.upcomingAppointments.find(row => row.id === booking.id);

    expect(copy).toMatchObject({ storedCurrency: 'USD' });
    expect(copy?.meta).toEqual({ approved_service_currency: 'USD', checkout_issuance: { currency: 'USD' } });

    const [stored] = await db.select().from(bookingsSchema).where(eq(bookingsSchema.id, booking.id));

    expect(stored!.meta).toEqual(meta);
  });

  it('preserves scoped payment and service refund currency and status in Reports and export', async () => {
    const { booking } = await reviewedBooking();
    const member = await auth();
    const { booking: otherBooking } = await reviewedBooking();
    auth.mockResolvedValue(member);

    const payment = {
      organizationId: booking.organizationId,
      bookingId: booking.id,
      bookingType: 'service',
      paymentDate: new Date(),
      paymentMethod: 'cash',
    };
    await db.insert(paymentsSchema).values([
      { ...payment, amount: '9.00', amountMinor: 900, currency: 'GBP', status: 'succeeded' },
      { ...payment, amount: '8.00', amountMinor: 800, currency: 'EUR', status: 'succeeded' },
      { ...payment, amount: '7.00', amountMinor: 700, currency: 'GBP', status: 'failed' },
      { ...payment, amount: '6.00', amountMinor: 600, currency: 'NGN', status: 'pending' },
      { ...payment, amount: '5.00', amountMinor: 500, currency: null, status: null },
      { ...payment, amount: '101.00', organizationId: otherBooking.organizationId, currency: 'USD' },
      { ...payment, amount: '102.00', bookingType: 'room', currency: 'USD' },
    ]);
    await db.insert(cancellationsSchema).values({
      organizationId: booking.organizationId,
      bookingId: booking.id,
      bookingType: 'service',
      cancellationType: 'cancelled',
      cancelledAt: new Date(),
      processedAt: new Date(),
      refundAmount: '4.00',
      refundAmountMinor: 400,
      refundCurrency: 'GBP',
      refundStatus: 'processed',
    });

    const expected = [
      expect.objectContaining({ type: 'Payment', amount: 9, currency: 'GBP', status: 'succeeded' }),
      expect.objectContaining({ type: 'Payment', amount: 8, currency: 'EUR', status: 'succeeded' }),
      expect.objectContaining({ type: 'Payment', amount: 7, currency: 'GBP', status: 'failed' }),
      expect.objectContaining({ type: 'Payment', amount: 6, currency: 'NGN', status: 'pending' }),
      expect.objectContaining({ type: 'Payment', amount: 5, currency: null, status: null }),
      expect.objectContaining({ type: 'Refund', amount: 4, currency: 'GBP', status: 'processed' }),
    ];
    const report = await getReportsData('today');

    expect(report.data?.transactions).toHaveLength(expected.length);
    expect(report.data?.transactions).toEqual(expect.arrayContaining(expected));
    expect(report.data?.pagination.totalCount).toBe(expected.length);
    expect(report.data?.analytics.totalCount).toBe(5);

    const exported = await exportReportsData('today');

    expect(exported.data).toHaveLength(expected.length);
    expect(exported.data).toEqual(expect.arrayContaining(expected));
  });

  it('requires persisted room refund evidence and uses the recorded processing date', async () => {
    const { booking } = await reviewedBooking();
    const { organizationId, customerId, catalogItemId } = booking;
    await db.update(organizationsSchema).set({ timezone: 'America/Los_Angeles' })
      .where(eq(organizationsSchema.id, organizationId));
    const cancelledAt = new Date('2026-12-05T12:00:00Z');
    const processedAt = new Date('2026-12-07T07:59:59Z');
    const rooms = await db.insert(bookingsSchema).values(Array.from({ length: 4 }, (_, index) => ({
      roomId: index + 1,
      organizationId,
      customerId,
      catalogItemId,
      bookingType: 'room' as const,
      status: 'cancelled',
      startsAt: booking.startsAt,
      endsAt: booking.endsAt,
      totalAmount: '85.00',
      paidAmount: '85.00',
      balanceDue: '0.00',
    }))).returning();
    const states = [
      { refundStatus: 'not_applicable', refundAmount: '0.00' },
      { refundStatus: 'processed', refundAmount: '23.00', refundCurrency: 'GBP', processedAt },
      { refundStatus: 'processed', refundAmount: '15.00' },
      { refundStatus: 'pending', refundAmount: '14.00', refundCurrency: 'USD' },
    ] as const;
    await db.insert(cancellationsSchema).values(rooms.map((room, index) => ({
      organizationId,
      bookingType: 'room',
      bookingId: room.id,
      cancellationType: 'cancelled',
      cancelledAt,
      ...states[index]!,
    })));
    const period = ['custom', '2026-12-06', '2026-12-06'] as const;
    for (const data of [
      (await getReportsData(...period)).data?.transactions,
      (await exportReportsData(...period)).data,
    ]) {
      expect(data).toEqual([expect.objectContaining({
        date: '2026-12-06',
        type: 'Refund',
        amount: 23,
        currency: 'GBP',
        status: 'processed',
        method: 'Unknown',
      })]);
    }

    expect((await exportReportsData('custom', '2026-12-05', '2026-12-05')).data).toEqual([]);

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-07T07:59:59Z'));

      expect((await getPaymentStatistics()).data).toMatchObject({
        historicalRoomRefunds: { processedToday: 1, pending: 1 },
        todayRefunds: 0,
        pendingRefunds: 0,
      });

      vi.setSystemTime(new Date('2026-12-07T08:00:00Z'));

      expect((await getPaymentStatistics()).data?.historicalRoomRefunds).toEqual({ processedToday: 0, pending: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares exact business-local report and export boundaries across a DST transition', async () => {
    const { booking } = await reviewedBooking();
    await db.update(organizationsSchema).set({ timezone: 'America/Los_Angeles' })
      .where(eq(organizationsSchema.id, booking.organizationId));
    const payment = {
      organizationId: booking.organizationId,
      bookingType: 'service',
      bookingId: booking.id,
      currency: 'GBP',
      status: 'succeeded',
    };
    await db.insert(paymentsSchema).values([
      { ...payment, amount: '1.00', paymentDate: new Date('2026-03-08T07:59:59.999Z') },
      { ...payment, amount: '2.00', paymentDate: new Date('2026-03-08T08:00:00.000Z') },
      { ...payment, amount: '3.00', paymentDate: new Date('2026-03-09T06:59:59.999Z') },
      { ...payment, amount: '4.00', paymentDate: new Date('2026-03-09T07:00:00.000Z') },
    ]);
    await db.insert(cancellationsSchema).values({
      organizationId: booking.organizationId,
      bookingType: 'service',
      bookingId: booking.id,
      cancellationType: 'cancelled',
      refundStatus: 'processed',
      refundCurrency: 'GBP',
      refundAmount: '5.00',
      refundAmountMinor: 500,
      cancelledAt: new Date('2026-03-08T07:00:00.000Z'),
      processedAt: new Date('2026-03-09T06:30:00.000Z'),
    });

    const range = ['custom', '2026-03-08', '2026-03-08'] as const;
    const report = await getReportsData(...range);
    const exported = await exportReportsData(...range);
    const expected = [
      expect.objectContaining({ type: 'Payment', amount: 2, date: '2026-03-08' }),
      expect.objectContaining({ type: 'Payment', amount: 3, date: '2026-03-08' }),
      expect.objectContaining({ type: 'Refund', amount: 5, date: '2026-03-08' }),
    ];

    expect(report.data?.pagination.totalCount).toBe(3);
    expect(report.data?.transactions).toHaveLength(3);
    expect(report.data?.transactions).toEqual(expect.arrayContaining(expected));
    expect(exported.data).toHaveLength(3);
    expect(exported.data).toEqual(expect.arrayContaining(expected));

    const invalid = ['custom', '2026-02-30', '2026-03-08'] as const;

    await expect(getReportsData(...invalid)).resolves.toMatchObject({ success: false });
    await expect(exportReportsData(...invalid)).resolves.toMatchObject({ success: false });
  });

  it('aligns recent payment badge and row sets on tenant-local civil dates', async () => {
    const { booking } = await reviewedBooking();
    const member = await auth();
    const { booking: foreign } = await reviewedBooking();
    auth.mockResolvedValue(member);
    await db.update(organizationsSchema).set({ timezone: 'America/Los_Angeles' })
      .where(eq(organizationsSchema.id, booking.organizationId));
    const payment = {
      organizationId: booking.organizationId,
      bookingType: 'service',
      bookingId: booking.id,
      currency: 'GBP',
      status: 'succeeded',
    };
    await db.insert(paymentsSchema).values([
      { ...payment, amount: '1.00', paymentDate: new Date('2026-02-07T07:59:59.999Z') },
      { ...payment, amount: '2.00', paymentDate: new Date('2026-02-07T08:00:00.000Z') },
      { ...payment, amount: '3.00', paymentDate: new Date('2026-03-02T08:00:00.000Z') },
      { ...payment, amount: '4.00', paymentDate: new Date('2026-03-08T07:59:59.999Z') },
      { ...payment, amount: '5.00', paymentDate: new Date('2026-03-08T08:00:00.000Z') },
      { ...payment, amount: '6.00', paymentDate: new Date('2026-03-09T06:59:59.999Z') },
      { ...payment, amount: '7.00', paymentDate: new Date('2026-03-09T07:00:00.000Z') },
      { ...payment, amount: '91.00', paymentDate: new Date('2026-03-08T08:00:00.000Z'), organizationId: foreign.organizationId },
      { ...payment, amount: '92.00', paymentDate: new Date('2026-03-08T08:00:00.000Z'), bookingType: 'room' },
      { ...payment, amount: '93.00', paymentDate: new Date('2026-03-08T08:00:00.000Z'), status: 'failed' },
    ]);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-03-09T01:00:00.000Z'));
      const expected = {
        today: [6, 5],
        last7days: [6, 5, 4, 3],
        last30days: [6, 5, 4, 3, 2],
        all: [7, 6, 5, 4, 3, 2, 1],
      };
      const counts = await getPaymentCounts();

      expect(counts.success).toBe(true);

      for (const period of ['today', 'last7days', 'last30days', 'all'] as const) {
        const result = await getPaymentsWithFilters(20, 0, period);

        expect(result.success).toBe(true);
        expect(result.data?.map(row => row.amount)).toEqual(expected[period]);
        expect(result.total).toBe(expected[period].length);
        expect(counts.data[period]).toBe(result.total);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('reconciles v2 collections by currency over current and prior business-local periods', async () => {
    const { booking } = await reviewedBooking();
    const member = await auth();
    const { booking: foreign } = await reviewedBooking();
    auth.mockResolvedValue(member);
    await db.update(organizationsSchema).set({ timezone: 'America/Los_Angeles' })
      .where(eq(organizationsSchema.id, booking.organizationId));
    const p = {
      organizationId: booking.organizationId,
      bookingType: 'service',
      bookingId: booking.id,
      amount: '10.00',
      amountMinor: 1000,
      currency: 'GBP',
      status: 'succeeded',
      paymentMethod: 'cash',
      paymentDate: new Date('2026-03-08T08:00:00.000Z'),
    };
    await db.insert(paymentsSchema).values([
      p,
      { ...p, amount: '5.50', amountMinor: 0, currency: 'gbp' },
      { ...p, amount: '20.00', amountMinor: 2000, currency: 'EUR', paymentMethod: 'stripe', stripePaymentIntentId: 'pi_cfc_fixture' },
      { ...p, amount: '5.00', amountMinor: 500, paymentDate: new Date('2026-03-08T07:59:59.999Z') },
      { ...p, paymentDate: new Date('2026-03-02T08:00:00.000Z') },
      { ...p, paymentDate: new Date('2026-03-02T07:59:59.999Z') },
      { ...p, paymentDate: new Date('2026-02-07T08:00:00.000Z') },
      { ...p, paymentDate: new Date('2026-02-07T07:59:59.999Z') },
      { ...p, paymentDate: new Date('2026-03-09T07:00:00.000Z') },
      { ...p, amount: '7.00', amountMinor: 700, currency: null },
      { ...p, currency: 'JPY' },
      { ...p, amountMinor: 999 },
      { ...p, paymentMethod: 'stripe' },
      { ...p, status: 'failed' },
      { ...p, status: 'pending' },
      { ...p, status: null },
      { ...p, amount: '-10.00', amountMinor: -1000 },
      { ...p, raw: { source: 'payment_reversal' } },
      { ...p, raw: { reconciliation_required: true } },
      { ...p, raw: { service_refund_unattributed: true } },
      { ...p, organizationId: foreign.organizationId },
      { ...p, bookingType: 'room' },
    ]);

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-03-09T01:00:00.000Z'));
      const result = await getPaymentStatistics();

      expect(result.success).toBe(true);

      const reports = await getReportsData('today');

      expect(reports.data?.analytics).toMatchObject({
        unresolvedCount: 4,
        collections: [
          { currency: 'EUR', amountMinor: '2000', count: 1, methods: [{ method: 'online', amountMinor: '2000' }] },
          { currency: 'GBP', amountMinor: '1550', count: 2, methods: [{ method: 'cash', amountMinor: '1550' }] },
        ],
      });

      const online = await getReportsData('today', undefined, undefined, 1, 25, { paymentMethod: 'online' });

      expect(online.data?.analytics).toEqual({
        unresolvedCount: 1,
        totalCount: 2,
        netReceipts: null,
        collections: [{ currency: 'EUR', amountMinor: '2000', count: 1, methods: [{ method: 'online', amountMinor: '2000' }] }],
      });

      const eur = { currency: 'EUR', amountMinor: '2000', previousMinor: '0', count: 1 };

      expect(result.data?.collections).toEqual({
        today: { currencies: [eur, { currency: 'GBP', amountMinor: '1550', previousMinor: '500', count: 2 }], unresolvedCount: 4 },
        last7days: { currencies: [eur, { currency: 'GBP', amountMinor: '3050', previousMinor: '1000', count: 4 }], unresolvedCount: 4 },
        last30days: { currencies: [eur, { currency: 'GBP', amountMinor: '5050', previousMinor: '1000', count: 6 }], unresolvedCount: 4 },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reconciles Today collection methods and services for each currency, including unknown methods', async () => {
    const { booking } = await reviewedBooking();
    const { organizationId } = booking;
    const [secondService] = await db.insert(catalogItemsSchema).values({
      organizationId,
      type: 'service',
      name: 'CFC Second Service',
    }).returning();
    const [secondBooking] = await db.insert(bookingsSchema).values({
      organizationId,
      catalogItemId: secondService!.id,
      customerId: booking.customerId,
      bookingType: 'service',
      status: 'cancelled',
      startsAt: new Date(Date.now() + 3 * 86400000),
      endsAt: new Date(Date.now() + 3 * 86400000 + 3600000),
    }).returning();
    await db.insert(cancellationsSchema).values({
      organizationId,
      bookingType: 'service',
      bookingId: secondBooking!.id,
      cancellationType: 'cancelled',
      cancelledAt: new Date(),
      refundStatus: 'not_applicable',
    });
    await db.update(bookingsSchema).set({ status: 'cancelled' }).where(eq(bookingsSchema.id, booking.id));

    expect((await getDashboardData()).data?.stats).toMatchObject({ todayAppointmentsCount: 0, cancelledCount: 1 });

    const payment = {
      organizationId,
      bookingType: 'service',
      bookingId: booking.id,
      paymentDate: new Date(),
      amount: '10.00',
      amountMinor: 1000,
      currency: 'GBP',
      status: 'succeeded',
      paymentMethod: 'cash',
    };
    await db.insert(paymentsSchema).values([
      payment,
      { ...payment, bookingId: secondBooking!.id },
      { ...payment, paymentMethod: 'transfer' },
      { ...payment, paymentMethod: 'legacy-method' },
      { ...payment, paymentMethod: null, currency: 'USD' },
      { ...payment, currency: null },
      { ...payment, status: 'failed' },
      { ...payment, amount: '-10.00', amountMinor: -1000, paymentMethod: 'reversal' },
    ]);
    const { data } = await getPaymentStatistics();

    expect(data?.collections.today).toEqual({
      currencies: [
        { currency: 'GBP', amountMinor: '4000', previousMinor: '0', count: 4 },
        { currency: 'USD', amountMinor: '1000', previousMinor: '0', count: 1 },
      ],
      unresolvedCount: 1,
    });
    expect(data?.collectionMethodsToday).toEqual([
      { currency: 'GBP', methods: [
        { method: 'Cash', amountMinor: '2000' },
        { method: 'Transfer / POS', amountMinor: '1000' },
        { method: 'Unknown method', amountMinor: '1000' },
      ] },
      { currency: 'USD', methods: [{ method: 'Unknown method', amountMinor: '1000' }] },
    ]);

    const [firstService] = await db.select().from(catalogItemsSchema).where(eq(catalogItemsSchema.id, booking.catalogItemId));

    expect(data?.collectionServicesToday).toEqual([
      { currency: 'GBP', services: [
        { id: firstService!.id, name: firstService!.name, amountMinor: '3000' },
        { id: secondService!.id, name: secondService!.name, amountMinor: '1000' },
      ] },
      { currency: 'USD', services: [{ id: firstService!.id, name: firstService!.name, amountMinor: '1000' }] },
    ]);
  });

  it('nets qualified cross-period reversals and processed refunds while exposing unresolved adjustments', async () => {
    const { booking } = await reviewedBooking();
    const { organizationId } = booking;
    const current = new Date('2026-12-03T12:00:00Z');
    const prior = new Date('2026-12-02T12:00:00Z');
    const payment = {
      organizationId,
      bookingId: booking.id,
      bookingType: 'service',
      amount: '25.00',
      amountMinor: 2500,
      currency: 'GBP',
      paymentMethod: 'cash',
      status: 'succeeded',
      paymentDate: prior,
    };
    const [original, duplicateOriginal, unqualifiedOriginal] = await db.insert(paymentsSchema).values([
      payment,
      payment,
      { ...payment, paymentMethod: 'stripe' },
    ]).returning();
    const reversal = {
      ...payment,
      amount: '-25.00',
      amountMinor: -2500,
      paymentMethod: 'reversal',
      paymentDate: current,
    };
    const reference = (id: number) => ({ source: 'payment_reversal', reversed_payment_id: id });
    await db.insert(paymentsSchema).values([
      { ...payment, amount: '160.00', amountMinor: 16000, paymentDate: current },
      { ...reversal, raw: reference(original!.id) },
      { ...reversal, raw: reference(duplicateOriginal!.id) },
      { ...reversal, raw: reference(duplicateOriginal!.id), paymentDate: prior },
      { ...reversal, raw: reference(unqualifiedOriginal!.id) },
      { ...payment, status: 'failed', paymentDate: current },
    ]);
    const extra = await db.insert(bookingsSchema).values(Array.from({ length: 3 }, () => ({
      organizationId,
      customerId: booking.customerId,
      catalogItemId: booking.catalogItemId,
      bookingType: 'service' as const,
      status: 'cancelled',
      startsAt: booking.startsAt,
      endsAt: booking.endsAt,
    }))).returning();
    const refund = {
      organizationId,
      bookingId: booking.id,
      bookingType: 'service',
      cancellationType: 'cancelled',
      cancelledAt: current,
      processedAt: current,
      refundStatus: 'processed',
      refundAmount: '80.00',
      refundAmountMinor: 8000,
      refundCurrency: 'GBP',
    };
    await db.insert(cancellationsSchema).values([
      refund,
      { ...refund, bookingId: extra[0]!.id, refundCurrency: 'USD' },
      { ...refund, bookingId: extra[1]!.id, refundCurrency: null },
      { ...refund, bookingId: extra[2]!.id, refundStatus: 'pending' },
    ]);
    const range = ['custom', '2026-12-03', '2026-12-03'] as const;
    const report = await getReportsData(...range);

    expect(report.data?.analytics.netReceipts).toEqual({
      currencies: [{ currency: 'GBP', amountMinor: '5500' }, { currency: 'USD', amountMinor: '-8000' }],
      unresolvedCount: 3,
    });
    expect(report.data?.transactions).toHaveLength(8);
    expect((await exportReportsData(...range)).data).toEqual(report.data?.transactions);
    expect((await getReportsData(...range, 1, 25, { status: 'payments' })).data?.analytics.netReceipts).toBeNull();
    expect((await getReportsData(...range, 1, 25, { paymentMethod: 'cash' })).data?.analytics.netReceipts).toBeNull();
  });

  it('keeps compact service card and refund queue currencies scoped to proven evidence', async () => {
    const { booking } = await reviewedBooking();
    const actorScope = await auth();
    const { booking: foreign } = await reviewedBooking();
    auth.mockResolvedValue(actorScope);
    const now = new Date();
    await db.update(bookingsSchema).set({
      status: 'pending',
      startsAt: now,
      endsAt: new Date(now.getTime() + 3600000),
      paidAmount: '26.00',
      balanceDue: '34.00',
    }).where(eq(bookingsSchema.id, booking.id));
    const row = {
      organizationId: booking.organizationId,
      bookingId: booking.id,
      bookingType: 'service',
      amount: '26.00',
      amountMinor: 2600,
      paymentMethod: 'cash',
      paymentDate: now,
    };
    await db.insert(paymentsSchema).values([
      { ...row, status: 'succeeded', currency: 'EUR' },
      { ...row, status: 'succeeded', currency: 'CAD', bookingType: 'room' },
      { ...row, status: 'succeeded', currency: 'CAD', organizationId: foreign.organizationId },
      { ...row, status: 'pending', currency: 'USD' },
      { ...row, status: 'failed', currency: 'USD' },
      { ...row, status: 'succeeded', currency: 'USD', raw: { reconciliation_required: true } },
    ]);
    const summary = {
      organizationId: booking.organizationId,
      bookingId: booking.id,
      bookingType: 'service',
      cancellationType: 'cancelled',
      cancelledAt: now,
      processedAt: now,
      refundStatus: 'processed',
      refundAmount: '2.02',
      refundAmountMinor: 202,
    };
    await db.insert(cancellationsSchema).values([
      { ...summary, refundCurrency: null },
      { ...summary, refundCurrency: 'USD', bookingId: foreign.id, organizationId: foreign.organizationId },
    ]);
    const load = async () => (await getDashboardData()).data?.upcomingAppointments.find(row => row.id === booking.id);

    expect(await load()).toMatchObject({ storedCurrency: 'EUR', paidAmount: '26.00', balanceDue: '34.00' });
    expect((await searchBookingsAction({ q: booking.bookingCode! })).data).toEqual([
      expect.objectContaining({ paid: 26, currency: 'EUR' }),
    ]);
    expect((await searchBookingsAction({ q: foreign.bookingCode! })).data).toEqual([]);
    expect((await getRefundQueue()).data?.processed).toEqual([expect.objectContaining({
      paidTotal: 26,
      paidCurrency: 'EUR',
      refundCurrency: null,
      refundAmountMinor: '202',
    })]);

    await db.update(bookingsSchema).set({
      meta: { checkout_issuance: { version: 1, currency: 'USD' } },
    }).where(eq(bookingsSchema.id, booking.id));

    expect(await load()).toMatchObject({ storedCurrency: null });
    expect((await getRefundQueue()).data?.processed).toEqual([expect.objectContaining({ paidTotal: 26, paidCurrency: null })]);

    await db.update(bookingsSchema).set({ meta: {} }).where(eq(bookingsSchema.id, booking.id));
    await db.insert(paymentsSchema).values({ ...row, status: 'succeeded', currency: 'NGN' });

    expect(await load()).toMatchObject({ storedCurrency: null });
    expect((await getRefundQueue()).data?.processed).toEqual([expect.objectContaining({ paidTotal: 26, paidCurrency: null })]);
    expect((await searchBookingsAction({ q: booking.bookingCode! })).data).toEqual([
      expect.objectContaining({ paid: 26, currency: null }),
    ]);
  });

  it('returns versioned booking payment currency and separately qualified refund amounts for display', async () => {
    const { booking, expectedRevision } = await reviewedBooking();
    await db.update(bookingsSchema).set({ paidAmount: '30.00', balanceDue: '30.00' }).where(eq(bookingsSchema.id, booking.id));
    const row = {
      organizationId: booking.organizationId,
      bookingId: booking.id,
      bookingType: 'service',
      amount: '30.00',
      amountMinor: 3000,
      paymentMethod: 'cash',
      paymentDate: new Date(),
      currency: 'EUR',
    };
    await db.insert(paymentsSchema).values([
      { ...row, status: 'succeeded' },
      { ...row, status: 'failed', currency: 'USD' },
    ]);

    expect((await getBookingPayments(booking.id)).serviceMoney).toEqual({ revision: expectedRevision, currency: 'EUR' });
    expect((await getBookingRefundTotals(booking.id)).data).toMatchObject({ refundCount: 0, verified: [], unresolvedCount: 0 });

    await db.insert(cancellationsSchema).values({
      organizationId: booking.organizationId,
      bookingId: booking.id,
      bookingType: 'service',
      cancellationType: 'cancelled',
      refundStatus: 'processed',
      cancelledAt: new Date(),
      processedAt: new Date(),
      refundAmount: '10.00',
      refundAmountMinor: 1000,
      refundCurrency: 'EUR',
    });

    expect((await getBookingRefundTotals(booking.id)).data).toMatchObject({
      totalRefunded: 10,
      refundCount: 1,
      verified: [{ currency: 'EUR', amountMinor: '1000' }],
      unresolvedCount: 0,
    });

    await db.update(cancellationsSchema).set({ processedAt: null }).where(eq(cancellationsSchema.bookingId, booking.id));

    expect((await getBookingRefundTotals(booking.id)).data).toMatchObject({
      totalRefunded: 10,
      refundCount: 1,
      verified: [],
      unresolvedCount: 1,
    });

    await db.insert(paymentsSchema).values({ ...row, status: 'succeeded', currency: null });

    expect((await getBookingPayments(booking.id)).serviceMoney).toEqual({ revision: expectedRevision, currency: null });
  });

  it('groups Financials refunds by proven currency and local processing date without changing the Reports ledger', async () => {
    const { booking } = await reviewedBooking();
    const owner = await auth();
    const { booking: foreign } = await reviewedBooking();
    auth.mockResolvedValue(owner);
    const { organizationId, customerId, catalogItemId } = booking;
    await db.update(organizationsSchema).set({ timezone: 'America/New_York' })
      .where(eq(organizationsSchema.id, organizationId));
    const localStart = new Date('2026-11-01T04:00:00Z');
    const localEnd = new Date('2026-11-02T05:00:00Z');
    const submitted = new Date('2026-11-01T22:00:00Z');
    const prior = new Date(localStart.getTime() - 1);
    const appointments = await db.insert(bookingsSchema).values(Array.from({ length: 8 }, () => ({
      organizationId,
      customerId,
      catalogItemId,
      bookingType: 'service' as const,
      status: 'cancelled',
      startsAt: booking.startsAt,
      endsAt: booking.endsAt,
    }))).returning();
    const baseRefund = {
      organizationId,
      bookingType: 'service',
      cancellationType: 'cancelled',
      cancelledAt: submitted,
      refundStatus: 'processed',
      refundAmount: '15.25',
      refundAmountMinor: 1525,
      refundCurrency: 'EUR',
      processedAt: localStart,
    };
    const [eur, ngn, undated] = await db.insert(cancellationsSchema).values([
      { ...baseRefund, bookingId: appointments[0]!.id },
      { ...baseRefund, bookingId: appointments[1]!.id, refundAmount: '25.00', refundAmountMinor: 2500, refundCurrency: 'NGN', processedAt: new Date(localEnd.getTime() - 1) },
      { ...baseRefund, bookingId: appointments[2]!.id, refundCurrency: 'GBP', processedAt: null },
      { ...baseRefund, bookingId: appointments[3]!.id, refundCurrency: null },
      { ...baseRefund, bookingId: appointments[4]!.id, processedAt: localEnd },
      { ...baseRefund, bookingId: appointments[5]!.id, processedAt: prior },
      { ...baseRefund, bookingId: appointments[6]!.id, refundStatus: 'pending', cancelledAt: prior, processedAt: null },
      { ...baseRefund, bookingId: appointments[7]!.id, refundStatus: 'failed', processedAt: null },
      { ...baseRefund, bookingId: booking.id, refundStatus: 'pending', processedAt: null, refundAmountMinor: 7 },
      { ...baseRefund, organizationId: foreign.organizationId, bookingId: foreign.id },
    ]).returning();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-11-01T18:00:00Z'));
      const summary = (await getPaymentStatistics()).data?.serviceRefundSummary;

      expect(summary).toEqual({
        processedToday: { count: 3, unresolvedCount: 1, currencies: [
          { currency: 'EUR', amountMinor: '1525' },
          { currency: 'NGN', amountMinor: '2500' },
        ] },
        pending: { count: 2, unresolvedCount: 1, currencies: [{ currency: 'EUR', amountMinor: '1525' }] },
        failedRecordedTodayCount: 1,
        processedDateUnavailableCount: 1,
      });

      const report = await getReportsData('today');

      expect(report.data?.analytics.netReceipts).toEqual({
        currencies: [{ currency: 'EUR', amountMinor: '-1525' }, { currency: 'NGN', amountMinor: '-2500' }],
        unresolvedCount: 2,
      });
      expect(report.data?.transactions.map(row => row.id)).toEqual(expect.arrayContaining([eur!.id, ngn!.id, undated!.id]));
      expect(report.data?.transactions).toHaveLength(4);
      expect((await exportReportsData('today')).data).toEqual(report.data?.transactions);
    } finally {
      vi.useRealTimers();
    }
  });

  it('pages the combined report once and exports the same ordered filtered ledger', async () => {
    const { booking } = await reviewedBooking();
    await db.update(catalogItemsSchema).set({ name: 'Ledger A' }).where(eq(catalogItemsSchema.id, booking.catalogItemId));
    const [item] = await db.insert(catalogItemsSchema).values({
      organizationId: booking.organizationId,
      name: 'Ledger B',
      type: 'service',
      config: {},
    }).returning();
    const [other] = await db.insert(bookingsSchema).values({
      organizationId: booking.organizationId,
      customerId: booking.customerId,
      catalogItemId: item!.id,
      bookingType: 'service',
      status: 'pending',
      bookingCode: randomUUID(),
      startsAt: booking.startsAt,
      endsAt: booking.endsAt,
    }).returning();
    const tie = new Date('2026-12-07T09:00:00.000Z');
    const values = {
      organizationId: booking.organizationId,
      bookingId: booking.id,
      bookingType: 'service',
      paymentMethod: 'cash',
      status: 'succeeded',
      currency: 'GBP',
      amount: '1.20',
      paymentDate: tie,
    };
    const [first, second, latest] = await db.insert(paymentsSchema).values([
      values,
      { ...values, amount: '2.30', paymentMethod: 'stripe', status: 'pending' },
      { ...values, bookingId: other!.id, amount: '3.40', paymentDate: new Date('2026-12-07T10:00:00.000Z') },
    ]).returning();
    const [refund] = await db.insert(cancellationsSchema).values({
      id: first!.id,
      organizationId: booking.organizationId,
      bookingType: 'service',
      bookingId: booking.id,
      cancellationType: 'cancelled',
      refundStatus: 'processed',
      refundCurrency: 'GBP',
      refundAmount: '4.50',
      refundAmountMinor: 450,
      cancelledAt: tie,
      processedAt: tie,
      processorRef: 'stripe_manual',
    }).returning();
    const range = ['custom', '2026-12-07', '2026-12-07'] as const;
    const verified = [
      ['Payment', latest!.id, 3.4],
      ['Payment', second!.id, 2.3],
      ['Payment', first!.id, 1.2],
      ['Refund', refund!.id, 4.5],
    ];
    const rowKey = (rows: Array<{ type: string; id: number; amount: number }> | undefined) =>
      rows?.map(row => [row.type, row.id, row.amount]);
    for (const page of [1, 2]) {
      const result = await getReportsData(...range, page, 2);

      expect(result.data?.pagination).toEqual({ page, pageSize: 2, totalCount: 4, totalPages: 2 });
      expect(rowKey(result.data?.transactions)).toEqual(verified.slice((page - 1) * 2, page * 2));
      expect(result.data?.analytics.totalCount).toBe(3);
    }

    expect(rowKey((await exportReportsData(...range)).data)).toEqual(verified);

    const selections = [
      { filter: { status: 'payments' as const, serviceType: 'Ledger A' }, expected: [verified[1], verified[2]] },
      { filter: { paymentMethod: 'online', serviceType: 'Ledger A' }, expected: [verified[1], verified[3]] },
      { filter: { status: 'refunded' as const, paymentMethod: 'cash' }, expected: [] },
      { filter: { status: 'completed' as const, serviceType: 'Ledger A' }, expected: [verified[2]] },
      { filter: { serviceType: 'Ledger B' }, expected: [verified[0]] },
    ];
    for (const { filter, expected } of selections) {
      expect(rowKey((await getReportsData(...range, 1, 25, filter)).data?.transactions)).toEqual(expected);
      expect(rowKey((await exportReportsData(...range, filter)).data)).toEqual(expected);
    }
  });

  it('preserves recent and booking payment currency for matching tenant and booking type only', async () => {
    const { booking } = await reviewedBooking();
    const member = await auth();
    const { booking: otherBooking } = await reviewedBooking();
    auth.mockResolvedValue(member);

    const payment = {
      organizationId: booking.organizationId,
      bookingId: booking.id,
      bookingType: 'service',
      paymentDate: new Date(),
      paymentMethod: 'cash',
    };
    await db.insert(paymentsSchema).values([
      { ...payment, amount: '9.25', currency: 'GBP' },
      { ...payment, amount: '8.00', currency: 'EUR' },
      { ...payment, amount: '-5.00', currency: null },
      { ...payment, amount: '101.00', currency: 'USD', organizationId: otherBooking.organizationId },
      { ...payment, amount: '102.00', currency: 'USD', bookingType: 'room' },
    ]);

    const expected = [
      expect.objectContaining({ amount: 9.25, currency: 'GBP' }),
      expect.objectContaining({ amount: 8, currency: 'EUR' }),
      expect.objectContaining({ amount: -5, currency: null }),
    ];
    const latest = await getLatestPayments();

    expect(latest.data).toHaveLength(3);
    expect(latest.data).toEqual(expect.arrayContaining(expected));

    const filtered = await getPaymentsWithFilters(20, 0, 'all');

    expect(filtered.total).toBe(3);
    expect(filtered.data).toHaveLength(3);
    expect(filtered.data).toEqual(expect.arrayContaining(expected));

    const history = await getBookingPayments(booking.id);

    expect(history.data).toHaveLength(3);
    expect(history.data).toEqual(expect.arrayContaining([
      expect.objectContaining({ amount: 9.25, persistedCurrency: 'GBP' }),
      expect.objectContaining({ amount: 8, persistedCurrency: 'EUR' }),
      expect.objectContaining({ amount: -5, persistedCurrency: null }),
    ]));
  });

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
      await db.update(bookingsSchema).set({ status: 'confirmed' }).where(eq(bookingsSchema.id, booking.id));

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

  async function reviewedNoShow(cancellationType: 'no_show' | 'cancelled' = 'no_show') {
    const { booking, expectedRevision } = await reviewedBooking();
    await db.update(bookingsSchema).set({ status: 'no_show' }).where(eq(bookingsSchema.id, booking.id));
    const [history] = await db.insert(cancellationsSchema).values({
      organizationId: booking.organizationId,
      bookingType: 'service',
      bookingId: booking.id,
      cancellationType,
      cancelledAt: new Date(expectedRevision),
    }).returning();
    return { booking, expectedRevision, history: history! };
  }

  function noShowHistory(bookingId: number) {
    return db.select().from(cancellationsSchema)
      .where(eq(cancellationsSchema.bookingId, bookingId)).orderBy(cancellationsSchema.id);
  }

  it('rejects a stale no-show revert and requires current no-show status even with the latest revision', async () => {
    const { booking, expectedRevision, history } = await reviewedNoShow();
    const supersededRevision = new Date(booking.updatedAt.getTime() + 1);
    await db.update(bookingsSchema).set({ updatedAt: supersededRevision }).where(eq(bookingsSchema.id, booking.id));
    const stillNoShow = await records(booking);

    await expect(revertNoShow(booking.id, expectedRevision))
      .resolves.toMatchObject({ success: false, stale: true });
    expect(await records(booking)).toEqual(stillNoShow);
    expect(await noShowHistory(booking.id)).toEqual([history]);

    const newerRevision = new Date(supersededRevision.getTime() + 1);
    await db.update(bookingsSchema).set({ status: 'checked_in', updatedAt: newerRevision })
      .where(eq(bookingsSchema.id, booking.id));
    const winning = await records(booking);

    await expect(revertNoShow(booking.id, expectedRevision))
      .resolves.toMatchObject({ success: false, stale: true });
    await expect(revertNoShow(booking.id, toProviderRevision(newerRevision)))
      .resolves.toMatchObject({ success: false, stale: true });
    expect(await records(booking)).toEqual(winning);
    expect(await noShowHistory(booking.id)).toEqual([history]);
  });

  it('rejects a no-show revert from another active tenant', async () => {
    const { booking, expectedRevision, history } = await reviewedNoShow();
    const { booking: otherBooking, history: otherHistory } = await reviewedNoShow();
    const targetBefore = await records(booking);
    const activeBefore = await records(otherBooking);

    await expect(revertNoShow(booking.id, expectedRevision)).resolves.toMatchObject({ success: false });
    expect(await records(booking)).toEqual(targetBefore);
    expect(await records(otherBooking)).toEqual(activeBefore);
    expect(await noShowHistory(booking.id)).toEqual([history]);
    expect(await noShowHistory(otherBooking.id)).toEqual([otherHistory]);
  });

  it('rejects a no-show revert when the only history is a customer cancellation', async () => {
    const { booking, expectedRevision, history } = await reviewedNoShow('cancelled');
    const before = await records(booking);

    await expect(revertNoShow(booking.id, expectedRevision))
      .resolves.toMatchObject({ success: false, error: 'No-show history not found' });
    expect(await records(booking)).toEqual(before);
    expect(await noShowHistory(booking.id)).toEqual([history]);
  });

  it('rolls back the booking update when PostgreSQL rejects the no-show history delete', async () => {
    const { booking, expectedRevision, history } = await reviewedNoShow();
    const before = await records(booking);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await db.execute(sql`
      CREATE TABLE fixture_no_show_history_reference (
        history_id integer CONSTRAINT fixture_no_show_history_fk REFERENCES cancellations(id)
      )
    `);
    try {
      await db.execute(sql`INSERT INTO fixture_no_show_history_reference VALUES (${history.id})`);

      await expect(revertNoShow(booking.id, expectedRevision))
        .resolves.toMatchObject({ success: false, error: 'Failed to revert no-show' });

      const error = log.mock.calls[0]?.[1];

      expect(error?.cause ?? error).toMatchObject({ code: '23503', constraint: 'fixture_no_show_history_fk' });
      expect(await records(booking)).toEqual(before);
      expect(await noShowHistory(booking.id)).toEqual([history]);
    } finally {
      await db.execute(sql`DROP TABLE fixture_no_show_history_reference`);
    }
  });

  it('requires the reviewed revision and commits a valid no-show revert with its history delete', async () => {
    const { booking, expectedRevision, history } = await reviewedNoShow();
    const before = await records(booking);

    await expect(revertNoShow(booking.id)).resolves.toMatchObject({ success: false, stale: true });
    expect(await records(booking)).toEqual(before);
    expect(await noShowHistory(booking.id)).toEqual([history]);

    await expect(revertNoShow(booking.id, expectedRevision)).resolves.toMatchObject({ success: true });

    const after = await records(booking);

    expect(after.booking!.updatedAt.getTime()).toBeGreaterThan(booking.updatedAt.getTime());
    expect(after).toEqual({
      ...before,
      booking: { ...before.booking, status: 'pending', updatedBy: actor, updatedAt: after.booking!.updatedAt },
    });
    expect(await noShowHistory(booking.id)).toEqual([]);
  });

  it('serializes dashboard payment with signed credit and keeps both payments', async () => {
    const { booking } = await reviewedBooking();
    const eventId = `evt_${randomUUID()}`;
    const intentId = `pi_${randomUUID()}`;
    constructEvent.mockReturnValue({
      id: eventId,
      livemode: false,
      type: 'payment_intent.succeeded',
      created: Math.floor(Date.now() / 1000),
      data: { object: {
        id: intentId,
        livemode: false,
        amount: 1500,
        status: 'succeeded',
        currency: 'usd',
        amount_received: 1500,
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
            method: 'POST',
            headers: { 'stripe-signature': 'sig_fixture' },
            body: '{}',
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
        paidAmount: '25.00',
        balanceDue: '35.00',
        status: 'confirmed',
        startsAt: booking.startsAt,
        endsAt: booking.endsAt,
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
          paidAmount: '15.00',
          balanceDue: '45.00',
          updatedAt: creditedAt,
        }).where(eq(bookingsSchema.id, booking.id));
        await tx.insert(paymentsSchema).values({
          organizationId: booking.organizationId,
          bookingType: 'service',
          bookingId: booking.id,
          amount: '15.00',
          amountMinor: 1500,
          currency: 'GBP',
          status: 'succeeded',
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
      paidAmount: '25.00',
      balanceDue: '35.00',
      status: 'pending',
      startsAt: booking.startsAt,
      endsAt: booking.endsAt,
    });
    expect(after.booking!.updatedAt.getTime()).toBeGreaterThan(creditedAt.getTime());
    expect(after.payments).toEqual([
      expect.objectContaining({ amount: '15.00', reference: competingReference }),
      expect.objectContaining({ amount: '10.00', createdBy: actor, raw: { source: 'manual_booking' } }),
    ]);
  });

  it('blocks manual credit and completion while an online operation is unresolved', async () => {
    const { booking } = await reviewedBooking();
    await db.update(bookingsSchema).set({ meta: checkoutEvidence }).where(eq(bookingsSchema.id, booking.id));
    await db.update(bookingsSchema).set({ status: 'checked_in' }).where(eq(bookingsSchema.id, booking.id));
    const before = await records(booking);

    await expect(recordCheckInPayment(booking.id, 10, 'cash')).resolves.toMatchObject({ success: false });
    await expect(checkOutBooking(booking.id, { damageFees: 0, balanceCollected: 10 })).resolves.toMatchObject({ success: false });
    expect(await records(booking)).toEqual(before);

    await db.update(bookingsSchema).set({
      status: 'checked_in',
      paidAmount: '5.00',
      balanceDue: '55.00',
      meta: { ...checkoutEvidence, last_payment_event: { status: 'succeeded', intent_id: 'pi_verified', currency: 'GBP', checkout_session_id: 'cs_fixture', stripe_account: 'acct_fixture' } },
    }).where(eq(bookingsSchema.id, booking.id));

    await expect(recordCheckOutPayment(booking.id, 10, 'cash')).resolves.toMatchObject({ success: true });
    expect((await records(booking)).payments).toEqual([expect.objectContaining({ amount: '10.00', currency: 'GBP' })]);

    const settled = await records(booking);

    await expect(checkOutBooking(booking.id, { damageFees: 0, balanceCollected: 80 })).resolves.toMatchObject({ success: false });
    expect(await records(booking)).toEqual(settled);
    await expect(checkOutBooking(booking.id, { damageFees: 0, balanceCollected: 10 })).resolves.toMatchObject({ success: true });
    expect((await records(booking)).booking!.updatedAt.getTime()).toBeGreaterThan(settled.booking!.updatedAt.getTime());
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
      amount: '10.00',
      amountMinor: 1000,
      paymentMethod: 'cash',
      createdBy: actor,
      updatedBy: actor,
      raw: { source: 'booking_edit_payment' },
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

  it.each(['GBP', 'USD', 'NGN', 'EUR'])('uses approved %s for consecutive offline credits across dashboard paths', async (currency) => {
    const { booking } = await reviewedBooking();
    await db.update(catalogItemsSchema).set({ config: { currency: 'CAD' } }).where(eq(catalogItemsSchema.id, booking.catalogItemId));
    await db.update(bookingsSchema).set({ meta: { approved_service_currency: currency } }).where(eq(bookingsSchema.id, booking.id));

    await expect(recordCheckInPayment(booking.id, 10, 'cash')).resolves.toMatchObject({ success: true });

    await db.insert(paymentsSchema).values({
      organizationId: booking.organizationId,
      bookingType: 'service',
      bookingId: booking.id,
      amount: '5.00',
      amountMinor: 500,
      currency: 'CAD',
      status: 'succeeded',
      paymentDate: new Date(),
      raw: { reconciliation_required: true },
    });
    await db.update(bookingsSchema).set({ status: 'checked_in' }).where(eq(bookingsSchema.id, booking.id));

    await expect(checkOutBooking(booking.id, { damageFees: 0, balanceCollected: 20 })).resolves.toMatchObject({ success: true });

    const after = await records(booking);

    expect(after.booking).toMatchObject({ paidAmount: '30.00', balanceDue: '30.00' });
    expect(after.payments).toEqual([
      expect.objectContaining({ amount: '10.00', currency }),
      expect.objectContaining({ amount: '5.00', currency: 'CAD' }),
      expect.objectContaining({ amount: '20.00', currency }),
    ]);
  });

  it('keeps the approved currency after reversing all credited money', async () => {
    const { booking } = await reviewedBooking();
    await db.update(catalogItemsSchema).set({ config: { currency: 'CAD' } }).where(eq(catalogItemsSchema.id, booking.catalogItemId));
    await db.update(bookingsSchema).set({ meta: { approved_service_currency: 'EUR' } }).where(eq(bookingsSchema.id, booking.id));

    await expect(recordCheckInPayment(booking.id, 10, 'cash')).resolves.toMatchObject({ success: true });

    const before = await records(booking);

    expect(before.payments[0]).toMatchObject({ amount: '10.00', currency: 'EUR' });
    await expect(reversePayment(booking.id, before.payments[0]!.id, toProviderRevision(before.booking!.updatedAt)))
      .resolves.toMatchObject({ success: true, data: { paidAmount: 0, balanceDue: 60 } });
    await expect(recordCheckInPayment(booking.id, 20, 'cash')).resolves.toMatchObject({ success: true });
    expect((await records(booking)).payments).toEqual([
      expect.objectContaining({ amount: '10.00', currency: 'EUR' }),
      expect.objectContaining({ amount: '-10.00', currency: 'EUR' }),
      expect.objectContaining({ amount: '20.00', currency: 'EUR' }),
    ]);
  });

  it('keeps a single historical credited currency after catalogue and approval change', async () => {
    const { booking } = await reviewedBooking();
    await db.update(catalogItemsSchema).set({ config: { currency: 'CAD' } }).where(eq(catalogItemsSchema.id, booking.catalogItemId));
    await db.update(bookingsSchema).set({
      paidAmount: '5.00',
      balanceDue: '55.00',
      meta: { approved_service_currency: 'EUR' },
    }).where(eq(bookingsSchema.id, booking.id));
    await db.insert(paymentsSchema).values({
      organizationId: booking.organizationId,
      bookingType: 'service',
      bookingId: booking.id,
      amount: '5.00',
      amountMinor: 500,
      currency: 'gbp',
      status: 'succeeded',
      paymentDate: new Date(),
    });

    await expect(recordCheckInPayment(booking.id, 10, 'cash')).resolves.toMatchObject({ success: true });

    await db.update(bookingsSchema).set({ status: 'checked_in' }).where(eq(bookingsSchema.id, booking.id));

    await expect(checkOutBooking(booking.id, { balanceCollected: 10 })).resolves.toMatchObject({ success: true });
    expect((await records(booking)).payments).toEqual([
      expect.objectContaining({ amount: '5.00', currency: 'gbp' }),
      expect.objectContaining({ amount: '10.00', currency: 'GBP' }),
      expect.objectContaining({ amount: '10.00', currency: 'GBP' }),
    ]);
  });

  it.each([
    ['missing currency', [null], {}],
    ['unsupported currency', ['JPY'], {}],
    ['mixed currency', ['GBP', 'gbp', 'USD'], {}],
    ['conflicting issuance', ['GBP'], { checkout_issuance: { version: 1, currency: 'USD' } }],
    ['conflicting settlement', ['GBP'], {
      ...checkoutEvidence,
      last_payment_event: { status: 'succeeded', intent_id: 'pi_verified', currency: 'USD', checkout_session_id: 'cs_fixture', stripe_account: 'acct_fixture' },
    }],
    ['missing credit', [], {}],
  ] as const)('rejects %s before either service payment write', async (_label, currencies, metadata) => {
    const { booking } = await reviewedBooking();
    await db.update(bookingsSchema).set({
      status: 'checked_in',
      paidAmount: '5.00',
      balanceDue: '55.00',
      meta: { approved_service_currency: 'EUR', ...metadata },
    }).where(eq(bookingsSchema.id, booking.id));
    if (currencies.length) {
      await db.insert(paymentsSchema).values(currencies.map(currency => ({
        organizationId: booking.organizationId,
        bookingType: 'service' as const,
        bookingId: booking.id,
        amount: '5.00',
        amountMinor: 500,
        currency,
        status: 'succeeded',
        paymentDate: new Date(),
      })));
    }
    const before = await records(booking);
    const denial = { success: false, error: expect.stringContaining('currency could not be verified') };

    await expect(recordCheckOutPayment(booking.id, 10, 'cash')).resolves.toMatchObject(denial);
    await expect(checkOutBooking(booking.id, { balanceCollected: 10 })).resolves.toMatchObject(denial);
    expect(await records(booking)).toEqual(before);
    await expect(checkOutBooking(booking.id, { balanceCollected: 0 })).resolves.toMatchObject({ success: true });
    expect((await records(booking)).payments).toEqual(before.payments);
  });

  it('checks scheduling eligibility for a manual catalogue match', async () => {
    const { payload } = await tenant();
    await db.update(catalogItemsSchema).set({ config: { durationMinutes: 30, completionOperation: 'information' } })
      .where(eq(catalogItemsSchema.id, payload.itemId));

    expect(await createManualBooking({
      bookingType: 'service',
      customerId: payload.customerId,
      customerName: 'Existing synthetic customer',
      serviceName: 'Exact create fixture service',
      status: 'upcoming',
      appointmentDate: payload.startTime.toISOString().slice(0, 10),
      time: '10:00',
      totalPrice: 60,
      amountPaid: 0,
    })).toMatchObject({ success: false, error: 'This service does not support appointments.' });
    expect(await db.select().from(bookingsSchema).where(eq(bookingsSchema.organizationId, payload.organizationId)))
      .toEqual([]);
  });

  it('binds an explicit manual service date and persists the configured duration without payment', async () => {
    const { booking } = await reviewedBooking();
    await db.delete(availabilitySettingsSchema).where(eq(availabilitySettingsSchema.organizationId, booking.organizationId));
    const scope = { organizationId: booking.organizationId };
    await db.update(organizationsSchema).set({ timezone: 'America/Los_Angeles' }).where(eq(organizationsSchema.id, scope.organizationId));
    await db.update(catalogItemsSchema).set({ name: 'Manual service fixture', config: { durationMinutes: 45 } })
      .where(eq(catalogItemsSchema.id, booking.catalogItemId));
    const [assigned] = await db.select().from(staffSchema).where(eq(staffSchema.id, booking.staffId!));
    const payload = {
      bookingType: 'service' as const,
      customerId: booking.customerId,
      customerName: 'Existing synthetic customer',
      serviceName: 'Manual service fixture',
      staffName: assigned!.name,
      status: 'upcoming' as const,
      appointmentDate: '2026-12-12',
      time: '10:00',
      totalPrice: 60,
      amountPaid: 0,
    };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-09T22:00:00.000Z'));
      const result = await createManualBooking(payload);

      expect(result).toMatchObject({ success: true });

      if (!('data' in result) || !result.data) {
        throw new Error('Expected the new manual booking');
      }
      const [saved] = await db.select().from(bookingsSchema).where(eq(bookingsSchema.id, result.data.bookingId));

      expect(saved).toMatchObject({
        ...scope,
        catalogItemId: booking.catalogItemId,
        staffId: booking.staffId,
        status: 'pending',
        startsAt: new Date('2026-12-12T18:00:00.000Z'),
        endsAt: new Date('2026-12-12T18:45:00.000Z'),
        paidAmount: '0.00',
        balanceDue: '60.00',
      });
      expect((await records(saved!)).payments).toEqual([]);

      const before = await db.select().from(bookingsSchema).where(eq(bookingsSchema.organizationId, scope.organizationId));
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      for (const invalid of [
        { appointmentDate: '2027-02-30' },
        { appointmentDate: null as unknown as string },
        { appointmentDate: '2027-03-14', time: '02:30' },
        { appointmentDate: '2027-11-07', time: '01:30' },
        { appointmentDate: '2026-12-08' },
        { time: '' },
        { time: '10:30' },
      ]) {
        await expect(createManualBooking({ ...payload, ...invalid })).resolves.toMatchObject({ success: false });
      }

      expect(log).toHaveBeenCalledTimes(1);
      expect(await db.select().from(bookingsSchema).where(eq(bookingsSchema.organizationId, scope.organizationId))).toEqual(before);

      const { booking: other } = await reviewedBooking();
      const originalTarget = await records(saved!);
      const otherBefore = await records(other);

      await expect(createManualBooking(payload)).resolves.toMatchObject({ success: false, error: 'Customer not found' });
      expect(await records(saved!)).toEqual(originalTarget);
      expect(await records(other)).toEqual(otherBefore);
    } finally {
      vi.useRealTimers();
    }
  });

  async function bookingWithPayment() {
    const { booking } = await reviewedBooking();

    await expect(recordCheckInPayment(booking.id, 10, 'cash')).resolves.toMatchObject({ success: true });

    const before = await records(booking);
    return {
      booking,
      before,
      payment: before.payments[0]!,
      revision: toProviderRevision(before.booking!.updatedAt),
    };
  }

  it('rolls back related writes for an overlapping manual service booking, including under contention', async () => {
    const { booking } = await reviewedBooking();
    await db.delete(availabilitySettingsSchema).where(eq(availabilitySettingsSchema.organizationId, booking.organizationId));
    const { organizationId } = booking;
    await db.update(organizationsSchema).set({ timezone: 'America/Los_Angeles' })
      .where(eq(organizationsSchema.id, organizationId));
    await db.update(catalogItemsSchema).set({ name: 'Atomic service', config: { durationMinutes: 45 } })
      .where(eq(catalogItemsSchema.id, booking.catalogItemId));
    const [assigned] = await db.select().from(staffSchema).where(eq(staffSchema.id, booking.staffId!));
    const payload = {
      bookingType: 'service' as const,
      customerName: 'Atomic manual test',
      serviceName: 'Atomic service',
      staffName: assigned!.name,
      status: 'upcoming' as const,
      appointmentDate: '2026-12-12',
      time: '10:00',
      totalPrice: 60,
      amountPaid: 0,
    };
    const state = async () => ({
      customers: await db.select().from(customersSchema).where(eq(customersSchema.organizationId, organizationId)),
      catalog: await db.select().from(catalogItemsSchema).where(eq(catalogItemsSchema.organizationId, organizationId)),
      bookings: await db.select().from(bookingsSchema).where(eq(bookingsSchema.organizationId, organizationId)),
      payments: await db.select().from(paymentsSchema).where(eq(paymentsSchema.organizationId, organizationId)),
      counter: await db.select({ next: organizationsSchema.nextBookingNumber }).from(organizationsSchema)
        .where(eq(organizationsSchema.id, organizationId)),
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      vi.setSystemTime(new Date('2026-12-09T22:00:00Z'));
      await db.update(catalogItemsSchema).set({ config: { durationMinutes: 0.000001 } })
        .where(eq(catalogItemsSchema.id, booking.catalogItemId));
      const invalidDurationState = await state();

      expect(await createManualBooking({ ...payload, customerEmail: 'atomic-duration@example.test' }))
        .toMatchObject({ success: false, error: 'Selected service has an invalid configured duration.' });
      expect(await state()).toEqual(invalidDurationState);

      await db.update(catalogItemsSchema).set({ config: { durationMinutes: 45 } })
        .where(eq(catalogItemsSchema.id, booking.catalogItemId));

      expect(await createManualBooking({ ...payload, customerEmail: 'atomic-first@example.test' }))
        .toMatchObject({ success: true });

      const before = await state();

      expect(await createManualBooking({
        ...payload,
        customerEmail: 'atomic-rejected@example.test',
        serviceName: 'Rejected atomic service',
        time: '10:30',
      })).toMatchObject({ success: false });
      expect(await state()).toEqual(before);

      const outcomes = await Promise.all(['one', 'two'].map(suffix => createManualBooking({
        ...payload,
        customerEmail: `atomic-${suffix}@example.test`,
        serviceName: `Concurrent atomic service ${suffix}`,
        time: '12:00',
      })));

      expect(outcomes.filter(result => result.success)).toHaveLength(1);

      const after = await state();

      expect(after.customers).toHaveLength(before.customers.length + 1);
      expect(after.catalog).toHaveLength(before.catalog.length + 1);
      expect(after.bookings).toHaveLength(before.bookings.length + 1);
      expect(after.counter[0]?.next).toBe(before.counter[0]!.next! + 1);
      expect(after.payments).toEqual(before.payments);
      expect(log).toHaveBeenCalledTimes(2);

      for (const [, error] of log.mock.calls) {
        expect([error?.code, error?.cause?.code]).toContain('23P01');
      }
    } finally {
      log.mockRestore();
      vi.useRealTimers();
    }
  });

  it('retains catalogue-before-staff locking when a publication contends with manual staff creation', async () => {
    const { booking } = await reviewedBooking();
    await db.delete(availabilitySettingsSchema).where(eq(availabilitySettingsSchema.organizationId, booking.organizationId));
    const { organizationId } = booking;
    const payload = {
      bookingType: 'service' as const,
      customerName: 'Publication contention customer',
      customerEmail: 'atomic-publication@example.test',
      serviceName: 'Publication contention service',
      staffName: 'New staff under publication contention',
      status: 'upcoming' as const,
      appointmentDate: '2026-12-12',
      time: '10:00',
      totalPrice: 60,
      amountPaid: 0,
    };
    vi.useFakeTimers({ toFake: ['Date'] });
    let manual: ReturnType<typeof createManualBooking> | undefined;
    try {
      vi.setSystemTime(new Date('2026-12-09T22:00:00Z'));
      await db.transaction(async (publication) => {
        await publication.execute(sql`LOCK TABLE public.catalog_items IN SHARE MODE`);
        manual = createManualBooking(payload);

        await expect.poll(async () => {
          const waiting = await publication.execute(sql`
            SELECT 1 FROM pg_locks
            WHERE relation = 'public.catalog_items'::regclass AND mode = 'RowExclusiveLock' AND NOT granted
          `);
          return waiting.rows.length;
        }, { timeout: 4000 }).toBeGreaterThan(0);

        await publication.execute(sql`LOCK TABLE public.staff, public.staff_services IN SHARE MODE NOWAIT`);
      });

      expect(await manual).toMatchObject({ success: true });

      const created = await db.select().from(staffSchema).where(eq(staffSchema.organizationId, organizationId));

      expect(created.filter(staff => staff.name === payload.staffName)).toHaveLength(1);
    } finally {
      await manual;
      vi.useRealTimers();
    }
  });

  it('enforces configured manual hours and unavailable staff without changing legacy lead-time behavior', async () => {
    const { booking } = await reviewedBooking();
    const { organizationId } = booking;
    await db.update(organizationsSchema).set({ timezone: 'America/Los_Angeles' }).where(eq(organizationsSchema.id, organizationId));
    const [availability] = await db.select().from(availabilitySettingsSchema).where(eq(availabilitySettingsSchema.organizationId, organizationId));
    await db.update(availabilitySettingsSchema).set({
      config: {
        ...availability!.config,
        business_hours: [
          { dayOfWeek: 6, isOpen: true, startTime: '09:00', endTime: '11:00' },
          { dayOfWeek: 0, isOpen: false, startTime: '09:00', endTime: '11:00' },
        ],
        booking_rules: { earliestBookingHours: 600, latestBookingHours: 1 },
      },
    }).where(eq(availabilitySettingsSchema.organizationId, organizationId));
    const [assigned] = await db.select().from(staffSchema).where(eq(staffSchema.id, booking.staffId!));
    await db.update(catalogItemsSchema).set({ name: 'Scheduled manual service', config: { durationMinutes: 45 } })
      .where(eq(catalogItemsSchema.id, booking.catalogItemId));
    const payload = {
      bookingType: 'service' as const,
      serviceName: 'Scheduled manual service',
      staffName: assigned!.name,
      customerName: 'Scheduled manual customer',
      status: 'upcoming' as const,
      appointmentDate: '2026-12-12',
      time: '10:00',
      totalPrice: 60,
      amountPaid: 0,
    };
    const footprint = async () => ({
      customers: await db.select({ id: customersSchema.id }).from(customersSchema).where(eq(customersSchema.organizationId, organizationId)),
      bookings: await db.select({ id: bookingsSchema.id }).from(bookingsSchema).where(eq(bookingsSchema.organizationId, organizationId)),
      catalog: await db.select({ id: catalogItemsSchema.id }).from(catalogItemsSchema).where(eq(catalogItemsSchema.organizationId, organizationId)),
      payments: await db.select({ id: paymentsSchema.id }).from(paymentsSchema).where(eq(paymentsSchema.organizationId, organizationId)),
      counter: await db.select({ next: organizationsSchema.nextBookingNumber }).from(organizationsSchema)
        .where(eq(organizationsSchema.id, organizationId)),
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-09T22:00:00Z'));
      const before = await footprint();
      for (const changes of [{ appointmentDate: '2026-12-13' }, { time: '10:30' }]) {
        expect(await createManualBooking({
          ...payload,
          ...changes,
          customerEmail: 'outside-manual-hours@example.test',
        })).toMatchObject({ success: false, error: 'Requested interval is outside the available staff schedule.' });
        expect(await footprint()).toEqual(before);
      }
      await db.update(staffSchema).set({ isAvailable: false }).where(eq(staffSchema.id, booking.staffId!));

      expect(await createManualBooking({
        ...payload,
        customerEmail: 'unavailable-manual@example.test',
      })).toMatchObject({ success: false, error: 'Assigned staff is not available.' });
      expect(await footprint()).toEqual(before);

      await db.update(staffSchema).set({ isAvailable: true }).where(eq(staffSchema.id, booking.staffId!));

      expect(await createManualBooking({ ...payload, customerEmail: 'open-manual@example.test' })).toMatchObject({ success: true });

      await db.delete(availabilitySettingsSchema).where(eq(availabilitySettingsSchema.organizationId, organizationId));
      await db.update(staffSchema).set({ isAvailable: false }).where(eq(staffSchema.id, booking.staffId!));
      const beforeNoSettings = await footprint();

      expect(await createManualBooking({
        ...payload,
        time: '11:00',
        customerEmail: 'unavailable-unconfigured@example.test',
      })).toMatchObject({ success: false, error: 'Assigned staff is not available.' });
      expect(await footprint()).toEqual(beforeNoSettings);

      await db.update(staffSchema).set({ isAvailable: true }).where(eq(staffSchema.id, booking.staffId!));

      expect(await createManualBooking({
        ...payload,
        time: '11:00',
        customerEmail: 'available-unconfigured@example.test',
      })).toMatchObject({ success: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps evidence-only payments visible and rejects reversal against unrelated service credit', async () => {
    const { booking, payment, revision } = await bookingWithPayment();
    const [evidence] = await db.insert(paymentsSchema).values({
      organizationId: booking.organizationId,
      bookingId: booking.id,
      bookingType: 'service',
      amount: '5.00',
      amountMinor: 500,
      currency: 'USD',
      paymentDate: payment.paymentDate,
      paymentMethod: 'stripe',
      status: 'succeeded',
      raw: { source: 'stripe_webhook', reconciliation_required: true },
    }).returning();
    const before = await records(booking);

    await expect(reversePayment(booking.id, evidence!.id, revision)).resolves.toMatchObject({
      success: false,
      error: 'Cannot reverse a payment that requires reconciliation',
    });
    expect(await records(booking)).toEqual(before);

    await expect(getBookingPayments(booking.id)).resolves.toMatchObject({
      success: true,
      data: expect.arrayContaining([
        expect.objectContaining({ id: evidence!.id, amount: 5, reconciliationRequired: true }),
        expect.objectContaining({ id: payment.id, amount: 10, reconciliationRequired: false }),
      ]),
    });

    await expect(reversePayment(booking.id, payment.id, revision)).resolves.toMatchObject({
      success: true,
      data: { paidAmount: 0, balanceDue: 60 },
    });
    expect((await records(booking)).payments).toEqual([
      ...before.payments,
      expect.objectContaining({ amount: '-10.00', raw: {
        source: 'payment_reversal',
        reversed_payment_id: payment.id,
      } }),
    ]);
  });

  it('commits one reversal for duplicate confirmations and rejects the original even after a fresh review', async () => {
    const { booking, payment, revision } = await bookingWithPayment();
    const confirmations = await Promise.all([
      reversePayment(booking.id, payment.id, revision),
      reversePayment(booking.id, payment.id, revision),
    ]);

    expect(confirmations).toEqual(expect.arrayContaining([
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({
          paidAmount: 0,
          balanceDue: 60,
          payments: expect.arrayContaining([
            expect.objectContaining({ id: payment.id, amount: 10 }),
            expect.objectContaining({ amount: -10, reversedPaymentId: payment.id }),
          ]),
        }),
      }),
      expect.objectContaining({ success: false, stale: true }),
    ]));

    const after = await records(booking);

    expect(after.booking).toMatchObject({
      paidAmount: '0.00',
      balanceDue: '60.00',
      startsAt: booking.startsAt,
      endsAt: booking.endsAt,
    });

    const nextRevision = toProviderRevision(after.booking!.updatedAt);

    expect(nextRevision > revision).toBe(true);
    expect(after.payments).toEqual([
      payment,
      expect.objectContaining({
        organizationId: booking.organizationId,
        bookingId: booking.id,
        bookingType: 'service',
        amount: '-10.00',
        amountMinor: -1000,
        currency: payment.currency,
        paymentMethod: 'reversal',
        createdBy: actor,
        raw: { source: 'payment_reversal', reversed_payment_id: payment.id },
      }),
    ]);
    await expect(reversePayment(booking.id, payment.id, nextRevision))
      .resolves.toMatchObject({ success: false, error: 'Payment has already been reversed' });
    expect(await records(booking)).toEqual(after);
  });

  it.each(['USD', 'NGN', 'EUR', null])('persists original %s currency evidence on the linked reversal', async (currency) => {
    const { booking, payment, revision } = await bookingWithPayment();
    await db.update(paymentsSchema).set({ currency }).where(eq(paymentsSchema.id, payment.id));

    await expect(reversePayment(booking.id, payment.id, revision))
      .resolves.toMatchObject({ success: true, data: { paidAmount: 0, balanceDue: 60 } });
    expect((await records(booking)).payments).toEqual([
      expect.objectContaining({ id: payment.id, amountMinor: 1000, currency }),
      expect.objectContaining({
        amountMinor: -1000,
        currency,
        raw: { source: 'payment_reversal', reversed_payment_id: payment.id },
      }),
    ]);
  });

  it('waits for a competing credit, rejects the superseded confirmation and preserves the credit after fresh review', async () => {
    const { booking, before, payment, revision } = await bookingWithPayment();
    const creditedAt = new Date(before.booking!.updatedAt.getTime() + 1);
    let reversal: ReturnType<typeof reversePayment> | undefined;

    try {
      await db.transaction(async (tx) => {
        await tx.update(bookingsSchema).set({
          paidAmount: '25.00',
          balanceDue: '35.00',
          updatedAt: creditedAt,
        }).where(eq(bookingsSchema.id, booking.id));
        await tx.insert(paymentsSchema).values({
          organizationId: booking.organizationId,
          bookingType: 'service',
          bookingId: booking.id,
          amount: '15.00',
          amountMinor: 1500,
          currency: 'GBP',
          status: 'succeeded',
          paymentDate: creditedAt,
          reference: 'competing-credit',
        });

        reversal = reversePayment(booking.id, payment.id, revision);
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
      await Promise.allSettled([reversal]);
    }

    await expect(reversal).resolves.toMatchObject({ success: false, stale: true });

    const credited = await records(booking);

    expect(credited.booking).toMatchObject({
      paidAmount: '25.00',
      balanceDue: '35.00',
      updatedAt: creditedAt,
      startsAt: booking.startsAt,
      endsAt: booking.endsAt,
    });
    expect(credited.payments).toEqual([
      payment,
      expect.objectContaining({ amount: '15.00', reference: 'competing-credit' }),
    ]);

    await expect(reversePayment(booking.id, payment.id, toProviderRevision(creditedAt)))
      .resolves.toMatchObject({ success: true, data: { paidAmount: 15, balanceDue: 45 } });

    const after = await records(booking);

    expect(after.booking).toMatchObject({
      paidAmount: '15.00',
      balanceDue: '45.00',
      startsAt: booking.startsAt,
      endsAt: booking.endsAt,
    });
    expect(after.payments).toEqual([
      ...credited.payments,
      expect.objectContaining({ amount: '-10.00', raw: {
        source: 'payment_reversal',
        reversed_payment_id: payment.id,
      } }),
    ]);
  });

  it('rejects an unreviewed reversal, payments outside the service booking scope and a wrong active tenant', async () => {
    const { booking, before, payment, revision } = await bookingWithPayment();

    await expect(reversePayment(booking.id, payment.id))
      .resolves.toMatchObject({ success: false, stale: true });

    const { booking: otherBooking, payment: otherPayment } = await bookingWithPayment();
    const otherBefore = await records(otherBooking);

    await expect(reversePayment(booking.id, payment.id, revision))
      .resolves.toMatchObject({ success: false, error: 'Booking not found' });
    expect(await records(booking)).toEqual(before);
    expect(await records(otherBooking)).toEqual(otherBefore);

    const { organizationId, paymentDate } = otherPayment;
    const mismatches = [
      { organizationId: booking.organizationId, bookingId: otherBooking.id, bookingType: 'service' },
      { organizationId, bookingId: otherBooking.id, bookingType: 'room' },
      { organizationId, bookingId: booking.id, bookingType: 'service' },
    ];
    const invalidPayments = await db.insert(paymentsSchema).values(mismatches.map(scope => ({
      ...scope,
      amount: '5.00',
      paymentDate,
    }))).returning({ id: paymentsSchema.id });
    const targetBefore = await records(otherBooking);
    const foreignBefore = await records(booking);
    for (const invalid of invalidPayments) {
      await expect(reversePayment(otherBooking.id, invalid.id, toProviderRevision(otherBefore.booking!.updatedAt)))
        .resolves.toMatchObject({ success: false, error: 'Payment not found' });
    }

    expect(await records(otherBooking)).toEqual(targetBefore);
    expect(await records(booking)).toEqual(foreignBefore);
  });

  it('rolls back the reversal insert when PostgreSQL rejects the booking balance update', async () => {
    const { booking, before, payment, revision } = await bookingWithPayment();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await db.execute(sql`
      ALTER TABLE bookings ADD CONSTRAINT fixture_reversal_balance
        CHECK (id <> ${sql.raw(String(booking.id))} OR paid_amount = 10.00) NOT VALID
    `);
    try {
      await expect(reversePayment(booking.id, payment.id, revision))
        .resolves.toMatchObject({ success: false, error: 'Failed to reverse payment' });

      const error = log.mock.calls[0]?.[1];

      expect(error?.cause ?? error).toMatchObject({ code: '23514', constraint: 'fixture_reversal_balance' });
      expect(await records(booking)).toEqual(before);
    } finally {
      await db.execute(sql`ALTER TABLE bookings DROP CONSTRAINT fixture_reversal_balance`);
    }
  });

  it('rolls back earlier customer and catalog writes when PostgreSQL rejects the edit', async () => {
    const { booking, expectedRevision } = await reviewedBooking();
    const before = await records(booking);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await db.execute(sql`
      ALTER TABLE bookings ADD CONSTRAINT fixture_edit_balance
        CHECK (id <> ${sql.raw(String(booking.id))} OR paid_amount = 0.00) NOT VALID
    `);
    try {
      await expect(updateBooking(booking.id, { ...relatedEdits, expectedRevision }))
        .resolves.toMatchObject({ success: false, error: 'Failed to update booking' });

      const error = log.mock.calls[0]?.[1];

      expect(error?.cause ?? error).toMatchObject({ code: '23514', constraint: 'fixture_edit_balance' });
      expect(await records(booking)).toEqual(before);
    } finally {
      await db.execute(sql`ALTER TABLE bookings DROP CONSTRAINT fixture_edit_balance`);
    }
  });

  it.each([{ roomType: 'Unexpected room' }, { extras: [] }])(
    'rejects mixed catalog changes during a service move: %j',
    async (catalogChanges) => {
      const { booking, expectedRevision } = await reviewedBooking();
      await db.update(bookingsSchema).set({ status: 'confirmed' }).where(eq(bookingsSchema.id, booking.id));
      const before = await records(booking);

      await expect(updateBooking(booking.id, { time: '10:00', expectedRevision, ...catalogChanges }))
        .resolves.toMatchObject({ success: false, error: 'Save service or price edits separately from a schedule change.' });
      expect(await records(booking)).toEqual(before);
    },
  );

  it('enforces policy and audits only a successful authorized override', async () => {
    const { booking, expectedRevision } = await reviewedBooking();
    await db.update(bookingsSchema).set({ status: 'confirmed' }).where(eq(bookingsSchema.id, booking.id));
    const [settings] = await db.select().from(availabilitySettingsSchema)
      .where(eq(availabilitySettingsSchema.organizationId, booking.organizationId));
    await db.update(availabilitySettingsSchema).set({
      config: { ...settings!.config, rescheduling_policy: { type: 'not_allowed' } },
    }).where(eq(availabilitySettingsSchema.organizationId, booking.organizationId));
    const before = await records(booking);
    const audit = () => db.select().from(auditLogsSchema).where(eq(auditLogsSchema.entityId, booking.id));
    const move = { time: '10:00', expectedRevision, customerName: 'Revised Contact' };
    const override = { ...move, rescheduleOverrideReason: 'Operator agreed a replacement' };

    await expect(updateBooking(booking.id, move)).resolves.toMatchObject({ success: false, error: 'Rescheduling is not allowed for this organization.' });
    await expect(updateBooking(booking.id, override)).resolves.toMatchObject({ success: false, error: 'You cannot override rescheduling policy.' });
    expect(await records(booking)).toEqual(before);
    expect(await audit()).toEqual([]);

    await db.update(organizationMembersSchema).set({ role: 'admin' })
      .where(eq(organizationMembersSchema.organizationId, booking.organizationId));

    await expect(updateBooking(booking.id, override)).resolves.toMatchObject({ success: true });

    const after = await records(booking);

    expect(after.booking).toMatchObject({
      id: booking.id,
      catalogItemId: booking.catalogItemId,
      startsAt: new Date(booking.startsAt.getTime() + 3600000),
      endsAt: new Date(booking.endsAt.getTime() + 3600000),
    });
    expect(after.payments).toEqual(before.payments);
    expect(await audit()).toEqual([expect.objectContaining({
      organizationId: booking.organizationId,
      action: 'reschedule_policy_override',
      entityId: booking.id,
      userId: actor,
      metadata: { reason: override.rescheduleOverrideReason, decision: 'override' },
    })]);
    await expect(updateBooking(booking.id, override)).resolves.toMatchObject({ success: false, stale: true });
    expect(await audit()).toHaveLength(1);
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
      customerId: booking.customerId,
      catalogItemId: catalogItem!.id,
      totalAmount: '60.00',
      paidAmount: '20.00',
      balanceDue: '40.00',
      notes: relatedEdits.adminNotes,
      meta: { ...checkoutEvidence, addons: [{ id: 12, name: 'Extra', price: 5, quantity: 1 }] },
    });
    expect(after.payments).toEqual([expect.objectContaining({
      bookingId: booking.id,
      amount: '20.00',
      amountMinor: 2000,
      status: 'succeeded',
      paymentMethod: 'cash',
      raw: { source: 'booking_edit' },
    })]);
  });
});
