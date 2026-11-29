import { expect, it } from 'vitest';

import { getEarlyCheckIn } from './EarlyCheckInModal';

it('uses the stored occurrence and instant for early check-in', () => {
  const secondOccurrence = new Date('2026-11-01T06:30:00Z');
  expect(getEarlyCheckIn(secondOccurrence, Date.parse('2026-11-01T06:00:00Z'), 'America/New_York'))
    .toEqual({ scheduledCheckInDate: secondOccurrence, checkInTime: '01:30' });
  expect(getEarlyCheckIn(secondOccurrence, secondOccurrence.getTime(), 'America/New_York')).toBeNull();
});
