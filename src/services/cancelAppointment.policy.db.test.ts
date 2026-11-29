import { randomUUID } from 'node:crypto';

import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { POST as lookupByCode } from '@/app/api/internal/bookings/[bookingCode]/cancel/outcome/route';
import { POST as cancelByCode } from '@/app/api/internal/bookings/[bookingCode]/cancel/route';
import { GET as quoteByCode } from '@/app/api/internal/bookings/[bookingCode]/cancellation-quote/route';
import { POST as cancelById } from '@/app/api/internal/bookings/id/[bookingId]/cancel/route';
import { GET as quoteById } from '@/app/api/internal/bookings/id/[bookingId]/cancel/quote/route';
import { db } from '@/libs/DB';
import { INTERNAL_SERVICE_KEY_HEADER, resetInternalAuthForTests, setInternalAuthSecretForTests } from '@/libs/internalAuth';
import { availabilitySettingsSchema, bookingsSchema, cancellationsSchema, idempotencyRecordsSchema, organizationsSchema, paymentsSchema } from '@/models/Schema';
import type { CancellationRules } from '@/types/AvailabilitySettings';

import { fingerprintCancelRequest, getCanonicalAppointment } from './appointments';
import * as idempotency from './idempotency';
import { buildDefaultAvailabilityConfig } from './availabilitySettings';
import { createServiceBookingDbFixture } from './serviceBookingDbFixture';

const { auth, createRefund, createAuditLog, sendCancellationNotification } = vi.hoisted(() => ({
  auth: vi.fn(),
  createRefund: vi.fn(),
  createAuditLog: vi.fn(async () => undefined),
  sendCancellationNotification: vi.fn(async () => undefined),
}));

vi.mock('@clerk/nextjs/server', () => ({ auth }));
vi.mock('stripe', () => ({ default: class Stripe {
  refunds = { create: createRefund };
} }));
vi.mock('@/services/audit/AuditService', () => ({
  createAuditLog,
}));
vi.mock('@/services/notifications/WhatsAppNotificationService', () => ({
  sendCancellationNotification,
}));

const HOUR = 60 * 60 * 1000;
const startsAt = new Date('2031-01-07T10:00:00.000Z');
const endsAt = new Date(startsAt.getTime() + HOUR);
const partial: CancellationRules = { refundType: 'partial', cancelBeforeHours: 24, refundPercent: 30 };

