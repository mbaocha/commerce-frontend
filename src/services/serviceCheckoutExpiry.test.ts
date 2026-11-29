import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const provider = vi.hoisted(() => ({
  retrieve: vi.fn(), expire: vi.fn(), intent: vi.fn(), update: vi.fn(), select: vi.fn(),
}));

vi.mock('stripe', () => ({
  default: vi.fn().mockImplementation(() => ({
    checkout: { sessions: { retrieve: provider.retrieve, expire: provider.expire } },
    paymentIntents: { retrieve: provider.intent },
  })),
}));
vi.mock('@/libs/DB', () => ({ db: { update: provider.update, select: provider.select } }));

import { expireServiceCheckoutHold, reconcileServiceCheckoutHolds } from './serviceCheckoutExpiry';

const hold = {
  id: 1,
  status: 'pending',
  createdAt: new Date('2000-01-01T00:00:00Z'),
  meta: {
    service_checkout: true,
    checkout_issuance_started: true,
    payment_reference: { checkout_session_id: 'cs_test', stripe_account: 'acct_test' },
  },
};

beforeEach(() => {
  Object.values(provider).forEach(mock => mock.mockReset());
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_isolated');
  provider.update.mockReturnValue({ set: () => ({
    where: () => ({ returning: async () => [{ id: hold.id }] }),
  }) });
});

afterEach(() => vi.unstubAllEnvs());

it('closes checkout before releasing a hold with no payment', async () => {
  provider.retrieve.mockResolvedValue({ id: 'cs_test', status: 'open' });
  provider.expire.mockResolvedValue({ status: 'expired', payment_status: 'unpaid', payment_intent: null });
  expect(await expireServiceCheckoutHold(hold)).toBe(true);
  expect(provider.expire).toHaveBeenCalledWith('cs_test', {}, { stripeAccount: 'acct_test' });
  expect(provider.update.mock.invocationCallOrder[0]).toBeGreaterThan(provider.expire.mock.invocationCallOrder[0]!);
});

it.each(['processing', 'succeeded'])('preserves capacity for an intent in %s', async (status) => {
  provider.retrieve.mockResolvedValue({ status: 'expired', payment_status: 'unpaid', payment_intent: 'pi_test' });
  provider.intent.mockResolvedValue({ status });
  expect(await expireServiceCheckoutHold(hold)).toBe(false);
  expect(provider.update).not.toHaveBeenCalled();
});

it('keeps the hold when expiry races checkout completion or Stripe times out', async () => {
  provider.retrieve.mockResolvedValueOnce({ id: 'cs_test', status: 'open' });
  provider.expire.mockRejectedValueOnce(new Error('already complete'));
  expect(await expireServiceCheckoutHold(hold)).toBe(false);
  provider.retrieve.mockRejectedValueOnce(new Error('timeout'));
  expect(await expireServiceCheckoutHold(hold)).toBe(false);
  expect(provider.update).not.toHaveBeenCalled();
});

it('preserves legacy and unaccounted-for checkout attempts', async () => {
  expect(await expireServiceCheckoutHold({ ...hold, meta: {} })).toBe(false);
  expect(await expireServiceCheckoutHold({
    ...hold, meta: { service_checkout: true, checkout_issuance_started: true },
  })).toBe(false);
  expect(provider.retrieve).not.toHaveBeenCalled();
  expect(provider.update).not.toHaveBeenCalled();
});

it('leaves a live checkout hold alone', async () => {
  const meta = { ...hold.meta, hold_expires_at: '2999-01-01T00:00:00Z' };
  expect(await expireServiceCheckoutHold({ ...hold, meta })).toBe(false);
  expect(provider.retrieve).not.toHaveBeenCalled();
  expect(provider.update).not.toHaveBeenCalled();
});

it.each([false, null, 'true', 1, {}])('preserves an unlinked hold with issuance marker %j', async (marker) => {
  const meta = { service_checkout: true, checkout_issuance_started: marker };
  expect(await expireServiceCheckoutHold({ ...hold, meta })).toBe(false);
  expect(provider.retrieve).not.toHaveBeenCalled();
  expect(provider.update).not.toHaveBeenCalled();
});

