import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createBookingPaymentIntent,
  fingerprintPaymentIntentRequest,
  isMalformedStoredPaymentReference,
  isValidStoredPaymentReference,
  paymentIntentScopeKey,
  stripePaymentIntentIdempotencyKey,
  stripePaymentLinkIdempotencyKey,
} from '@/services/createBookingPaymentIntent';

const stripeMocks = vi.hoisted(() => ({
  paymentIntentsCreate: vi.fn(),
  paymentLinksCreate: vi.fn(),
  checkoutCreate: vi.fn(),
  retrieveAccount: vi.fn(),
  createFetchHttpClient: vi.fn(),
  StripeInvalidRequestError: class extends Error {
    statusCode = 400;
    code = 'parameter_invalid_integer';
    param = 'line_items[0][quantity]';
    headers: Record<string, string> = {};
  },
}));

vi.mock('stripe', () => ({
  default: Object.assign(vi.fn().mockImplementation(() => ({
    accounts: { retrieve: stripeMocks.retrieveAccount },
    paymentIntents: { create: stripeMocks.paymentIntentsCreate },
    paymentLinks: { create: stripeMocks.paymentLinksCreate },
    checkout: { sessions: { create: stripeMocks.checkoutCreate } },
  })), {
    errors: { StripeInvalidRequestError: stripeMocks.StripeInvalidRequestError },
    createFetchHttpClient: stripeMocks.createFetchHttpClient,
  }),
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
  readIdempotencyReceipt: vi.fn(),
}));

vi.mock('@/libs/DB', () => ({
  db: {
    transaction: dbMocks.transaction,
    select: dbMocks.select,
    update: dbMocks.update,
  },
}));

vi.mock('@/services/idempotency', () => idempotencyMocks);

const baseBooking = {
  id: 51,
  organizationId: 1,
  bookingType: 'service',
  status: 'pending',
  createdAt: new Date('2026-08-31T09:00:00.000Z'),
  startsAt: new Date('2026-08-31T15:00:00.000Z'),
  paidAmount: '0.00',
  meta: {
    hold_expires_at: '2026-08-31T09:15:00.000Z',
    confirmation_reservation_fee: 25,
    payment_required_before_confirmation: true,
  },
  itemName: 'Oil Change',
  itemConfig: { price: 80, reservationFee: 25, currency: 'USD' },
};

function openCheckout(id: string) {
  return {
    id,
    url: 'https://checkout.stripe.com/one',
    mode: 'payment',
    status: 'open',
    payment_status: 'unpaid',
    metadata: { booking_id: '51', booking_type: 'service' },
    amount_total: 2500,
    currency: 'usd',
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    livemode: false,
  };
}

function mockOrganizationSelect(org: Record<string, unknown> | null) {
  vi.mocked(dbMocks.select).mockImplementationOnce(() => ({
    from: () => ({
      where: () => ({
        limit: vi.fn().mockResolvedValue(org ? [org] : []),
      }),
    }),
  }) as never);
}

