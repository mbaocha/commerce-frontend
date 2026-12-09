import { expect, test, vi } from 'vitest';

vi.mock('@/app/actions/booking-requirements', () => ({
  publishBookingRequirements: vi.fn(),
  readBookingRequirementsEditor: vi.fn(),
  validateBookingRequirements: vi.fn(),
}));

import { exclusiveToService } from './BookingRequirementsEditor';

test('base editing is exclusive to one service, including dormant overrides and condition references', () => {
  const exclusive = {
    schema_version: 1 as const,
    entities: { finish: { type: 'enum' as const, applicable: false } },
    service_overrides: { '1': { finish: { applicable: true } } },
  };
  expect(exclusiveToService(exclusive, 'finish', '1')).toBe(true);
  expect(exclusiveToService({
    ...exclusive, service_overrides: { ...exclusive.service_overrides, '2': { finish: { applicable: false } } },
  }, 'finish', '1')).toBe(false);
  expect(exclusiveToService({
    ...exclusive, entities: { ...exclusive.entities, detail: { required_when: { finish: ['White'] } } },
  }, 'finish', '1')).toBe(false);
});
