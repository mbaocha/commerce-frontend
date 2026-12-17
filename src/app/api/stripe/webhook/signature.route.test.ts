import Stripe from 'stripe';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { POST as bookingWebhook } from '@/app/api/internal/payments/webhook/route';

import { POST as billingWebhook } from './route';

const database = vi.hoisted(() => {
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_signature_fixture');
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'whsec_signature_fixture');
  return { execute: vi.fn(), insert: vi.fn(), select: vi.fn(), transaction: vi.fn(), update: vi.fn() };
});
vi.mock('@/libs/DB', () => ({ db: database }));

const stripe = new Stripe('sk_test_signature_fixture');
const body = JSON.stringify({
  livemode: false,
  account: 'acct_signature_fixture',
  id: 'evt_signature_fixture',
  type: 'account.updated',
  data: { object: { id: 'acct_signature_fixture', charges_enabled: true } },
});

function sign(payload: string, secret = 'whsec_signature_fixture') {
  return stripe.webhooks.generateTestHeaderString({
    payload,
    secret,
  });
}

describe.each([
  { path: '/api/stripe/webhook', handler: billingWebhook, effect: 'update' },
  { path: '/api/internal/payments/webhook', handler: bookingWebhook, effect: 'insert' },
] as const)('Stripe admission on $path', ({ path, handler, effect }) => {
  const secret = handler === billingWebhook ? 'whsec_connect' : 'whsec_connected_payment';
  function deliver(payload: string, signature?: string) {
    const headers = new Headers();
    if (signature !== undefined) {
      headers.set('stripe-signature', signature);
    }
    const request = new Request(`http://localhost${path}`, { method: 'POST', headers, body: payload });
    return handler(request as Parameters<typeof billingWebhook>[0]);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    database.insert.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    database.update.mockReturnValue({ set: () => ({ where: vi.fn().mockResolvedValue(undefined) }) });
    database.select.mockReturnValue({ from: () => ({ where: () => ({ limit: async () => [{ id: 1 }] }) }) });
  });

  it('accepts raw-body signatures and calls the authorized handler', async () => {
    expect((await deliver(body, sign(body, secret))).status).toBe(200);
    expect(database[effect]).toHaveBeenCalledOnce();
  });

  it('blocks wrong destination, missing mode and wrong mode before any database call', async () => {
    expect((await deliver(body, sign(body, handler === billingWebhook ? 'whsec_connected_payment' : 'whsec_connect'))).status).toBe(400);

    for (const livemode of [true, undefined]) {
      const payload = JSON.stringify({ ...JSON.parse(body), livemode });

      expect((await deliver(payload, sign(payload, secret))).status).toBe(400);
    }
    for (const call of Object.values(database)) {
      expect(call).not.toHaveBeenCalled();
    }
  });

  it('denies absent, invalid and altered signatures before database work', async () => {
    expect((await deliver(body)).status).toBe(400);
    expect((await deliver(body, 'invalid')).status).toBe(400);
    expect((await deliver(`${body} `, sign(body, secret))).status).toBe(400);

    for (const call of Object.values(database)) {
      expect(call).not.toHaveBeenCalled();
    }
  });
});

describe('signed subscription checkout attribution', () => {
  const checkout = JSON.stringify({
    livemode: false,
    id: 'evt_checkout_fixture',
    type: 'checkout.session.completed',
    data: { object: {
      mode: 'subscription',
      status: 'complete',
      customer: 'cus_fixture',
      subscription: 'sub_fixture',
      metadata: { organizationId: '1', userId: 'owner_fixture', plan: 'basic' },
    } },
  });

  function deliver() {
    const request = new Request('http://localhost/api/stripe/webhook', {
      method: 'POST',
      body: checkout,
      headers: { 'stripe-signature': sign(checkout) },
    });
    return billingWebhook(request as Parameters<typeof billingWebhook>[0]);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    database.transaction.mockImplementation(async callback => callback(database));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    database.insert.mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) });
    database.update.mockReturnValue({ set: () => ({ where: vi.fn().mockResolvedValue(undefined) }) });
  });

  it('dispatches only for the single bound tenant', async () => {
    const retrieve = vi.spyOn(Object.getPrototypeOf(stripe.subscriptions), 'retrieve')
      .mockResolvedValueOnce({
        id: 'sub_fixture',
        customer: 'cus_fixture',
        livemode: false,
        items: { data: [] },
        status: 'active',
      });
    vi.spyOn(Object.getPrototypeOf(stripe.subscriptions), 'list').mockResolvedValueOnce({ data: [] });
    database.select.mockReturnValueOnce({
      from: () => ({ where: () => ({ limit: () => ({ for: async () => [{ id: 1, stripeCustomerId: 'cus_fixture' }] }) }) }),
    }).mockReturnValueOnce({
      from: () => ({ where: () => ({ limit: async () => [] }) }),
    }).mockReturnValueOnce({
      from: () => ({ where: () => ({ limit: async () => [] }) }),
    });

    expect((await deliver()).status).toBe(200);
    expect(retrieve).toHaveBeenCalledOnce();
    expect(retrieve).toHaveBeenCalledWith('sub_fixture');
    expect(database.update).toHaveBeenCalledOnce();
    expect(database.insert).toHaveBeenCalledOnce();
  });

  it('suppresses provider dispatch and business writes for the wrong account', async () => {
    const retrieve = vi.spyOn(Object.getPrototypeOf(stripe.subscriptions), 'retrieve').mockResolvedValue(undefined);
    database.select.mockReturnValueOnce({
      from: () => ({ where: () => ({ limit: () => ({ for: async () => [{ id: 1, stripeCustomerId: 'cus_other' }] }) }) }),
    });

    expect((await deliver()).status).toBe(200);
    expect(retrieve).not.toHaveBeenCalled();
    expect(database.update).not.toHaveBeenCalled();
    expect(database.insert).not.toHaveBeenCalled();
  });
});