function mockBookingSelect(booking: Record<string, unknown> | null | (() => Record<string, unknown>)) {
  vi.mocked(dbMocks.select).mockImplementationOnce(() => ({
    from: () => ({
      innerJoin: () => ({
        where: () => ({
          limit: vi.fn().mockImplementation(async () => booking ? [typeof booking === 'function' ? booking() : booking] : []),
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
    stripeMocks.retrieveAccount.mockResolvedValue({
      id: 'acct_test',
      charges_enabled: true,
      capabilities: { card_payments: 'active' },
      business_profile: { name: 'Synthetic test business' },
    });
    wireTransaction();
    idempotencyMocks.lockBookingRowForUpdate.mockResolvedValue(undefined);
    idempotencyMocks.completeIdempotencyKey.mockResolvedValue(undefined);
    idempotencyMocks.failIdempotencyKey.mockResolvedValue(undefined);
    idempotencyMocks.readIdempotencyReceipt.mockReset().mockResolvedValue(null);
    dbMocks.update.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([]),
      }),
    } as never);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('never falls back to platform charges before live Connect onboarding', async () => {
    vi.stubEnv('STRIPE_MODE', 'live');
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_live_fixture');
    vi.stubEnv('NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY', 'pk_live_fixture');
    try {
      vi.resetModules();
      const live = await import('./createBookingPaymentIntent');
      mockOrganizationSelect({ id: 1, country: 'US', stripeConnectAccountId: null });
      mockBookingSelect(baseBooking);

      expect(await live.createBookingPaymentIntent({
        organizationId: 1,
        bookingId: 51,
        requestedAmount: 80,
        method: 'stripe',
      })).toMatchObject({ ok: false, code: 'checkout_unavailable' });
      expect(idempotencyMocks.claimIdempotencyKey).not.toHaveBeenCalled();
      expect(stripeMocks.paymentIntentsCreate).not.toHaveBeenCalled();
      expect(stripeMocks.checkoutCreate).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('rejects an unready Connect account before claiming or creating Checkout', async () => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://commerce.test');
    try {
      const org = { id: 1, country: 'US', stripeConnectAccountId: 'acct_test' };
      const booking = { ...baseBooking, meta: { ...baseBooking.meta, service_checkout: true } };
      mockOrganizationSelect(org);
      mockBookingSelect(booking);
      mockBookingSelect(booking);
      stripeMocks.retrieveAccount.mockResolvedValueOnce({
        id: 'acct_test',
        charges_enabled: false,
        capabilities: { card_payments: 'inactive' },
      });

      expect(await createBookingPaymentIntent({
        organizationId: 1,
        bookingId: 51,
        requestedAmount: 80,
        method: 'stripe',
      })).toMatchObject({ ok: false, code: 'checkout_unavailable' });
      expect(idempotencyMocks.claimIdempotencyKey).not.toHaveBeenCalled();
      expect(dbMocks.update).not.toHaveBeenCalled();
      expect(stripeMocks.checkoutCreate).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['definitive', 'transport loss', 'replayed validation', 'stale rejection'])(
    'clears only a proven no-session rejection (%s)',
    async (outcome) => {
      vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://commerce.test');
      try {
        const org = { id: 1, country: 'US', stripeConnectAccountId: 'acct_test' };
        const booking = { ...baseBooking, meta: { ...baseBooking.meta, service_checkout: true } };
        const marked = { ...booking, meta: { ...booking.meta, checkout_issuance_started: true } };
        mockOrganizationSelect(org);
        mockBookingSelect(booking);
        mockBookingSelect(booking);
        mockOrganizationSelect(org);
        if (outcome === 'definitive' || outcome === 'stale rejection') {
          mockBookingSelect(() => {
            const meta = dbMocks.update.mock.results[0]!.value.set.mock.calls[0][0].meta;
            return {
              ...marked,
              meta: outcome === 'stale rejection'
                ? { ...meta, checkout_issuance: { ...meta.checkout_issuance, id: 'replaced-operation' } }
                : meta,
            };
          });
        }
        const fingerprint = fingerprintPaymentIntentRequest({
          organizationId: 1,
          bookingId: 51,
          bookingType: 'service',
          currency: 'usd',
          amountInMinor: 2500,
        });
        idempotencyMocks.claimIdempotencyKey.mockResolvedValue({ kind: 'claimed', record: { id: 10 } });
        idempotencyMocks.readIdempotencyReceipt.mockResolvedValueOnce(null).mockResolvedValueOnce({
          id: 10,
          requestFingerprint: fingerprint,
          status: 'processing',
        });
        let error: Error = new stripeMocks.StripeInvalidRequestError();
        if (outcome === 'transport loss') {
          error = new Error('Connection interrupted');
        }
        if (outcome === 'replayed validation') {
          error = Object.assign(error, { headers: { 'idempotent-replayed': 'true' } });
        }
        stripeMocks.checkoutCreate.mockRejectedValueOnce(error);

        expect(await createBookingPaymentIntent({
          organizationId: 1,
          bookingId: 51,
          requestedAmount: 80,
          method: 'stripe',
        })).toMatchObject({ ok: false, code: outcome === 'definitive' ? 'checkout_unavailable' : 'checkout_pending' });

        if (outcome === 'definitive') {
          expect(idempotencyMocks.failIdempotencyKey).toHaveBeenCalledWith(
            expect.anything(),
            10,
            expect.objectContaining({ no_session_created: true }),
          );

          const metadata = dbMocks.update.mock.results[1]!.value.set.mock.calls[1][0].meta;

          expect(metadata).toMatchObject(booking.meta);
          expect(metadata).not.toHaveProperty('checkout_issuance_started');
          expect(metadata.checkout_issuance).toMatchObject({ account: 'acct_test', fingerprint });
        } else {
          expect(idempotencyMocks.failIdempotencyKey).not.toHaveBeenCalled();
          expect(dbMocks.update).toHaveBeenCalledOnce();
        }
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it('reuses frozen provider request parameters after a definitive rejection', async () => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://commerce.test/tenant?ignored=yes#ignored');
    try {
      const org = { id: 1, country: 'US', stripeConnectAccountId: 'acct_test' };
      const booking = { ...baseBooking, meta: { ...baseBooking.meta, service_checkout: true } };
      const input = { organizationId: 1, bookingId: 51, requestedAmount: 80, method: 'stripe' as const };
      const fingerprint = fingerprintPaymentIntentRequest({
        organizationId: 1,
        bookingId: 51,
        bookingType: 'service',
        currency: 'usd',
        amountInMinor: 2500,
      });
      mockOrganizationSelect(org);
      mockBookingSelect(booking);
      mockBookingSelect(booking);
      mockOrganizationSelect(org);
      mockBookingSelect(() => ({ ...booking, meta: dbMocks.update.mock.results[0]!.value.set.mock.calls[0][0].meta }));
      idempotencyMocks.claimIdempotencyKey.mockResolvedValue({ kind: 'claimed', record: { id: 10 } });
      idempotencyMocks.readIdempotencyReceipt.mockResolvedValueOnce(null).mockResolvedValueOnce({
        id: 10,
        requestFingerprint: fingerprint,
        status: 'processing',
      });
      stripeMocks.checkoutCreate.mockRejectedValueOnce(new stripeMocks.StripeInvalidRequestError());

      expect(await createBookingPaymentIntent(input)).toMatchObject({ code: 'checkout_unavailable' });

      const meta = dbMocks.update.mock.results[1]!.value.set.mock.calls[1][0].meta;
      const failed = idempotencyMocks.failIdempotencyKey.mock.calls[0]![2];
      vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://changed.test');
      const renamed = { ...booking, meta, itemName: 'Renamed service' };
      mockOrganizationSelect(org);
      mockBookingSelect(renamed);
      mockBookingSelect(renamed);
      mockOrganizationSelect(org);
      mockBookingSelect(() => ({ ...renamed, meta: dbMocks.update.mock.results[2]!.value.set.mock.calls[2][0].meta }));
      idempotencyMocks.readIdempotencyReceipt
        .mockResolvedValueOnce({ id: 10, requestFingerprint: fingerprint, status: 'failed', response: failed })
        .mockResolvedValueOnce({ id: 10, requestFingerprint: fingerprint, status: 'processing' });
      stripeMocks.checkoutCreate.mockResolvedValueOnce(openCheckout('cs_one'));

      expect(await createBookingPaymentIntent(input)).toMatchObject({ ok: true });
      expect(stripeMocks.checkoutCreate.mock.calls[1]).toEqual(stripeMocks.checkoutCreate.mock.calls[0]);
      expect(stripeMocks.checkoutCreate.mock.calls[0]![0].success_url).toBe('https://commerce.test/tenant/checkout-return.html');

      vi.setSystemTime(new Date('2026-08-31T09:16:00Z'));
      mockOrganizationSelect(org);
      mockBookingSelect(renamed);
      mockBookingSelect(renamed);

      expect(await createBookingPaymentIntent(input)).toMatchObject({ ok: false, status: 409 });
      expect(stripeMocks.checkoutCreate).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([{}, { payment_url: '' }])('rejects present invalid strict references without provider creation', async (reference) => {
    const org = { id: 1, country: 'US', stripeConnectAccountId: null };
    mockOrganizationSelect(org);
    mockBookingSelect({
      ...baseBooking,
      meta: { ...baseBooking.meta, service_checkout: true, payment_reference: reference },
    });

    expect(await createBookingPaymentIntent({
      organizationId: 1,
      bookingId: 51,
      requestedAmount: 80,
      method: 'stripe',
    })).toMatchObject({ code: 'invalid_payment_reference' });
    expect(stripeMocks.checkoutCreate).not.toHaveBeenCalled();
    expect(idempotencyMocks.claimIdempotencyKey).not.toHaveBeenCalled();
  });

  it.each([
    ['GBP', 'USD', 'currency_mismatch'],
    ['JPY', 'JPY', 'unsupported_currency_precision'],
    ['ISK', 'ISK', 'unsupported_currency_precision'],
    ['UGX', 'UGX', 'unsupported_currency_precision'],
  ])('rejects service Checkout currency %s with request %s', async (currency, overrideCurrency, code) => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://commerce.test');
    try {
      const org = { id: 1, country: 'GB', stripeConnectAccountId: 'acct_test' };
      const booking = {
        ...baseBooking,
        itemConfig: { ...baseBooking.itemConfig, currency },
        meta: { ...baseBooking.meta, service_checkout: true },
      };
      mockOrganizationSelect(org);
      mockBookingSelect(booking);
      mockBookingSelect(booking);
      mockOrganizationSelect(org);

      expect(await createBookingPaymentIntent({
        organizationId: 1,
        bookingId: 51,
        requestedAmount: 80,
        overrideCurrency,
        method: 'stripe',
      })).toMatchObject({ code });
      expect(stripeMocks.checkoutCreate).not.toHaveBeenCalled();
      expect(idempotencyMocks.claimIdempotencyKey).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not dispatch online Checkout after a manual credit', async () => {
    mockOrganizationSelect({ id: 1, country: 'GB', stripeConnectAccountId: null });
    mockBookingSelect({ ...baseBooking, paidAmount: '5.00', meta: { ...baseBooking.meta, service_checkout: true } });

    expect(await createBookingPaymentIntent({
      organizationId: 1,
      bookingId: 51,
      requestedAmount: 80,
      method: 'stripe',
    })).toMatchObject({ ok: false, code: 'checkout_unavailable' });
    expect(stripeMocks.checkoutCreate).not.toHaveBeenCalled();
    expect(idempotencyMocks.claimIdempotencyKey).not.toHaveBeenCalled();
  });

  it.each([true, false, null])('preserves unresolved strict issuance marker %s', async (marker) => {
    const org = { id: 1, country: 'US', stripeConnectAccountId: null };
    mockOrganizationSelect(org);
    mockBookingSelect({
      ...baseBooking,
      meta: { ...baseBooking.meta, service_checkout: true, checkout_issuance_started: marker },
    });

    expect(await createBookingPaymentIntent({
      organizationId: 1,
      bookingId: 51,
      requestedAmount: 80,
      method: 'stripe',
    })).toMatchObject({ code: 'checkout_pending' });
    expect(stripeMocks.checkoutCreate).not.toHaveBeenCalled();
    expect(idempotencyMocks.claimIdempotencyKey).not.toHaveBeenCalled();
  });

  it.each(['different reference', 'non-processing receipt'])('does not overwrite %s after provider success', async (intervening) => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://commerce.test');
    try {
      const org = { id: 1, country: 'US', stripeConnectAccountId: 'acct_test' };
      const booking = { ...baseBooking, meta: { ...baseBooking.meta, service_checkout: true } };
      mockOrganizationSelect(org);
      mockBookingSelect(booking);
      mockBookingSelect(booking);
      mockOrganizationSelect(org);
      mockBookingSelect(() => {
        const meta = dbMocks.update.mock.results[0]!.value.set.mock.calls[0][0].meta;
        return {
          ...booking,
          meta: intervening === 'different reference'
            ? { ...meta, payment_reference: { checkout_session_id: 'cs_other', stripe_account: 'acct_test' } }
            : meta,
        };
      });
      idempotencyMocks.claimIdempotencyKey.mockResolvedValue({ kind: 'claimed', record: { id: 10 } });
      const fingerprint = fingerprintPaymentIntentRequest({
        organizationId: 1,
        bookingId: 51,
        bookingType: 'service',
        currency: 'usd',
        amountInMinor: 2500,
      });
      idempotencyMocks.readIdempotencyReceipt.mockResolvedValueOnce(null).mockResolvedValueOnce({
        id: 10,
        requestFingerprint: fingerprint,
        status: intervening === 'non-processing receipt' ? 'completed' : 'processing',
      });
      stripeMocks.checkoutCreate.mockResolvedValueOnce(openCheckout('cs_one'));

      expect(await createBookingPaymentIntent({
        organizationId: 1,
        bookingId: 51,
        requestedAmount: 80,
        method: 'stripe',
      })).toMatchObject({ code: 'checkout_pending' });
      expect(dbMocks.update).toHaveBeenCalledOnce();
      expect(idempotencyMocks.completeIdempotencyKey).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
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
      const org = { id: 1, country: 'US', stripeConnectAccountId: 'acct_test' };
      mockOrganizationSelect(org);
      mockBookingSelect(booking);
      mockBookingSelect(booking);
      mockOrganizationSelect(org);
      mockBookingSelect(() => ({
        ...booking,
        meta: dbMocks.update.mock.results[0]!.value.set.mock.calls[0][0].meta,
      }));
      idempotencyMocks.claimIdempotencyKey.mockResolvedValue({ kind: 'claimed', record: { id: 10 } });
      idempotencyMocks.readIdempotencyReceipt.mockResolvedValueOnce(null).mockResolvedValueOnce({
        id: 10,
        status: 'processing',
        requestFingerprint: fingerprintPaymentIntentRequest({
          organizationId: 1,
          bookingId: 51,
          bookingType: 'service',
          currency: 'usd',
          amountInMinor: 2500,
        }),
      });
      stripeMocks.checkoutCreate.mockResolvedValue({ ...openCheckout('cs_test'), url: 'https://checkout.stripe.com/test' });
      const input = { organizationId: 1, bookingId: 51, requestedAmount: 80, method: 'stripe' as const };

      expect(await createBookingPaymentIntent(input)).toMatchObject({
        ok: true,
        paymentUrl: 'https://checkout.stripe.com/test',
      });
      expect(stripeMocks.checkoutCreate).toHaveBeenCalledOnce();
      expect(stripeMocks.checkoutCreate).toHaveBeenCalledWith(
        expect.objectContaining({ mode: 'payment', success_url: 'https://commerce.test/checkout-return.html' }),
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

describe('checkout return origin', () => {
  const conversationId = '11111111-1111-4111-8111-111111111111';
  const actorId = '22222222-2222-4222-8222-222222222222';
  const installationId = '33333333-3333-4333-8333-333333333333';
  const plain = 'https://commerce.test/checkout-return.html';
  const org = { id: 1, country: 'US', stripeConnectAccountId: 'acct_test' };
  const booking = { ...baseBooking, meta: { ...baseBooking.meta, service_checkout: true } };
  const chat = { conversationId, actorId };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-31T09:05:00.000Z'));
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://commerce.test');
    stripeMocks.retrieveAccount.mockResolvedValue({
      id: 'acct_test',
      charges_enabled: true,
      capabilities: { card_payments: 'active' },
      business_profile: { name: 'Synthetic test business' },
    });
    wireTransaction();
    idempotencyMocks.claimIdempotencyKey.mockResolvedValue({ kind: 'claimed', record: { id: 10 } });
    idempotencyMocks.readIdempotencyReceipt.mockReset().mockResolvedValue(null);
    dbMocks.select.mockReset();
    dbMocks.update.mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) } as never);
    stripeMocks.checkoutCreate.mockRejectedValue(new Error('Connection interrupted'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  // Runs one issuance and returns what was frozen into the booking.
  async function issue(input: object, grants: object[] | null, stored: Record<string, any> = booking) {
    mockOrganizationSelect(org);
    mockBookingSelect(stored);
    mockBookingSelect(stored);
    mockOrganizationSelect(org);
    if (grants) {
      dbMocks.select.mockImplementationOnce(() => ({ from: () => ({ where: () => ({ limit: async () => grants }) }) }) as never);
    }
    await createBookingPaymentIntent({ organizationId: 1, bookingId: 51, requestedAmount: 80, method: 'stripe', ...input });
    return dbMocks.update.mock.results[0]!.value.set.mock.calls[0][0].meta.checkout_issuance;
  }

  it('freezes the actor grant installation and a random reference into the return URL', async () => {
    vi.stubEnv('CHECKOUT_RETURN_LINK', '1');
    const issuance = await issue(chat, [{ installationId }]);

    expect(issuance.origin).toEqual({
      reference: expect.stringMatching(/^51\.[0-9a-f-]{36}$/),
      installationId,
      conversationId,
    });
    expect(issuance.returnUrl).toBe(`${plain}?r=${issuance.origin.reference}`);
    expect(stripeMocks.checkoutCreate.mock.calls[0]![0].success_url).toBe(issuance.returnUrl);
  });

  it.each([
    ['flag off', '0', chat, null],
    ['no actor', '1', { conversationId }, null],
    ['no conversation', '1', { actorId }, null],
    ['no grant', '1', chat, []],
  ] as const)('stores no origin and keeps the payment: %s', async (_name, flag, input, grants) => {
    vi.stubEnv('CHECKOUT_RETURN_LINK', flag);
    const issuance = await issue(input, grants ? [...grants] : null);

    expect(issuance).not.toHaveProperty('origin');
    expect(issuance.returnUrl).toBe(plain);
    expect(dbMocks.select).toHaveBeenCalledTimes(grants ? 5 : 4);
    expect(stripeMocks.checkoutCreate).toHaveBeenCalledOnce();
  });

  it.each(['1', '0'])('replays the original issuance unchanged with the flag %s', async (flag) => {
    vi.stubEnv('CHECKOUT_RETURN_LINK', '1');
    const issuance = await issue(chat, [{ installationId }]);
    dbMocks.update.mock.results[0]!.value.set.mockClear();
    stripeMocks.checkoutCreate.mockClear();
    vi.stubEnv('CHECKOUT_RETURN_LINK', flag);
    const stored = { ...booking, meta: { ...booking.meta, checkout_issuance: issuance } };
    idempotencyMocks.readIdempotencyReceipt.mockResolvedValueOnce({
      id: 10,
      status: 'failed',
      requestFingerprint: issuance.fingerprint,
      response: { no_session_created: true, checkout_issuance_id: issuance.id },
    });

    const replayed = await issue({ conversationId: installationId, actorId: conversationId }, null, stored);

    expect(replayed).toEqual(issuance);
    expect(stripeMocks.checkoutCreate.mock.calls[0]![0].success_url).toBe(issuance.returnUrl);
  });
});
