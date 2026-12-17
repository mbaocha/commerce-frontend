import { randomUUID } from 'node:crypto';

import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { POST as lookupByCode } from '@/app/api/internal/bookings/[bookingCode]/cancel/outcome/route';
import { POST as cancelByCode } from '@/app/api/internal/bookings/[bookingCode]/cancel/route';
import { GET as quoteByCode } from '@/app/api/internal/bookings/[bookingCode]/cancellation-quote/route';
import { GET as getBookingByCode } from '@/app/api/internal/bookings/[bookingCode]/route';
import { GET as quoteById } from '@/app/api/internal/bookings/id/[bookingId]/cancel/quote/route';
import { POST as cancelById } from '@/app/api/internal/bookings/id/[bookingId]/cancel/route';
import { GET as searchBookingsByOrganization } from '@/app/api/internal/organizations/[organizationId]/bookings/search/route';
import { db } from '@/libs/DB';
import { INTERNAL_SERVICE_KEY_HEADER, resetInternalAuthForTests, setInternalAuthSecretForTests } from '@/libs/internalAuth';
import { availabilitySettingsSchema, bookingsSchema, cancellationsSchema, idempotencyRecordsSchema, organizationMembersSchema, organizationsSchema, paymentsSchema, serviceRefundOperationsSchema } from '@/models/Schema';
import type { CancellationRules } from '@/types/AvailabilitySettings';

