import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { exportReportsData, getBookingPayments, getBookingRefundRecords, getBookingRefundTotals, getPaymentStatistics, getReportsData, reversePayment } from '@/app/actions/dashboard';
import { getRefundQueue, markRefundProcessedAction } from '@/app/actions/payments-dashboard';
import { GET as bookingQuote } from '@/app/api/internal/bookings/[bookingCode]/refund/quote/route';
import { POST as bookingRefund } from '@/app/api/internal/bookings/[bookingCode]/refund/route';
import { GET as dashboardCancellationQuote } from '@/app/api/internal/bookings/id/[bookingId]/cancel/quote/route';
import { POST as dashboardCancel } from '@/app/api/internal/bookings/id/[bookingId]/cancel/route';
import { GET as cancellationQuote } from '@/app/api/internal/cancellations/[cancellationId]/refund/quote/route';
import { POST as cancellationRefund } from '@/app/api/internal/cancellations/[cancellationId]/refund/route';
import { POST as webhook } from '@/app/api/internal/payments/webhook/route';
import { connection, db } from '@/libs/DB';
import {
  availabilitySettingsSchema,
  bookingsSchema,
  cancellationsSchema,
  catalogItemsSchema,
  customersSchema,
  idempotencyRecordsSchema,
  organizationMembersSchema,
  organizationsSchema,
  paymentsSchema,
  serviceRefundOperationsSchema,
  webhookEventsSchema,
} from '@/models/Schema';
import { getCanonicalAppointment, toProviderRevision } from '@/services/appointments';
import { buildDefaultAvailabilityConfig } from '@/services/availabilitySettings';
import { cancelAppointmentByCode, getCanonicalCancellationQuote } from '@/services/cancelAppointment';
import * as idempotency from '@/services/idempotency';
import { reconcileCancellationRefunds } from '@/services/refund/ServiceRefund';
import { createServiceBookingDbFixture } from '@/services/serviceBookingDbFixture';

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  charge: vi.fn(),
  refund: vi.fn(),
  listRefunds: vi.fn(),
  retrieveRefund: vi.fn(),
  event: vi.fn(),
  audit: vi.fn(),
  notify: vi.fn(),
}));
vi.mock('@clerk/nextjs/server', () => ({ auth: mocks.auth }));
vi.mock('@/services/audit/AuditService', () => ({ createAuditLog: mocks.audit }));
vi.mock('@/services/notifications/WhatsAppNotificationService', () => ({ sendRefundNotification: mocks.notify, sendCancellationNotification: mocks.notify }));
vi.mock('stripe', () => ({
  default: vi.fn().mockImplementation(() => ({
    webhooks: { constructEvent: mocks.event },
    charges: { retrieve: mocks.charge },
    refunds: { create: mocks.refund, list: mocks.listRefunds, retrieve: mocks.retrieveRefund },
  })),
}));

const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && /^dialogcart_test[a-z0-9_]*$/.test(process.env.DB_NAME ?? '')
  && process.env.DB_HOST?.startsWith('/');
const operations = serviceRefundOperationsSchema;
const url = 'http://localhost/refund';
const aggregateCreated = 1780000000;
const bookingParams = (id: number) => ({ params: Promise.resolve({ bookingCode: String(id) }) });
const cancellationParams = (id: number) => ({ params: Promise.resolve({ cancellationId: String(id) }) });

