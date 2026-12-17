import { randomUUID } from 'node:crypto';

import { eq, sql } from 'drizzle-orm';
import Stripe from 'stripe';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { POST as cancelSubscription } from '@/app/api/stripe/cancel-subscription/route';
import { POST as checkout } from '@/app/api/stripe/create-checkout-session/route';
import { GET as connectStatus, POST as connectOnboarding } from '@/app/api/stripe/embedded-onboarding/route';
import { POST } from '@/app/api/stripe/webhook/route';
import { db } from '@/libs/DB';
import { billingSubscriptionsSchema, organizationsSchema, subscriptionCancellationsSchema } from '@/models/Schema';

import { establishStripeConnectAccount } from './stripeTenantBinding';

const auth = vi.hoisted(() => vi.fn());
vi.mock('@clerk/nextjs/server', () => ({ auth, currentUser: vi.fn() }));

const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && /^dialogcart_test[a-z0-9_]*$/.test(process.env.DB_NAME ?? '')
  && process.env.DB_HOST?.startsWith('/');

const stripe = new Stripe('sk_test_security_binding');

function latch() {
  let open!: () => void;
  const pending = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { pending, open };
}

async function waitForCompetingLock() {
  await vi.waitFor(async () => {
    const { rows } = await db.execute<{ waiting: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND query ILIKE '%"organizations"%for update%'
      ) AS waiting
    `);

    expect(rows[0]?.waiting).toBe(true);
  }, { timeout: 2000 });
}

describe.skipIf(!isolated)('tenant Stripe binding on competing requests', () => {
  const fixtures: number[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const id of fixtures.splice(0)) {
      await db.delete(organizationsSchema).where(eq(organizationsSchema.id, id));
    }
  });

  async function tenant() {
    const [organization] = await db.insert(organizationsSchema)
      .values({ userId: `stripe-binding-${randomUUID()}`, businessName: 'Stripe binding fixture' })
      .returning();
    fixtures.push(organization!.id);
    return organization!;
  }

  it('rejects wrong plan, currency and mode before creating subscription checkout', async () => {
    const organization = await tenant();
    auth.mockResolvedValue({ userId: organization.userId });
    vi.stubEnv('NEXT_PUBLIC_STRIPE_PRICES', 'basic-gbp=price_123,premium-gbp=price_456');
    try {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const create = vi.spyOn(Object.getPrototypeOf(stripe.checkout.sessions), 'create')
        .mockResolvedValue({ id: 'cs_fixture' });
      const price = { id: 'price_123', active: true, currency: 'gbp', livemode: false, recurring: { interval: 'month', interval_count: 1 } };
      const lookup = vi.spyOn(Object.getPrototypeOf(stripe.prices), 'retrieve')
        .mockResolvedValueOnce({ ...price, currency: 'usd' })
        .mockResolvedValueOnce({ ...price, livemode: true })
        .mockResolvedValue(price);
      const buy = (priceId: string) => checkout(new Request('http://localhost/checkout', {
        method: 'POST',
        body: JSON.stringify({ plan: 'basic', priceId }),
      }));

      expect((await buy('price_456')).status).toBe(400);
      expect(lookup).not.toHaveBeenCalled();
      expect((await buy('price_123')).status).toBe(500);
      expect((await buy('price_123')).status).toBe(500);
      expect(create).not.toHaveBeenCalled();
      expect((await buy('price_123')).status).toBe(200);
      expect(create).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('provisions one Connect account when two authorized entry points compete', async () => {
    const organization = await tenant();
    const started = latch();
    const resume = latch();
    const firstCreate = vi.fn(async () => {
      started.open();
      await resume.pending;
      return { id: 'acct_first_fixture' };
    });
    const otherCreate = vi.fn(async () => ({ id: 'acct_wrong_fixture' }));
    const first = establishStripeConnectAccount(organization.id, firstCreate);
    await started.pending;
    const second = establishStripeConnectAccount(organization.id, otherCreate);
    try {
      await waitForCompetingLock();
    } finally {
      resume.open();
    }

    expect(await Promise.all([first, second])).toEqual(['acct_first_fixture', 'acct_first_fixture']);
    expect(firstCreate).toHaveBeenCalledOnce();
    expect(otherCreate).not.toHaveBeenCalled();
  });

  it('keeps the winning signed checkout binding and never dispatches for the competing customer', async () => {
    const organization = await tenant();
    const started = latch();
    const resume = latch();
    const subscriptionResource = Object.getPrototypeOf(stripe.subscriptions);
    const retrieve = vi.spyOn(subscriptionResource, 'retrieve').mockImplementation(async () => {
      started.open();
      await resume.pending;
      return { id: 'sub_winner', customer: 'cus_winner', livemode: false, items: { data: [] }, status: 'active' };
    });
    const list = vi.spyOn(subscriptionResource, 'list').mockResolvedValue({ data: [] });
    const cancel = vi.spyOn(subscriptionResource, 'cancel');
    const deliver = (customer: string, subscription: string) => {
      const body = JSON.stringify({
        livemode: false,
        type: 'checkout.session.completed',
        data: { object: {
          mode: 'subscription',
          status: 'complete',
          customer,
          subscription,
          metadata: { organizationId: String(organization.id), userId: organization.userId, plan: customer },
        } },
      });
      const signed = stripe.webhooks.generateTestHeaderString({
        payload: body,
        secret: process.env.STRIPE_WEBHOOK_SECRET!,
      });
      return POST(new Request('http://localhost/api/stripe/webhook', {
        method: 'POST',
        body,
        headers: { 'stripe-signature': signed },
      }) as Parameters<typeof POST>[0]);
    };
    const first = deliver('cus_winner', 'sub_winner');
    await started.pending;
    const second = deliver('cus_other', 'sub_other');
    try {
      await waitForCompetingLock();
    } finally {
      resume.open();
    }

    expect((await Promise.all([first, second])).map(response => response.status)).toEqual([200, 200]);
    expect(retrieve).toHaveBeenCalledOnce();
    expect(retrieve).toHaveBeenCalledWith('sub_winner');
    expect(list).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();

    const [saved] = await db.select().from(organizationsSchema).where(eq(organizationsSchema.id, organization.id));

    expect(saved).toMatchObject({ stripeCustomerId: 'cus_winner', stripeSubscriptionId: 'sub_winner' });

    const plans = await db.select().from(billingSubscriptionsSchema)
      .where(eq(billingSubscriptionsSchema.organizationId, organization.id));

    expect(plans).toMatchObject([{ plan: 'cus_winner' }]);
  });

  it('keeps a newer same-customer subscription authoritative during cleanup and stale replay', async () => {
    const organization = await tenant();
    const olderCleanup = latch();
    const finishOlder = latch();
    const subscriptionResource = Object.getPrototypeOf(stripe.subscriptions);
    const subscription = (id: string, created: number) => ({
      id,
      created,
      customer: 'cus_shared_fixture',
      livemode: false,
      items: { data: [] },
      status: 'active',
    });
    const older = subscription('sub_older_fixture', 1_780_000_000);
    const newer = subscription('sub_newer_fixture', 1_780_000_001);
    vi.spyOn(subscriptionResource, 'retrieve').mockImplementation(async (id: unknown) => id === older.id ? older : newer);
    const list = vi.spyOn(subscriptionResource, 'list')
      .mockImplementationOnce(async () => {
        olderCleanup.open();
        await finishOlder.pending;
        return { data: [older, newer] };
      })
      .mockResolvedValue({ data: [older, newer] });
    const cancel = vi.spyOn(subscriptionResource, 'cancel').mockResolvedValue(older);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const deliver = (which: typeof older) => {
      const body = JSON.stringify({
        livemode: false,
        type: 'checkout.session.completed',
        data: { object: {
          mode: 'subscription',
          status: 'complete',
          customer: which.customer,
          subscription: which.id,
          metadata: { organizationId: String(organization.id), userId: organization.userId, plan: which.id },
        } },
      });
      const signature = stripe.webhooks.generateTestHeaderString({
        payload: body,
        secret: process.env.STRIPE_WEBHOOK_SECRET!,
      });
      return POST(new Request('http://localhost/api/stripe/webhook', {
        method: 'POST',
        body,
        headers: { 'stripe-signature': signature },
      }) as Parameters<typeof POST>[0]);
    };
    const first = deliver(older);
    await olderCleanup.pending;
    try {
      expect((await deliver(newer)).status).toBe(200);
    } finally {
      finishOlder.open();
    }

    expect((await first).status).toBe(200);
    expect((await deliver(older)).status).toBe(200);
    expect(list).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledWith(older.id);

    const [current] = await db.select().from(organizationsSchema).where(eq(organizationsSchema.id, organization.id));

    expect(current).toMatchObject({ stripeSubscriptionId: newer.id, stripeCustomerId: newer.customer });
    expect(await db.select().from(billingSubscriptionsSchema)
      .where(eq(billingSubscriptionsSchema.organizationId, organization.id))).toMatchObject([{ plan: newer.id }]);

    log.mockRestore();
  });

  it('rejects signed and browser work for a customer historically shared by two tenants', async () => {
    const first = await tenant();
    const second = await tenant();
    const customer = 'cus_conflicting_legacy_fixture';
    const account = 'acct_conflicting_legacy_fixture';
    for (const [organization, subscription] of [[first, 'sub_first_fixture'], [second, 'sub_second_fixture']] as const) {
      await db.update(organizationsSchema).set({ stripeCustomerId: customer, stripeSubscriptionId: subscription, stripeConnectAccountId: account })
        .where(eq(organizationsSchema.id, organization.id));
    }
    const before = await db.select().from(organizationsSchema).where(eq(organizationsSchema.stripeCustomerId, customer));
    const subscriptions = Object.getPrototypeOf(stripe.subscriptions);
    const retrieve = vi.spyOn(subscriptions, 'retrieve').mockResolvedValue({
      id: 'sub_second_fixture',
      customer,
      created: 1_780_000_000,
      livemode: false,
      items: { data: [] },
    });
    const list = vi.spyOn(subscriptions, 'list').mockResolvedValue({ data: [] });
    const cancel = vi.spyOn(subscriptions, 'cancel').mockResolvedValue(undefined);
    const retrieveAccount = vi.spyOn(Object.getPrototypeOf(stripe.accounts), 'retrieve').mockResolvedValue(undefined);
    const create = vi.spyOn(Object.getPrototypeOf(stripe.checkout.sessions), 'create').mockResolvedValue(undefined);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const body = JSON.stringify({
      livemode: false,
      type: 'checkout.session.completed',
      data: { object: {
        mode: 'subscription',
        status: 'complete',
        customer,
        subscription: 'sub_second_fixture',
        metadata: { organizationId: String(second.id), userId: second.userId, plan: 'basic' },
      } },
    });
    const signature = stripe.webhooks.generateTestHeaderString({
      payload: body,
      secret: process.env.STRIPE_WEBHOOK_SECRET!,
    });

    expect((await POST(new Request('http://localhost/webhook', {
      method: 'POST',
      body,
      headers: { 'stripe-signature': signature },
    }) as Parameters<typeof POST>[0])).status).toBe(200);

    auth.mockResolvedValue({ userId: first.userId });

    expect((await checkout(new Request('http://localhost/checkout', {
      method: 'POST',
      body: JSON.stringify({ plan: 'basic' }),
    }))).status).toBe(403);
    expect((await cancelSubscription(new Request('http://localhost/cancel', {
      method: 'POST',
      body: '{}',
    }) as Parameters<typeof cancelSubscription>[0])).status).toBe(403);
    expect((await connectStatus(new Request(`http://localhost/connect?accountId=${account}`))).status).toBe(403);
    expect((await connectOnboarding(new Request('http://localhost/connect', {
      method: 'POST',
      body: JSON.stringify({ accountId: account }),
    }))).status).toBe(403);

    for (const [type, object] of [
      ['account.updated', { id: account, details_submitted: true }],
      ['customer.subscription.updated', { id: 'sub_first_fixture', customer, status: 'canceled' }],
      ['customer.subscription.deleted', { id: 'sub_second_fixture', customer }],
    ] as const) {
      const eventBody = JSON.stringify({ livemode: false, account: type === 'account.updated' ? account : undefined, type, data: { object } });
      const eventSignature = stripe.webhooks.generateTestHeaderString({
        payload: eventBody,
        secret: type === 'account.updated' ? 'whsec_connect' : process.env.STRIPE_WEBHOOK_SECRET!,
      });

      expect((await POST(new Request('http://localhost/webhook', {
        method: 'POST',
        body: eventBody,
        headers: { 'stripe-signature': eventSignature },
      }) as Parameters<typeof POST>[0])).status).toBe(200);
    }
    for (const provider of [retrieve, list, cancel, create, retrieveAccount]) {
      expect(provider).not.toHaveBeenCalled();
    }

    expect(await db.select().from(organizationsSchema).where(eq(organizationsSchema.stripeCustomerId, customer))).toEqual(before);

    for (const organization of [first, second]) {
      expect(await db.select().from(billingSubscriptionsSchema)
        .where(eq(billingSubscriptionsSchema.organizationId, organization.id))).toEqual([]);
    }
  });

  it('records an authorized browser subscription cancellation only in its tenant history', async () => {
    const organization = await tenant();
    const foreign = await tenant();
    const customer = 'cus_cancellation_fixture';
    const subscription = 'sub_cancellation_fixture';
    await db.update(organizationsSchema).set({ stripeCustomerId: customer, stripeSubscriptionId: subscription })
      .where(eq(organizationsSchema.id, organization.id));
    const [original] = await db.insert(subscriptionCancellationsSchema).values({
      organizationId: foreign.id,
      stripeSubscriptionId: subscription,
      comment: 'Foreign legacy history fixture',
    }).returning();
    const client = Object.getPrototypeOf(stripe.subscriptions);
    vi.spyOn(client, 'list').mockResolvedValue({
      data: [{ livemode: false, id: subscription, customer }, { livemode: false, id: 'foreign_provider_sub', customer: 'another_customer' }],
    });
    const cancel = vi.spyOn(client, 'cancel').mockResolvedValue({ id: subscription });
    auth.mockResolvedValue({ userId: organization.userId });
    const response = await cancelSubscription(new Request('http://localhost/cancel', {
      method: 'POST',
      body: JSON.stringify({ comment: 'Authorized local cancellation' }),
    }) as Parameters<typeof cancelSubscription>[0]);

    expect(response.status).toBe(200);
    expect(cancel).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledWith(subscription, expect.anything());

    const rows = await db.select().from(subscriptionCancellationsSchema)
      .where(eq(subscriptionCancellationsSchema.stripeSubscriptionId, subscription));

    expect(rows).toHaveLength(2);
    expect(rows.find(row => row.organizationId === foreign.id)).toEqual(original);
    expect(rows.find(row => row.organizationId === organization.id)).toMatchObject({
      comment: 'Authorized local cancellation',
    });
  });
});
