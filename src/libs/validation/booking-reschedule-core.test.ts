import { describe, expect, it } from 'vitest';

import { validateCoreBookingReschedule } from '@/libs/validation/booking-reschedule-core';
import { fingerprintRescheduleRequest } from '@/services/appointments';

describe('Core reschedule validation & fingerprint', () => {
  it('requires organization_id, customer_id, new_starts_at, expected_revision', () => {
    const missing = validateCoreBookingReschedule({});

    expect(missing.success).toBe(false);

    const ok = validateCoreBookingReschedule({
      organization_id: 1,
      customer_id: 2,
      new_starts_at: '2026-09-01T10:00:00.000Z',
      expected_revision: '2026-08-01T00:00:00.000Z',
    });

    expect(ok.success).toBe(true);
  });

  it('rejects staff_id / service mutation fields via strict schema', () => {
    const parsed = validateCoreBookingReschedule({
      organization_id: 1,
      customer_id: 2,
      new_starts_at: '2026-09-01T10:00:00.000Z',
      expected_revision: 'rev',
      staff_id: 9,
    });

    expect(parsed.success).toBe(false);
  });

  it('fingerprints stably and changes when payload changes', () => {
    const base = {
      organizationId: 1,
      customerId: 2,
      bookingCode: 'ABC',
      newStartsAt: '2026-09-01T10:00:00.000Z',
      newEndsAt: '2026-09-01T11:00:00.000Z',
      expectedRevision: 'rev-1',
      reason: null as string | null,
    };

    expect(fingerprintRescheduleRequest(base)).toBe('e1fd3b49edfff7ebbbd0d1d08c7b3715d9b05f376ae4355a9572094eed93c08c');
    expect(fingerprintRescheduleRequest({ ...base, staffAssignment: 'flexible' })).not.toBe(fingerprintRescheduleRequest(base));
    expect(fingerprintRescheduleRequest(base)).not.toBe(
      fingerprintRescheduleRequest({ ...base, reason: 'x' }),
    );
  });
});