it('preserves a hold with a malformed checkout reference', async () => {
  const meta = { ...hold.meta, payment_reference: { checkout_session_id: 'cs_test' } };
  expect(await expireServiceCheckoutHold({ ...hold, meta })).toBe(false);
  expect(provider.retrieve).not.toHaveBeenCalled();
  expect(provider.update).not.toHaveBeenCalled();
});

it('checks linked checkout evidence even when the issuance marker is malformed', async () => {
  provider.retrieve.mockResolvedValue({ status: 'expired', payment_status: 'unpaid', payment_intent: 'pi_test' });
  provider.intent.mockResolvedValue({ status: 'canceled' });
  expect(await expireServiceCheckoutHold({
    ...hold, meta: { ...hold.meta, checkout_issuance_started: null },
  })).toBe(true);
  expect(provider.retrieve).toHaveBeenCalledWith('cs_test', {}, { stripeAccount: 'acct_test' });
  expect(provider.intent).toHaveBeenCalledWith('pi_test', {}, { stripeAccount: 'acct_test' });
});

it('does not release capacity if confirmation changed the row first', async () => {
  provider.retrieve.mockResolvedValue({ status: 'expired', payment_status: 'unpaid', payment_intent: null });
  provider.update.mockReturnValue({ set: () => ({ where: () => ({ returning: async () => [] }) }) });
  expect(await expireServiceCheckoutHold(hold)).toBe(false);
});

it('bounds the page and advances past unlinked holds and provider or database failures', async () => {
  const rows = [
    { ...hold, meta: { service_checkout: true, checkout_issuance_started: true } },
    { ...hold, id: 2 },
    { ...hold, id: 3, meta: { service_checkout: true } },
    { ...hold, id: 4, meta: { service_checkout: true } },
  ];
  const limit = vi.fn().mockResolvedValueOnce(rows).mockResolvedValueOnce(rows.slice(-1)).mockResolvedValueOnce([]);
  provider.select.mockReturnValue({ from: () => ({ where: () => ({ orderBy: () => ({ limit }) }) }) });
  provider.retrieve.mockRejectedValueOnce(new Error('provider timeout'));
  provider.update.mockImplementationOnce(() => { throw new Error('database error'); });

  const first = await reconcileServiceCheckoutHolds({ limit: 3 });
  expect(limit).toHaveBeenNthCalledWith(1, 4);
  expect(first).toEqual({
    processed: 3, expired: 0, skipped: 1, failed: 2, skipReasons: { checkout_reference_missing: 1 }, nextAfterId: 3,
  });
  expect(await reconcileServiceCheckoutHolds({ afterId: first.nextAfterId!, limit: 3 })).toEqual({
    processed: 1, expired: 1, skipped: 0, failed: 0, skipReasons: {}, nextAfterId: null,
  });
  expect(await reconcileServiceCheckoutHolds({ afterId: 3, limit: 3 })).toEqual({
    processed: 0, expired: 0, skipped: 0, failed: 0, skipReasons: {}, nextAfterId: null,
  });
  expect(provider.retrieve).toHaveBeenCalledOnce();
  expect(provider.update).toHaveBeenCalledTimes(2);
});

it('counts a concurrent confirmation or repeated expiry as skipped', async () => {
  provider.select.mockReturnValue({
    from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [hold] }) }) }),
  });
  provider.retrieve.mockResolvedValue({ status: 'expired', payment_status: 'unpaid', payment_intent: null });
  provider.update.mockReturnValue({ set: () => ({ where: () => ({ returning: async () => [] }) }) });
  expect(await reconcileServiceCheckoutHolds({ limit: 1 })).toEqual({
    processed: 1, expired: 0, skipped: 1, failed: 0, skipReasons: { booking_changed: 1 }, nextAfterId: null,
  });
});
