import { expect, it, vi } from 'vitest';

import { POST } from './route';

const { createSession, retrieve } = vi.hoisted(() => ({
  createSession: vi.fn(),
  retrieve: vi.fn(async () => ({
    id: 'price_test',
    currency: 'gbp',
    active: true,
    livemode: false,
    recurring: { interval: 'month', interval_count: 1 },
  })),
}));
vi.mock('@clerk/nextjs/server', () => ({ auth: async () => ({ userId: 'owner', orgId: 'test-org' }) }));
vi.mock('@/utils/organization', () => ({ getOrganization: async () => ({ id: 7, userId: 'owner', country: 'GB' }) }));
vi.mock('@/libs/DB', () => ({ db: {} }));
vi.mock('@/services/stripeTenantBinding', () => ({ hasConflictingStripeCustomerBinding: vi.fn() }));
vi.mock('@/utils/currency', () => ({ getCurrencyFromCountry: () => 'gbp', getPriceId: () => 'price_test' }));
vi.mock('stripe', () => ({
  default: class StripeDouble {
    prices = { retrieve };
    checkout = { sessions: { create: createSession } };
  },
}));

it('returns the checkout link only to the authorized caller and omits sensitive log fields', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const url = 'https://checkout.example.test/private-checkout-value';
  createSession.mockResolvedValue({ id: 'private-checkout-id', url });
  const request = new Request('http://localhost/api/stripe/create-checkout-session', {
    method: 'POST',
    body: JSON.stringify({ plan: 'basic', contact: 'private-contact-value' }),
  });
  try {
    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sessionId: 'private-checkout-id', url });
    expect(retrieve).toHaveBeenCalledWith('price_test');
    expect(retrieve.mock.invocationCallOrder[0]!).toBeLessThan(createSession.mock.invocationCallOrder[0]!);
    expect(createSession).toHaveBeenCalledOnce();
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/private-contact-value|private-checkout/);
  } finally {
    log.mockRestore();
  }
});
