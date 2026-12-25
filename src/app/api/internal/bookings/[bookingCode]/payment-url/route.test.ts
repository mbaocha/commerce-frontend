import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GET, POST } from '@/app/api/internal/bookings/[bookingCode]/payment-url/route';
import {
  INTERNAL_SERVICE_KEY_HEADER,
  resetInternalAuthForTests,
  setInternalAuthSecretForTests,
} from '@/libs/internalAuth';
import { getPaymentUrl, recoverPaymentUrl } from '@/services/paymentUrl';

vi.mock('@/services/paymentUrl', () => ({
  getPaymentUrl: vi.fn(),
  recoverPaymentUrl: vi.fn(),
}));

function ctx(bookingCode: string) {
  return { params: Promise.resolve({ bookingCode }) };
}

describe('GET /api/internal/bookings/{bookingCode}/payment-url', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setInternalAuthSecretForTests('payment-url-secret');
  });

  afterEach(() => {
    resetInternalAuthForTests();
  });

  it('rejects missing internal authentication', async () => {
    const response = await GET(
      new Request('http://localhost/api/internal/bookings/BK-1/payment-url?organization_id=1'),
      ctx('BK-1'),
    );

    expect(response.status).toBe(401);
    expect(getPaymentUrl).not.toHaveBeenCalled();
  });

  it('returns stored payment URL for authenticated organization-bound request', async () => {
    vi.mocked(getPaymentUrl).mockResolvedValue({
      booking_code: 'BK-1',
      payment_url: 'https://pay.stripe.com/existing',
      payment_intent_id: 'pi_123',
      has_payment_intent: true,
    });

    const response = await GET(
      new Request('http://localhost/api/internal/bookings/BK-1/payment-url?organization_id=1', {
        headers: { [INTERNAL_SERVICE_KEY_HEADER]: 'payment-url-secret' },
      }),
      ctx('BK-1'),
    );
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.data.payment_url).toBe('https://pay.stripe.com/existing');
    expect(getPaymentUrl).toHaveBeenCalledWith(1, 'BK-1');
  });

  it('returns 404 when booking is not owned by organization', async () => {
    vi.mocked(getPaymentUrl).mockResolvedValue(null);

    const response = await GET(
      new Request('http://localhost/api/internal/bookings/BK-1/payment-url?organization_id=1', {
        headers: { [INTERNAL_SERVICE_KEY_HEADER]: 'payment-url-secret' },
      }),
      ctx('BK-1'),
    );

    expect(response.status).toBe(404);
  });
});

describe('POST /api/internal/bookings/{bookingCode}/payment-url', () => {
  const conversationId = '8c1d0c2e-7f0e-4d43-9a43-2b5a1f0c9d11';
  const actorId = '3f6a9a0e-52c4-4a5b-8d0c-6f1f2b9e4a22';

  beforeEach(() => {
    vi.clearAllMocks();
    setInternalAuthSecretForTests('payment-url-secret');
    vi.mocked(recoverPaymentUrl).mockResolvedValue({ checkout_status: 'pending' } as any);
  });

  afterEach(() => {
    resetInternalAuthForTests();
  });

  const post = (chat: string) => POST(
    new Request(`http://localhost/api/internal/bookings/BK-1/payment-url?organization_id=1&customer_id=2${chat}`, {
      method: 'POST',
      headers: { [INTERNAL_SERVICE_KEY_HEADER]: 'payment-url-secret' },
    }),
    ctx('BK-1'),
  );

  it('hands the chat origin to the recovery', async () => {
    const response = await post(`&conversation_id=${conversationId}&actor_id=${actorId}`);

    expect(response.status).toBe(200);
    expect(recoverPaymentUrl).toHaveBeenCalledWith(1, 'BK-1', 2, { conversationId, actorId });
  });

  it.each([
    ['', {}],
    ['&conversation_id=nope&actor_id=also-nope', {}],
    [`&conversation_id=${conversationId}&actor_id=`, { conversationId }],
  ])('drops a missing or malformed origin without failing (%s)', async (chat, kept) => {
    const response = await post(chat as string);

    expect(response.status).toBe(200);
    expect(recoverPaymentUrl).toHaveBeenCalledWith(
      1,
      'BK-1',
      2,
      { conversationId: undefined, actorId: undefined, ...(kept as object) },
    );
  });
});
