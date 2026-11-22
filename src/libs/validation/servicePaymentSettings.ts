import type { AvailabilityConfig } from '@/types/AvailabilitySettings';

export const DEFAULT_SERVICE_BOOKING_HOLD_MINUTES = 15;
export const MIN_SERVICE_BOOKING_HOLD_MINUTES = 5;
export const MAX_SERVICE_BOOKING_HOLD_MINUTES = 120;

/**
 * Runtime resolver for service booking hold duration.
 * Falls back to 15 when configuration is absent or legacy/corrupt.
 */
export function resolveServiceBookingHoldMinutes(
  config: AvailabilityConfig | null | undefined,
): number {
  const raw = config?.service_payment_settings?.serviceBookingHoldMinutes;

  if (
    typeof raw === 'number'
    && Number.isInteger(raw)
    && raw >= MIN_SERVICE_BOOKING_HOLD_MINUTES
    && raw <= MAX_SERVICE_BOOKING_HOLD_MINUTES
  ) {
    return raw;
  }

  return DEFAULT_SERVICE_BOOKING_HOLD_MINUTES;
}

export type ServiceBookingHoldMinutesValidationResult =
  | { ok: true; value: number }
  | { ok: false; error: string };

/**
 * Strict validation for administrator save boundaries.
 * Does not silently clamp — invalid input is rejected.
 */
export function validateServiceBookingHoldMinutesForAdmin(
  value: unknown,
): ServiceBookingHoldMinutesValidationResult {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { ok: false, error: 'Unpaid booking hold duration must be a whole number of minutes.' };
  }

  if (!Number.isInteger(value)) {
    return { ok: false, error: 'Unpaid booking hold duration must be a whole number of minutes.' };
  }

  if (value <= 0) {
    return { ok: false, error: 'Unpaid booking hold duration must be greater than zero.' };
  }

  if (value < MIN_SERVICE_BOOKING_HOLD_MINUTES || value > MAX_SERVICE_BOOKING_HOLD_MINUTES) {
    return {
      ok: false,
      error: `Unpaid booking hold duration must be between ${MIN_SERVICE_BOOKING_HOLD_MINUTES} and ${MAX_SERVICE_BOOKING_HOLD_MINUTES} minutes.`,
    };
  }

  return { ok: true, value };
}
