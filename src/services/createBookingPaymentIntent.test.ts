import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stripeMocks = vi.hoisted(() => ({
  paymentIntentsCreate: vi.fn(),
  paymentLinksCreate: vi.fn(),
  checkoutCreate: vi.fn(),
}));

vi.mock('stripe', () => ({
  default: vi.fn().mockImplementation(() => ({
    paymentIntents: { create: stripeMocks.paymentIntentsCreate },
    paymentLinks: { create: stripeMocks.paymentLinksCreate },
    checkout: { sessions: { create: stripeMocks.checkoutCreate } },
  })),
}));

const dbMocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  select: vi.fn(),
  update: vi.fn(),
  execute: vi.fn(),
}));

const idempotencyMocks = vi.hoisted(() => ({
  claimIdempotencyKey: vi.fn(),
  completeIdempotencyKey: vi.fn(),
  failIdempotencyKey: vi.fn(),
  lockBookingRowForUpdate: vi.fn(),
}));

vi.mock('@/libs/DB', () => ({
  db: {
    transaction: dbMocks.transaction,
    select: dbMocks.select,
    update: dbMocks.update,
  },
}));

vi.mock('@/services/idempotency', () => idempotencyMocks);

import {
  createBookingPaymentIntent,
  fingerprintPaymentIntentRequest,
  isMalformedStoredPaymentReference,
  isValidStoredPaymentReference,
  paymentIntentScopeKey,
  stripePaymentIntentIdempotencyKey,
  stripePaymentLinkIdempotencyKey,
} from '@/services/createBookingPaymentIntent';

const baseBooking = {
  id: 51,
  organizationId: 1,
  bookingType: 'service',
  status: 'pending',
  createdAt: new Date('2026-08-31T09:00:00.000Z'),
  meta: {
    hold_expires_at: '2026-08-31T09:15:00.000Z',
    confirmation_reservation_fee: 25,
    payment_required_before_confirmation: true,
  },
  itemName: 'Oil Change',
  itemConfig: { price: 80, reservationFee: 25, currency: 'USD' },
};

function mockOrganizationSelect(org: Record<string, unknown> | null) {
  vi.mocked(dbMocks.select).mockImplementationOnce(() => ({
    from: () => ({
      where: () => ({
        limit: vi.fn().mockResolvedValue(org ? [org] : []),
      }),
    }),
  }) as never);
}

function mockBookingSelect(booking: Record<string, unknown> | null) {
  vi.mocked(dbMocks.select).mockImplementationOnce(() => ({
    from: () => ({
      innerJoin: () => ({
        where: () => ({
          limit: vi.fn().mockResolvedValue(booking ? [booking] : []),
        }),
      }),
    }),
  }) as never);
}

function wireTransaction() {
  vi.mocked(dbMocks.transaction).mockImplementation(async (callback) => {
    const tx = {
      execute: vi.fn().mockResolvedValue(undefined),
      select: dbMocks.select,
      update: dbMocks.update,
    };
    return callback(tx as never);
  });
}

