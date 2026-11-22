import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GET } from '@/app/api/internal/bookings/[bookingCode]/payment-url/route';
import {
  INTERNAL_SERVICE_KEY_HEADER,
  resetInternalAuthForTests,
  setInternalAuthSecretForTests,
} from '@/libs/internalAuth';
import { getPaymentUrl } from '@/services/paymentUrl';

vi.mock('@/services/paymentUrl', () => ({
  getPaymentUrl: vi.fn(),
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