describe.skipIf(process.env.RUN_EXACT_CREATE_DB_TESTS !== '1')('persisted service cancellation policy', () => {
  const organizations: number[] = [];

  beforeEach(() => {
    setInternalAuthSecretForTests('cancellation-policy-fixture');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.clearAllMocks();
  });

  afterEach(async () => {
    resetInternalAuthForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const id of organizations.splice(0)) {
      await db.delete(organizationsSchema).where(eq(organizationsSchema.id, id));
    }
  });

  async function seedTenant() {
    const { payload, staff } = await createServiceBookingDbFixture(organizations);
    const [organization] = await db.update(organizationsSchema)
      .set({ businessCategoryId: 'salon' })
      .where(eq(organizationsSchema.id, payload.organizationId))
      .returning();
    auth.mockResolvedValue({ userId: organization!.userId, orgId: null });
    return { payload, staff };
  }

  it('recovers only the exact committed cancellation and reads the current appointment independently', async () => {
    const { payload, staff } = await seedTenant();
    const { organizationId, customerId, itemId } = payload;
    const bookingCode = randomUUID();
    const alias = randomUUID();
    const key = randomUUID();
    const [booking] = await db.insert(bookingsSchema).values({
      organizationId, customerId, catalogItemId: itemId, bookingType: 'service',
      staffId: staff[0]!.id, status: 'confirmed', bookingCode, startsAt, endsAt,
      totalAmount: '60.00', paidAmount: '0.00', balanceDue: '60.00',
      meta: { booking_code: alias },
    }).returning();
    const expectedRevision = booking!.updatedAt.toISOString();
    const body = {
      organization_id: organizationId, customer_id: customerId,
      cancellation_type: 'user_initiated', expected_revision: expectedRevision, reason: 'fixture',
    };
    const request = (payload = body, idempotencyKey = key, code = alias) =>
      new Request(`http://localhost/api/internal/bookings/${code}/cancel`, {
        method: 'POST',
        headers: { [INTERNAL_SERVICE_KEY_HEADER]: 'cancellation-policy-fixture', 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify(payload),
      });
    const context = (code = alias) => ({ params: Promise.resolve({ bookingCode: code }) });
    async function lookup(payload = body, idempotencyKey = key, code = alias) {
      return (await lookupByCode(request(payload, idempotencyKey, code), context(code))).json();
    }
    const fingerprint = fingerprintCancelRequest({
      organizationId, customerId, bookingCode: alias, cancellationType: 'cancelled',
      expectedRevision, reason: body.reason,
    });
    const records = idempotencyRecordsSchema;
    const scope = eq(records.organizationId, organizationId);
    const receiptScope = and(scope, eq(records.operation, 'booking.cancel'), eq(records.idempotencyKey, key));

    await db.insert(records).values({
      organizationId, operation: 'booking.reschedule', idempotencyKey: key,
      requestFingerprint: fingerprint, status: 'completed', response: {},
    });
    expect(await lookup()).toMatchObject({ data: { status: 'unknown' } });
    expect(await db.select().from(records).where(scope)).toHaveLength(1);

    await db.insert(records).values({
      organizationId, operation: 'booking.cancel', idempotencyKey: key,
      requestFingerprint: fingerprint, status: 'processing',
    });
    expect(await lookup()).toMatchObject({ data: { status: 'processing' } });
    expect(await lookup({ ...body, reason: 'changed' })).toMatchObject({ data: { status: 'conflict' } });
    expect(await lookup({ ...body, expected_revision: 'changed' })).toMatchObject({ data: { status: 'conflict' } });
    expect(await lookup(body, key, bookingCode)).toMatchObject({ data: { status: 'conflict' } });
    expect(await lookup(body, key + '-other')).toMatchObject({ data: { status: 'unknown' } });
    const missing = await lookup(body, key, 'unresolved');
    expect(missing).toMatchObject({ success: false, data: null, message: 'Booking not found.' });
    expect(await lookup({ ...body, organization_id: organizationId + 1 })).toEqual(missing);
    expect(await lookup({ ...body, customer_id: customerId + 1 })).toEqual(missing);
    await db.update(records).set({ status: 'failed', response: { code: 'policy_denied' } }).where(receiptScope);
    expect(await lookup()).toMatchObject({ data: { status: 'unknown' } });
    await db.delete(records).where(receiptScope);

    vi.setSystemTime(new Date(startsAt.getTime() - 48 * HOUR));
    let entered!: () => void;
    let resume!: () => void;
    const reached = new Promise<void>(resolve => { entered = resolve; });
    const release = new Promise<void>(resolve => { resume = resolve; });
    const complete = idempotency.completeIdempotencyKey;
    const delayed = vi.spyOn(idempotency, 'completeIdempotencyKey').mockImplementationOnce(async (...args) => {
      await complete(...args);
      entered();
      await release;
    });
    const original = cancelByCode(request(), context());
    try {
      await Promise.race([reached, original.then(() => { throw new Error('Cancellation exited before receipt completion'); })]);
      expect(await lookup()).toMatchObject({ data: { status: 'unknown' } });
    } finally {
      resume();
      delayed.mockRestore();
      await original;
    }

    const [committed] = await db.select().from(records).where(receiptScope);
    const cancellation = committed!.response as Record<string, unknown>;
    const history = () => db.select().from(cancellationsSchema).where(eq(cancellationsSchema.organizationId, organizationId));
    const payments = () => db.select().from(paymentsSchema).where(eq(paymentsSchema.organizationId, organizationId));
    const historyBefore = await history();
    const paymentsBefore = await payments();
    expect(await lookup({ ...body, cancellation_type: 'cancelled' })).toMatchObject({
      data: {
        status: 'completed', replayed: true, cancellation: {
          ...cancellation, appointment_id: booking!.id, booking_code: bookingCode, cancellation_type: 'cancelled',
        },
        current_appointment: { status: 'cancelled', booking_code: bookingCode },
      },
    });

    try {
      for (const response of [
        null,
        { ...cancellation, appointment_id: booking!.id + 1 },
        { ...cancellation, cancellation_id: 0 },
        { ...cancellation, organization_id: organizationId + 1 },
        { ...cancellation, customer_id: customerId + 1 },
        { ...cancellation, booking_code: alias },
        { ...cancellation, cancellation_type: 'no_show' },
        { ...cancellation, cancelled_at: 'invalid', provider_revision: 'invalid' },
        { ...cancellation, provider_revision: expectedRevision },
        { ...cancellation, side_effects: { refund_executed: false, notification_dispatched: false, audit_recorded: true } },
      ]) {
        await db.update(records).set({ response }).where(receiptScope);
        expect(await lookup()).toMatchObject({ data: { status: 'conflict' } });
      }
    } finally {
      await db.update(records).set({ response: cancellation }).where(receiptScope);
    }
    const revision = new Date(Date.now() + 1000);
    await db.update(bookingsSchema).set({ status: 'no_show', updatedAt: revision })
      .where(eq(bookingsSchema.id, booking!.id));
    const recovered = await lookup();
    expect(recovered).toMatchObject({
      data: {
        status: 'completed', cancellation,
        current_appointment: { status: 'no_show', provider_revision: revision.toISOString() },
      },
    });
    expect(await getCanonicalAppointment({ organizationId, customerId, bookingCode: alias }))
      .toMatchObject(recovered.data.current_appointment);
    expect(await db.select().from(records).where(receiptScope)).toEqual([committed]);
    expect(await history()).toEqual(historyBefore);
    expect(await payments()).toEqual(paymentsBefore);
    expect(createRefund).not.toHaveBeenCalled();
    expect(createAuditLog).not.toHaveBeenCalled();
    expect(sendCancellationNotification).not.toHaveBeenCalled();
  });

  it.each([
    { scenario: 'saved 30% at exactly 24 hours', rule: partial, notice: 24 * HOUR, percent: 30, type: 'partial' },
    { scenario: 'one millisecond late', rule: partial, notice: 24 * HOUR - 1, percent: 0, type: 'none' },
    { scenario: 'saved zero cutoff', rule: { ...partial, cancelBeforeHours: 0 }, notice: 0, percent: 30, type: 'partial' },
    { scenario: 'saved zero percentage', rule: { ...partial, refundPercent: 0 }, notice: 24 * HOUR, percent: 0, type: 'none' },
    { scenario: 'free at the cutoff', rule: { ...partial, refundType: 'free' }, notice: 24 * HOUR, percent: 100, type: 'free' },
    { scenario: 'no refund before the cutoff', rule: { ...partial, refundType: 'none' }, notice: 48 * HOUR, percent: 0, type: 'none' },
    { scenario: 'missing settings', rule: null, notice: 24 * HOUR, percent: 100, type: 'free', fallback: true },
    { scenario: 'unusable partial percentage', rule: { ...partial, refundPercent: 101 }, notice: 24 * HOUR, percent: 100, type: 'free', fallback: true },
  ] as const)('$scenario agrees across both channels and leaves payment untouched', async ({ rule, notice, percent, type, ...options }) => {
    const { payload, staff } = await seedTenant();
    const { organizationId, customerId, itemId } = payload;
    const settingsTenant = eq(availabilitySettingsSchema.organizationId, organizationId);
    if (rule) {
      await db.update(availabilitySettingsSchema)
        .set({ config: { ...buildDefaultAvailabilityConfig(), cancellation_rules: rule } })
        .where(settingsTenant);
    } else {
      await db.delete(availabilitySettingsSchema).where(settingsTenant);
    }

    const [canonical, dashboard] = await db.insert(bookingsSchema).values(staff.map(member => ({
      organizationId,
      customerId,
      catalogItemId: itemId,
      bookingType: 'service' as const,
      staffId: member.id,
      status: 'confirmed',
      bookingCode: randomUUID(),
      startsAt,
      endsAt,
      totalAmount: '60.00',
      paidAmount: '60.00',
      balanceDue: '0.00',
    }))).returning();
    const payments = await db.insert(paymentsSchema).values([canonical!, dashboard!].map(booking => ({
      organizationId,
      bookingType: 'service',
      bookingId: booking.id,
      amount: '60.00',
      amountMinor: 6000,
      currency: 'USD',
      paymentDate: new Date(),
      paymentMethod: 'card',
      stripePaymentIntentId: `pi_fixture_${booking.id}`,
    }))).returning();

    const now = new Date(startsAt.getTime() - notice);
    vi.setSystemTime(now);
    const bookingCode = canonical!.bookingCode!;
    const codeContext = { params: Promise.resolve({ bookingCode }) };
    const codeUrl = `http://localhost/api/internal/bookings/${bookingCode}`;
    const headers = { [INTERNAL_SERVICE_KEY_HEADER]: 'cancellation-policy-fixture' };
    const quoteResponse = await quoteByCode(new Request(
      `${codeUrl}/cancellation-quote?organization_id=${organizationId}&customer_id=${customerId}`,
      { headers },
    ), codeContext);
    expect(quoteResponse.status).toBe(200);
    const quote = await quoteResponse.json();
    expect(quote).toMatchObject({
      success: true,
      data: {
        quote: {
          booking_code: bookingCode,
          provider_revision: canonical!.updatedAt.toISOString(),
          eligible: true,
          policy_summary: { refund_policy_type: type, refund_policy_percent: percent, automatic_refund: false },
        },
      },
    });
    const idempotencyKey = randomUUID();
    const postCancellation = () => cancelByCode(new Request(`${codeUrl}/cancel`, {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify({
        organization_id: organizationId,
        customer_id: customerId,
        cancellation_type: 'cancelled',
        expected_revision: quote.data.quote.provider_revision,
      }),
    }), codeContext);
    const committedResponse = await postCancellation();
    expect(committedResponse.status).toBe(200);
    const committed = await committedResponse.json();
    expect(committed).toMatchObject({
      success: true,
      data: {
        replayed: false,
        cancellation: {
          booking_code: bookingCode,
          cancelled_at: now.toISOString(),
          side_effects: { refund_executed: false },
        },
      },
    });
    if (percent === 30 && notice === 24 * HOUR) {
      vi.setSystemTime(new Date(now.getTime() + 1));
      const replay = await postCancellation();
      expect(replay.status).toBe(200);
      expect((await replay.json()).data).toEqual({ ...committed.data, replayed: true });
      vi.setSystemTime(now);
    }

    const context = { params: Promise.resolve({ bookingId: String(dashboard!.id) }) };
    const url = 'http://localhost/api/internal/bookings/id/fixture/cancel';
    const response = await quoteById(new Request(url), context);
    expect(response.status).toBe(200);
    const dashboardQuote = await response.json();
    expect(dashboardQuote.data).toMatchObject({
      can_cancel: true,
      provider_revision: dashboard!.updatedAt.toISOString(),
      refund_policy: { refundType: type, refundPercentage: percent },
      automatic_refund: false,
    });
    const commitResponse = await cancelById(new Request(url, {
      method: 'POST',
      headers: { 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({
        cancellation_type: 'cancelled',
        expected_revision: dashboardQuote.data.provider_revision,
      }),
    }), context);
    expect(commitResponse.status).toBe(200);
    expect(await commitResponse.json()).toMatchObject({
      data: {
        cancellation: { cancelled_at: now.toISOString(), refund_policy: dashboardQuote.data.refund_policy },
      },
    });

    if (percent === 30 && notice === 24 * HOUR) {
      const dashboardCode = dashboard!.bookingCode!;
      const outcome = await lookupByCode(new Request(`http://localhost/api/internal/bookings/${dashboardCode}/cancel/outcome`, {
        method: 'POST',
        headers: { ...headers, 'Idempotency-Key': randomUUID() },
        body: JSON.stringify({ organization_id: organizationId, customer_id: customerId, cancellation_type: 'cancelled' }),
      }), { params: Promise.resolve({ bookingCode: dashboardCode }) });
      expect(await outcome.json()).toMatchObject({ data: { status: 'unknown' } });
      expect(createAuditLog).toHaveBeenCalledTimes(1);
      expect(sendCancellationNotification).toHaveBeenCalledTimes(1);
    }

    const records = await db.select().from(cancellationsSchema)
      .where(eq(cancellationsSchema.organizationId, organizationId));
    const fallback = 'fallback' in options && options.fallback;
    expect(records).toHaveLength(2);
    expect(records).toEqual(expect.arrayContaining([
      expect.objectContaining({
        bookingId: canonical!.id,
        refundStatus: percent > 0 && !fallback ? 'pending' : 'not_applicable',
      }),
      expect.objectContaining({ bookingId: dashboard!.id, refundStatus: percent > 0 ? 'pending' : 'not_applicable' }),
    ]));
    for (const record of records) {
      expect(record).toMatchObject({
        cancelledAt: now, refundAmountMinor: 0, processorRef: null, processedAt: null,
      });
    }
    const bookings = await db.select().from(bookingsSchema).where(eq(bookingsSchema.organizationId, organizationId));
    expect(bookings).toHaveLength(2);
    for (const booking of bookings) {
      expect(booking).toMatchObject({ status: 'cancelled', startsAt, endsAt, paidAmount: '60.00' });
    }
    const storedPayments = await db.select().from(paymentsSchema)
      .where(eq(paymentsSchema.organizationId, organizationId));
    expect(storedPayments).toHaveLength(payments.length);
    expect(storedPayments).toEqual(expect.arrayContaining(payments));
    expect(createRefund).not.toHaveBeenCalled();
  });
});
