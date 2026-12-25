import { randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';
import Stripe from 'stripe';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GET } from '@/app/api/checkout-return/route';
import { connection, db } from '@/libs/DB';
import { bookingsSchema, chatInstallations, chatVisitorGrants, organizationsSchema } from '@/models/Schema';

import { createBooking } from './bookings';
import { createBookingPaymentIntent } from './createBookingPaymentIntent';
import { recoverPaymentUrl } from './paymentUrl';
import { createServiceBookingDbFixture } from './serviceBookingDbFixture';

const stripe = vi.hoisted(() => ({ create: vi.fn(), retrieve: vi.fn(), account: vi.fn() }));
vi.mock('stripe', () => ({
  default: Object.assign(vi.fn().mockImplementation(() => ({
    accounts: { retrieve: stripe.account },
    checkout: { sessions: { create: stripe.create, retrieve: stripe.retrieve } },
  })), { createFetchHttpClient: vi.fn(), errors: { StripeInvalidRequestError: class extends Error {} } }),
}));

const isolatedDatabase = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && /^dialogcart_test[a-z0-9_]*$/.test(process.env.DB_NAME ?? '')
  && process.env.DB_HOST?.startsWith('/');

// Needs chat_visitor_grants rows: run as the fixture superuser.
describe.skipIf(!isolatedDatabase)('checkout return link in isolated PostgreSQL', () => {
  const organizations: number[] = [];

  beforeEach(() => {
    Object.values(stripe).forEach(mock => mock.mockReset());
    stripe.account.mockImplementation(async id => ({
      id,
      charges_enabled: true,
      capabilities: { card_payments: 'active' },
      business_profile: { name: 'Checkout return fixture' },
    }));
    // The provider call is left unanswered: the issuance is already stored by then.
    stripe.create.mockRejectedValue(new Error('Connection interrupted'));
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://fixture.invalid');
    vi.stubEnv('CHECKOUT_RETURN_LINK', '1');
  });

  afterEach(() => vi.unstubAllEnvs());

  afterAll(async () => {
    try {
      for (const id of organizations) {
        await db.delete(chatVisitorGrants).where(eq(chatVisitorGrants.organizationId, id));
        await db.delete(chatInstallations).where(eq(chatInstallations.organizationId, id));
        await db.delete(bookingsSchema).where(eq(bookingsSchema.organizationId, id));
        await db.delete(organizationsSchema).where(eq(organizationsSchema.id, id));
      }
    } finally {
      await connection.end();
    }
  });

  async function fixture() {
    const { payload, staff, options } = await createServiceBookingDbFixture(organizations, 5);
    const { organizationId } = payload;
    await db.update(organizationsSchema).set({ stripeConnectAccountId: 'acct_fixture', country: 'US', timezone: 'UTC' })
      .where(eq(organizationsSchema.id, organizationId));
    const { booking } = await createBooking({ ...payload, staffId: staff[0]!.id }, options);
    return { organizationId, bookingId: booking.id, bookingCode: booking.booking_code, customerId: payload.customerId };
  }

  // One actor on the conversation, each with their own installation.
  async function grant(organizationId: number, conversationId: string, issuedAt: Date) {
    const installationId = randomUUID();
    const actorId = randomUUID();
    const revision = randomUUID();
    const origin = `https://${installationId}.example.org`;
    await db.insert(chatInstallations).values({ organizationId, id: installationId, origin, revision, enabled: true, verifiedAt: issuedAt });
    await db.insert(chatVisitorGrants).values({
      organizationId,
      installationId,
      installationRevision: revision,
      conversationId,
      actorId,
      tokenDigest: randomUUID().replaceAll('-', '').repeat(2),
      issuedAt,
      expiresAt: new Date(issuedAt.getTime() + 3_600_000),
    });
    return { actorId, installationId, origin };
  }

  async function storedIssuance(bookingId: number) {
    const [row] = await db.select().from(bookingsSchema).where(eq(bookingsSchema.id, bookingId));
    return (row!.meta as any).checkout_issuance;
  }

  const pay = ({ organizationId, bookingId }: { organizationId: number; bookingId: number }, chat: object) =>
    createBookingPaymentIntent({ organizationId, bookingId, requestedAmount: 5, overrideCurrency: 'usd', method: 'stripe', ...chat });

  async function checkout(ids: { organizationId: number; bookingId: number }, chat: object) {
    await pay(ids, chat);
    return storedIssuance(ids.bookingId);
  }

  const follow = async (issuance: any) => {
    const response = await GET(new Request(
      `http://localhost/api/checkout-return${new URL(issuance.returnUrl).search}`,
    ));
    return response.status === 200 ? (await response.json()).href : response.status;
  };

  it.each([0, 1])('returns each actor to their own channel (newer grant %i)', async (newer) => {
    const booked = [await fixture(), await fixture()];
    for (const [index, ids] of booked.entries()) {
      const conversationId = randomUUID();
      const grants = [];
      for (const position of [0, 1]) {
        grants.push(await grant(ids.organizationId, conversationId, new Date(Date.now() - (position === newer ? 1_000 : 60_000))));
      }
      const actor = grants[index]!;
      const issuance = await checkout(ids, { conversationId, actorId: actor.actorId });

      expect(issuance.origin.installationId).toBe(actor.installationId);
      expect(await follow(issuance)).toBe(actor.origin);

      await db.update(chatInstallations).set({ enabled: false }).where(eq(chatInstallations.id, actor.installationId));

      expect(await follow(issuance)).toBe(404);
    }
  });

  // The first issuance fixes the return URL, whatever the flag or the replaying actor is later.
  it.each([
    { path: 'rejected request retried', first: '1', later: '0' },
    { path: 'rejected request retried', first: '0', later: '1' },
    { path: 'lost response recovered', first: '1', later: '0' },
    { path: 'lost response recovered', first: '0', later: '1' },
  ])('keeps the original URL: $path, flag $first then $later', async ({ path, first, later }) => {
    const ids = await fixture();
    const conversationId = randomUUID();
    const issuer = await grant(ids.organizationId, conversationId, new Date(Date.now() - 60_000));
    const replayer = await grant(ids.organizationId, conversationId, new Date());
    const rejected = path === 'rejected request retried';
    vi.stubEnv('CHECKOUT_RETURN_LINK', first);
    stripe.create.mockRejectedValueOnce(rejected
      ? Object.assign(new (Stripe as any).errors.StripeInvalidRequestError('Rejected'), {
        statusCode: 400,
        code: 'parameter_invalid_integer',
        param: 'line_items[0][quantity]',
      })
      : new Error('Transport response lost'));

    expect(await pay(ids, { conversationId, actorId: issuer.actorId }))
      .toMatchObject({ ok: false, code: rejected ? 'checkout_unavailable' : 'checkout_pending' });

    const original = await storedIssuance(ids.bookingId);
    if (first === '1') {
      expect(original.origin.installationId).toBe(issuer.installationId);
      expect(original.returnUrl).toBe(`https://fixture.invalid/checkout-return.html?r=${original.origin.reference}`);
    } else {
      expect(original).not.toHaveProperty('origin');
      expect(original.returnUrl).toBe('https://fixture.invalid/checkout-return.html');
    }

    const url = 'https://checkout.fixture.invalid/session';
    const session = {
      id: `cs_${randomUUID()}`,
      mode: 'payment',
      status: 'open',
      payment_status: 'unpaid',
      livemode: false,
      metadata: { booking_id: String(ids.bookingId), booking_type: 'service' },
      amount_total: 500,
      currency: 'usd',
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      url,
      payment_intent: null,
    };
    stripe.create.mockResolvedValue(session);
    stripe.retrieve.mockResolvedValue(session);
    vi.stubEnv('CHECKOUT_RETURN_LINK', later);

    if (rejected) {
      expect(await pay(ids, { conversationId, actorId: replayer.actorId })).toMatchObject({ ok: true, paymentUrl: url });
    } else {
      expect(await recoverPaymentUrl(ids.organizationId, ids.bookingCode, ids.customerId))
        .toMatchObject({ checkout_status: 'available', payment_url: url });
    }

    expect(stripe.create).toHaveBeenCalledTimes(2);
    expect(stripe.create.mock.calls[0]![0].success_url).toBe(original.returnUrl);
    expect(stripe.create.mock.calls[1]).toEqual(stripe.create.mock.calls[0]);
    expect(await storedIssuance(ids.bookingId)).toEqual(original);

    // Replay of the issued session, with the flag toggled back.
    vi.stubEnv('CHECKOUT_RETURN_LINK', first);

    expect(await pay(ids, { conversationId, actorId: replayer.actorId }))
      .toMatchObject({ ok: true, replayed: true, paymentUrl: url });
    expect(stripe.create).toHaveBeenCalledTimes(2);
    expect(await storedIssuance(ids.bookingId)).toEqual(original);

    vi.stubEnv('CHECKOUT_RETURN_LINK', '1');

    expect(await follow(original)).toBe(first === '1' ? issuer.origin : 404);
  });

  it.each(['absent actor', 'unknown actor', 'foreign conversation'])('stores no origin for %s', async (kind) => {
    const ids = await fixture();
    const conversationId = randomUUID();
    const { actorId } = await grant(ids.organizationId, conversationId, new Date());
    const issuance = await checkout(ids, {
      conversationId: kind === 'foreign conversation' ? randomUUID() : conversationId,
      actorId: kind === 'absent actor' ? undefined : kind === 'unknown actor' ? randomUUID() : actorId,
    });

    expect(issuance).not.toHaveProperty('origin');
    expect(issuance.returnUrl).toBe('https://fixture.invalid/checkout-return.html');
    expect(stripe.create).toHaveBeenCalled();
  });
});