import { fingerprintCancelRequest, getCanonicalAppointment } from './appointments';
import { buildDefaultAvailabilityConfig } from './availabilitySettings';
import { cancelAppointmentByCode, getCanonicalCancellationQuote, lookupCancellationOutcome } from './cancelAppointment';
import * as idempotency from './idempotency';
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
      organizationId,
      customerId,
      catalogItemId: itemId,
      bookingType: 'service',
      staffId: staff[0]!.id,
      status: 'confirmed',
      bookingCode,
      startsAt,
      endsAt,
      totalAmount: '60.00',
      paidAmount: '0.00',
      balanceDue: '60.00',
      meta: { booking_code: alias },
    }).returning();
    const expectedRevision = booking!.updatedAt.toISOString();
    const body = {
      organization_id: organizationId,
      customer_id: customerId,
      cancellation_type: 'user_initiated',
      expected_revision: expectedRevision,
      reason: 'fixture',
    };
    const request = (payload: object = body, idempotencyKey: string = key, code: string = alias) =>
      new Request(`http://localhost/api/internal/bookings/${code}/cancel`, {
        method: 'POST',
        headers: { [INTERNAL_SERVICE_KEY_HEADER]: 'cancellation-policy-fixture', 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify(payload),
      });
    const context = (code: string = alias) => ({ params: Promise.resolve({ bookingCode: code }) });
    async function lookup(payload: object = body, idempotencyKey: string = key, code: string = alias) {
      return (await lookupByCode(request(payload, idempotencyKey, code), context(code))).json();
    }
    const fingerprint = fingerprintCancelRequest({
      organizationId,
      customerId,
      bookingCode: alias,
      cancellationType: 'cancelled',
      expectedRevision,
      reason: body.reason,
    });
    const records = idempotencyRecordsSchema;
    const scope = eq(records.organizationId, organizationId);
    const receiptScope = and(scope, eq(records.operation, 'booking.cancel'), eq(records.idempotencyKey, key));

    await db.insert(records).values({
      organizationId,
      operation: 'booking.reschedule',
      idempotencyKey: key,
      requestFingerprint: fingerprint,
      status: 'completed',
      response: {},
    });

    expect(await lookup()).toMatchObject({ data: { status: 'unknown' } });
    expect(await db.select().from(records).where(scope)).toHaveLength(1);

    await db.insert(records).values({
      organizationId,
      operation: 'booking.cancel',
      idempotencyKey: key,
      requestFingerprint: fingerprint,
      status: 'processing',
    });

    expect(await lookup()).toMatchObject({ data: { status: 'processing' } });
    expect(await lookup({ ...body, reason: 'changed' })).toMatchObject({ data: { status: 'conflict' } });
    expect(await lookup({ ...body, expected_revision: 'changed' })).toMatchObject({ data: { status: 'conflict' } });
    expect(await lookup(body, key, bookingCode)).toMatchObject({ data: { status: 'conflict' } });
    expect(await lookup(body, `${key}-other`)).toMatchObject({ data: { status: 'unknown' } });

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
    const reached = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const release = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const complete = idempotency.completeIdempotencyKey;
    const delayed = vi.spyOn(idempotency, 'completeIdempotencyKey').mockImplementationOnce(async (...args) => {
      await complete(...args);
      entered();
      await release;
    });
    const quote = await quoteByCode(new Request(
      `http://localhost/api/internal/bookings/${alias}/cancellation-quote?organization_id=${organizationId}&customer_id=${customerId}`,
      { headers: { [INTERNAL_SERVICE_KEY_HEADER]: 'cancellation-policy-fixture' } },
    ), context());
    const { data: { quote: approved } } = await quote.json();
    const approvedBody = { ...body, approved_terms: approved.quote_id, quote_expires_at: approved.expires_at };
    const original = cancelByCode(request(approvedBody), context());
    try {
      await Promise.race([reached, original.then(() => {
        throw new Error('Cancellation exited before receipt completion');
      })]);

      expect(await lookup(approvedBody)).toMatchObject({ data: { status: 'unknown' } });
    } finally {
      resume();
      delayed.mockRestore();
      await original;
    }

    const [committed] = await db.select().from(records).where(receiptScope);
    const legacyKey = randomUUID();
    await db.insert(records).values({
      organizationId,
      operation: 'booking.cancel',
      idempotencyKey: legacyKey,
      requestFingerprint: fingerprint,
      status: 'completed',
      response: committed!.response,
    });

    expect(await lookup(body, legacyKey)).toMatchObject({ data: { status: 'completed' } });

    const legacyReplay = await cancelByCode(request(body, legacyKey), context());

    expect(legacyReplay.status).toBe(200);
    expect(await legacyReplay.json()).toMatchObject({ data: { replayed: true } });

    const cancellation = committed!.response as Record<string, unknown>;
    const history = () => db.select().from(cancellationsSchema).where(eq(cancellationsSchema.organizationId, organizationId));
    const payments = () => db.select().from(paymentsSchema).where(eq(paymentsSchema.organizationId, organizationId));
    const historyBefore = await history();
    const paymentsBefore = await payments();

    expect(await lookup({ ...approvedBody, cancellation_type: 'cancelled' })).toMatchObject({
      data: {
        status: 'completed',
        replayed: true,
        cancellation: {
          ...cancellation,
          appointment_id: booking!.id,
          booking_code: bookingCode,
          cancellation_type: 'cancelled',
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

        expect(await lookup(approvedBody)).toMatchObject({ data: { status: 'conflict' } });
      }
    } finally {
      await db.update(records).set({ response: cancellation }).where(receiptScope);
    }
    const revision = new Date(Date.now() + 1000);
    await db.update(bookingsSchema).set({ status: 'no_show', updatedAt: revision })
      .where(eq(bookingsSchema.id, booking!.id));
    const recovered = await lookup(approvedBody);

    expect(recovered).toMatchObject({
      data: {
        status: 'completed',
        cancellation,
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

  it('admits only scoped future active service bookings and rejects expired or changed approval', async () => {
    const { payload, staff } = await seedTenant();
    const { organizationId, customerId, itemId } = payload;
    const bookingCode = randomUUID();
    const [booking] = await db.insert(bookingsSchema).values({
      organizationId,
      customerId,
      catalogItemId: itemId,
      bookingType: 'service',
      status: 'pending',
      bookingCode,
      startsAt,
      endsAt,
      staffId: staff[0]!.id,
      totalAmount: '60',
      balanceDue: '60',
      paidAmount: '0',
      refundBalanceVerified: true,
    }).returning();
    const condition = eq(bookingsSchema.id, booking!.id);
    const scope = { organizationId, customerId, bookingCode };
    const now = startsAt.getTime() - 48 * HOUR;
    vi.setSystemTime(now);
    const quote = async () => {
      const result = await getCanonicalCancellationQuote(scope);
      if (!result.ok) {
        throw new Error(result.message);
      }
      return result.quote;
    };
    const cancel = (approved: Awaited<ReturnType<typeof quote>>) => cancelAppointmentByCode({
      ...scope,
      cancellationType: 'cancelled',
      idempotencyKey: randomUUID(),
      expectedRevision: approved.provider_revision,
      approvedTerms: approved.quote_id,
      quoteExpiresAt: approved.expires_at,
    });
    const first = await quote();
    vi.setSystemTime(now + 1);
    const refreshed = await quote();

    expect(refreshed.quote_id).toBe(first.quote_id);
    expect(refreshed.expires_at).not.toBe(first.expires_at);
    expect(first).toMatchObject({
      eligible: true,
      financial_evidence: { paid_amount: 0, refundable_amount: 0, retained_amount: 0 },
    });
    expect(await getCanonicalCancellationQuote({ ...scope, customerId: customerId + 1 }))
      .toEqual({ ok: false, status: 404, message: 'Booking not found.' });
    expect(await getCanonicalCancellationQuote({ ...scope, organizationId: organizationId + 1 }))
      .toEqual({ ok: false, status: 404, message: 'Booking not found.' });
    expect(await cancel({ ...first, quote_id: undefined })).toMatchObject({ ok: false, code: 'fresh_quote_required' });

    vi.setSystemTime(new Date(first.expires_at));

    expect(await cancel(first)).toMatchObject({ ok: false, code: 'fresh_quote_required' });

    vi.setSystemTime(now);

    expect(await cancel({ ...first, provider_revision: 'stale' }))
      .toMatchObject({ ok: false, code: 'stale_revision' });

    await db.update(availabilitySettingsSchema).set({
      config: { ...buildDefaultAvailabilityConfig(), cancellation_rules: partial },
    }).where(eq(availabilitySettingsSchema.organizationId, organizationId));

    expect(await cancel(first)).toMatchObject({ ok: false, code: 'changed_terms' });

    const beforePayment = await quote();
    await db.insert(paymentsSchema).values({
      organizationId,
      bookingType: 'service',
      bookingId: booking!.id,
      amount: '10',
      amountMinor: 1000,
      currency: 'GBP',
      paymentDate: new Date(now),
      paymentMethod: 'card',
    });
    await db.update(bookingsSchema).set({ paidAmount: '10', balanceDue: '50' }).where(condition);

    expect(await quote()).toMatchObject({
      eligible: true,
      financial_evidence: { currency: 'GBP', paid_amount: 10, refundable_amount: 3, retained_amount: 7 },
    });
    expect(await cancel(beforePayment)).toMatchObject({ ok: false, code: 'changed_terms' });

    await db.update(bookingsSchema).set({ refundBalanceVerified: false }).where(condition);

    expect(await quote()).toMatchObject({
      eligible: true,
      financial_evidence: { balance_status: 'reconciliation_hold', paid_amount: null, refundable_amount: 0 },
    });

    const held = await quote();
    for (const status of ['confirmed', 'upcoming', 'pending']) {
      await db.update(bookingsSchema).set({ status }).where(condition);

      expect(await quote()).toMatchObject({ eligible: true });
    }
    for (const status of ['cancelled', 'completed', 'checked_out', 'no_show']) {
      await db.update(bookingsSchema).set({ status }).where(condition);

      expect(await quote()).toMatchObject({ eligible: false });
      expect(await cancel(held)).toMatchObject({ ok: false });
    }
    await db.update(bookingsSchema).set({ status: 'confirmed', bookingType: 'room', staffId: null, roomId: itemId }).where(condition);

    expect(await quote()).toMatchObject({ eligible: false, reason_code: 'not_service' });
    expect(await cancel(held)).toMatchObject({ ok: false, code: 'not_service' });

    await db.update(bookingsSchema).set({ bookingType: 'service', roomId: null, staffId: staff[0]!.id }).where(condition);
    vi.setSystemTime(startsAt);

    expect(await quote()).toMatchObject({ eligible: false, reason_code: 'appointment_started' });
    expect(await cancel({ ...held, expires_at: new Date(startsAt.getTime() + 1000).toISOString() }))
      .toMatchObject({ ok: false, code: 'appointment_started' });
    expect(await db.select().from(cancellationsSchema).where(eq(cancellationsSchema.bookingId, booking!.id)))
      .toHaveLength(0);
  });

  it('denies cross-scope booking reads and cancellation without changing either tenant', async () => {
    const first = await seedTenant();
    const second = await seedTenant();
    const fixtures = await Promise.all([first, second].map(async ({ payload }) => {
      const [booking] = await db.insert(bookingsSchema).values({
        organizationId: payload.organizationId,
        customerId: payload.customerId,
        catalogItemId: payload.itemId,
        bookingType: 'service',
        status: 'confirmed',
        bookingCode: randomUUID(),
        startsAt,
        endsAt,
        refundBalanceVerified: true,
      }).returning();
      return booking!;
    }));
    const [owned, foreign] = fixtures;
    const activeOrg = `org_${randomUUID()}`;
    const alternateOrg = `org_${randomUUID()}`;
    const operator = `operator_${randomUUID()}`;
    await db.update(organizationsSchema).set({ clerkOrgId: activeOrg })
      .where(eq(organizationsSchema.id, owned!.organizationId));
    await db.update(organizationsSchema).set({ clerkOrgId: alternateOrg })
      .where(eq(organizationsSchema.id, foreign!.organizationId));
    await db.insert(organizationMembersSchema).values([
      { organizationId: owned!.organizationId, clerkUserId: operator, role: 'owner' },
      { organizationId: foreign!.organizationId, clerkUserId: operator, role: 'owner' },
    ]);
    const snapshots = () => Promise.all(fixtures.map(async (row) => {
      const byBooking = { id: row.id, org: row.organizationId };
      return {
        booking: await db.select().from(bookingsSchema).where(eq(bookingsSchema.id, byBooking.id)),
        cancellations: await db.select().from(cancellationsSchema).where(eq(cancellationsSchema.bookingId, byBooking.id)),
        payments: await db.select().from(paymentsSchema).where(eq(paymentsSchema.bookingId, byBooking.id)),
        operations: await db.select().from(idempotencyRecordsSchema).where(eq(idempotencyRecordsSchema.organizationId, byBooking.org)),
        refunds: await db.select().from(serviceRefundOperationsSchema).where(eq(serviceRefundOperationsSchema.organizationId, byBooking.org)),
      };
    }));
    const initial = await snapshots();
    const headers = { [INTERNAL_SERVICE_KEY_HEADER]: 'cancellation-policy-fixture' };
    const code = { params: Promise.resolve({ bookingCode: foreign!.bookingCode! }) };
    const read = (organizationId: number, customerId: number) => getBookingByCode(
      new Request(`http://localhost/booking?organization_id=${organizationId}&customer_id=${customerId}`, { headers }),
      code,
    );
    const scopedRead = await read(foreign!.organizationId, foreign!.customerId);

    expect(scopedRead.status).toBe(200);
    expect((await read(owned!.organizationId, owned!.customerId)).status).toBe(404);
    expect((await read(foreign!.organizationId, owned!.customerId)).status).toBe(404);

    const search = await searchBookingsByOrganization(
      new Request(`http://localhost/search?customer_id=${foreign!.customerId}`, { headers }),
      { params: Promise.resolve({ organizationId: String(owned!.organizationId) }) },
    );

    expect(await search.json()).toMatchObject({ data: { bookings: [], total: 0 } });

    const rejected = await cancelByCode(new Request('http://localhost/cancel', {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'cross-scope-fixture' },
      body: JSON.stringify({
        organization_id: owned!.organizationId,
        customer_id: owned!.customerId,
        cancellation_type: 'cancelled',
      }),
    }), code);

    expect(rejected.status).toBe(404);

    const numeric = { params: Promise.resolve({ bookingId: String(foreign!.id) }) };
    const quote = () => quoteById(new Request('http://localhost/cancel/quote'), numeric);
    const dashboardCancel = () => cancelById(new Request('http://localhost/cancel', {
      method: 'POST',
      body: JSON.stringify({ cancellation_type: 'cancelled' }),
    }), numeric);
    auth.mockResolvedValue({ userId: operator, orgId: activeOrg });
    const foreignQuote = await (await quote()).json();

    expect(foreignQuote.data).toMatchObject({ can_cancel: false, reason: 'Booking not found', refund_policy: null });
    expect(foreignQuote.data).not.toHaveProperty('quote_id');
    expect(foreignQuote.data).not.toHaveProperty('financial_evidence');

    const expectedDenial = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect((await dashboardCancel()).status).toBe(404);
    expect(expectedDenial).toHaveBeenCalledWith(
      '[CancellationService] Error in cancelBooking:',
      expect.objectContaining({ message: 'Booking not found' }),
    );

    expectedDenial.mockRestore();
    auth.mockResolvedValue({ userId: operator, orgId: alternateOrg });

    expect((await quote()).status).toBe(200);
    expect(await snapshots()).toEqual(initial);
    expect(createRefund).not.toHaveBeenCalled();
    expect(createAuditLog).not.toHaveBeenCalled();
    expect(sendCancellationNotification).not.toHaveBeenCalled();
  });

  it('rolls back after receipt failure and serializes matching and competing requests', async () => {
    const { payload } = await seedTenant();
    const { organizationId, customerId, itemId } = payload;
    const bookingCode = randomUUID();
    const now = new Date(startsAt.getTime() - 48 * HOUR);
    vi.setSystemTime(now);
    const [booking] = await db.insert(bookingsSchema).values({
      organizationId,
      customerId,
      catalogItemId: itemId,
      bookingType: 'service',
      status: 'confirmed',
      bookingCode,
      startsAt,
      endsAt,
      updatedAt: now,
    }).returning();
    const scope = { organizationId, customerId, bookingCode };
    const approved = await getCanonicalCancellationQuote(scope);
    if (!approved.ok) {
      throw new Error(approved.message);
    }
    const input = {
      ...scope,
      cancellationType: 'cancelled' as const,
      idempotencyKey: randomUUID(),
      expectedRevision: approved.quote.provider_revision,
      approvedTerms: approved.quote.quote_id,
      quoteExpiresAt: approved.quote.expires_at,
    };
    const complete = idempotency.completeIdempotencyKey;
    const failAfterReceipt = vi.spyOn(idempotency, 'completeIdempotencyKey').mockImplementationOnce(async (...args) => {
      await complete(...args);
      throw new Error('rollback fixture');
    });

    await expect(cancelAppointmentByCode(input)).rejects.toThrow('rollback fixture');

    failAfterReceipt.mockRestore();
    const bookingCondition = eq(bookingsSchema.id, booking!.id);
    const history = () => db.select().from(cancellationsSchema).where(eq(cancellationsSchema.bookingId, booking!.id));

    expect(await history()).toHaveLength(0);
    expect(await db.select().from(bookingsSchema).where(bookingCondition)).toEqual([booking]);
    expect(await lookupCancellationOutcome(input)).toEqual({ status: 'unknown' });

    const competing = { ...input, idempotencyKey: randomUUID() };
    const [original, replay, loser] = await Promise.all([
      cancelAppointmentByCode(input),
      cancelAppointmentByCode(input),
      cancelAppointmentByCode(competing),
    ]);
    const successes = [original, replay, loser].filter(result => result.ok);
    const committed = successes.find(result => result.ok && !result.replayed);

    expect(committed).toBeDefined();
    expect(await history()).toHaveLength(1);

    const winner = loser.ok ? competing : input;
    const rejected = loser.ok ? input : competing;

    expect(await lookupCancellationOutcome(winner)).toMatchObject({
      status: 'completed',
      cancellation: { cancelled_at: now.toISOString(), provider_revision: new Date(now.getTime() + 1).toISOString() },
    });
    expect(await lookupCancellationOutcome(rejected)).toEqual({ status: 'rejected', code: 'stale_revision' });
    expect(await cancelAppointmentByCode(rejected)).toMatchObject({ ok: false, code: 'stale_revision' });
    expect(await history()).toHaveLength(1);
  });

  it('caps refund eligibility by recorded obligations and holds inconsistent ledger evidence', async () => {
    const { payload, staff } = await seedTenant();
    const { organizationId, customerId, itemId } = payload;
    const bookingCode = randomUUID();
    const scope = { organizationId, customerId, bookingCode };
    vi.setSystemTime(new Date(startsAt.getTime() - 48 * HOUR));
    const [booking] = await db.insert(bookingsSchema).values({
      organizationId,
      customerId,
      catalogItemId: itemId,
      bookingType: 'service',
      status: 'confirmed',
      bookingCode,
      startsAt,
      endsAt,
      staffId: staff[0]!.id,
      totalAmount: '60',
      balanceDue: '0',
      paidAmount: '60',
      refundBalanceVerified: true,
    }).returning();
    const payment = {
      organizationId,
      bookingId: booking!.id,
      bookingType: 'service',
      currency: 'GBP',
      paymentMethod: 'cash',
      paymentDate: new Date(),
      status: 'succeeded',
    };
    await db.insert(paymentsSchema).values({ ...payment, amount: '60', amountMinor: 6000 });
    await db.update(availabilitySettingsSchema).set({
      config: { ...buildDefaultAvailabilityConfig(), cancellation_rules: { ...partial, refundPercent: 50 } },
    }).where(eq(availabilitySettingsSchema.organizationId, organizationId));

    const money = async () => {
      const result = await getCanonicalCancellationQuote(scope);
      if (!result.ok) {
        throw new Error(result.message);
      }

      expect(result.quote.eligible).toBe(true);

      return result.quote.financial_evidence;
    };
    const addRefund = async (status: 'pending' | 'processed' | 'failed', amountMinor: number, method = 'cash') => {
      const [receipt] = await db.insert(idempotencyRecordsSchema).values({
        organizationId,
        operation: 'booking.service_refund',
        status: 'completed',
        idempotencyKey: randomUUID(),
        requestFingerprint: randomUUID(),
      }).returning();
      const [operation] = await db.insert(serviceRefundOperationsSchema).values({
        organizationId,
        bookingId: booking!.id,
        receiptId: receipt!.id,
        amountMinor,
        method,
        status,
        currency: 'GBP',
      }).returning();
      return operation!;
    };

    expect(await money()).toMatchObject({ paid_amount: 60, refundable_amount: 30, retained_amount: 30 });

    await addRefund('processed', 1200);
    await addRefund('pending', 800);
    await addRefund('failed', 3000);

    expect(await money()).toMatchObject({ paid_amount: 60, refundable_amount: 10, retained_amount: 30 });

    const uncoupled = await addRefund('pending', 100, 'stripe_manual');

    expect(await money()).toMatchObject({ balance_status: 'reconciliation_hold', paid_amount: null, refundable_amount: 0 });

    await db.update(serviceRefundOperationsSchema).set({ status: 'failed' }).where(eq(serviceRefundOperationsSchema.id, uncoupled.id));

    const [extra] = await db.insert(paymentsSchema).values({ ...payment, amount: '10', amountMinor: 1000 }).returning();
    const [reversal] = await db.insert(paymentsSchema).values({
      ...payment,
      amount: '-10',
      amountMinor: -1000,
      raw: { source: 'payment_reversal', reversed_payment_id: extra!.id },
    }).returning();

    expect(await money()).toMatchObject({ balance_status: 'verified', paid_amount: 60, refundable_amount: 10 });

    await db.update(paymentsSchema).set({ currency: 'EUR' }).where(eq(paymentsSchema.id, reversal!.id));

    expect(await money()).toMatchObject({ balance_status: 'reconciliation_hold', paid_amount: null, refundable_amount: 0 });
    expect(createRefund).not.toHaveBeenCalled();
  });

  it.each([
    { scenario: 'saved 30% at exactly 24 hours', rule: partial, notice: 24 * HOUR, percent: 30, type: 'partial' },
    { scenario: 'one millisecond late', rule: partial, notice: 24 * HOUR - 1, percent: 0, type: 'none' },
    { scenario: 'saved zero cutoff', rule: { ...partial, cancelBeforeHours: 0 }, notice: 1, percent: 30, type: 'partial' },
    { scenario: 'saved zero percentage', rule: { ...partial, refundPercent: 0 }, notice: 24 * HOUR, percent: 0, type: 'none' },
    { scenario: 'free at the cutoff', rule: { ...partial, refundType: 'free' }, notice: 24 * HOUR, percent: 100, type: 'free' },
    { scenario: 'no refund before the cutoff', rule: { ...partial, refundType: 'none' }, notice: 48 * HOUR, percent: 0, type: 'none' },
    { scenario: 'missing settings', rule: null, notice: 24 * HOUR, percent: 100, type: 'free', fallback: true },
    { scenario: 'unusable partial percentage', rule: { ...partial, refundPercent: 101 }, notice: 24 * HOUR, percent: 100, type: 'free', fallback: true },
  ] as const)('$scenario agrees across both channels and leaves payment untouched', async ({ rule, notice, percent, type }) => {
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
      refundBalanceVerified: true,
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
          financial_evidence: { currency: 'USD', paid_amount: 60, refundable_amount: 60 * percent / 100, retained_amount: 60 - 60 * percent / 100, balance_status: 'verified' },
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
        approved_terms: quote.data.quote.quote_id,
        quote_expires_at: quote.data.quote.expires_at,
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

    expect(records).toHaveLength(2);
    expect(records).toEqual(expect.arrayContaining([
      expect.objectContaining({
        bookingId: canonical!.id,
        refundStatus: percent > 0 ? 'pending' : 'not_applicable',
      }),
      expect.objectContaining({ bookingId: dashboard!.id, refundStatus: percent > 0 ? 'pending' : 'not_applicable' }),
    ]));

    for (const record of records) {
      expect(record).toMatchObject({
        cancelledAt: now,
        refundAmountMinor: 0,
        processorRef: null,
        processedAt: null,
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
