/** Canonical Commerce hold-expired envelope for POST /api/internal/bookings/intent. */
export const COMMERCE_HOLD_EXPIRED_INTENT_ERROR = {
  success: false,
  code: 'hold_expired',
  message: 'Booking hold has expired.',
} as const;