describe.skipIf(!isolated)('service refunds in isolated PostgreSQL', () => {
  const tenants: number[] = [];
  const events: string[] = [];

  beforeEach(() => {
    Object.values(mocks).forEach(mock => mock.mockReset());
    mocks.listRefunds.mockReturnValue([]);
    mocks.audit.mockResolvedValue(undefined);
    mocks.notify.mockResolvedValue(undefined);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const event of events.splice(0)) {
      await db.delete(webhookEventsSchema).where(eq(webhookEventsSchema.stripeEventId, event));
    }
    for (const id of tenants.splice(0)) {
      await db.delete(bookingsSchema).where(eq(bookingsSchema.organizationId, id));
      await db.delete(organizationsSchema).where(eq(organizationsSchema.id, id));
    }
  });

  afterAll(async () => connection.end());

  async function fixture({ totalMinor = 10000, stripeMinor = 0, verified = true, currency = 'USD', status = 'confirmed', account = 'acct_fixture' as string | null } = {}) {
    const { payload } = await createServiceBookingDbFixture(tenants);
    const organizationId = payload.organizationId;
    const [tenant] = await db.select().from(organizationsSchema).where(eq(organizationsSchema.id, organizationId));
    mocks.auth.mockResolvedValue({ userId: tenant!.userId });
    const [booking] = await db.insert(bookingsSchema).values({
      organizationId,
      customerId: payload.customerId,
      catalogItemId: payload.itemId,
      bookingType: 'service',
      status,
      bookingCode: randomUUID(),
      startsAt: payload.startTime,
      endsAt: payload.expectedEndTime,
      totalAmount: (totalMinor / 100).toFixed(2),
      paidAmount: (totalMinor / 100).toFixed(2),
      balanceDue: '0.00',
      refundBalanceVerified: verified,
    }).returning();
    const bookingId = booking!.id;
    const [cancellation] = await db.insert(cancellationsSchema).values({
      organizationId,
      bookingId,
      bookingType: 'service',
      cancellationType: 'cancelled',
      cancelledAt: new Date(),
      refundStatus: 'pending',
    }).returning();
    const intent = `pi_${bookingId}`;
    const chargeId = `ch_${bookingId}`;
    const payment = (amountMinor: number) => ({
      organizationId,
      bookingId,
      bookingType: 'service',
      amount: (amountMinor / 100).toFixed(2),
      amountMinor,
      currency,
      paymentDate: new Date(),
      status: 'succeeded',
    });
    if (stripeMinor < totalMinor) {
      await db.insert(paymentsSchema).values({ ...payment(totalMinor - stripeMinor), paymentMethod: 'cash', raw: { source: 'manual_booking' } });
    }
    const charge = {
      id: chargeId,
      payment_intent: intent,
      currency: currency.toLowerCase(),
      paid: true,
      captured: true,
      amount_captured: stripeMinor,
      amount_refunded: 0,
      livemode: false,
      disputed: false,
    };
    if (stripeMinor) {
      await db.insert(paymentsSchema).values({
        ...payment(stripeMinor),
        paymentMethod: 'stripe',
        stripePaymentIntentId: intent,
        stripeChargeId: chargeId,
        raw: { source: 'stripe_webhook', stripe_account: account, livemode: false },
      });
      mocks.charge.mockImplementation(async () => charge);
    }
    return { booking: booking!, bookingId, cancellationId: cancellation!.id, organizationId, intent, chargeId, charge, payment };
  }

  function submit(target: { bookingId?: number; cancellationId?: number }, amount: unknown, options: {
    key?: string | null;
    method?: string;
    currency?: string;
    override?: boolean;
    notes?: string;
    policyReason?: string;
  } = {}) {
    const key = options.key === undefined ? randomUUID() : options.key;
    const req = new Request(url, {
      method: 'POST',
      headers: key === null ? {} : { 'Idempotency-Key': key },
      body: JSON.stringify({
        refund_amount: amount,
        refund_currency: options.currency ?? 'USD',
        refund_method: options.method ?? 'cash',
        ...(options.override ? { skip_booking_status_check: true } : {}),
        notes: options.notes,
        ...(options.policyReason !== undefined ? { policy_override_reason: options.policyReason } : {}),
      }),
    });
    return target.cancellationId !== undefined
      ? cancellationRefund(req, cancellationParams(target.cancellationId))
      : bookingRefund(req, bookingParams(target.bookingId!));
  }

  async function sendEvidence(
    type: string,
    object: object,
    id = `evt_${randomUUID()}`,
    account = 'acct_fixture',
    requestKey?: string,
    created = aggregateCreated,
  ) {
    events.push(id);
    mocks.event.mockReturnValue({
      type,
      id,
      data: { object },
      account,
      livemode: false,
      created,
      request: requestKey ? { idempotency_key: requestKey } : null,
    });
    return webhook(new Request(url, { method: 'POST', headers: { 'stripe-signature': 'fixture' }, body: '{}' }));
  }

  async function evidence(f: Awaited<ReturnType<typeof fixture>>, id: number, status: string, amount: number, ref = `re_${randomUUID()}`) {
    const [row] = await db.select().from(operations).where(eq(operations.id, id));
    return {
      id: ref,
      status,
      amount,
      currency: 'usd',
      payment_intent: f.intent,
      charge: f.chargeId,
      metadata: { service_refund_operation: String(id), service_refund_reference: row!.providerKey },
    };
  }

  it('migrates populated baseline tables with appointment instants, constraints and refund history intact', async () => {
    const { payload, staff } = await createServiceBookingDbFixture(tenants);
    const migration = readFileSync(new URL('../../../migrations/legacy/0045_service_refunds.sql', import.meta.url), 'utf8')
      .replace(/^BEGIN;|COMMIT;\s*$/g, '');
    const rollback = new Error('Rollback migration fixture');
    const migratePopulatedBaseline = () => db.transaction(async (tx) => {
      // Acquire the DDL and fixture locks together without waiting on parallel suites.
      // A busy relation rolls back the transaction and releases any locks already taken.
      await tx.execute(sql`
        LOCK TABLE dashboard_refund_records, bookings, cancellations, service_refund_operations,
          idempotency_records, organizations, customers, catalog_items, staff
        IN ACCESS EXCLUSIVE MODE NOWAIT
      `);
      // Reverse 0045 inside a rollback-only transaction on the configured DB.
      // The host builds the real baseline tables and SQL-only constraints.
      await tx.execute(sql`ALTER TABLE bookings DROP COLUMN refund_balance_verified`);
      await tx.execute(sql`DROP VIEW dashboard_refund_records`);
      await tx.execute(sql`DROP TABLE service_refund_operations`);
      const inserted = await tx.execute<{ id: number }>(sql`
        INSERT INTO bookings (organization_id, customer_id, catalog_item_id, staff_id, booking_type,
          status, total_amount, paid_amount, balance_due, starts_at, ends_at)
        SELECT ${payload.organizationId}::integer, ${payload.customerId}::integer,
          ${payload.itemId}::integer, ${staff[0]!.id}::integer,
          'service', status, 100, paid, 100 - paid, starts_at, starts_at + interval '1 hour'
        FROM (VALUES
          ('confirmed', 100, TIMESTAMPTZ '2026-05-01 10:00+01'),
          ('cancelled',   60, TIMESTAMPTZ '2026-05-01 12:00-04'),
          ('pending',      0, TIMESTAMPTZ '2026-05-01 19:00+05:30')
        ) AS legacy(status, paid, starts_at)
        RETURNING id`);
      const ids = inserted.rows.map(row => row.id);
      const snapshot = sql`SELECT id, status, paid_amount::text, total_amount::text, balance_due::text,
        pg_typeof(starts_at)::text AS starts_type, pg_typeof(ends_at)::text AS ends_type,
        extract(epoch FROM starts_at)::text AS starts_at, extract(epoch FROM ends_at)::text AS ends_at
        FROM bookings WHERE id IN (${sql.join(ids.map(id => sql`${id}`), sql`, `)}) ORDER BY id`;
      const constraints = sql`SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint
        WHERE conrelid IN ('bookings'::regclass, 'cancellations'::regclass)
        AND conname IN ('bookings_balance_consistency', 'bookings_staff_time_excl',
          'bookings_room_time_excl', 'cancellations_booking_unique', 'cancellations_refund_status_check')
        ORDER BY conname`;
      const [legacy] = await tx.insert(cancellationsSchema).values({
        organizationId: payload.organizationId,
        bookingId: ids[1]!,
        bookingType: 'service',
        cancellationType: 'cancelled',
        cancelledAt: new Date('2026-04-30T08:00:00Z'),
        refundAmount: '20.00',
        refundAmountMinor: 2000,
        refundCurrency: 'USD',
        refundStatus: 'processed',
        processorRef: 're_legacy',
        processedAt: new Date('2026-04-30T09:00:00Z'),
        updatedBy: 'fixture',
      }).returning();
      const before = (await tx.execute<{ starts_at: string; starts_type: string; ends_type: string }>(snapshot)).rows;
      for (const row of before) {
        expect(row.starts_type).toBe('timestamp with time zone');
        expect(row.ends_type).toBe('timestamp with time zone');
      }

      expect(before.map(row => Number(row.starts_at))).toEqual([
        Date.parse('2026-05-01T09:00:00Z') / 1000,
        Date.parse('2026-05-01T16:00:00Z') / 1000,
        Date.parse('2026-05-01T13:30:00Z') / 1000,
      ]);

      // Legacy 0023 predates 0045. Reconstruct its uniqueness guarantee only
      // in this rollback-only legacy fixture if using the squashed release DB.
      const existing = (await tx.execute(constraints)).rows;
      if (!existing.some(row => row.conname === 'cancellations_booking_unique')) {
        await tx.execute(sql`ALTER TABLE cancellations ADD CONSTRAINT cancellations_booking_unique
          UNIQUE (organization_id, booking_type, booking_id)`);
      }
      const beforeConstraints = (await tx.execute(constraints)).rows;

      expect(beforeConstraints).toHaveLength(5);

      await tx.execute(sql.raw(migration));

      expect((await tx.execute(snapshot)).rows).toEqual(before);
      expect((await tx.execute(constraints)).rows).toEqual(beforeConstraints);

      const balances = await tx.select({ verified: bookingsSchema.refundBalanceVerified }).from(bookingsSchema)
        .where(eq(bookingsSchema.organizationId, payload.organizationId));

      expect(balances).toEqual([{ verified: false }, { verified: false }, { verified: false }]);
      expect(await tx.select().from(cancellationsSchema).where(eq(cancellationsSchema.id, legacy!.id))).toEqual([legacy]);

      const records = await tx.execute(sql`SELECT id, refund_amount::text, processor_ref
        FROM dashboard_refund_records WHERE organization_id = ${payload.organizationId}`);

      expect(records.rows).toEqual([{ id: legacy!.id, refund_amount: '20.00', processor_ref: 're_legacy' }]);

      throw rollback;
    });

    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        await migratePopulatedBaseline();
      } catch (error) {
        if (error === rollback) {
          return;
        }
        const pgError = error as { code?: string; cause?: { code?: string } };
        if ((pgError.code ?? pgError.cause?.code) !== '55P03' || Date.now() >= deadline) {
          throw error;
        }
        await delay(50);
        continue;
      }
      throw new Error('Migration fixture committed unexpectedly');
    }
  }, 15000);

  it('preserves reservation refund outcomes without audit or customer notification side effects', async () => {
    const f = await fixture();
    await db.update(bookingsSchema).set({ bookingType: 'room', staffId: null, roomId: f.booking.catalogItemId }).where(eq(bookingsSchema.id, f.bookingId));
    await db.update(catalogItemsSchema).set({ type: 'reservation' }).where(eq(catalogItemsSchema.id, f.booking.catalogItemId));
    await db.update(cancellationsSchema).set({ bookingType: 'room' }).where(eq(cancellationsSchema.id, f.cancellationId));
    await db.update(paymentsSchema).set({ bookingType: 'room' }).where(eq(paymentsSchema.bookingId, f.bookingId));
    await db.update(customersSchema).set({ phone: '+15550100000' }).where(eq(customersSchema.id, f.booking.customerId));

    expect((await submit({ cancellationId: f.cancellationId }, 20)).status).toBe(200);

    const [record] = await db.select().from(cancellationsSchema).where(eq(cancellationsSchema.id, f.cancellationId));

    expect(record).toMatchObject({ refundStatus: 'processed', refundAmount: '20.00' });

    const failure = await submit({ cancellationId: f.cancellationId }, 10, { method: 'stripe_automatic' });

    expect(failure.status).toBe(422);
    expect(mocks.audit).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it('exposes the captured Stripe intent through the dashboard payments action', async () => {
    const f = await fixture({ stripeMinor: 4000 });
    const result = await getBookingPayments(f.bookingId);

    expect(result).toMatchObject({ success: true, data: expect.arrayContaining([
      expect.objectContaining({ stripePaymentIntentId: f.intent, amountMinor: 4000 }),
      expect.objectContaining({ stripePaymentIntentId: null, amountMinor: 6000 }),
    ]) });
  });

  it.each(['booking', 'cancellation'] as const)('gates noncanonical %s writes and exact replays by current role', async (route) => {
    const f = await fixture({ stripeMinor: 10000 });
    const [tenant] = await db.select().from(organizationsSchema).where(eq(organizationsSchema.id, f.organizationId));
    const clerkOrgId = `org_${randomUUID()}`;
    await db.update(organizationsSchema).set({ clerkOrgId }).where(eq(organizationsSchema.id, f.organizationId));
    const actor = tenant!.userId;
    const [member] = await db.insert(organizationMembersSchema).values({
      organizationId: f.organizationId,
      clerkUserId: actor,
      role: 'member',
    }).returning();
    const membership = eq(organizationMembersSchema.id, member!.id);
    const options = { key: randomUUID(), method: 'stripe_automatic' };
    const target = route === 'booking' ? { bookingId: f.bookingId } : { cancellationId: f.cancellationId };

    mocks.auth.mockResolvedValue({ userId: null });

    expect((await submit(target, 10, options)).status).toBe(401);

    mocks.auth.mockResolvedValue({ userId: actor, orgId: clerkOrgId });

    expect((await submit(target, 10, options)).status).toBe(403);
    expect(await db.select().from(idempotencyRecordsSchema).where(eq(idempotencyRecordsSchema.idempotencyKey, options.key))).toEqual([]);
    expect(mocks.refund).not.toHaveBeenCalled();

    await db.update(organizationMembersSchema).set({ role: 'admin' }).where(membership);
    const first = await submit(target, 10, options);

    expect(first.status).toBe(200);

    await db.update(organizationMembersSchema).set({ role: 'owner' }).where(membership);

    expect((await submit(target, 10, options)).status).toBe(200);

    const replayDispatches = mocks.refund.mock.calls.length;

    await db.update(organizationMembersSchema).set({ role: 'member' }).where(membership);

    expect((await submit(target, 10, options)).status).toBe(403);

    await db.delete(organizationMembersSchema).where(membership);

    // Tenant resolution now denies the stale membership before refund dispatch.
    expect((await submit(target, 10, options)).status).toBe(404);
    expect(mocks.refund).toHaveBeenCalledTimes(replayDispatches);
    expect(await db.select().from(operations).where(eq(operations.bookingId, f.bookingId))).toHaveLength(1);
  });

  it('rolls back cancellation and the payable obligation together when receipt commit fails', async () => {
    const f = await fixture({ stripeMinor: 10000 });
    const scope = { organizationId: f.organizationId, customerId: f.booking.customerId, bookingCode: f.booking.bookingCode! };
    await db.update(organizationsSchema).set({ businessCategoryId: 'car_service' }).where(eq(organizationsSchema.id, f.organizationId));
    await db.update(availabilitySettingsSchema).set({
      config: { ...buildDefaultAvailabilityConfig(), cancellation_rules: { refundType: 'free', cancelBeforeHours: 0, refundPercent: 100 } },
    }).where(eq(availabilitySettingsSchema.organizationId, f.organizationId));
    const quoted = await getCanonicalCancellationQuote(scope);
    if (!quoted.ok) {
      throw new Error(quoted.message);
    }

    expect(quoted.quote.financial_evidence).toMatchObject({ refundable_amount: 100, automatic_refund_available: true });

    vi.spyOn(idempotency, 'completeIdempotencyKey').mockRejectedValueOnce(new Error('Receipt persistence failed'));
    const key = randomUUID();

    await expect(cancelAppointmentByCode({
      ...scope,
      expectedRevision: quoted.quote.provider_revision,
      idempotencyKey: key,
      approvedTerms: quoted.quote.quote_id,
      quoteExpiresAt: quoted.quote.expires_at,
      cancellationType: 'cancelled',
    })).rejects.toThrow('Receipt persistence failed');

    const [booking] = await db.select().from(bookingsSchema).where(eq(bookingsSchema.id, f.bookingId));

    expect(booking).toMatchObject({ status: 'confirmed', paidAmount: '100.00' });
    expect(booking?.meta?.customer_cancellation_terms).toBeUndefined();
    expect(await db.select().from(idempotencyRecordsSchema).where(eq(idempotencyRecordsSchema.idempotencyKey, key))).toEqual([]);
    expect(await db.select().from(operations).where(eq(operations.bookingId, f.bookingId))).toEqual([]);
    expect(mocks.refund).not.toHaveBeenCalled();
  });

  it('recovers one policy refund after cancellation commits while Stripe is unavailable', async () => {
    const f = await fixture({ stripeMinor: 10000 });
    const scope = { organizationId: f.organizationId, customerId: f.booking.customerId, bookingCode: f.booking.bookingCode! };
    await db.update(organizationsSchema).set({ businessCategoryId: 'car_service' }).where(eq(organizationsSchema.id, f.organizationId));
    await db.update(availabilitySettingsSchema).set({
      config: { ...buildDefaultAvailabilityConfig(), cancellation_rules: { refundType: 'partial', cancelBeforeHours: 0, refundPercent: 30 } },
    }).where(eq(availabilitySettingsSchema.organizationId, f.organizationId));
    const quoted = await getCanonicalCancellationQuote(scope);
    if (!quoted.ok) {
      throw new Error(quoted.message);
    }

    expect(quoted.quote.financial_evidence).toMatchObject({
      refundable_amount: 30,
      automatic_refund_available: true,
    });

    const request = {
      ...scope,
      expectedRevision: quoted.quote.provider_revision,
      idempotencyKey: randomUUID(),
      approvedTerms: quoted.quote.quote_id,
      quoteExpiresAt: quoted.quote.expires_at,
      cancellationType: 'cancelled' as const,
    };
    mocks.charge.mockRejectedValueOnce(new Error('Provider unavailable'));
    const cancelled = await cancelAppointmentByCode(request);

    expect(cancelled).toMatchObject({ ok: true, data: { refund_obligation: { amount_minor: 3000, currency: 'USD' } } });

    const [booking] = await db.select().from(bookingsSchema).where(eq(bookingsSchema.id, f.bookingId));

    expect(booking).toMatchObject({ status: 'cancelled', paidAmount: '100.00' });
    expect(await db.select().from(operations).where(eq(operations.bookingId, f.bookingId))).toHaveLength(0);
    expect(mocks.refund).not.toHaveBeenCalled();
    expect((await getCanonicalAppointment(scope))?.refund_evidence).toMatchObject({ initiated_amount: 30, refundable_amount: 0 });
    expect((await submit({ bookingId: f.bookingId }, 1)).status).toBe(422);
    expect((await submit({ bookingId: f.bookingId }, 70.01, { policyReason: 'Authorized exception' })).status).toBe(422);

    await db.update(organizationsSchema).set({ businessCategoryId: 'salon' }).where(eq(organizationsSchema.id, f.organizationId));
    await db.update(availabilitySettingsSchema).set({
      config: { ...buildDefaultAvailabilityConfig(), cancellation_rules: { refundType: 'none', cancelBeforeHours: 0, refundPercent: 0 } },
    }).where(eq(availabilitySettingsSchema.organizationId, f.organizationId));

    mocks.refund.mockImplementationOnce(async payload => ({
      ...payload,
      id: 're_policy_only',
      currency: 'usd',
      payment_intent: f.intent,
      status: 'succeeded',
    }));

    expect(await reconcileCancellationRefunds({ afterId: f.bookingId - 1, limit: 1 })).toMatchObject({
      outcomes: [{ bookingId: f.bookingId, status: 'processed' }],
    });
    expect(await cancelAppointmentByCode(request)).toMatchObject({ ok: true, replayed: true });
    expect(mocks.refund).toHaveBeenCalledTimes(1);

    const [refund] = await db.select().from(operations).where(eq(operations.bookingId, f.bookingId));

    expect(refund).toMatchObject({ amountMinor: 3000, status: 'processed', providerRef: 're_policy_only' });
    expect((await getCanonicalAppointment(scope))?.refund_evidence).toMatchObject({ completed_amount: 30, initiated_amount: 0 });
  });

  it('protects the only funded Stripe charge from discretionary override while an obligation awaits reservation', async () => {
    const f = await fixture({ stripeMinor: 5000 });
    const scope = { organizationId: f.organizationId, customerId: f.booking.customerId, bookingCode: f.booking.bookingCode! };
    await db.update(organizationsSchema).set({ businessCategoryId: 'car_service' }).where(eq(organizationsSchema.id, f.organizationId));
    await db.update(availabilitySettingsSchema).set({
      config: { ...buildDefaultAvailabilityConfig(), cancellation_rules: { refundType: 'partial', cancelBeforeHours: 0, refundPercent: 50 } },
    }).where(eq(availabilitySettingsSchema.organizationId, f.organizationId));
    const quoted = await getCanonicalCancellationQuote(scope);
    if (!quoted.ok) {
      throw new Error(quoted.message);
    }
    mocks.charge.mockRejectedValueOnce(new Error('Provider unavailable'));
    const result = await cancelAppointmentByCode({
      ...scope,
      expectedRevision: quoted.quote.provider_revision,
      idempotencyKey: randomUUID(),
      approvedTerms: quoted.quote.quote_id,
      quoteExpiresAt: quoted.quote.expires_at,
      cancellationType: 'cancelled',
    });

    expect(result).toMatchObject({ ok: true, data: { refund_obligation: { amount_minor: 5000 } } });

    const override = await submit({ bookingId: f.bookingId }, 50, {
      method: 'stripe_manual',
      policyReason: 'Discretionary exception',
    });

    expect(override.status).toBe(422);
    expect(mocks.refund).not.toHaveBeenCalled();
    expect(await db.select().from(operations).where(eq(operations.bookingId, f.bookingId))).toEqual([]);

    mocks.refund.mockImplementationOnce(async payload => ({
      ...payload,
      id: 're_policy_fenced',
      currency: 'usd',
      payment_intent: f.intent,
      status: 'succeeded',
    }));

    expect(await reconcileCancellationRefunds({ afterId: f.bookingId - 1, limit: 1 })).toMatchObject({
      outcomes: [{ bookingId: f.bookingId, status: 'processed' }],
    });
    expect(mocks.refund).toHaveBeenCalledTimes(1);
  });

  it('binds dashboard service cancellation approval to exact current refund terms', async () => {
    const f = await fixture({ stripeMinor: 10000 });
    await db.update(organizationsSchema).set({ businessCategoryId: 'car_service' }).where(eq(organizationsSchema.id, f.organizationId));
    const configure = (refundPercent: number) => db.update(availabilitySettingsSchema).set({
      config: { ...buildDefaultAvailabilityConfig(), cancellation_rules: { refundType: 'partial', cancelBeforeHours: 0, refundPercent } },
    }).where(eq(availabilitySettingsSchema.organizationId, f.organizationId));
    await configure(25);
    const context = bookingParams(f.bookingId);
    const params = { params: context.params.then(({ bookingCode }) => ({ bookingId: bookingCode })) };
    const readQuote = async () => (await (await dashboardCancellationQuote(new Request(url), params)).json()).data;
    const first = await readQuote();

    expect(first).toMatchObject({
      automatic_refund: true,
      financial_evidence: { refundable_amount: 25, currency: 'USD' },
    });

    const submitQuote = (quote: typeof first, key: string) => dashboardCancel(new Request(url, {
      method: 'POST',
      headers: { 'Idempotency-Key': key },
      body: JSON.stringify({
        cancellation_type: 'cancelled',
        expected_revision: quote.provider_revision,
        approved_terms: quote.quote_id,
        quote_expires_at: quote.expires_at,
      }),
    }), params);

    await configure(30);

    expect((await submitQuote(first, randomUUID())).status).toBe(409);
    expect(mocks.refund).not.toHaveBeenCalled();

    const fresh = await readQuote();
    const key = randomUUID();
    mocks.refund.mockRejectedValueOnce(new Error('Uncertain refund outcome'));
    const result = await submitQuote(fresh, key);
    const response = await result.json();

    expect(response.success, response.message).toBe(true);
    expect(response).toMatchObject({ success: true, data: { cancellation: {
      refund_obligation: { amount_minor: 3000, currency: 'USD' },
    } } });
    expect(result.status).toBe(200);

    const [booking] = await db.select().from(bookingsSchema).where(eq(bookingsSchema.id, f.bookingId));

    expect(booking).toMatchObject({ status: 'cancelled', paidAmount: '100.00' });
    expect((await submitQuote(fresh, key)).status).toBe(200);

    const [refund] = await db.select().from(operations).where(eq(operations.bookingId, f.bookingId));

    expect(refund).toMatchObject({ amountMinor: 3000, status: 'pending' });
  });

  it.each(['unpaid', 'crossed_start'])('revalidates a dashboard reviewed quote with %s terms', async (scenario) => {
    const f = await fixture(scenario === 'unpaid' ? { totalMinor: 0 } : { stripeMinor: 10000 });
    await db.update(organizationsSchema).set({ businessCategoryId: 'car_service' }).where(eq(organizationsSchema.id, f.organizationId));
    await db.update(availabilitySettingsSchema).set({
      config: { ...buildDefaultAvailabilityConfig(), cancellation_rules: { refundType: 'free', cancelBeforeHours: 0, refundPercent: 100 } },
    }).where(eq(availabilitySettingsSchema.organizationId, f.organizationId));
    await db.update(catalogItemsSchema).set({ config: { durationMinutes: 30, price: 100, currency: 'GBP' } })
      .where(eq(catalogItemsSchema.id, f.booking.catalogItemId));
    const params = { params: Promise.resolve({ bookingId: String(f.bookingId) }) };
    const quote = (await (await dashboardCancellationQuote(new Request(url), params)).json()).data;

    expect(quote.financial_evidence).toMatchObject(scenario === 'unpaid'
      ? { currency: 'GBP', refundable_amount: 0, automatic_refund_available: false }
      : { currency: 'USD', refundable_amount: 100, automatic_refund_available: true });

    const request = new Request(url, {
      method: 'POST',
      headers: { 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({
        cancellation_type: 'cancelled',
        expected_revision: quote.provider_revision,
        approved_terms: quote.quote_id,
        quote_expires_at: quote.expires_at,
      }),
    });
    try {
      if (scenario === 'crossed_start') {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(f.booking.startsAt.getTime() + 1));
      }
      const result = await dashboardCancel(request, params);
      const [row] = await db.select().from(bookingsSchema).where(eq(bookingsSchema.id, f.bookingId));

      expect(result.status).toBe(scenario === 'unpaid' ? 200 : 409);
      expect(row?.status).toBe(scenario === 'unpaid' ? 'cancelled' : 'confirmed');
      expect(mocks.refund).not.toHaveBeenCalled();
      expect(await db.select().from(operations).where(eq(operations.bookingId, f.bookingId))).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])('reports no recorded refund only for verified owned capture (%s)', async (verified) => {
    const f = await fixture({ stripeMinor: 10000, verified });
    const scope = { organizationId: f.organizationId, customerId: f.booking.customerId, bookingCode: f.booking.bookingCode! };

    expect((await getCanonicalAppointment(scope))?.refund_evidence).toEqual(verified ? { status: 'none_recorded' } : undefined);
    expect(await getCanonicalAppointment({ ...scope, customerId: scope.customerId + 1 })).toBeNull();
  });

  it('reports confirmed and unresolved refunds independently for an owned active booking', async () => {
    const f = await fixture({ stripeMinor: 10000 });
    const scope = { organizationId: f.organizationId, customerId: f.booking.customerId, bookingCode: f.booking.bookingCode! };

    expect((await submit({ bookingId: f.bookingId }, 10)).status).toBe(200);

    mocks.refund.mockRejectedValueOnce(new Error('Transport uncertain'));

    expect((await submit({ bookingId: f.bookingId }, 20, { method: 'stripe_automatic' })).status).toBe(200);
    expect((await getCanonicalAppointment(scope))?.refund_evidence).toMatchObject({
      completed_amount: 10,
      pending_amount: 20,
      submitted_amount: 0,
      refundable_amount: 0,
    });
    expect(await getCanonicalAppointment({ ...scope, customerId: scope.customerId + 1 })).toBeNull();
  });

  it('freezes the canonical cap across both refund routes and audits a permitted override', async () => {
    const f = await fixture({ stripeMinor: 4000 });
    const { organizationId, bookingId } = f;
    const scope = { organizationId, customerId: f.booking.customerId, bookingCode: f.booking.bookingCode! };
    const org = eq(organizationsSchema.id, organizationId);
    const [tenant] = await db.select().from(organizationsSchema).where(org);
    await db.update(availabilitySettingsSchema).set({
      config: { ...buildDefaultAvailabilityConfig(), cancellation_rules: { refundType: 'partial', cancelBeforeHours: 0, refundPercent: 30 } },
    }).where(eq(availabilitySettingsSchema.organizationId, organizationId));
    const quote = await getCanonicalCancellationQuote(scope);
    if (!quote.ok) {
      throw new Error(quote.message);
    }

    expect(await cancelAppointmentByCode({
      ...scope,
      expectedRevision: quote.quote.provider_revision,
      idempotencyKey: randomUUID(),
      approvedTerms: quote.quote.quote_id,
      quoteExpiresAt: quote.quote.expires_at,
      cancellationType: 'cancelled',
    })).toMatchObject({ ok: true, data: { side_effects: { refund_executed: false } } });
    expect(mocks.refund).not.toHaveBeenCalled();

    const status = async () => (await getCanonicalAppointment(scope))?.refund_evidence;
    const byBooking = { bookingId };
    const byCancellation = { cancellationId: f.cancellationId };

    expect(await status()).toMatchObject({ status: 'awaiting_operator', refundable_amount: 30, currency: 'USD' });
    expect(await getCanonicalAppointment({ ...scope, customerId: scope.customerId + 1 })).toBeNull();
    expect((await submit(byBooking, 31)).status).toBe(422);
    expect((await submit(byCancellation, 31)).status).toBe(422);
    expect((await submit(byCancellation, 10)).status).toBe(200);
    expect(await status()).toMatchObject({ status: 'completed', completed_amount: 10, refundable_amount: 20 });

    const clerkOrgId = `org_${randomUUID()}`;
    await db.update(organizationsSchema).set({ clerkOrgId }).where(org);
    const member = `member_${randomUUID()}`;
    await db.insert(organizationMembersSchema).values({ organizationId, clerkUserId: member, role: 'member' });
    mocks.auth.mockResolvedValue({ userId: member, orgId: clerkOrgId });

    expect((await submit(byBooking, 21, { policyReason: 'Reason' })).status).toBe(403);

    mocks.auth.mockResolvedValue({ userId: 'foreign-operator', orgId: 'foreign-tenant' });

    expect((await submit(byBooking, 21, { policyReason: 'Reason' })).status).toBe(404);

    await db.insert(organizationMembersSchema).values({ organizationId, clerkUserId: tenant!.userId, role: 'owner' });
    mocks.auth.mockResolvedValue({ userId: tenant!.userId });

    expect((await submit(byBooking, 21, { policyReason: '  ' })).status).toBe(422);
    expect((await submit(byBooking, 91, { policyReason: 'Reason' })).status).toBe(422);
    expect((await submit(byBooking, 41, { policyReason: 'Reason', method: 'stripe_automatic' })).status).toBe(422);

    const options = { key: randomUUID(), policyReason: '  Approved service exception  ' };
    const request = await submit(byBooking, 25, options);

    expect(request.status).toBe(200);

    const response = await request.json();

    expect((await (await submit(byBooking, 25, options)).json()).data.refund).toEqual(response.data.refund);
    expect((await submit(byBooking, 25, { ...options, policyReason: 'Changed' })).status).toBe(409);

    const [receipt] = await db.select().from(idempotencyRecordsSchema)
      .where(eq(idempotencyRecordsSchema.idempotencyKey, options.key));

    expect(receipt?.response).toMatchObject({
      operationId: response.data.refund.operation_id,
      policy_override: {
        actor: tenant!.userId,
        reason: 'Approved service exception',
        currency: 'USD',
        amount_minor: 2500,
        frozen_policy_ceiling_minor: 3000,
        applied_ceiling_minor: 10000,
        max_available_minor: 9000,
      },
    });
    expect(await status()).toMatchObject({ status: 'completed', completed_amount: 35, refundable_amount: 0 });

    const [untiedReceipt] = await db.insert(idempotencyRecordsSchema).values({
      organizationId,
      operation: 'booking.service_refund',
      idempotencyKey: randomUUID(),
      requestFingerprint: randomUUID(),
      status: 'completed',
    }).returning();
    const [untied] = await db.insert(operations).values({
      organizationId,
      bookingId,
      receiptId: untiedReceipt!.id,
      amountMinor: 100,
      currency: 'USD',
      method: 'stripe_manual',
      status: 'pending',
    }).returning();

    expect(await status()).toEqual({ status: 'reconciliation_hold' });

    for (const target of [byBooking, byCancellation]) {
      const request = await submit(target, 1, { policyReason: 'Ordinary policy exception' });

      expect(request.status).toBe(422);
      expect((await request.json()).message).toContain('on hold');
    }
    await db.update(operations).set({ status: 'failed' }).where(eq(operations.id, untied!.id));

    const [payment] = await db.select().from(paymentsSchema).where(eq(paymentsSchema.stripeChargeId, f.chargeId));
    const [providerReceipt] = await db.insert(idempotencyRecordsSchema).values({
      organizationId,
      operation: 'booking.service_refund',
      idempotencyKey: randomUUID(),
      requestFingerprint: randomUUID(),
      status: 'completed',
    }).returning();
    const [providerOperation] = await db.insert(operations).values({
      organizationId,
      bookingId,
      cancellationId: f.cancellationId,
      receiptId: providerReceipt!.id,
      amountMinor: 500,
      currency: 'USD',
      method: 'stripe_manual',
      status: 'pending',
      paymentId: payment!.id,
      stripeChargeId: f.chargeId,
      stripePaymentIntentId: f.intent,
      stripeAccount: 'acct_fixture',
    }).returning();

    expect(await status()).toMatchObject({ completed_amount: 35, submitted_amount: 0 });

    await db.update(operations).set({ providerRef: `re_${randomUUID()}` }).where(eq(operations.id, providerOperation!.id));

    expect(await status()).toMatchObject({ status: 'submitted', completed_amount: 35, submitted_amount: 5 });

    await db.insert(paymentsSchema).values({
      ...f.payment(100),
      paymentMethod: 'stripe',
      raw: { reconciliation_required: true },
    });

    expect(await status()).toEqual({ status: 'reconciliation_hold' });
    expect((await submit(byCancellation, 1, { policyReason: 'Reason' })).status).toBe(422);
    expect(mocks.refund).not.toHaveBeenCalled();
  });

  it('records 60 and 40 through the two routes exactly once and preserves booking fields', async () => {
    const f = await fixture();
    const key = randomUUID();
    const first = await submit({ bookingId: f.bookingId }, 60, { key });

    expect(first.status).toBe(200);

    const { data } = await first.json();

    expect((await (await submit({ bookingId: f.bookingId }, 60, { key })).json()).data.refund).toEqual(data.refund);
    expect((await submit({ bookingId: f.bookingId }, 60, { key, notes: 'changed' })).status).toBe(409);
    expect((await submit({ cancellationId: f.cancellationId }, 40)).status).toBe(200);
    expect((await submit({ bookingId: f.bookingId }, 0.01)).status).toBe(422);

    const [booking] = await db.select().from(bookingsSchema).where(eq(bookingsSchema.id, f.bookingId));

    expect(booking).toEqual(f.booking);
    expect(await getBookingRefundTotals(f.bookingId)).toMatchObject({
      success: true,
      data: { totalRefunded: 100, refundCount: 2, currency: 'USD' },
    });

    const records = await getBookingRefundRecords(f.bookingId);

    expect(records.data).toHaveLength(2);
    expect(records.data?.map(record => record.amount).sort()).toEqual([40, 60]);
    expect(await getPaymentStatistics()).toMatchObject({
      success: true,
      data: { todayRefunds: 100, todayRefundsCount: 2, pendingRefunds: 0, pendingRefundsCount: 0 },
    });
    expect(await getRefundQueue()).toMatchObject({
      success: true,
      data: { processed: expect.arrayContaining([
        expect.objectContaining({ refundAmountMinor: '4000', refundCurrency: 'USD' }),
        expect.objectContaining({ refundAmountMinor: '6000', refundCurrency: 'USD' }),
      ]), pending: [], failed: [] },
    });
    expect(await markRefundProcessedAction({ cancellationId: f.cancellationId })).toMatchObject({ success: false });

    const filters = { status: 'refunded' as const };
    const report = await getReportsData('today', undefined, undefined, 1, 25, filters);

    expect(report.data?.pagination.totalCount).toBe(2);
    expect(report.data?.transactions.map(record => record.amount).sort()).toEqual([40, 60]);

    const exported = await exportReportsData('today', undefined, undefined, filters);

    expect(exported.data?.map(record => record.amount).sort()).toEqual([40, 60]);
  });

  it('checks precision, currency, stable submission keys and the booking-route status override', async () => {
    const f = await fixture({ status: 'completed' });

    expect((await submit({ bookingId: f.bookingId }, 1)).status).toBe(422);
    expect((await submit({ bookingId: f.bookingId }, 1, { key: null, override: true })).status).toBe(422);
    expect((await submit({ bookingId: f.bookingId }, 0.001, { override: true })).status).toBe(422);
    expect((await submit({ bookingId: f.bookingId }, 1, { currency: 'EUR', override: true })).status).toBe(422);
    expect((await submit({ bookingId: f.bookingId }, 1, { override: true })).status).toBe(200);

    const other = await fixture({ currency: 'JPY' });

    expect((await submit({ bookingId: other.bookingId }, 1, { currency: 'JPY' })).status).toBe(422);
  });

  it('accepts a full 0.80 refund against payments of 0.10 and 0.70', async () => {
    const f = await fixture({ totalMinor: 80, stripeMinor: 70 });

    expect((await submit({ bookingId: f.bookingId }, 0.80)).status).toBe(200);

    const rows = await db.select().from(operations).where(eq(operations.bookingId, f.bookingId));

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ amountMinor: 80, status: 'processed' });
  });

  it('rejects coercible nonnumeric JSON amounts through both service routes', async () => {
    const f = await fixture();
    for (const target of [{ bookingId: f.bookingId }, { cancellationId: f.cancellationId }]) {
      for (const amount of [true, [1]]) {
        const response = await submit(target, amount);

        expect(response.status).toBe(422);
        expect((await response.json()).message).toContain('Refund amount must be numeric');
      }
    }

    expect(await db.select().from(operations).where(eq(operations.bookingId, f.bookingId))).toHaveLength(0);
  });

  it('binds cancellations and bookings to the same tenant and shows legacy and late-payment holds', async () => {
    const legacy = await fixture({ verified: false });
    const preview = new Request(`${url}?amount=10&currency=USD&method=cash`);

    expect((await (await bookingQuote(preview, bookingParams(legacy.bookingId))).json()).data)
      .toMatchObject({ can_refund: false, reason: expect.stringContaining('on hold') });
    expect((await (await submit({ bookingId: legacy.bookingId }, 10)).json()).message).toContain('on hold');

    const f = await fixture();
    await db.update(cancellationsSchema).set({ bookingId: legacy.bookingId }).where(eq(cancellationsSchema.id, f.cancellationId));

    expect((await (await cancellationQuote(preview, cancellationParams(f.cancellationId))).json()).data)
      .toMatchObject({ can_refund: false, reason: 'Cancellation not found' });
    expect((await submit({ cancellationId: f.cancellationId }, 10)).status).toBe(422);
    expect((await submit({ bookingId: legacy.bookingId }, 10)).status).toBe(422);

    await db.insert(paymentsSchema).values({
      ...f.payment(1000),
      paymentMethod: 'stripe',
      raw: { reconciliation_required: true },
    });

    expect((await (await bookingQuote(preview, bookingParams(f.bookingId))).json()).data.reason).toContain('on hold');
    expect((await (await submit({ bookingId: f.bookingId }, 10)).json()).message).toContain('on hold');
  });

  it('accounts for linked reversals and rejects an insufficient Stripe target', async () => {
    const f = await fixture({ stripeMinor: 4000 });
    const method = 'stripe_automatic';

    expect((await submit({ bookingId: f.bookingId }, 40.01, { method })).status).toBe(422);
    expect(mocks.refund).not.toHaveBeenCalled();
    expect(mocks.charge).toHaveBeenCalledWith(f.chargeId, { expand: ['refunds'] }, { stripeAccount: 'acct_fixture' });

    const payments = await db.select().from(paymentsSchema).where(eq(paymentsSchema.bookingId, f.bookingId));
    const cash = payments.find(payment => payment.paymentMethod === 'cash')!;
    await db.transaction(async (tx) => {
      await tx.insert(paymentsSchema).values({
        ...f.payment(-6000),
        paymentMethod: 'reversal',
        raw: { source: 'payment_reversal', reversed_payment_id: cash.id },
      });
      await tx.update(bookingsSchema).set({ paidAmount: '40.00', balanceDue: '60.00' }).where(eq(bookingsSchema.id, f.bookingId));
    });

    expect((await submit({ bookingId: f.bookingId }, 40.01)).status).toBe(422);
    expect((await submit({ bookingId: f.bookingId }, 40)).status).toBe(200);
  });

  it('serializes concurrent submissions and distinguishes equal partials with distinct keys', async () => {
    const f = await fixture();
    const target = { bookingId: f.bookingId };
    const collision = await Promise.all([submit(target, 60), submit({ cancellationId: f.cancellationId }, 60)]);

    expect(collision.map(response => response.status).sort()).toEqual([200, 422]);

    const equal = await Promise.all([submit(target, 20), submit(target, 20)]);

    expect(equal.map(response => response.status)).toEqual([200, 200]);

    const [first, second] = await Promise.all(equal.map(response => response.json()));

    expect(first.data.refund.operation_id).not.toBe(second.data.refund.operation_id);
    expect(await getBookingRefundTotals(f.bookingId)).toMatchObject({ data: { totalRefunded: 100, refundCount: 3 } });
  });

  it.each([false, true])('reserves before dispatch and recovers a timeout (provider accepted: %s)', async (accepted) => {
    const f = await fixture({ stripeMinor: 10000 });
    const target = { bookingId: f.bookingId };
    const options = { method: 'stripe_manual', key: randomUUID() };
    let reservedBeforeDispatch: typeof operations.$inferSelect | undefined;
    let overCapacityStatus: number | undefined;
    mocks.refund.mockImplementationOnce(async () => {
      [reservedBeforeDispatch] = await db.select().from(operations).where(eq(operations.bookingId, f.bookingId));
      overCapacityStatus = (await submit(target, 40.01)).status;
      throw new Error('Stripe create timed out');
    });
    const first = await submit(target, 60, options);

    expect((await first.json()).data.refund.status).toBe('pending');
    expect(reservedBeforeDispatch).toMatchObject({ status: 'pending', amountMinor: 6000 });
    expect(overCapacityStatus).toBe(422);
    expect(mocks.refund.mock.calls[0]?.[0].metadata.service_refund_operation).toBe(String(reservedBeforeDispatch?.id));

    const [row] = await db.select().from(operations).where(eq(operations.bookingId, f.bookingId));
    const success = { ...await evidence(f, row!.id, 'succeeded', 6000), created: Math.floor(Date.now() / 1000) };
    if (accepted) {
      f.charge.amount_refunded = 6000;
      mocks.listRefunds.mockReturnValueOnce([success]);
    } else {
      mocks.refund.mockResolvedValueOnce(success);
    }
    const resolved = await submit(target, 60, options);

    expect((await resolved.json()).data.refund).toMatchObject({ operation_id: row!.id, status: 'processed' });

    if (!accepted) {
      expect(mocks.refund.mock.calls[0]).toEqual(mocks.refund.mock.calls[1]);
    }

    expect(mocks.refund.mock.calls[0]?.[1]).toMatchObject({ stripeAccount: 'acct_fixture', idempotencyKey: expect.any(String) });
    expect((await submit(target, 60, options)).status).toBe(200);

    const createCount = accepted ? 1 : 2;

    expect(mocks.refund).toHaveBeenCalledTimes(createCount);

    f.charge.amount_refunded = 6000;
    const later = { ...options, key: randomUUID() };
    mocks.refund.mockRejectedValueOnce(new Error('No response'));

    expect((await (await submit(target, 40, later)).json()).data.refund.status).toBe('pending');

    await db.update(operations).set({ createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) })
      .where(eq(operations.amountMinor, 4000));

    expect((await (await submit(target, 40, later)).json()).data.refund.status).toBe('pending');
    expect(mocks.refund).toHaveBeenCalledTimes(createCount + 1);
  });

  it.each([
    { paymentMethod: 'stripe', processed: 0, blocked: true },
    { paymentMethod: 'cash', processed: 40, blocked: true },
    { paymentMethod: 'cash', processed: 30, blocked: false },
  ])('checks a $paymentMethod reversal after reservation with $processed already refunded', async ({ paymentMethod, processed, blocked }) => {
    const f = await fixture({ stripeMinor: 5000 });
    const target = { bookingId: f.bookingId };
    if (processed) {
      const response = await submit(target, processed);

      expect(response.status).toBe(200);
      expect((await response.json()).data.refund.status).toBe('processed');
    }
    mocks.refund.mockRejectedValueOnce(new Error('Timeout before Stripe received the request'));
    const first = await submit(target, 20, { method: 'stripe_manual' });

    expect(first.status).toBe(200);
    expect((await first.json()).data.refund.status).toBe('pending');
    expect(mocks.refund).toHaveBeenCalledTimes(1);

    const bookingScope = eq(bookingsSchema.id, f.bookingId);
    const paymentScope = eq(paymentsSchema.bookingId, f.bookingId);
    const [before] = await db.select().from(bookingsSchema).where(bookingScope);
    const payments = await db.select().from(paymentsSchema).where(paymentScope).orderBy(paymentsSchema.id);
    const payment = payments.find(row => row.paymentMethod === paymentMethod)!;
    const result = await reversePayment(f.bookingId, payment.id, toProviderRevision(before!.updatedAt));
    if (blocked) {
      expect(result).toMatchObject({ success: false, error: expect.stringContaining('existing refund') });
      expect(await db.select().from(bookingsSchema).where(bookingScope)).toEqual([before]);
      expect(await db.select().from(paymentsSchema).where(paymentScope).orderBy(paymentsSchema.id)).toEqual(payments);
    } else {
      expect(result).toMatchObject({ success: true, data: { paidAmount: 50, balanceDue: 50 } });
      expect(await db.select().from(paymentsSchema).where(paymentScope).orderBy(paymentsSchema.id)).toEqual([
        ...payments,
        expect.objectContaining({ amountMinor: -5000, raw: { source: 'payment_reversal', reversed_payment_id: payment.id } }),
      ]);
    }
  });

  it.each([
    { paymentMethod: 'stripe', processed: 0 },
    { paymentMethod: 'cash', processed: 40 },
  ])('holds same-key dispatch after a committed $paymentMethod reversal and reconciles exact evidence', async ({ paymentMethod, processed }) => {
    const f = await fixture({ stripeMinor: 5000 });
    const target = { bookingId: f.bookingId };
    if (processed) {
      expect((await submit(target, processed)).status).toBe(200);
    }
    const options = { method: 'stripe_manual', key: randomUUID() };
    mocks.refund.mockRejectedValueOnce(new Error('Stripe create timed out'));
    const first = await submit(target, 20, options);

    expect(first.status).toBe(200);

    const pending = (await first.json()).data.refund;

    expect(pending.status).toBe('pending');

    const scope = eq(operations.id, pending.operation_id);
    const [before] = await db.select().from(operations).where(scope);

    expect(before).toMatchObject({ amountMinor: 2000, providerRef: null });

    const [payment] = await db.select().from(paymentsSchema).where(and(
      eq(paymentsSchema.bookingId, f.bookingId),
      eq(paymentsSchema.paymentMethod, paymentMethod),
    ));
    await db.transaction(async (tx) => {
      await tx.insert(paymentsSchema).values({
        ...f.payment(-5000),
        paymentMethod: 'reversal',
        raw: { source: 'payment_reversal', reversed_payment_id: payment!.id },
      });
      await tx.update(bookingsSchema).set({ paidAmount: '50.00', balanceDue: '50.00' }).where(eq(bookingsSchema.id, f.bookingId));
    });

    const retry = await submit(target, 20, options);

    expect(retry.status).toBe(200);
    expect((await retry.json()).data.refund).toEqual(pending);
    expect(mocks.refund).toHaveBeenCalledTimes(1);
    expect(await db.select().from(operations).where(scope)).toEqual([before]);

    const success = await evidence(f, pending.operation_id, 'succeeded', 2000);

    expect((await sendEvidence('refund.updated', success)).status).toBe(200);
    expect(await db.select().from(operations).where(scope)).toEqual([expect.objectContaining({
      id: before!.id,
      amountMinor: 2000,
      providerKey: before!.providerKey,
      status: 'processed',
      providerRef: success.id,
    })]);
  });

  it.each(['webhook', 'retrieval'])('keeps a timed-out reservation pending after unmatched evidence on another payment (%s)', async (source) => {
    const f = await fixture({ totalMinor: 19000, stripeMinor: 10000 });
    const otherCharge = { ...f.charge, id: `${f.chargeId}_other`, payment_intent: `${f.intent}_other`, amount_captured: 9000 };
    await db.update(paymentsSchema).set({
      paymentMethod: 'stripe',
      stripePaymentIntentId: otherCharge.payment_intent,
      stripeChargeId: otherCharge.id,
      raw: { source: 'stripe_webhook', stripe_account: 'acct_fixture', livemode: false },
    }).where(and(eq(paymentsSchema.bookingId, f.bookingId), eq(paymentsSchema.amountMinor, 9000)));
    let otherSnapshot = otherCharge;
    mocks.charge.mockImplementation(async (id: string) => id === otherCharge.id ? otherSnapshot : f.charge);

    const target = { bookingId: f.bookingId };
    const manual = await submit(target, 40);

    expect(manual.status).toBe(200);
    expect((await manual.json()).data.refund.status).toBe('processed');

    const options = { method: 'stripe_manual', key: randomUUID() };
    mocks.refund.mockRejectedValueOnce(new Error('Timeout before Stripe received the request'));
    const first = await submit(target, 70, options);

    expect(first.status).toBe(200);

    const scope = eq(operations.bookingId, f.bookingId);
    const before = await db.select().from(operations).where(scope).orderBy(operations.id);

    expect(before).toMatchObject([
      { status: 'processed', amountMinor: 4000, method: 'cash' },
      { status: 'pending', amountMinor: 7000, stripeChargeId: f.chargeId, providerRef: null },
    ]);

    const pending = (await first.json()).data.refund;

    expect(pending).toMatchObject({ operation_id: before[1]!.id, status: 'pending' });
    expect(mocks.refund).toHaveBeenCalledTimes(1);

    const external = {
      id: `re_${randomUUID()}`,
      amount: 9000,
      status: 'succeeded',
      currency: 'usd',
      charge: otherCharge.id,
      payment_intent: otherCharge.payment_intent,
    };
    const snapshot = { ...otherCharge, amount_refunded: external.amount, refunds: { data: [external], has_more: false } };
    if (source === 'webhook') {
      expect((await sendEvidence('charge.refunded', snapshot)).status).toBe(200);
    } else {
      otherSnapshot = snapshot;
    }

    const retry = await submit(target, 70, options);

    expect(retry.status).toBe(200);
    expect((await retry.json()).data.refund).toEqual(pending);
    expect(mocks.refund).toHaveBeenCalledTimes(1);
    expect(await db.select().from(operations).where(scope).orderBy(operations.id)).toEqual(before);

    const [payment] = await db.select().from(paymentsSchema).where(eq(paymentsSchema.stripeChargeId, otherCharge.id));

    expect(payment?.raw.service_refund_observed).toEqual({ [external.id]: external.amount });
  });

  it('atomically retries a rolled-back receipt and holds unmatched evidence', async () => {
    const f = await fixture({ stripeMinor: 10000 });
    mocks.refund.mockRejectedValue(new Error('Lost response'));
    const key = randomUUID();
    const options = { key, method: 'stripe_automatic' };
    const target = { bookingId: f.bookingId };
    const [a, b] = [await submit(target, 20, options), await submit(target, 30, { ...options, key: randomUUID() })];
    const ids = (await Promise.all([a.json(), b.json()])).map(result => result.data.refund.operation_id as number);
    f.charge.amount_refunded = 2000;
    const success = await evidence(f, ids[0]!, 'succeeded', 2000);
    // A provider-reference uniqueness violation rolls back both the update and the receipt.
    await db.update(operations).set({ providerRef: success.id }).where(eq(operations.id, ids[1]!));
    const eventId = `evt_${randomUUID()}`;

    expect((await sendEvidence('refund.updated', success, eventId)).status).toBe(503);
    expect(await db.select().from(webhookEventsSchema).where(eq(webhookEventsSchema.stripeEventId, eventId))).toHaveLength(0);

    await db.update(operations).set({ providerRef: null }).where(eq(operations.id, ids[1]!));

    expect((await sendEvidence('refund.updated', success, eventId)).status).toBe(200);
    expect((await (await sendEvidence('refund.updated', success, eventId)).json()).data.duplicate).toBe(true);
    expect((await sendEvidence('refund.created', { ...success, status: 'pending' })).status).toBe(200);
    expect((await db.select().from(operations).where(eq(operations.id, ids[0]!)))[0]?.status).toBe('processed');

    const failed = await evidence(f, ids[1]!, 'failed', 3000);

    expect((await sendEvidence('refund.failed', failed)).status).toBe(200);
    expect((await sendEvidence('refund.created', { ...failed, status: 'pending' })).status).toBe(200);
    expect((await db.select().from(operations).where(eq(operations.id, ids[1]!)))[0]?.status).toBe('failed');
    expect((await sendEvidence('charge.refunded', f.charge, undefined, undefined, undefined, Math.floor(Date.now() / 1000) + 1)).status).toBe(200);
    expect((await submit(target, 70)).status).toBe(200);

    expect((await sendEvidence('refund.updated', await evidence(f, ids[0]!, 'succeeded', 1100))).status).toBe(200);

    const preview = await bookingQuote(new Request(`${url}?amount=1&method=cash`), bookingParams(f.bookingId));

    expect((await preview.json()).data.reason).toContain('on hold');
    expect(await getBookingRefundTotals(f.bookingId)).toMatchObject({ data: { totalRefunded: 90, refundCount: 2 } });
  });

  it('holds an unexplained aggregate even when an unrelated failed operation has the same amount', async () => {
    const f = await fixture({ stripeMinor: 10000 });
    mocks.refund.mockRejectedValueOnce(new Error('Lost response'));
    const target = { bookingId: f.bookingId };
    const pending = await submit(target, 30, { method: 'stripe_automatic' });
    const { data } = await pending.json();
    const failed = await evidence(f, data.refund.operation_id, 'failed', 3000);

    expect((await sendEvidence('refund.failed', failed)).status).toBe(200);
    expect((await sendEvidence('charge.refunded', { ...f.charge, amount_refunded: 3000 })).status).toBe(200);

    // The current charge snapshot omits the reported activity. The failed refund cannot explain it.
    const preview = await bookingQuote(new Request(`${url}?amount=1&method=cash`), bookingParams(f.bookingId));

    expect((await preview.json()).data.reason).toContain('on hold');

    const response = await submit(target, 1);

    expect(response.status).toBe(422);
    expect((await response.json()).message).toContain('on hold');
  });

  it.each([null, 'acct_fixture'])('uses valid charge and paginated refund SDK arguments (%s)', async (account) => {
    const f = await fixture({ stripeMinor: 10000, account });
    mocks.charge.mockResolvedValue({ ...f.charge, amount_refunded: 100 });
    const response = await bookingQuote(new Request(`${url}?amount=1&method=cash`), bookingParams(f.bookingId));

    expect((await response.json()).data.reason).toContain('on hold');

    const options = account ? [{ stripeAccount: account }] : [];

    expect(mocks.charge).toHaveBeenCalledWith(f.chargeId, { expand: ['refunds'] }, ...options);
    expect(mocks.listRefunds).toHaveBeenCalledWith({
      charge: f.chargeId,
      created: { lte: expect.any(Number) },
      limit: 100,
    }, ...options);
    expect(mocks.refund).not.toHaveBeenCalled();
  });

  it.each(['succeeded', 'failed'])('holds matching contradictory terminal evidence after %s', async (initial) => {
    const f = await fixture({ stripeMinor: 10000 });
    const target = { bookingId: f.bookingId };
    const scope = { organizationId: f.organizationId, customerId: f.booking.customerId, bookingCode: f.booking.bookingCode! };
    const options = { key: randomUUID(), method: 'stripe_automatic' };
    mocks.refund.mockRejectedValueOnce(new Error('Lost response'));
    const submitResult = await submit(target, 30, options);
    const id = (await submitResult.json()).data.refund.operation_id;
    const terminal = await evidence(f, id, initial, 3000);

    expect((await sendEvidence('refund.updated', terminal)).status).toBe(200);

    const [before] = await db.select().from(operations).where(eq(operations.id, id));

    expect(before?.status).toBe(initial === 'succeeded' ? 'processed' : 'failed');

    expect((await sendEvidence('refund.created', { ...terminal, status: 'pending' })).status).toBe(200);
    expect((await getCanonicalAppointment(scope))?.refund_evidence?.status).not.toBe('reconciliation_hold');

    const opposite = initial === 'succeeded' ? 'failed' : 'succeeded';
    const eventId = `evt_${randomUUID()}`;
    const conflicting = { ...terminal, status: opposite };

    expect((await sendEvidence('refund.updated', conflicting, eventId)).status).toBe(200);
    expect((await sendEvidence('refund.updated', conflicting, eventId)).status).toBe(200);
    expect(await db.select().from(webhookEventsSchema).where(eq(webhookEventsSchema.stripeEventId, eventId))).toHaveLength(1);
    expect((await getCanonicalAppointment(scope))?.refund_evidence).toEqual({ status: 'reconciliation_hold' });
    expect((await submit(target, 1)).status).toBe(422);

    const resumed = await submit(target, 30, options);

    expect((await resumed.json()).data.refund).toMatchObject({ operation_id: id, status: 'pending' });
    expect(mocks.refund).toHaveBeenCalledTimes(1);

    const [after] = await db.select().from(operations).where(eq(operations.id, id));

    expect(after).toEqual(before);
  });

  it('accepts manual Stripe £2 and £3 through both routes against one £5 capture', async () => {
    const f = await fixture({ totalMinor: 500, stripeMinor: 500, currency: 'GBP' });
    let n = 0;
    mocks.refund.mockImplementation(async payload => ({
      ...payload,
      id: `re_partial_${++n}`,
      currency: 'gbp',
      payment_intent: f.intent,
      status: 'succeeded',
    }));
    const options = { method: 'stripe_manual', currency: 'GBP' };

    expect((await submit({ bookingId: f.bookingId }, 2, options)).status).toBe(200);

    f.charge.amount_refunded = 200;

    expect((await submit({ cancellationId: f.cancellationId }, 3, options)).status).toBe(200);

    f.charge.amount_refunded = 500;

    expect((await submit({ bookingId: f.bookingId }, 0.01, options)).status).toBe(422);
    expect(mocks.refund).toHaveBeenCalledTimes(2);

    const rows = await db.select().from(operations).where(eq(operations.bookingId, f.bookingId)).orderBy(operations.id);

    expect(rows.map(row => [row.amountMinor, row.currency, row.status])).toEqual([[200, 'GBP', 'processed'], [300, 'GBP', 'processed']]);

    const [booking] = await db.select().from(bookingsSchema).where(eq(bookingsSchema.id, f.bookingId));

    expect(booking).toMatchObject({ status: 'confirmed', paidAmount: '5.00' });
  });

  it('preserves the terminal webhook outcome when a saved refund refresh overlaps it', async () => {
    const f = await fixture({ stripeMinor: 10000 });
    const target = { bookingId: f.bookingId };
    const options = { method: 'stripe_automatic', key: randomUUID() };
    mocks.refund.mockRejectedValueOnce(new Error('Lost response'));
    const initial = await submit(target, 30, options);
    const id = (await initial.json()).data.refund.operation_id;
    const refund = await evidence(f, id, 'pending', 3000);

    expect((await sendEvidence('refund.created', refund)).status).toBe(200);

    mocks.retrieveRefund.mockImplementationOnce(async () => {
      expect((await sendEvidence('refund.updated', { ...refund, status: 'succeeded' })).status).toBe(200);

      return { ...refund, charge: f.charge };
    });
    const repeat = await submit(target, 30, options);

    expect((await repeat.json()).data.refund.status).toBe('processed');
    expect(mocks.refund).toHaveBeenCalledTimes(1);

    const [current] = await db.select().from(operations).where(eq(operations.id, id));

    expect(current).toMatchObject({ providerRef: refund.id, status: 'processed' });
  });

  it.each(['succeeded', 'failed', 'canceled', 'unavailable', 'wrong_mode', 'wrong_amount'])(
    'refreshes a saved pending provider identity without recreating it (%s)',
    async (scenario) => {
      const f = await fixture({ stripeMinor: 10000 });
      const target = { bookingId: f.bookingId };
      const options = { method: 'stripe_automatic', key: randomUUID() };
      mocks.refund.mockRejectedValueOnce(new Error('Lost response'));
      const initial = await submit(target, 30, options);
      const id = (await initial.json()).data.refund.operation_id;
      const refund = await evidence(f, id, 'pending', 3000);

      expect((await sendEvidence('refund.created', refund)).status).toBe(200);

      const quote = async () => {
        const response = await bookingQuote(new Request(`${url}?amount=100&method=cash`), bookingParams(f.bookingId));
        return (await response.json()).data;
      };

      expect(await quote()).toMatchObject({ can_refund: false, max_refundable: 70 });

      if (scenario === 'unavailable') {
        mocks.retrieveRefund.mockRejectedValueOnce(new Error('Unavailable'));
      } else {
        mocks.retrieveRefund.mockResolvedValueOnce({
          ...refund,
          status: ['wrong_mode', 'wrong_amount'].includes(scenario) ? 'succeeded' : scenario,
          amount: scenario === 'wrong_amount' ? 2999 : 3000,
          charge: { ...f.charge, livemode: scenario === 'wrong_mode' },
        });
      }
      await submit(target, 30, options);

      expect(mocks.retrieveRefund).toHaveBeenCalledWith(refund.id, { expand: ['charge'] }, { stripeAccount: 'acct_fixture' });
      expect(mocks.refund).toHaveBeenCalledTimes(1);

      const [current] = await db.select().from(operations).where(eq(operations.id, id));

      expect(current).toMatchObject({
        providerRef: refund.id,
        status: scenario === 'succeeded' ? 'processed' : ['failed', 'canceled'].includes(scenario) ? 'failed' : 'pending',
      });

      if (scenario === 'succeeded') {
        f.charge.amount_refunded = 3000;

        expect(await quote()).toMatchObject({ can_refund: false, max_refundable: 70 });
        expect((await submit(target, 70.01)).status).toBe(422);
      } else if (scenario === 'failed' || scenario === 'canceled') {
        mocks.charge.mockResolvedValueOnce({ ...f.charge, amount_refunded: 3000, refunds: { data: [refund], has_more: false } });

        expect(await quote()).toMatchObject({ can_refund: false, max_refundable: 0 });
        expect(await quote()).toMatchObject({ can_refund: true, max_refundable: 100 });
        expect((await submit(target, 100)).status).toBe(200);
      } else {
        expect(await quote()).toMatchObject({ can_refund: false, max_refundable: 70 });
      }
    },
  );

  it.each(['failed', 'canceled'])('releases an observed pending refund after exact %s evidence and charge corroboration', async (status) => {
    const f = await fixture({ stripeMinor: 10000 });
    const target = { bookingId: f.bookingId };
    mocks.refund.mockRejectedValueOnce(new Error('Lost response'));
    const pending = await submit(target, 30, { method: 'stripe_automatic' });
    const id = (await pending.json()).data.refund.operation_id;
    const refund = await evidence(f, id, 'pending', 3000);
    const snapshot = { ...f.charge, amount_refunded: 3000, refunds: { data: [refund], has_more: false } };
    const quote = () => bookingQuote(new Request(`${url}?amount=100&method=cash`), bookingParams(f.bookingId));

    expect((await sendEvidence('charge.refunded', snapshot)).status).toBe(200);
    expect((await (await quote()).json()).data.reason).toContain('on hold');
    expect((await sendEvidence('refund.updated', { ...refund, status })).status).toBe(200);

    mocks.charge.mockResolvedValueOnce(snapshot);

    expect((await (await quote()).json()).data.reason).toContain('on hold');

    expect((await (await quote()).json()).data).toMatchObject({ can_refund: true, max_refundable: 100 });
    expect((await submit(target, 100)).status).toBe(200);
    expect(await getBookingRefundTotals(f.bookingId)).toMatchObject({ data: { totalRefunded: 100, refundCount: 1 } });
  });

  it.each(['complete', 'missing', 'paginated'])('releases an aggregate-first hold with matching individual evidence (%s list)', async (list) => {
    const f = await fixture({ stripeMinor: 10000 });
    const target = { bookingId: f.bookingId };
    const options = { method: 'stripe_automatic' };
    const first = await submit(target, 10, options);
    const earlier = { ...await evidence(f, (await first.json()).data.refund.operation_id, 'succeeded', 1000), created: aggregateCreated - 2 };

    expect((await sendEvidence('refund.updated', earlier)).status).toBe(200);

    f.charge.amount_refunded = 1000;

    mocks.refund.mockRejectedValueOnce(new Error('Timeout after provider acceptance'));
    const pending = await submit(target, 30, options);
    const { data } = await pending.json();
    const id = data.refund.operation_id as number;
    const success = { ...await evidence(f, id, 'succeeded', 3000), created: aggregateCreated };
    const requestKey = `service-refund-${success.metadata.service_refund_reference}`;

    f.charge.amount_refunded = 4000;
    const aggregate = {
      ...f.charge,
      ...(list === 'complete' ? { refunds: { data: [success, earlier], has_more: false } } : {}),
      ...(list === 'paginated' ? { refunds: { data: [success], has_more: true } } : {}),
    };
    mocks.listRefunds.mockImplementation(async function* () {
      yield success;
      yield earlier;
    });

    expect((await sendEvidence('charge.refunded', aggregate, undefined, 'acct_fixture', list === 'missing' ? requestKey : undefined)).status).toBe(200);

    if (list === 'complete') {
      expect(mocks.listRefunds).not.toHaveBeenCalled();
    } else {
      expect(mocks.listRefunds).toHaveBeenCalledWith(
        { charge: f.chargeId, created: { lte: aggregateCreated }, limit: 100 },
        { stripeAccount: 'acct_fixture' },
      );
    }

    expect((await db.select().from(operations).where(eq(operations.id, id)))[0]?.status).toBe('pending');

    const quote = () => bookingQuote(new Request(`${url}?amount=60&method=cash`), bookingParams(f.bookingId));

    expect((await (await quote()).json()).data.reason).toContain('on hold');
    expect((await submit(target, 60)).status).toBe(422);

    expect((await sendEvidence('refund.updated', success)).status).toBe(200);
    expect((await (await quote()).json()).data).toMatchObject({ can_refund: true, max_refundable: 60 });
    expect((await submit(target, 60)).status).toBe(200);
    expect(await getBookingRefundTotals(f.bookingId)).toMatchObject({ data: { totalRefunded: 100, refundCount: 3 } });
  });

  it.each([false, true])('keeps an unexplained aggregate on hold after an unrelated equal refund succeeds (identified: %s)', async (identified) => {
    const f = await fixture({ stripeMinor: 10000 });
    mocks.refund.mockRejectedValueOnce(new Error('Lost response'));
    const target = { bookingId: f.bookingId };
    const pending = await submit(target, 30, { method: 'stripe_automatic' });
    const { data } = await pending.json();
    const id = data.refund.operation_id as number;

    const external = await evidence(f, id, 'succeeded', 3000);
    const unrelated = { ...await evidence(f, id, 'succeeded', 3000), created: aggregateCreated };
    // A delayed aggregate lookup can already see a same-second replacement.
    mocks.listRefunds.mockReturnValue([unrelated]);
    const aggregate = {
      ...f.charge,
      amount_refunded: 3000,
      ...(identified ? { refunds: { data: [{ ...external, metadata: {} }], has_more: false } } : {}),
    };

    expect((await sendEvidence('charge.refunded', aggregate)).status).toBe(200);
    expect((await db.select().from(operations).where(eq(operations.id, id)))[0]?.status).toBe('pending');

    const preview = () => bookingQuote(new Request(`${url}?amount=1&method=cash`), bookingParams(f.bookingId));

    expect((await (await preview()).json()).data.reason).toContain('on hold');

    // The current snapshot now includes only the later, individually identified refund.
    f.charge.amount_refunded = 3000;

    expect((await sendEvidence('refund.updated', unrelated)).status).toBe(200);
    expect((await db.select().from(operations).where(eq(operations.id, id)))[0]?.status).toBe('processed');
    expect((await (await preview()).json()).data.reason).toContain('on hold');

    const response = await submit(target, 1);

    expect(response.status).toBe(422);
    expect((await response.json()).message).toContain('on hold');
  });

  it.each(['missing', 'paginated'])('keeps a delayed aggregate on hold after an unrelated equal refund succeeds (%s list)', async (list) => {
    const f = await fixture({ stripeMinor: 10000 });
    const target = { bookingId: f.bookingId };
    const pending = await submit(target, 30, { method: 'stripe_automatic' });
    const id = (await pending.json()).data.refund.operation_id;
    const success = { ...await evidence(f, id, 'succeeded', 3000), created: aggregateCreated + 1 };
    const external = { ...await evidence(f, id, 'succeeded', 3000), metadata: {} };
    const quote = () => bookingQuote(new Request(`${url}?amount=1&method=cash`), bookingParams(f.bookingId));

    expect((await sendEvidence('refund.updated', success)).status).toBe(200);

    f.charge.amount_refunded = 3000;

    expect((await (await quote()).json()).data.can_refund).toBe(true);
    expect((await sendEvidence('charge.refunded', {
      ...f.charge,
      ...(list === 'paginated' ? { refunds: { data: [external], has_more: true } } : {}),
    })).status).toBe(200);

    expect(mocks.listRefunds).toHaveBeenCalledWith(
      { charge: f.chargeId, created: { lte: aggregateCreated }, limit: 100 },
      { stripeAccount: 'acct_fixture' },
    );
    expect((await (await quote()).json()).data.reason).toContain('on hold');

    const rejected = await submit(target, 1);

    expect(rejected.status).toBe(422);
    expect((await rejected.json()).message).toContain('on hold');
  });

  it.each(['missing', 'paginated'])('attributes same-second charge retrieval before the individual webhook (%s)', async (list) => {
    const f = await fixture({ stripeMinor: 10000 });
    const target = { bookingId: f.bookingId };
    mocks.refund.mockRejectedValueOnce(new Error('Timeout after provider acceptance'));
    const pending = await submit(target, 30, { method: 'stripe_automatic' });
    const { data } = await pending.json();
    const now = Date.now();
    const success = {
      ...await evidence(f, data.refund.operation_id, 'succeeded', 3000),
      created: Math.floor(now / 1000),
    };
    f.charge.amount_refunded = 3000;
    mocks.charge.mockResolvedValueOnce({
      ...f.charge,
      ...(list === 'paginated' ? { refunds: { data: [], has_more: true } } : {}),
    });
    mocks.listRefunds.mockReturnValueOnce([success]);
    const quote = () => bookingQuote(new Request(`${url}?amount=70&method=cash`), bookingParams(f.bookingId));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      expect((await (await quote()).json()).data.reason).toContain('on hold');
    } finally {
      clock.mockRestore();
    }

    expect(mocks.listRefunds).toHaveBeenCalledWith(
      { charge: f.chargeId, created: { lte: success.created }, limit: 100 },
      { stripeAccount: 'acct_fixture' },
    );
    expect((await sendEvidence('refund.updated', success)).status).toBe(200);
    expect((await (await quote()).json()).data).toMatchObject({ can_refund: true, max_refundable: 70 });
    expect((await submit(target, 70)).status).toBe(200);
  });

  it.each([
    { status: 'succeeded', entryPoint: 'quote' },
    { status: 'failed', entryPoint: 'submission' },
  ])('keeps incomplete charge evidence from a $entryPoint after exact $status evidence', async ({ status, entryPoint }) => {
    const f = await fixture({ stripeMinor: 10000 });
    const target = { bookingId: f.bookingId };
    const cancellation = { cancellationId: f.cancellationId };
    mocks.refund.mockRejectedValueOnce(new Error('Timeout after provider acceptance'));
    const pending = await submit(target, 30, { method: 'stripe_automatic' });
    const id = (await pending.json()).data.refund.operation_id;
    const quoteRequest = () => new Request(`${url}?amount=70&method=cash`);
    const quote = () => bookingQuote(quoteRequest(), bookingParams(f.bookingId));

    f.charge.amount_refunded = 3000;
    mocks.listRefunds.mockImplementationOnce(() => {
      throw new Error('Provider lookup timed out');
    });
    if (entryPoint === 'quote') {
      expect((await (await quote()).json()).data.reason).toContain('on hold');
    } else {
      const rejected = await submit(cancellation, 70);

      expect(rejected.status).toBe(422);
      expect((await rejected.json()).message).toContain('on hold');
    }

    const readPayment = async () => {
      const [payment] = await db.select().from(paymentsSchema).where(eq(paymentsSchema.stripeChargeId, f.chargeId));
      return payment!.raw;
    };
    const original = (await readPayment()).service_refund_retrieval;

    expect(original).toMatchObject({
      cutoff: expect.any(Number),
      snapshot: { id: f.chargeId, amount_refunded: 3000 },
    });

    const terminal = { ...await evidence(f, id, status, 3000), created: (original as { cutoff: number }).cutoff };

    expect((await sendEvidence('refund.updated', terminal)).status).toBe(200);

    f.charge.amount_refunded = status === 'succeeded' ? 3000 : 0;
    mocks.listRefunds.mockReturnValue([terminal]);
    mocks.charge.mockClear();
    mocks.listRefunds.mockClear();

    expect((await (await quote()).json()).data.reason).toContain('on hold');

    const preview = await cancellationQuote(quoteRequest(), cancellationParams(f.cancellationId));

    expect((await preview.json()).data.reason).toContain('on hold');

    for (const route of [target, cancellation]) {
      const rejected = await submit(route, 70);

      expect(rejected.status).toBe(422);
      expect((await rejected.json()).message).toContain('on hold');
    }

    expect(mocks.listRefunds).not.toHaveBeenCalled();
    expect(mocks.charge).not.toHaveBeenCalled();
    expect((await readPayment()).service_refund_retrieval).toEqual(original);

    const history = await db.select().from(operations).where(eq(operations.bookingId, f.bookingId));

    expect(history).toMatchObject([{ id, status: status === 'succeeded' ? 'processed' : 'failed', providerRef: terminal.id }]);
  });

  it('does not let an unrelated equal refund clear a saved charge retrieval hold', async () => {
    const f = await fixture({ stripeMinor: 10000 });
    const target = { bookingId: f.bookingId };
    const pending = await submit(target, 30, { method: 'stripe_automatic' });
    const id = (await pending.json()).data.refund.operation_id;
    const now = Date.now();
    const external = {
      ...await evidence(f, id, 'succeeded', 3000),
      metadata: {},
      created: Math.floor(now / 1000),
    };
    const unrelated = {
      ...await evidence(f, id, 'succeeded', 3000),
      created: external.created,
    };

    f.charge.amount_refunded = 3000;
    mocks.listRefunds.mockImplementationOnce(() => {
      throw new Error('Provider lookup timed out');
    });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      expect((await submit(target, 1)).status).toBe(422);
    } finally {
      clock.mockRestore();
    }

    // Stripe's refund list still contains the original refund after it fails,
    // even when the current charge total only reflects the replacement.
    expect((await sendEvidence('refund.updated', unrelated)).status).toBe(200);

    mocks.listRefunds.mockReturnValue([unrelated, { ...external, status: 'failed' }]);
    const preview = await bookingQuote(new Request(`${url}?amount=1&method=cash`), bookingParams(f.bookingId));

    expect((await preview.json()).data.reason).toContain('on hold');
    expect((await submit(target, 1)).status).toBe(422);
  });

  it.each(['succeeded', 'failed'])('keeps the signed aggregate evidence and holds the balance after an incomplete lookup (%s)', async (status) => {
    const f = await fixture({ stripeMinor: 10000 });
    const target = { bookingId: f.bookingId };
    mocks.refund.mockRejectedValueOnce(new Error('Timeout after provider acceptance'));
    const pending = await submit(target, 30, { method: 'stripe_automatic' });
    const { data } = await pending.json();
    const success = {
      ...await evidence(f, data.refund.operation_id, status, 3000),
      created: aggregateCreated - 1,
    };
    const snapshot = { ...f.charge, amount_refunded: 3000 };
    const eventId = `evt_${randomUUID()}`;
    mocks.listRefunds.mockImplementationOnce(() => {
      throw new Error('Provider lookup timed out');
    });
    const deliver = () => sendEvidence('charge.refunded', snapshot, eventId);

    expect((await deliver()).status).toBe(200);

    const [receipt] = await db.select().from(webhookEventsSchema).where(eq(webhookEventsSchema.stripeEventId, eventId));

    expect(receipt).toMatchObject({ raw: { data: { object: { id: f.chargeId, amount_refunded: 3000 } } } });

    // The next live snapshot omits the activity from the original event.
    const quote = () => bookingQuote(new Request(`${url}?amount=70&method=cash`), bookingParams(f.bookingId));

    expect((await (await quote()).json()).data.reason).toContain('on hold');
    expect((await submit(target, 70)).status).toBe(422);

    f.charge.amount_refunded = status === 'succeeded' ? 3000 : 0;

    expect((await sendEvidence('refund.updated', success)).status).toBe(200);
    expect((await (await quote()).json()).data.reason).toContain('on hold');
    expect((await (await deliver()).json()).data.duplicate).toBe(true);
    expect(mocks.listRefunds).toHaveBeenCalledTimes(1);
    expect((await submit(target, 70)).status).toBe(422);
    expect((await submit({ cancellationId: f.cancellationId }, 70)).status).toBe(422);
    expect((await db.select().from(operations).where(eq(operations.bookingId, f.bookingId)))).toHaveLength(1);
  });

  it.each(['quote', 'submission'])('persists unexplained charge retrieval evidence from a %s', async (entryPoint) => {
    const f = await fixture({ stripeMinor: 10000 });
    const target = { bookingId: f.bookingId };
    const quote = () => bookingQuote(new Request(`${url}?amount=10&method=cash`), bookingParams(f.bookingId));
    f.charge.amount_refunded = 1000;
    if (entryPoint === 'quote') {
      expect((await (await quote()).json()).data.reason).toContain('on hold');
    } else {
      const rejected = await submit(target, 10);

      expect(rejected.status).toBe(422);
      expect((await rejected.json()).message).toContain('on hold');
    }

    f.charge.amount_refunded = 0;

    expect((await (await quote()).json()).data.reason).toContain('on hold');
    expect((await submit(target, 10)).status).toBe(422);
    expect(await db.select().from(operations).where(eq(operations.bookingId, f.bookingId))).toHaveLength(0);
  });

  it('holds unknown Stripe accounts and unexplained provider activity', async () => {
    const f = await fixture({ stripeMinor: 10000 });
    f.charge.amount_refunded = 100;

    expect((await (await submit({ bookingId: f.bookingId }, 10)).json()).message).toContain('on hold');

    f.charge.amount_refunded = 0;
    await db.update(paymentsSchema).set({ raw: { source: 'stripe_webhook' } }).where(eq(paymentsSchema.bookingId, f.bookingId));
    mocks.charge.mockClear();

    expect((await (await submit({ bookingId: f.bookingId }, 10)).json()).message).toContain('on hold');
    expect(mocks.charge).not.toHaveBeenCalled();
  });
});
