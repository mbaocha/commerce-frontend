import { describe, expect, it } from 'vitest';

import { COMMERCE_HOLD_EXPIRED_INTENT_ERROR } from '@/libs/contracts/paymentIntentErrors';

describe('Commerce payment-intent hold_expired contract envelope', () => {
  it('documents the canonical hold_expired error shape for Core classification', () => {
    expect(COMMERCE_HOLD_EXPIRED_INTENT_ERROR).toEqual({
      success: false,
      code: 'hold_expired',
      message: 'Booking hold has expired.',
    });
  });
});
