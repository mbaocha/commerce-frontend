import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { POST } from '@/app/api/internal/bookings/intent/route';
import { COMMERCE_HOLD_EXPIRED_INTENT_ERROR } from '@/libs/contracts/paymentIntentErrors';
import {
  INTERNAL_SERVICE_KEY_HEADER,
  resetInternalAuthForTests,
  setInternalAuthSecretForTests,
} from '@/libs/internalAuth';
import { createBookingPaymentIntent } from '@/services/createBookingPaymentIntent';

vi.mock('@/services/createBookingPaymentIntent', () => ({
  createBookingPaymentIntent: vi.fn(),
}));

function makeRequest(body: unknown, headers: Record<string, string> = {}) {
  return new Request('http://localhost/api/internal/bookings/intent', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

describe('POST /api/internal/bookings/intent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setInternalAuthSecretForTests('intent-secret');
  });

  afterEach(() => {
    resetInternalAuthForTests();
  });

  it('rejects missing internal authentication', async () => {
    const response = await POST(makeRequest({
      organization_id: 1,
      booking_id: 51,
      payment: { amount: 25, method: 'stripe' },
    }));

    expect(response.status).toBe(401);
    expect(createBookingPaymentIntent).not.toHaveBeenCalled();
  });

  it('returns trusted payment URL for authenticated organization-bound request', async () => {
    vi.mocked(createBookingPaymentIntent).mockResolvedValue({
      ok: true,
      status: 200,
      paymentUrl: 'https://pay.stripe.com/test',
      replayed: false,
    });

    const response = await POST(makeRequest({
      organization_id: 1,
      booking_id: 51,
      payment: { amount: 25, method: 'stripe' },
    }, {
      [INTERNAL_SERVICE_KEY_HEADER]: 'intent-secret',
    }));
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(json).toEqual({
      success: true,
      data: { payment_url: 'https://pay.stripe.com/test' },
      message: null,
    });
    expect(createBookingPaymentIntent).toHaveBeenCalledWith({
      organizationId: 1,
      bookingId: 51,
      requestedAmount: 25,
      overrideCurrency: undefined,
      method: 'stripe',
    });
  });

  it('returns canonical hold_expired envelope for expired holds', async () => {
    vi.mocked(createBookingPaymentIntent).mockResolvedValue({
      ok: false,
      status: 409,
      code: 'hold_expired',
      message: 'Booking hold has expired.',
    });

    const response = await POST(makeRequest({
      organization_id: 1,
      booking_id: 51,
      payment: { amount: 25, method: 'stripe' },
    }, {
      [INTERNAL_SERVICE_KEY_HEADER]: 'intent-secret',
    }));
    const json = await response.json();

    expect(response.status).toBe(409);
    expect(json).toEqual(COMMERCE_HOLD_EXPIRED_INTENT_ERROR);
  });

  it('returns top-level code for other structured 409 failures', async () => {
    vi.mocked(createBookingPaymentIntent).mockResolvedValue({
      ok: false,
      status: 409,
      code: 'booking_not_pending',
      message: 'Only pending bookings can create payment intents.',
    });

    const response = await POST(makeRequest({
      organization_id: 1,
      booking_id: 51,
      payment: { amount: 25, method: 'stripe' },
    }, {
      [INTERNAL_SERVICE_KEY_HEADER]: 'intent-secret',
    }));
    const json = await response.json();

    expect(response.status).toBe(409);
    expect(json).toEqual({
      success: false,
      code: 'booking_not_pending',
      message: 'Only pending bookings can create payment intents.',
    });
  });
});

describe('POST /api/internal/bookings/intent chat origin', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setInternalAuthSecretForTests('intent-secret');
    vi.mocked(createBookingPaymentIntent).mockResolvedValue({
      ok: true,
      status: 200,
      paymentUrl: 'https://pay.stripe.com/test',
      replayed: false,
    });
  });

  afterEach(() => {
    resetInternalAuthForTests();
  });

  const id = '11111111-1111-4111-8111-111111111111';

  it.each([
    [id, id],
    ['not-a-uuid', undefined],
    [42, undefined],
    [null, undefined],
  ])('passes a well formed id and drops %s without failing the payment', async (sent, passed) => {
    const response = await POST(makeRequest({
      organization_id: 1,
      booking_id: 51,
      payment: { amount: 25, method: 'stripe' },
      conversation_id: sent,
      actor_id: sent,
    }, { [INTERNAL_SERVICE_KEY_HEADER]: 'intent-secret' }));

    expect(response.status).toBe(200);
    expect(vi.mocked(createBookingPaymentIntent).mock.calls[0]![0]).toMatchObject({
      conversationId: passed,
      actorId: passed,
    });
  });
});
