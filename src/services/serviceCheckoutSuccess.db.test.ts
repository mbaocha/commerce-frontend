import { randomUUID } from 'node:crypto';

import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { POST } from '@/app/api/internal/payments/webhook/route';
import { connection, db } from '@/libs/DB';
import {
  bookingsSchema,
  cancellationsSchema,
  idempotencyRecordsSchema,
  organizationsSchema,
  paymentsSchema,
  staffSchema,
  webhookEventsSchema,
} from '@/models/Schema';

import { createBooking, quoteExactServiceBooking } from './bookings';
import { cancelAppointmentByCode, getCanonicalCancellationQuote } from './cancelAppointment';
import { createBookingPaymentIntent, fingerprintPaymentIntentRequest, PAYMENT_INTENT_OPERATION, paymentIntentScopeKey } from './createBookingPaymentIntent';
import { createCustomerOnly } from './customers';
import { getPaymentUrl, recoverPaymentUrl } from './paymentUrl';
import { processRefund } from './refund/RefundService';
import { findAvailableServiceSlots } from './serviceAvailability';
import { createServiceBookingDbFixture } from './serviceBookingDbFixture';
import { reconcileCancelledCheckoutSessions, reconcileServiceCheckoutHolds } from './serviceCheckoutExpiry';

const stripe = vi.hoisted(() => ({
  constructEvent: vi.fn(),
  create: vi.fn(),
  retrieve: vi.fn(),
  list: vi.fn(),
  charge: vi.fn(),
  refund: vi.fn(),
  expire: vi.fn(),
  account: vi.fn(),
}));
vi.mock('stripe', () => ({
  default: Object.assign(vi.fn().mockImplementation(() => ({
    accounts: { retrieve: stripe.account },
    webhooks: { constructEvent: stripe.constructEvent },
    checkout: { sessions: { create: stripe.create, retrieve: stripe.retrieve, expire: stripe.expire } },
    events: { list: stripe.list },
    charges: { retrieve: stripe.charge },
    refunds: { create: stripe.refund },
  })), { createFetchHttpClient: vi.fn(), errors: { StripeInvalidRequestError: class extends Error {} } }),
}));

const isolatedDatabase = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && /^dialogcart_test[a-z0-9_]*$/.test(process.env.DB_NAME ?? '')
  && process.env.DB_HOST?.startsWith('/');

