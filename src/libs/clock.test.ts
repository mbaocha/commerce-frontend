import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { addMinutes, clock, computeHoldExpiry } from '@/libs/clock';

describe('clock — hold expiry helpers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-31T11:57:28.955Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('defaults hold duration to 15 minutes', () => {
    const createdAt = clock.now();

    expect(computeHoldExpiry(Number.NaN, createdAt).toISOString()).toBe('2026-08-31T12:12:28.955Z');
  });

  it('adds configured hold minutes to the supplied creation instant', () => {
    const createdAt = new Date('2026-03-29T00:30:00.000Z');

    expect(computeHoldExpiry(20, createdAt).toISOString()).toBe('2026-03-29T00:50:00.000Z');
    expect(addMinutes(createdAt, 20).toISOString()).toBe('2026-03-29T00:50:00.000Z');
  });
});
