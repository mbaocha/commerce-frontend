import Stripe from 'stripe';
import { afterEach, expect, it, vi } from 'vitest';

import { stripeEvent } from '@/services/stripeEvent';

import { priceEntries, signingSecrets, stripeKey, verifyPrice } from './stripeMode.mjs';

afterEach(() => vi.unstubAllEnvs());

it.each(['test', 'live'])('binds credentials, prices and signed event source in %s', (mode) => {
  const live = mode === 'live';
  const other = live ? 'test' : 'live';
  vi.stubEnv('STRIPE_MODE', mode);
  vi.stubEnv('STRIPE_SECRET_KEY', `sk_${mode}_fixture`);
  vi.stubEnv('NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY', `pk_${mode}_fixture`);
  const stripe = new Stripe(stripeKey());
  const price = { id: 'price_123', active: true, currency: 'gbp', livemode: live, recurring: { interval: 'month', interval_count: 1 } } as Stripe.Price;
  verifyPrice(price, price.id, 'gbp', live);

  expect(() => verifyPrice(price, price.id, 'usd', live)).toThrow();
  expect(() => verifyPrice(price, 'price_other', 'gbp', live)).toThrow();
  expect(() => verifyPrice(price, price.id, 'gbp', !live)).toThrow();

  const keys = signingSecrets();
  for (const [index, key] of keys.entries()) {
    const account = index % 2 ? 'acct_fixture' : undefined;
    const type = index === 1 ? 'account.updated' : index === 0 ? 'invoice.payment_failed' : 'payment_intent.succeeded';
    const body = JSON.stringify({ type, account, livemode: live, data: { object: { id: account ?? 'fixture' } } });
    const sign = (secret: string) => stripe.webhooks.generateTestHeaderString({ payload: body, secret });

    expect(stripeEvent(stripe, body, sign(key!), index >= 2).type).toBe(type);

    for (const wrong of keys.filter(k => k !== key)) {
      expect(() => stripeEvent(stripe, body, sign(wrong!), index >= 2)).toThrow();
    }
  }
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', keys[1]);

  expect(() => signingSecrets()).toThrow();
  expect(() => stripeKey(process.env, `pk_${other}_fixture`)).toThrow();

  vi.stubEnv('STRIPE_SECRET_KEY', `sk_${other}_fixture`);

  expect(() => stripeKey()).toThrow();

  vi.stubEnv('STRIPE_MODE', undefined);

  expect(() => stripeKey()).toThrow();
});

it('rejects ambiguous price assignments', () => {
  expect(priceEntries('basic-gbp=price_123')).toEqual([['basic', 'gbp', 'price_123']]);
  expect(() => priceEntries('basic-gbp=price_123,premium-gbp=price_123')).toThrow();
});
