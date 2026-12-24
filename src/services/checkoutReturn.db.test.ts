import { randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GET } from '@/app/api/checkout-return/route';
import { connection, db } from '@/libs/DB';
import { bookingsSchema, chatInstallations, chatVisitorGrants, organizationsSchema } from '@/models/Schema';

import { createBooking } from './bookings';
import { createBookingPaymentIntent } from './createBookingPaymentIntent';
import { createServiceBookingDbFixture } from './serviceBookingDbFixture';

const stripe = vi.hoisted(() => ({ create: vi.fn(), account: vi.fn() }));
vi.mock('stripe', () => ({
  default: Object.assign(vi.fn().mockImplementation(() => ({
    accounts: { retrieve: stripe.account },
    checkout: { sessions: { create: stripe.create } },
  })), { createFetchHttpClient: vi.fn(), errors: { StripeInvalidRequestError: class extends Error {} } }),
}));

const isolatedDatabase = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && /^dialogcart_test[a-z0-9_]*$/.test(process.env.DB_NAME ?? '')
  && process.env.DB_HOST?.startsWith('/');

// Needs chat_visitor_grants rows: run as the fixture superuser.
describe.skipIf(!isolatedDatabase)('checkout return link in isolated PostgreSQL', () => {
  const organizations: number[] = [];

  beforeEach(() => {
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
    return { organizationId, bookingId: booking.id };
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

  async function checkout(ids: { organizationId: number; bookingId: number }, chat: object) {
    await createBookingPaymentIntent({ ...ids, requestedAmount: 5, overrideCurrency: 'usd', method: 'stripe', ...chat });
    const [row] = await db.select().from(bookingsSchema).where(eq(bookingsSchema.id, ids.bookingId));
    return (row!.meta as any).checkout_issuance;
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
