import { describe, expect, it } from 'vitest';

import { nextScheduleDate, scheduleDate, scheduleDayStart, scheduleInstants, scheduleIntervalFits } from './scheduleTime';

describe('organization schedule time', () => {
  const zone = 'America/New_York';

  it('rejects a skipped clock and keeps both repetitions as distinct instants', () => {
    expect(scheduleInstants('2026-03-08', '02:30', zone)).toEqual([]);
    expect(scheduleInstants('2026-11-01', '01:30', zone).map(value => value.toISOString()))
      .toEqual(['2026-11-01T05:30:00.000Z', '2026-11-01T06:30:00.000Z']);
  });

  it('keeps organization date and interval results independent of the process timezone', () => {
    const start = new Date('2026-03-08T02:30:00Z');
    const end = new Date('2026-03-08T02:50:00Z');

    expect(scheduleInstants('2026-03-08', '02:30', 'UTC')).toEqual([start]);
    expect(scheduleIntervalFits(start, end, '2026-03-08', 'UTC', 120, 180)).toBe(true);

    const today = scheduleDate(new Date('2026-03-08T01:00:00Z'), 'America/Los_Angeles');

    expect(today).toBe('2026-03-07');
    expect(nextScheduleDate(today)).toBe('2026-03-08');
  });

  it('uses elapsed local-day bounds and rejects a break across the fold', () => {
    expect(scheduleDayStart('2026-03-08', zone).toISOString()).toBe('2026-03-08T05:00:00.000Z');
    expect(scheduleDayStart('2026-03-09', zone).toISOString()).toBe('2026-03-09T04:00:00.000Z');
    expect(scheduleDayStart('2026-11-01', zone).toISOString()).toBe('2026-11-01T04:00:00.000Z');
    expect(scheduleDayStart('2026-11-02', zone).toISOString()).toBe('2026-11-02T05:00:00.000Z');

    const start = new Date('2026-11-01T05:45:00Z');
    const end = new Date('2026-11-01T06:15:00Z');

    expect(scheduleIntervalFits(start, end, '2026-11-01', zone, 60, 180)).toBe(true);
    expect(scheduleIntervalFits(start, end, '2026-11-01', zone, 60, 180, 65, 70)).toBe(false);
  });
});
