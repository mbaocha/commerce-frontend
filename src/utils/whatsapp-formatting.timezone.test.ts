import { expect, it, vi } from 'vitest';

import { resolveOrganizationTimezone } from './whatsapp-formatting';

vi.mock('@/libs/DB', () => ({ db: {} }));

it('keeps business settings authoritative and preserves country fallbacks', () => {
  expect(resolveOrganizationTimezone({ country: 'US', timezone: 'America/Los_Angeles' }))
    .toBe('America/Los_Angeles');
  expect(resolveOrganizationTimezone({ country: 'us' })).toBe('America/New_York');
  expect(resolveOrganizationTimezone({ country: 'CA' })).toBe('America/Toronto');
  expect(resolveOrganizationTimezone({ country: 'JP' })).toBe('Asia/Tokyo');
  expect(resolveOrganizationTimezone({})).toBe('UTC');
});
