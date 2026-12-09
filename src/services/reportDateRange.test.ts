import { describe, expect, it } from 'vitest';

import { reportDateRange } from './reportDateRange';

describe('report date ranges', () => {
  const timezone = 'America/Los_Angeles';
  const now = new Date('2026-03-09T01:00:00Z');

  it.each([
    ['today', '2026-03-08T08:00:00.000Z'],
    ['latest', '2026-03-07T08:00:00.000Z'],
    ['last7days', '2026-03-02T08:00:00.000Z'],
    ['last30days', '2026-02-07T08:00:00.000Z'],
    [undefined, '2026-02-07T08:00:00.000Z'],
  ] as const)('resolves %s using the business date across spring DST', (period, start) => {
    expect(reportDateRange(period, timezone, now)).toEqual({
      startDate: new Date(start),
      endDate: new Date('2026-03-09T07:00:00Z'),
    });
  });

  it('includes the complete custom end date and both repeated autumn hours', () => {
    expect(reportDateRange('custom', timezone, now, '2026-11-01', '2026-11-01')).toEqual({
      startDate: new Date('2026-11-01T07:00:00Z'),
      endDate: new Date('2026-11-02T08:00:00Z'),
    });
  });

  it.each([
    ['2026-02-30', '2026-03-04'],
    ['2026-03-10', '2026-03-09'],
    ['2026-03-01T00:00:00Z', '2026-03-04'],
  ])('rejects an invalid custom date range %s to %s', (start, end) => {
    expect(reportDateRange('custom', timezone, now, start, end)).toBeNull();
  });

  it('keeps Today as the fallback for incomplete custom input', () => {
    expect(reportDateRange('custom', timezone, now, '2026-03-01'))
      .toEqual(reportDateRange('today', timezone, now));
  });
});
