import { beforeEach, describe, expect, it, vi } from 'vitest';

import { POST } from '@/app/api/internal/payments/webhook/route';

const stripeMocks = vi.hoisted(() => ({
  constructEvent: vi.fn(),
  retrieveCheckout: vi.fn(),
}));

vi.mock('stripe', () => ({
  default: vi.fn().mockImplementation(() => ({
    webhooks: { constructEvent: stripeMocks.constructEvent },
    checkout: { sessions: { retrieve: stripeMocks.retrieveCheckout } },
  })),
}));

const dbMocks = vi.hoisted(() => ({
  insert: vi.fn(),
  transaction: vi.fn(),
  select: vi.fn(),
  update: vi.fn(),
}));

vi.mock('@/libs/DB', () => ({
  db: {
    insert: dbMocks.insert,
    transaction: dbMocks.transaction,
    select: dbMocks.select,
    update: dbMocks.update,
  },
}));

function makeWebhookRequest(payload: string, signature = 'sig_test') {
  return new Request('http://localhost/api/internal/payments/webhook', {
    method: 'POST',
    headers: { 'stripe-signature': signature },
    body: payload,
  });
}

describe('POST /api/internal/payments/webhook — service booking confirmation', () => {
  const intent = {
    id: 'pi_service_confirm_1',
    amount: 2500,
    amount_received: 2500,
    currency: 'usd',
    status: 'succeeded',
    metadata: {
      booking_id: '60',
      booking_type: 'service',
    },
  };
  const holdDeadline = '2026-08-31T09:15:00Z';
  const timelyEvent = {
    id: 'evt_checkout',
    created: Date.parse(holdDeadline) / 1000 - 1,
    account: 'acct_test',
    livemode: false,
    type: 'payment_intent.succeeded',
    data: { object: intent },
  };
  const checkout = {
    id: 'cs_test',
    mode: 'payment',
    status: 'complete',
    payment_status: 'paid',
    payment_intent: intent.id,
    amount_total: 2500,
    currency: 'usd',
    livemode: false,
    metadata: { booking_id: '60', booking_type: 'service' },
  };
  const checkoutMeta = {
    service_checkout: true,
    checkout_issuance_started: true,
    hold_expires_at: holdDeadline,
    payment_reference: { checkout_session_id: checkout.id, stripe_account: timelyEvent.account },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    stripeMocks.retrieveCheckout.mockResolvedValue(checkout);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stripeMocks.constructEvent.mockReturnValue({
      id: 'evt_service_1',
      livemode: false,
      created: timelyEvent.created,
      type: 'payment_intent.succeeded',
      data: { object: intent },
    });

    dbMocks.insert.mockReturnValue({
      values: vi.fn().mockResolvedValue(undefined),
    });

    dbMocks.select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: vi.fn().mockResolvedValue([]),
        }),
      }),
    });
  });

  function wireSuccess(status = 'pending', duplicateEvent = false, duplicateIntent = false, overrides = {}) {
    const updateSet = vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) });
    const paymentValues = vi.fn().mockResolvedValue([]);
    const receiptValues = vi.fn().mockReturnValue({
      onConflictDoNothing: () => ({ returning: async () => duplicateEvent ? [] : [{ id: 1 }] }),
    });
    const select = vi.fn()
      .mockReturnValueOnce({
        from: () => ({ where: () => ({ for: () => ({ limit: async () => [{
          id: 60,
          organizationId: 1,
          status,
          bookingType: 'service',
          totalAmount: '80.00',
          paidAmount: '0.00',
          balanceDue: '80.00',
          meta: { hold_expires_at: holdDeadline },
          startsAt: new Date('2099-08-31T10:00:00Z'),
          endsAt: new Date('2099-08-31T11:00:00Z'),
          staffId: 5,
          ...overrides,
        }] }) }) }),
      })
      .mockReturnValue({
        from: () => ({ where: () => ({ limit: async () => duplicateIntent ? [{ id: 2 }] : [] }) }),
      });
    dbMocks.transaction.mockImplementation(async cb => cb({
      execute: vi.fn().mockResolvedValue(undefined),
      select,
      update: () => ({ set: updateSet }),
      insert: vi.fn().mockReturnValueOnce({ values: receiptValues })
        .mockReturnValue({ values: paymentValues }),
    } as never));
    return { select, updateSet, paymentValues };
  }

  it('confirms an owned Checkout success delivered after the hold deadline', async () => {
    stripeMocks.constructEvent.mockReturnValue(timelyEvent);
    const { updateSet, paymentValues } = wireSuccess('pending', false, false, { meta: checkoutMeta });

    expect((await POST(makeWebhookRequest('{}'))).status).toBe(200);
    expect(stripeMocks.retrieveCheckout).toHaveBeenCalledWith('cs_test', {}, expect.objectContaining({
      stripeAccount: 'acct_test',
    }));
    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ status: 'confirmed', paidAmount: '25.00' }));
    expect(paymentValues.mock.calls[0]?.[0].raw.reconciliation_required).toBeUndefined();
  });

  it.each([
    { id: 'cs_other' },
    { payment_intent: 'pi_other' },
    { amount_total: 2400 },
    { currency: 'gbp' },
    { metadata: { booking_id: '61', booking_type: 'service' } },
    { livemode: true },
  ])('retains mismatched Checkout evidence for reconciliation (%j)', async (mismatch) => {
    stripeMocks.constructEvent.mockReturnValue(timelyEvent);
    stripeMocks.retrieveCheckout.mockResolvedValueOnce({ ...checkout, ...mismatch });
    const { updateSet, paymentValues } = wireSuccess('pending', false, false, { meta: checkoutMeta });

    expect((await POST(makeWebhookRequest('{}'))).status).toBe(200);
    expect(updateSet).not.toHaveBeenCalled();
    expect(paymentValues).toHaveBeenCalledWith(expect.objectContaining({
      raw: expect.objectContaining({ reconciliation_required: true }),
    }));
  });

  it.each([
    { event: { account: 'acct_other' }, booking: {} },
    { event: { created: timelyEvent.created + 2 }, booking: {} },
    { event: {}, booking: { startsAt: new Date('2000-01-01T10:00:00Z') } },
    { event: {}, booking: { status: 'expired' } },
  ])('does not apply an unverified, late or unfulfillable Checkout payment (%j)', async ({ event, booking }) => {
    stripeMocks.constructEvent.mockReturnValue({ ...timelyEvent, ...event });
    const { updateSet, paymentValues } = wireSuccess('pending', false, false, { meta: checkoutMeta, ...booking });

    expect((await POST(makeWebhookRequest('{}'))).status).toBe(200);
    expect(stripeMocks.retrieveCheckout).not.toHaveBeenCalled();
    expect(updateSet).not.toHaveBeenCalled();
    expect(paymentValues).toHaveBeenCalledWith(expect.objectContaining({
      raw: expect.objectContaining({ reconciliation_required: true }),
    }));
  });

  it('retries before the Checkout reference commits and when Stripe is unavailable', async () => {
    stripeMocks.constructEvent.mockReturnValue(timelyEvent);
    const { updateSet, paymentValues } = wireSuccess('pending', false, false, {
      meta: { ...checkoutMeta, payment_reference: undefined },
    });

    expect((await POST(makeWebhookRequest('{}'))).status).toBe(503);
    expect(updateSet).not.toHaveBeenCalled();
    expect(paymentValues).not.toHaveBeenCalled();

    const withReference = wireSuccess('pending', false, false, { meta: checkoutMeta });
    stripeMocks.retrieveCheckout.mockRejectedValueOnce(new Error('timeout'));

    expect((await POST(makeWebhookRequest('{}'))).status).toBe(503);
    expect(withReference.paymentValues).not.toHaveBeenCalled();

    wireSuccess('pending', false, false, { meta: checkoutMeta });
    stripeMocks.retrieveCheckout.mockResolvedValueOnce({ ...checkout, payment_status: 'unpaid' });

    expect((await POST(makeWebhookRequest('{}'))).status).toBe(503);

    const retry = wireSuccess('pending', false, false, { meta: checkoutMeta });

    expect((await POST(makeWebhookRequest('{}'))).status).toBe(200);
    expect(retry.updateSet).toHaveBeenCalledOnce();
  });

  it('records unlinked success for reconciliation after checkout issuance failed', async () => {
    stripeMocks.constructEvent.mockReturnValue(timelyEvent);
    const { select, updateSet, paymentValues } = wireSuccess('pending', false, false, {
      meta: { ...checkoutMeta, payment_reference: undefined },
    });
    select.mockReturnValueOnce({ from: () => ({ where: () => ({ limit: async () => [{ status: 'failed' }] }) }) });

    expect((await POST(makeWebhookRequest('{}'))).status).toBe(200);
    expect(stripeMocks.retrieveCheckout).not.toHaveBeenCalled();
    expect(updateSet).not.toHaveBeenCalled();
    expect(paymentValues).toHaveBeenCalledWith(expect.objectContaining({
      raw: expect.objectContaining({ reconciliation_required: true }),
    }));
  });

  it('preserves a pending hold on delayed success and records the Stripe timestamp', async () => {
    stripeMocks.constructEvent.mockReturnValue({
      id: 'evt_delayed',
      livemode: false,
      created: 1788167100,
      type: 'payment_intent.succeeded',
      data: { object: intent },
    });
    const { updateSet, paymentValues } = wireSuccess();
    const response = await POST(makeWebhookRequest('{}'));

    expect(response.status).toBe(200);
    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ status: 'confirmed' }));
    expect(paymentValues).toHaveBeenCalledWith(expect.objectContaining({
      raw: expect.objectContaining({ stripe_event_id: 'evt_delayed', stripe_event_created: 1788167100 }),
    }));
  });

  it('records a payment on an expired booking for reconciliation without reactivating it', async () => {
    const { updateSet, paymentValues } = wireSuccess('expired');

    expect((await POST(makeWebhookRequest('{}'))).status).toBe(200);
    expect(updateSet).not.toHaveBeenCalled();
    expect(paymentValues).toHaveBeenCalledWith(expect.objectContaining({
      raw: expect.objectContaining({ reconciliation_required: true }),
    }));
  });

  it('ignores duplicate Stripe event IDs inside the transaction', async () => {
    const { select } = wireSuccess('pending', true);
    const response = await POST(makeWebhookRequest('{}'));

    expect(response.status).toBe(200);
    expect((await response.json()).data).toEqual({ received: true, duplicate: true });
    expect(select).not.toHaveBeenCalled();
  });

  it('does not reapply balances for a PaymentIntent already recorded', async () => {
    const { updateSet, paymentValues } = wireSuccess('confirmed', false, true);

    expect((await POST(makeWebhookRequest('{}'))).status).toBe(200);
    expect(updateSet).not.toHaveBeenCalled();
    expect(paymentValues).not.toHaveBeenCalled();
  });

  it('returns a retryable error when the transaction fails', async () => {
    dbMocks.transaction.mockRejectedValueOnce(new Error('transaction rolled back'));

    expect((await POST(makeWebhookRequest('{}'))).status).toBe(503);

    const { paymentValues } = wireSuccess();

    expect((await POST(makeWebhookRequest('{}'))).status).toBe(200);
    expect(paymentValues).toHaveBeenCalledOnce();
  });

  it('keeps an out-of-order failure from changing a confirmed appointment', async () => {
    stripeMocks.constructEvent.mockReturnValue({
      id: 'evt_service_fail_1',
      type: 'payment_intent.payment_failed',
      created: 1000,
      livemode: false,
      data: { object: { ...intent, livemode: false } },
    });
    const update = vi.fn();
    const lock = vi.fn().mockReturnValue({
      limit: vi.fn().mockResolvedValue([{ status: 'confirmed', paidAmount: '5.00', bookingType: 'service' }]),
    });
    dbMocks.transaction.mockImplementation(async cb => cb({
      insert: () => ({ values: () => ({ onConflictDoNothing: () => ({ returning: async () => [{ id: 1 }] }) }) }),
      execute: vi.fn(),
      select: () => ({ from: () => ({ where: () => ({ for: lock }) }) }),
      update,
    }));

    const response = await POST(makeWebhookRequest('{}'));

    expect(response.status).toBe(200);
    expect((await response.json()).data.duplicate).toBe(false);
    expect(lock).toHaveBeenCalledWith('update');
    expect(update).not.toHaveBeenCalled();
    expect(stripeMocks.retrieveCheckout).not.toHaveBeenCalled();
  });
});