describe.skipIf(!isolatedDatabase)('linked Checkout success recovery in isolated PostgreSQL', () => {
  const organizations: number[] = [];
  const eventIds: string[] = [];

  beforeEach(() => {
    Object.values(stripe).forEach(mock => mock.mockReset());
    stripe.account.mockImplementation(async id => ({
      id,
      charges_enabled: true,
      capabilities: { card_payments: 'active' },
      business_profile: { name: 'Checkout test fixture' },
    }));
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://fixture.invalid');
  });

  afterEach(() => vi.unstubAllEnvs());

  afterAll(async () => {
    try {
      for (const eventId of eventIds) {
        await db.delete(webhookEventsSchema).where(eq(webhookEventsSchema.stripeEventId, eventId));
      }
      for (const id of organizations) {
        await db.delete(bookingsSchema).where(eq(bookingsSchema.organizationId, id));
        await db.delete(organizationsSchema).where(eq(organizationsSchema.id, id));
      }
    } finally {
      await connection.end();
    }
  });

  async function fixture({ late = false, account = 'acct_fixture' as string | null } = {}) {
    const { payload, staff, options } = await createServiceBookingDbFixture(organizations, 5);
    const { organizationId } = payload;
    await db.update(organizationsSchema).set({ stripeConnectAccountId: account, country: 'US', timezone: 'UTC' })
      .where(eq(organizationsSchema.id, organizationId));
    const { booking } = await createBooking({ ...payload, staffId: staff[0]!.id }, options);
    const condition = eq(bookingsSchema.id, booking.id);
    const suffix = randomUUID();
    const metadata = { booking_id: String(booking.id), booking_type: 'service' };
    const intent = {
      id: `pi_${suffix}`,
      object: 'payment_intent',
      status: 'succeeded',
      metadata,
      livemode: false,
      amount: 500,
      amount_received: 500,
      currency: 'usd',
      latest_charge: `ch_${suffix}`,
    };
    const created = Math.floor(Date.now() / 1000) - 120;
    const event = {
      id: `evt_${suffix}`,
      type: 'payment_intent.succeeded',
      livemode: false,
      ...(account ? { account } : {}),
      created: created + (late ? 80 : 20),
      data: { object: intent },
    };
    eventIds.push(event.id);
    const session = {
      id: `cs_${suffix}`,
      created,
      mode: 'payment',
      metadata,
      livemode: false,
      status: 'complete',
      payment_status: 'paid',
      payment_intent: intent.id,
      amount_total: 500,
      currency: 'usd',
    };
    const url = 'https://checkout.fixture.invalid';
    if (account) {
      stripe.create.mockResolvedValue({ ...session, url, status: 'open', payment_status: 'unpaid', expires_at: Math.floor(Date.now() / 1000) + 3600 });

      expect(await createBookingPaymentIntent({
        organizationId,
        bookingId: booking.id,
        requestedAmount: 5,
        overrideCurrency: 'usd',
        method: 'stripe',
      })).toMatchObject({ ok: true });
    } else {
      // Historical platform Checkout already issued before strict Connect readiness.
      const [legacy] = await db.select().from(bookingsSchema).where(condition);
      await db.transaction(async (tx) => {
        await tx.update(bookingsSchema).set({
          meta: { ...legacy!.meta, checkout_issuance_started: true, payment_reference: { checkout_session_id: session.id, stripe_account: null, payment_url: url } },
        }).where(condition);
        await tx.insert(idempotencyRecordsSchema).values({
          organizationId,
          operation: PAYMENT_INTENT_OPERATION,
          idempotencyKey: paymentIntentScopeKey(organizationId, booking.id),
          requestFingerprint: fingerprintPaymentIntentRequest({
            organizationId,
            bookingId: booking.id,
            amountInMinor: 500,
            currency: 'usd',
            bookingType: 'service',
          }),
          status: 'completed',
          response: { payment_url: url },
        });
      });

      expect(stripe.create).not.toHaveBeenCalled();
    }
    const [original] = await db.select().from(bookingsSchema).where(condition);
    await db.update(bookingsSchema).set({
      meta: { ...original!.meta, hold_expires_at: new Date((created + 60) * 1000).toISOString() },
    }).where(condition);
    await db.update(staffSchema).set({ isAvailable: false }).where(eq(staffSchema.id, staff[1]!.id));

    stripe.retrieve.mockResolvedValue(session);
    stripe.list.mockResolvedValue({ data: [event], has_more: false });
    stripe.constructEvent.mockReturnValue(event);
    stripe.charge.mockResolvedValue({
      id: intent.latest_charge,
      payment_intent: intent.id,
      livemode: false,
      amount: 500,
      currency: 'usd',
      paid: true,
      captured: true,
      refunded: false,
      amount_refunded: 0,
    });

    const sweep = () => reconcileServiceCheckoutHolds({ afterId: booking.id - 1, limit: 1 });
    const webhook = () => POST(new Request('http://localhost/api/internal/payments/webhook', {
      method: 'POST',
      headers: { 'stripe-signature': 'sig_fixture' },
      body: '{}',
    }));

    async function assertState(status: string, credited: boolean, evidence: boolean) {
      const [row] = await db.select().from(bookingsSchema).where(condition);
      const payments = await db.select().from(paymentsSchema).where(eq(paymentsSchema.bookingId, booking.id));
      const receipts = await db.select().from(webhookEventsSchema).where(eq(webhookEventsSchema.stripeEventId, event.id));

      expect(row).toMatchObject({
        startsAt: original!.startsAt,
        endsAt: original!.endsAt,
        status,
        paidAmount: credited ? '5.00' : '0.00',
        balanceDue: credited ? (Number(original!.totalAmount) - 5).toFixed(2) : original!.balanceDue,
      });
      expect(row?.meta?.payment_events ?? []).toHaveLength(credited ? 1 : 0);
      expect(payments).toHaveLength(evidence ? 1 : 0);
      expect(receipts).toHaveLength(evidence ? 1 : 0);

      if (evidence) {
        expect(payments[0]?.stripePaymentIntentId).toBe(intent.id);
        expect(payments[0]?.stripeChargeId).toBe(intent.latest_charge);
        expect(payments[0]?.raw.reconciliation_required).toBe(credited ? undefined : true);
      }
    }

    async function assertCapacity(available: boolean) {
      const offers = await findAvailableServiceSlots({
        organizationId,
        serviceId: payload.itemId,
        dateString: payload.startTime.toISOString().slice(0, 10),
        date: undefined,
      });
      if (!('data' in offers)) {
        throw new Error(offers.violation.message);
      }

      expect(offers.data.available_slots.some(slot =>
        new Date(slot.start_time) < payload.expectedEndTime && payload.startTime < new Date(slot.end_time),
      )).toBe(available);
    }

    return { payload, booking, session, event, sweep, webhook, assertState, assertCapacity };
  }

  it('sets up checkout for a customer with no email or phone', async () => {
    const { payload, staff, options } = await createServiceBookingDbFixture(organizations, 5);
    const { organizationId } = payload;
    await db.update(organizationsSchema).set({ stripeConnectAccountId: 'acct_fixture', country: 'US', timezone: 'UTC' })
      .where(eq(organizationsSchema.id, organizationId));
    const customer = await createCustomerOnly({ organization_id: organizationId, name: 'Alex', contactless: true });
    const { booking } = await createBooking({ ...payload, customerId: customer!.id, contactPhone: '+447700900003', staffId: staff[0]!.id }, options);
    const url = 'https://checkout.fixture.invalid';
    stripe.create.mockResolvedValue({
      id: `cs_${randomUUID()}`,
      url,
      mode: 'payment',
      metadata: { booking_id: String(booking.id), booking_type: 'service' },
      livemode: false,
      status: 'open',
      payment_status: 'unpaid',
      payment_intent: null,
      amount_total: 500,
      currency: 'usd',
      created: Math.floor(Date.now() / 1000),
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    });

    expect(await createBookingPaymentIntent({ organizationId, bookingId: booking.id, requestedAmount: 5, overrideCurrency: 'usd', method: 'stripe' }))
      .toMatchObject({ ok: true });
    expect(stripe.create).toHaveBeenCalledOnce();
    expect(JSON.stringify(stripe.create.mock.calls)).not.toContain('+447700900003');
  });

  it('recovers missed delivery on the second provider page and accepts a later signed duplicate', async () => {
    const f = await fixture();
    stripe.list.mockResolvedValueOnce({
      data: [{ ...f.event, id: 'evt_unrelated', data: { object: { ...f.event.data.object, id: 'pi_unrelated' } } }],
      has_more: true,
    });

    expect(await f.sweep()).toMatchObject({ recovered: 1, expired: 0 });
    expect(stripe.list).toHaveBeenNthCalledWith(2, {
      type: 'payment_intent.succeeded',
      created: { gte: f.session.created },
      limit: 100,
      starting_after: 'evt_unrelated',
    }, { stripeAccount: 'acct_fixture' });
    expect(stripe.charge).toHaveBeenCalledWith(f.event.data.object.latest_charge, {}, { stripeAccount: 'acct_fixture' });

    await f.assertState('confirmed', true, true);

    expect((await (await f.webhook()).json()).data).toEqual({ received: true, duplicate: true });

    await f.assertState('confirmed', true, true);
  });

  it('leaves an already credited signed success alone', async () => {
    const f = await fixture();

    expect((await (await f.webhook()).json()).data).toEqual({ received: true, duplicate: false });
    expect(await f.sweep()).toMatchObject({ recovered: 0 });
    expect(stripe.retrieve).not.toHaveBeenCalledWith(f.session.id, {}, { stripeAccount: 'acct_fixture' });

    await f.assertState('confirmed', true, true);
  });

  it('converges when signed delivery overlaps scheduled discovery', async () => {
    const f = await fixture();
    let sweep: ReturnType<typeof f.sweep> | undefined;
    let webhook: Promise<Response> | undefined;
    try {
      await db.transaction(async (tx) => {
        await tx.select({ id: bookingsSchema.id }).from(bookingsSchema)
          .where(eq(bookingsSchema.id, f.booking.id)).for('update');

        sweep = f.sweep();
        const sweepPid = await vi.waitFor(async () => {
          await tx.execute(sql`SELECT pg_stat_clear_snapshot()`);
          const { rows } = await tx.execute<{ pid: number }>(sql`
            SELECT pid FROM pg_stat_activity
            WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))
              AND query ILIKE '%from "bookings"%for update%'
          `);

          expect(rows).toHaveLength(1);

          return rows[0]!.pid;
        }, { timeout: 2000 });

        // The sweep holds the event receipt while it waits for the booking.
        webhook = f.webhook();
        await vi.waitFor(async () => {
          await tx.execute(sql`SELECT pg_stat_clear_snapshot()`);
          const { rows } = await tx.execute(sql`
            SELECT EXISTS (
              SELECT 1 FROM pg_stat_activity
              WHERE ${sweepPid}::integer = ANY(pg_blocking_pids(pid))
                AND query ILIKE 'insert into "webhook_events"%'
            ) AS blocked
          `);

          expect(rows[0]?.blocked).toBe(true);
        }, { timeout: 1000 });
      });
    } finally {
      // Drain both paths after the booking lock is released, even if polling fails.
      await Promise.allSettled([sweep, webhook]);
    }

    expect(await sweep).toMatchObject({ recovered: 1, expired: 0, failed: 0 });

    const response = await webhook!;

    expect(response.status).toBe(200);
    expect((await response.json()).data).toEqual({ received: true, duplicate: true });

    await f.assertState('confirmed', true, true);
  });

  it('retries safely after losing the result of a committed sweep transaction', async () => {
    const f = await fixture({ account: null });
    const transaction = db.transaction.bind(db);
    const loseResponse = vi.spyOn(db, 'transaction').mockImplementationOnce(async (...args) => {
      await transaction(...args);
      throw new Error('commit response lost');
    });
    try {
      expect(await f.sweep()).toMatchObject({ failed: 1 });
    } finally {
      loseResponse.mockRestore();
    }

    expect(stripe.list).toHaveBeenCalledWith(expect.any(Object));

    await f.assertState('confirmed', true, true);
    stripe.retrieve.mockClear();

    expect(await f.sweep()).toMatchObject({ recovered: 0 });
    expect(stripe.retrieve).not.toHaveBeenCalledWith(f.session.id);
    expect((await (await f.webhook()).json()).data).toEqual({ received: true, duplicate: true });

    await f.assertState('confirmed', true, true);
  });

  it.each([
    ['evidence-only retry', 'matching', true],
    ['evidence-only retry', 'charge mismatch', true],
    ['evidence-only retry', 'refunded', true],
    ['first delivery', 'charge mismatch', false],
    ['first delivery', 'refunded', false],
  ] as const)(
    'checks %s with %s Charge evidence',
    async (_delivery, evidence, hasPriorEvidence) => {
      const f = await fixture();
      if (hasPriorEvidence) {
        stripe.retrieve.mockResolvedValueOnce({ ...f.session, payment_intent: 'pi_unverified' });

        expect((await f.webhook()).status).toBe(200);

        await f.assertState('pending', false, true);
      }
      if (evidence !== 'matching') {
        stripe.charge.mockResolvedValue({
          id: evidence === 'charge mismatch' ? 'ch_other' : f.event.data.object.latest_charge,
          payment_intent: f.event.data.object.id,
          livemode: false,
          amount: 500,
          currency: 'usd',
          paid: true,
          captured: true,
          refunded: evidence === 'refunded',
          amount_refunded: evidence === 'refunded' ? 500 : 0,
        });
      }
      const recorded = hasPriorEvidence || evidence === 'refunded';

      expect(await f.sweep()).toMatchObject({ recovered: 0, expired: 0, failed: 0 });

      await f.assertState('pending', false, recorded);
      await f.assertCapacity(false);

      expect(await f.sweep()).toMatchObject({ recovered: 0, expired: 0, failed: 0 });

      if (recorded) {
        expect((await (await f.webhook()).json()).data).toEqual({ received: true, duplicate: true });
      }
      await f.assertState('pending', false, recorded);
      await f.assertCapacity(false);
    },
  );

  it.each(['matching', 'mismatched'] as const)(
    'checks late success with a %s Charge and keeps capacity occupied',
    async (charge) => {
      const f = await fixture({ late: true });
      const matching = charge === 'matching';
      if (!matching) {
        stripe.charge.mockResolvedValue({
          id: f.event.data.object.latest_charge,
          payment_intent: 'pi_other',
          livemode: false,
          amount: 500,
          currency: 'usd',
          paid: true,
          captured: true,
          refunded: false,
          amount_refunded: 0,
        });
      }

      expect(await f.sweep()).toMatchObject({ recovered: 0, expired: 0, failed: 0 });

      await f.assertState('pending', false, matching);
      await f.assertCapacity(false);
    },
  );

  async function cancelFixture(f: Pick<Awaited<ReturnType<typeof fixture>>, 'booking' | 'payload'>) {
    const scope = { organizationId: f.payload.organizationId, customerId: f.payload.customerId, bookingCode: f.booking.booking_code };
    const result = await getCanonicalCancellationQuote(scope);
    if (!result.ok) {
      throw new Error(result.message);
    }
    return cancelAppointmentByCode({
      ...scope,
      cancellationType: 'user_initiated',
      idempotencyKey: randomUUID(),
      approvedTerms: result.quote.quote_id,
      quoteExpiresAt: result.quote.expires_at,
      expectedRevision: result.quote.provider_revision,
    });
  }

  it('commits cancellation before Checkout expiration and retries the exact session after failure', async () => {
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_fixture');
    const f = await fixture();
    const open = { ...f.session, status: 'open', payment_status: 'unpaid', payment_intent: null };
    stripe.retrieve.mockResolvedValue(open);
    stripe.expire.mockRejectedValueOnce(new Error('provider unavailable'))
      .mockResolvedValueOnce({ ...open, status: 'expired' });

    expect(await cancelFixture(f)).toMatchObject({ ok: true, data: { side_effects: { refund_executed: false } } });
    expect(stripe.expire).not.toHaveBeenCalled();

    await f.assertState('cancelled', false, false);
    await f.assertCapacity(true);

    const condition = eq(bookingsSchema.id, f.booking.id);
    const [cancelled] = await db.select().from(bookingsSchema).where(condition);

    expect(cancelled?.meta?.cancellation_checkout_pending).toBe(true);

    const retry = () => reconcileCancelledCheckoutSessions({ limit: 1, afterId: f.booking.id - 1 });

    expect(await retry()).toMatchObject({ processed: 1, completed: 0, pending: 1 });
    expect(await retry()).toMatchObject({ processed: 1, completed: 1, pending: 0 });

    const [settled] = await db.select().from(bookingsSchema).where(condition);

    expect(settled?.meta?.cancellation_checkout_pending).toBeUndefined();
    expect(settled?.meta?.payment_reference).toEqual(cancelled?.meta?.payment_reference);
    expect(await retry()).toMatchObject({ processed: 0, completed: 0, pending: 0 });
    expect(stripe.expire).toHaveBeenCalledTimes(2);
    expect(stripe.expire).toHaveBeenCalledWith(f.session.id, {}, { stripeAccount: 'acct_fixture' });
    expect(stripe.refund).not.toHaveBeenCalled();

    await f.assertState('cancelled', false, false);
  });

  it('records a paid cancellation follow-up before retiring it after a missed webhook', async () => {
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_fixture');
    const f = await fixture();

    expect(await cancelFixture(f)).toMatchObject({ ok: true });

    await f.assertState('cancelled', false, false);
    const retry = () => reconcileCancelledCheckoutSessions({ limit: 1, afterId: f.booking.id - 1 });
    stripe.list.mockResolvedValueOnce({ data: [], has_more: false });

    expect(await retry()).toMatchObject({ processed: 1, completed: 0, pending: 1 });
    expect(await retry()).toMatchObject({ processed: 1, completed: 1, pending: 0 });

    await f.assertState('cancelled', false, true);

    expect((await (await f.webhook()).json()).data).toEqual({ received: true, duplicate: true });
    expect(stripe.refund).not.toHaveBeenCalled();

    await f.assertCapacity(true);
  });

  it('returns the verified initial and replayed checkout charge after currency drift', async () => {
    const { payload, options } = await createServiceBookingDbFixture(organizations, 5);
    const { organizationId, customerId } = payload;
    await db.update(organizationsSchema).set({
      stripeConnectAccountId: 'acct_fixture',
      country: 'US',
      timezone: 'UTC',
    }).where(eq(organizationsSchema.id, organizationId));
    const terms = await quoteExactServiceBooking(payload);
    const { booking } = await createBooking({ ...payload, financialFingerprint: terms.fingerprint }, options);
    await db.update(organizationsSchema).set({ country: 'EU' }).where(eq(organizationsSchema.id, organizationId));
    const session = {
      id: 'cs_verified_terms',
      mode: 'payment',
      status: 'open',
      payment_status: 'unpaid',
      livemode: false,
      metadata: { booking_id: String(booking.id), booking_type: 'service' },
      amount_total: 500,
      currency: 'usd',
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      url: 'https://checkout.fixture.invalid/verified',
      payment_intent: null,
    };
    stripe.create.mockResolvedValue(session);
    stripe.retrieve.mockResolvedValue(session);
    const checkout = { amount: 5, currency: 'USD', expires_at: booking.hold_expires_at };
    const request = { organizationId, bookingId: booking.id, requestedAmount: 5, overrideCurrency: 'USD', method: 'stripe' as const };

    expect(await createBookingPaymentIntent(request)).toMatchObject({
      ok: true,
      replayed: false,
      paymentUrl: session.url,
      checkout,
    });
    expect(await createBookingPaymentIntent(request)).toMatchObject({
      ok: true,
      replayed: true,
      paymentUrl: session.url,
      checkout,
    });
    expect(await recoverPaymentUrl(organizationId, booking.booking_code, customerId)).toMatchObject({
      checkout_status: 'available',
      payment_url: session.url,
      checkout,
    });
    expect(stripe.create).toHaveBeenCalledTimes(1);
  });

  it('withholds a newly recovered link if the booking closes during verification', async () => {
    const { payload, options } = await createServiceBookingDbFixture(organizations, 5);
    const { organizationId, customerId } = payload;
    await db.update(organizationsSchema).set({
      stripeConnectAccountId: 'acct_fixture',
      country: 'US',
      timezone: 'UTC',
    }).where(eq(organizationsSchema.id, organizationId));
    const { booking } = await createBooking(payload, options);
    const session = {
      id: 'cs_closed_during_recovery',
      mode: 'payment',
      status: 'open',
      payment_status: 'unpaid',
      livemode: false,
      metadata: { booking_id: String(booking.id), booking_type: 'service' },
      amount_total: 500,
      currency: 'usd',
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      url: 'https://checkout.fixture.invalid/closed',
      payment_intent: null,
    };
    stripe.create.mockResolvedValue(session);
    stripe.retrieve.mockImplementation(async () => {
      await db.update(bookingsSchema).set({ status: 'cancelled' }).where(eq(bookingsSchema.id, booking.id));
      return session;
    });

    expect(await recoverPaymentUrl(organizationId, booking.booking_code, customerId)).toEqual({
      booking_code: booking.booking_code,
      checkout_status: 'unavailable',
      payment_url: null,
    });
    expect(stripe.retrieve).toHaveBeenCalledOnce();
  });

  it('recovers a lost Checkout response by replaying the exact owned operation', async () => {
    const { payload, staff, options } = await createServiceBookingDbFixture(organizations, 5);
    const { organizationId, customerId } = payload;
    await db.update(organizationsSchema).set({ stripeConnectAccountId: 'acct_fixture', country: 'US', timezone: 'UTC' })
      .where(eq(organizationsSchema.id, organizationId));
    const { booking } = await createBooking({ ...payload, staffId: staff[0]!.id }, options);
    const session = {
      id: 'cs_missing_response',
      mode: 'payment',
      status: 'open',
      payment_status: 'unpaid',
      livemode: false,
      metadata: { booking_id: String(booking.id), booking_type: 'service' },
      amount_total: 500,
      currency: 'usd',
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      url: 'https://checkout.fixture.invalid/recovered',
      payment_intent: null,
    };
    stripe.create.mockRejectedValueOnce(new Error('Transport response lost'));

    expect(await createBookingPaymentIntent({
      organizationId,
      bookingId: booking.id,
      requestedAmount: 5,
      method: 'stripe',
    })).toMatchObject({ ok: false, code: 'checkout_pending' });

    expect(await recoverPaymentUrl(organizationId, booking.booking_code, customerId + 1)).toBeNull();
    expect(await getPaymentUrl(organizationId, booking.booking_code, customerId)).toMatchObject({ payment_url: null });
    expect(stripe.retrieve).not.toHaveBeenCalled();
    expect(stripe.create).toHaveBeenCalledTimes(1);

    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      release = resolve;
    });
    stripe.create.mockImplementationOnce(async () => {
      entered();
      await resume;
      return session;
    }).mockResolvedValueOnce(session);
    stripe.retrieve.mockResolvedValue(session);
    const first = recoverPaymentUrl(organizationId, booking.booking_code, customerId);
    await Promise.race([waiting, first.then(() => {
      throw new Error('Recovery did not dispatch');
    })]);
    try {
      expect(await recoverPaymentUrl(organizationId, booking.booking_code, customerId)).toMatchObject({
        checkout_status: 'available',
        payment_url: session.url,
      });
    } finally {
      release();
      await first;
    }

    expect(stripe.create.mock.calls[1]).toEqual(stripe.create.mock.calls[0]);
    expect(stripe.create.mock.calls[2]).toEqual(stripe.create.mock.calls[0]);
    expect(await recoverPaymentUrl(organizationId, booking.booking_code, customerId)).toMatchObject({
      checkout_status: 'available',
      payment_url: session.url,
    });
    expect(stripe.create).toHaveBeenCalledTimes(3);

    for (const mismatch of [
      { amount_total: 501 },
      { metadata: { booking_id: '999', booking_type: 'service' } },
    ]) {
      stripe.retrieve.mockResolvedValue({ ...session, ...mismatch });

      expect(await getPaymentUrl(organizationId, booking.booking_code, customerId)).toMatchObject({ payment_url: null });
    }
    stripe.retrieve.mockResolvedValue({ ...session, status: 'expired', url: null });

    expect(await recoverPaymentUrl(organizationId, booking.booking_code, customerId)).toMatchObject({
      checkout_status: 'unavailable',
      payment_url: null,
    });
    expect(stripe.create).toHaveBeenCalledTimes(3);
  });

  it('preserves the cancellation revision and marker while Checkout issuance completes late', async () => {
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_fixture');
    const { payload, staff, options } = await createServiceBookingDbFixture(organizations, 5);
    const { organizationId } = payload;
    await db.update(organizationsSchema).set({ stripeConnectAccountId: 'acct_fixture', country: 'US', timezone: 'UTC' })
      .where(eq(organizationsSchema.id, organizationId));
    const { booking } = await createBooking({ ...payload, staffId: staff[0]!.id }, options);
    const condition = eq(bookingsSchema.id, booking.id);
    const session = {
      id: `cs_${randomUUID()}`,
      metadata: { booking_id: String(booking.id), booking_type: 'service' },
      status: 'expired',
      livemode: false,
    };
    let entered!: () => void;
    let release!: () => void;
    const reached = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      release = resolve;
    });
    stripe.create.mockImplementationOnce(async () => {
      entered();
      await resume;
      return { ...session, mode: 'payment', amount_total: 500, currency: 'usd', livemode: false };
    });
    const issuance = createBookingPaymentIntent({
      organizationId,
      bookingId: booking.id,
      requestedAmount: 5,
      overrideCurrency: 'usd',
      method: 'stripe',
    });
    try {
      await Promise.race([reached, issuance.then(() => {
        throw new Error('missing provider issuance');
      })]);

      expect(await cancelFixture({ booking, payload })).toMatchObject({ ok: true });
    } finally {
      release();
    }

    expect(await issuance).toMatchObject({ ok: false, code: 'booking_not_pending' });

    const [late] = await db.select().from(bookingsSchema).where(condition);
    const [cancelled] = await db.select().from(cancellationsSchema).where(eq(cancellationsSchema.bookingId, booking.id));

    expect(late?.status).toBe('cancelled');
    expect(late!.updatedAt.getTime()).toBeGreaterThan(cancelled!.cancelledAt.getTime());
    expect(late?.meta).toMatchObject({
      cancellation_checkout_pending: true,
      payment_reference: { checkout_session_id: session.id },
    });

    stripe.retrieve.mockResolvedValue(session);

    expect(await reconcileCancelledCheckoutSessions({ limit: 1, afterId: booking.id - 1 }))
      .toMatchObject({ completed: 1, pending: 0 });
    expect(stripe.refund).not.toHaveBeenCalled();
  });

  it('retains a conflicting signed capture without adding to earlier manual credit', async () => {
    const f = await fixture();
    const before = { paidAmount: '5.00', balanceDue: '55.00' };
    await db.update(bookingsSchema).set(before).where(eq(bookingsSchema.id, f.booking.id));

    expect((await f.webhook()).status).toBe(200);

    const [booking] = await db.select().from(bookingsSchema).where(eq(bookingsSchema.id, f.booking.id));

    expect(booking).toMatchObject({ ...before, status: 'pending' });

    const [payment] = await db.select().from(paymentsSchema).where(eq(paymentsSchema.bookingId, f.booking.id));

    expect(payment).toMatchObject({
      stripePaymentIntentId: f.event.data.object.id,
      raw: { reconciliation_required: true },
    });
    expect((await (await f.webhook()).json()).data).toMatchObject({ duplicate: true });
  });

  it('retains verified evidence when cancellation wins during provider discovery', async () => {
    const f = await fixture();
    stripe.list.mockImplementationOnce(async () => {
      expect(await cancelFixture(f)).toMatchObject({ ok: true });

      return { data: [f.event], has_more: false };
    });

    expect(await f.sweep()).toMatchObject({ recovered: 0, expired: 0, failed: 0 });
    expect(stripe.charge).toHaveBeenCalledWith(f.event.data.object.latest_charge, {}, { stripeAccount: 'acct_fixture' });

    await f.assertState('cancelled', false, true);

    expect((await (await f.webhook()).json()).data).toEqual({ received: true, duplicate: true });

    await f.assertState('cancelled', false, true);
    await f.assertCapacity(true);
  });

  it('blocks provider and manual operator refunds while payment evidence requires reconciliation', async () => {
    const f = await fixture();
    const { organizationId } = f.payload;

    expect(await cancelFixture(f)).toMatchObject({ ok: true });
    expect((await f.webhook()).status).toBe(200);

    await f.assertState('cancelled', false, true);

    const condition = eq(cancellationsSchema.bookingId, f.booking.id);
    const [cancellation] = await db.select().from(cancellationsSchema).where(condition);
    const [operator] = await db.select({ userId: organizationsSchema.userId }).from(organizationsSchema)
      .where(eq(organizationsSchema.id, organizationId));
    const refund = { organizationId, refundAmount: 5, refundCurrency: 'USD', userId: operator!.userId };
    const refundLog = vi.spyOn(console, 'log').mockImplementation(() => {});
    const refundError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const target of [{ cancellationId: cancellation!.id }, { bookingId: f.booking.id }]) {
        for (const refundMethod of ['stripe_manual', 'cash'] as const) {
          await expect(processRefund({ ...refund, ...target, refundMethod, idempotencyKey: randomUUID() }))
            .rejects.toThrow('Refund balance is on hold');
        }
      }
    } finally {
      refundError.mockRestore();
      refundLog.mockRestore();
    }

    expect(stripe.refund).not.toHaveBeenCalled();
    expect(await db.select().from(cancellationsSchema).where(condition)).toEqual([cancellation]);

    await f.assertState('cancelled', false, true);
  });

  it.each(['account mismatch', 'missing Connect origin', 'wrong issued amount', 'incomplete pagination', 'provider failure'] as const)(
    'retains capacity on %s',
    async (failure) => {
      const f = await fixture();
      if (failure === 'account mismatch' || failure === 'missing Connect origin') {
        stripe.list.mockResolvedValue({
          data: [{ ...f.event, account: failure === 'account mismatch' ? 'acct_other' : undefined }],
          has_more: false,
        });
      } else if (failure === 'wrong issued amount') {
        stripe.retrieve.mockResolvedValue({ ...f.session, amount_total: 600 });
        stripe.list.mockResolvedValue({
          data: [{ ...f.event, data: { object: { ...f.event.data.object, amount: 600, amount_received: 600 } } }],
          has_more: false,
        });
      } else if (failure === 'incomplete pagination') {
        for (const page of [1, 2, 3]) {
          stripe.list.mockResolvedValueOnce({ data: [
            ...(page === 1 ? [f.event] : []),
            { ...f.event, id: `evt_cursor_${page}`, type: 'unusable' },
          ], has_more: true });
        }
      } else {
        stripe.list.mockRejectedValueOnce(new Error('Stripe timeout'));
      }

      expect(await f.sweep()).toMatchObject({
        recovered: 0,
        expired: 0,
        failed: failure === 'provider failure' ? 1 : 0,
      });

      if (failure === 'incomplete pagination') {
        expect(stripe.list).toHaveBeenCalledTimes(3);
      }
      await f.assertState('pending', false, false);
      await f.assertCapacity(false);

      expect(stripe.list).toHaveBeenCalledTimes(failure === 'incomplete pagination' ? 3 : 1);
    },
  );

  it('releases a definitively unpaid linked hold through the same sweep', async () => {
    const f = await fixture();
    stripe.retrieve.mockResolvedValue({
      ...f.session,
      status: 'expired',
      payment_status: 'unpaid',
      payment_intent: null,
    });

    expect(await f.sweep()).toMatchObject({ expired: 1, recovered: 0 });
    expect(stripe.list).not.toHaveBeenCalled();

    await f.assertState('expired', false, false);
    await f.assertCapacity(true);
  });
});
