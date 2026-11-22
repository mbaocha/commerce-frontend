import { describe, expect, it } from 'vitest';

import {
  DEFAULT_SERVICE_BOOKING_HOLD_MINUTES,
  MAX_SERVICE_BOOKING_HOLD_MINUTES,
  MIN_SERVICE_BOOKING_HOLD_MINUTES,
  resolveServiceBookingHoldMinutes,
  validateServiceBookingHoldMinutesForAdmin,
} from '@/libs/validation/servicePaymentSettings';
import type { AvailabilityConfig } from '@/types/AvailabilitySettings';

const baseConfig = (): AvailabilityConfig => ({
  business_hours: [],
  booking_rules: { earliestBookingHours: 2, latestBookingHours: 720 },
  cancellation_rules: { refundType: 'free', cancelBeforeHours: 24, refundPercent: 100 },
  rescheduling_policy: { type: 'always' },
});

describe('resolveServiceBookingHoldMinutes', () => {
  it('returns 15 when configuration is missing', () => {
    expect(resolveServiceBookingHoldMinutes(null)).toBe(DEFAULT_SERVICE_BOOKING_HOLD_MINUTES);
    expect(resolveServiceBookingHoldMinutes(undefined)).toBe(DEFAULT_SERVICE_BOOKING_HOLD_MINUTES);
    expect(resolveServiceBookingHoldMinutes(baseConfig())).toBe(DEFAULT_SERVICE_BOOKING_HOLD_MINUTES);
  });

  it('returns the configured value when valid', () => {
    expect(resolveServiceBookingHoldMinutes({
      ...baseConfig(),
      service_payment_settings: { serviceBookingHoldMinutes: 45 },
    })).toBe(45);
  });

  it('falls back to 15 for corrupt or out-of-range persisted values', () => {
    expect(resolveServiceBookingHoldMinutes({
      ...baseConfig(),
      service_payment_settings: { serviceBookingHoldMinutes: 0 },
    })).toBe(DEFAULT_SERVICE_BOOKING_HOLD_MINUTES);

    expect(resolveServiceBookingHoldMinutes({
      ...baseConfig(),
      service_payment_settings: { serviceBookingHoldMinutes: 4 },
    })).toBe(DEFAULT_SERVICE_BOOKING_HOLD_MINUTES);

    expect(resolveServiceBookingHoldMinutes({
      ...baseConfig(),
      service_payment_settings: { serviceBookingHoldMinutes: 200 },
    })).toBe(DEFAULT_SERVICE_BOOKING_HOLD_MINUTES);

    expect(resolveServiceBookingHoldMinutes({
      ...baseConfig(),
      service_payment_settings: { serviceBookingHoldMinutes: 30.5 as unknown as number },
    })).toBe(DEFAULT_SERVICE_BOOKING_HOLD_MINUTES);

    expect(resolveServiceBookingHoldMinutes({
      ...baseConfig(),
      service_payment_settings: { serviceBookingHoldMinutes: '60' as unknown as number },
    })).toBe(DEFAULT_SERVICE_BOOKING_HOLD_MINUTES);
  });
});

describe('validateServiceBookingHoldMinutesForAdmin', () => {
  it('accepts supported integer minutes', () => {
    expect(validateServiceBookingHoldMinutesForAdmin(MIN_SERVICE_BOOKING_HOLD_MINUTES)).toEqual({
      ok: true,
      value: MIN_SERVICE_BOOKING_HOLD_MINUTES,
    });
    expect(validateServiceBookingHoldMinutesForAdmin(MAX_SERVICE_BOOKING_HOLD_MINUTES)).toEqual({
      ok: true,
      value: MAX_SERVICE_BOOKING_HOLD_MINUTES,
    });
  });

  it('rejects zero, negative, fractional, non-numeric, and out-of-range values', () => {
    expect(validateServiceBookingHoldMinutesForAdmin(0).ok).toBe(false);
    expect(validateServiceBookingHoldMinutesForAdmin(-5).ok).toBe(false);
    expect(validateServiceBookingHoldMinutesForAdmin(30.5).ok).toBe(false);
    expect(validateServiceBookingHoldMinutesForAdmin('15').ok).toBe(false);
    expect(validateServiceBookingHoldMinutesForAdmin(4).ok).toBe(false);
    expect(validateServiceBookingHoldMinutesForAdmin(121).ok).toBe(false);
  });
});
