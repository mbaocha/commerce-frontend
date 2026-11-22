/**
 * Test-aware wall clock for Commerce booking timestamps.
 * Vitest can stub `now` via vi.setSystemTime; unit tests may replace `clock.now`.
 */
export const clock = {
  now(): Date {
    return new Date();
  },
};

export function addMinutes(instant: Date, minutes: number): Date {
  return new Date(instant.getTime() + minutes * 60 * 1000);
}

export function computeHoldExpiry(holdMinutes: number, createdAt: Date = clock.now()): Date {
  const minutes = Number.isFinite(holdMinutes) && holdMinutes > 0 ? holdMinutes : 15;
  return addMinutes(createdAt, minutes);
}
