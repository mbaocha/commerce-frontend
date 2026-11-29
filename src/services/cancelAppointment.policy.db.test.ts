import { randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { POST as cancelByCode } from '@/app/api/internal/bookings/[bookingCode]/cancel/route';
import { GET as quoteByCode } from '@/app/api/internal/bookings/[bookingCode]/cancellation-quote/route';
import { POST as cancelById } from '@/app/api/internal/bookings/id/[bookingId]/cancel/route';
import { GET as quoteById } from '@/app/api/internal/bookings/id/[bookingId]/cancel/quote/route';
import { db } from '@/libs/DB';
import { INTERNAL_SERVICE_KEY_HEADER, resetInternalAuthForTests, setInternalAuthSecretForTests } from '@/libs/internalAuth';
import { availabilitySettingsSchema, bookingsSchema, cancellationsSchema, organizationsSchema, paymentsSchema } from '@/models/Schema';
import type { CancellationRules } from '@/types/AvailabilitySettings';

import { buildDefaultAvailabilityConfig } from './availabilitySettings';
import { createServiceBookingDbFixture } from './serviceBookingDbFixture';

const { auth, createRefund } = vi.hoisted(() => ({
  auth: vi.fn(),
  createRefund: vi.fn(),
}));

vi.mock('@clerk/nextjs/server', () => ({ auth }));
vi.mock('stripe', () => ({ default: class Stripe {
  refunds = { create: createRefund };
} }));
vi.mock('@/services/audit/AuditService', () => ({
  createAuditLog: async () => undefined,
}));
vi.mock('@/services/notifications/WhatsAppNotificationService', () => ({
  sendCancellationNotification: async () => undefined,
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
    createRefund.mockClear();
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