describe('createBookingPaymentIntent helpers', () => {
  it('derives stable scope and Stripe idempotency keys', () => {
    expect(paymentIntentScopeKey(1, 51)).toBe('1:51');
    expect(stripePaymentIntentIdempotencyKey(1, 51)).toBe('pi-create-1-51');
    expect(stripePaymentLinkIdempotencyKey(1, 51)).toBe('plink-create-1-51');
  });

  it('fingerprints derived charge authority', () => {
    const a = fingerprintPaymentIntentRequest({
      organizationId: 1,
      bookingId: 51,
      amountInMinor: 2500,
      currency: 'usd',
      bookingType: 'service',
    });
    const b = fingerprintPaymentIntentRequest({
      organizationId: 1,
      bookingId: 51,
      amountInMinor: 2500,
      currency: 'usd',
      bookingType: 'service',
    });
    const c = fingerprintPaymentIntentRequest({
      organizationId: 1,
      bookingId: 51,
      amountInMinor: 8000,
      currency: 'usd',
      bookingType: 'service',
    });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it('validates stored payment references fail-closed', () => {
    expect(isValidStoredPaymentReference({
      payment_intent_id: 'pi_123',
      payment_url: 'https://pay.stripe.com/test',
    })).toBe(true);
    expect(isMalformedStoredPaymentReference({
      payment_intent_id: 'pi_123',
      payment_url: 'http://bad',
    })).toBe(true);
    expect(isMalformedStoredPaymentReference({
      payment_intent_id: 'pi_123',
    })).toBe(true);
  });
});

describe('createBookingPaymentIntent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-31T09:05:00.000Z'));
    stripeMocks.paymentIntentsCreate.mockResolvedValue({ id: 'pi_test_123' });
    stripeMocks.paymentLinksCreate.mockResolvedValue({ url: 'https://pay.stripe.com/test' });
    wireTransaction();
    idempotencyMocks.lockBookingRowForUpdate.mockResolvedValue(undefined);
    idempotencyMocks.completeIdempotencyKey.mockResolvedValue(undefined);
    idempotencyMocks.failIdempotencyKey.mockResolvedValue(undefined);
    dbMocks.update.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([]),
      }),
    } as never);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['2026-08-31T09:15:00.000Z', false],
    ['2026-08-31T09:45:00.000Z', true],
  ])('issues one Checkout Session with a supported hold deadline (%s)', async (deadline, nativeExpiry) => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://commerce.test');
    try {
      const booking = {
        ...baseBooking,
        meta: { ...baseBooking.meta, service_checkout: true, hold_expires_at: deadline },
      };
      mockOrganizationSelect({ id: 1, country: 'US', stripeConnectAccountId: 'acct_test' });
      mockBookingSelect(booking);
      mockBookingSelect({ ...booking, meta: { ...booking.meta, checkout_issuance_started: true } });
      idempotencyMocks.claimIdempotencyKey.mockResolvedValue({ kind: 'claimed', record: { id: 10 } });
      stripeMocks.checkoutCreate.mockResolvedValue({ id: 'cs_test', url: 'https://checkout.stripe.com/test' });
      const input = { organizationId: 1, bookingId: 51, requestedAmount: 80, method: 'stripe' as const };
      expect(await createBookingPaymentIntent(input)).toMatchObject({
        ok: true, paymentUrl: 'https://checkout.stripe.com/test',
      });
      expect(stripeMocks.checkoutCreate).toHaveBeenCalledOnce();
      expect(stripeMocks.checkoutCreate).toHaveBeenCalledWith(
        expect.objectContaining({ mode: 'payment' }),
        { stripeAccount: 'acct_test', idempotencyKey: 'service-checkout-1-51' },
      );
      expect(stripeMocks.checkoutCreate.mock.calls[0]?.[0].expires_at).toBe(
        nativeExpiry ? Date.parse(deadline) / 1000 : undefined,
      );
      const set = dbMocks.update.mock.results[0]!.value.set;
      expect(set).toHaveBeenCalledWith(expect.objectContaining({ meta: expect.objectContaining({
        payment_reference: expect.objectContaining({ checkout_session_id: 'cs_test', stripe_account: 'acct_test' }),
      }) }));
      expect(stripeMocks.paymentIntentsCreate).not.toHaveBeenCalled();
      expect(stripeMocks.paymentLinksCreate).not.toHaveBeenCalled();
      mockOrganizationSelect({ id: 1, country: 'US', stripeConnectAccountId: 'acct_test' });
      mockBookingSelect({ ...booking, status: 'expired' });
      expect(await createBookingPaymentIntent(input)).toMatchObject({ ok: false, status: 409 });
      expect(stripeMocks.checkoutCreate).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('creates one PaymentIntent and one PaymentLink on first valid request', async () => {
    mockOrganizationSelect({ id: 1, country: 'US', stripeConnectAccountId: null });
    mockBookingSelect(baseBooking);
    idempotencyMocks.claimIdempotencyKey.mockResolvedValue({
      kind: 'claimed',
      record: { id: 10 },
    });
    mockBookingSelect(baseBooking);

    const result = await createBookingPaymentIntent({
      organizationId: 1,
      bookingId: 51,
      requestedAmount: 80,
      method: 'stripe',
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.paymentUrl).toBe('https://pay.stripe.com/test');
      expect(result.replayed).toBe(false);
    }
    expect(stripeMocks.paymentIntentsCreate).toHaveBeenCalledTimes(1);
    expect(stripeMocks.paymentLinksCreate).toHaveBeenCalledTimes(1);
    expect(stripeMocks.paymentIntentsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 2500 }),
      expect.objectContaining({ idempotencyKey: 'pi-create-1-51' }),
    );
    expect(stripeMocks.paymentLinksCreate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ idempotencyKey: 'plink-create-1-51' }),
    );
  });

  it('replays stored payment reference without Stripe calls', async () => {
    mockOrganizationSelect({ id: 1, country: 'US', stripeConnectAccountId: null });
    mockBookingSelect({
      ...baseBooking,
      meta: {
        ...baseBooking.meta,
        payment_reference: {
          payment_intent_id: 'pi_existing',
          payment_url: 'https://pay.stripe.com/existing',
        },
      },
    });
    idempotencyMocks.claimIdempotencyKey.mockResolvedValue({
      kind: 'claimed',
      record: { id: 11 },
    });

    const result = await createBookingPaymentIntent({
      organizationId: 1,
      bookingId: 51,
      requestedAmount: 80,
      method: 'stripe',
    });

    expect(result).toEqual({
      ok: true,
      status: 200,
      paymentUrl: 'https://pay.stripe.com/existing',
      replayed: true,
    });
    expect(stripeMocks.paymentIntentsCreate).not.toHaveBeenCalled();
    expect(stripeMocks.paymentLinksCreate).not.toHaveBeenCalled();
    expect(idempotencyMocks.completeIdempotencyKey).toHaveBeenCalledWith(
      expect.anything(),
      11,
      { payment_url: 'https://pay.stripe.com/existing' },
    );
  });

  it('replays completed idempotency operation without Stripe calls', async () => {
    mockOrganizationSelect({ id: 1, country: 'US', stripeConnectAccountId: null });
    mockBookingSelect(baseBooking);
    idempotencyMocks.claimIdempotencyKey.mockResolvedValue({
      kind: 'replay',
      record: {
        id: 12,
        response: { payment_url: 'https://pay.stripe.com/replayed' },
      },
    });

    const result = await createBookingPaymentIntent({
      organizationId: 1,
      bookingId: 51,
      requestedAmount: 80,
      method: 'stripe',
    });

    expect(result).toEqual({
      ok: true,
      status: 200,
      paymentUrl: 'https://pay.stripe.com/replayed',
      replayed: true,
    });
    expect(stripeMocks.paymentIntentsCreate).not.toHaveBeenCalled();
  });

  it('rejects expired holds without Stripe calls', async () => {
    vi.setSystemTime(new Date('2026-08-31T09:20:00.000Z'));
    mockOrganizationSelect({ id: 1, country: 'US', stripeConnectAccountId: null });
    mockBookingSelect(baseBooking);
    idempotencyMocks.claimIdempotencyKey.mockResolvedValue({
      kind: 'claimed',
      record: { id: 13 },
    });

    const result = await createBookingPaymentIntent({
      organizationId: 1,
      bookingId: 51,
      requestedAmount: 80,
      method: 'stripe',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(409);
      expect(result.code).toBe('hold_expired');
    }
    expect(stripeMocks.paymentIntentsCreate).not.toHaveBeenCalled();
  });

  it('rejects cross-organization access as not found', async () => {
    mockOrganizationSelect({ id: 1, country: 'US', stripeConnectAccountId: null });
    mockBookingSelect({ ...baseBooking, organizationId: 2 });

    const result = await createBookingPaymentIntent({
      organizationId: 1,
      bookingId: 51,
      requestedAmount: 80,
      method: 'stripe',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(404);
      expect(result.code).toBe('not_found');
    }
    expect(idempotencyMocks.claimIdempotencyKey).not.toHaveBeenCalled();
  });

  it('rejects malformed stored payment reference fail-closed', async () => {
    mockOrganizationSelect({ id: 1, country: 'US', stripeConnectAccountId: null });
    mockBookingSelect({
      ...baseBooking,
      meta: {
        ...baseBooking.meta,
        payment_reference: { payment_intent_id: 'pi_only' },
      },
    });
    idempotencyMocks.claimIdempotencyKey.mockResolvedValue({
      kind: 'claimed',
      record: { id: 14 },
    });

    const result = await createBookingPaymentIntent({
      organizationId: 1,
      bookingId: 51,
      requestedAmount: 80,
      method: 'stripe',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('invalid_payment_reference');
    }
    expect(stripeMocks.paymentIntentsCreate).not.toHaveBeenCalled();
  });

  it('charges reservation fee for service bookings, not requested full price', async () => {
    mockOrganizationSelect({ id: 1, country: 'US', stripeConnectAccountId: null });
    mockBookingSelect(baseBooking);
    idempotencyMocks.claimIdempotencyKey.mockResolvedValue({
      kind: 'claimed',
      record: { id: 15 },
    });
    mockBookingSelect(baseBooking);

    await createBookingPaymentIntent({
      organizationId: 1,
      bookingId: 51,
      requestedAmount: 80,
      method: 'stripe',
    });

    expect(stripeMocks.paymentIntentsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 2500 }),
      expect.objectContaining({ idempotencyKey: 'pi-create-1-51' }),
    );
  });

  it('keeps room amount behaviour using requested amount', async () => {
    mockOrganizationSelect({ id: 1, country: 'US', stripeConnectAccountId: null });
    mockBookingSelect({
      ...baseBooking,
      bookingType: 'room',
      meta: {},
      itemConfig: { price: 120, currency: 'USD' },
    });
    idempotencyMocks.claimIdempotencyKey.mockResolvedValue({
      kind: 'claimed',
      record: { id: 16 },
    });
    mockBookingSelect({
      ...baseBooking,
      bookingType: 'room',
      meta: {},
      itemConfig: { price: 120, currency: 'USD' },
    });

    await createBookingPaymentIntent({
      organizationId: 1,
      bookingId: 51,
      requestedAmount: 120,
      method: 'stripe',
    });

    expect(stripeMocks.paymentIntentsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 12000 }),
      expect.objectContaining({ idempotencyKey: 'pi-create-1-51' }),
    );
  });

  it('uses stable Stripe idempotency keys when persistence must be retried', async () => {
    mockOrganizationSelect({ id: 1, country: 'US', stripeConnectAccountId: null });
    mockBookingSelect(baseBooking);
    idempotencyMocks.claimIdempotencyKey.mockResolvedValue({
      kind: 'claimed',
      record: { id: 17 },
    });
    mockBookingSelect(baseBooking);

    const first = await createBookingPaymentIntent({
      organizationId: 1,
      bookingId: 51,
      requestedAmount: 80,
      method: 'stripe',
    });

    expect(first.ok).toBe(true);
    expect(stripeMocks.paymentIntentsCreate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ idempotencyKey: 'pi-create-1-51' }),
    );
    expect(stripeMocks.paymentLinksCreate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ idempotencyKey: 'plink-create-1-51' }),
    );
  });
});
