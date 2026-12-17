import { describe, expect, it } from 'vitest';

import {
  fingerprintRescheduleAvailabilityResponse,
  fingerprintRescheduleAvailabilitySlot,
} from '@/services/appointments';

describe('reschedule availability fingerprints', () => {
  const base = {
    organizationId: 1,
    customerId: 2,
    appointmentId: 42,
    bookingCode: 'ABC',
    providerRevision: '2026-08-01T00:00:00.000Z',
    serviceId: 9,
    staffId: 7,
    durationMinutes: 60,
    date: '2026-09-02',
  };

  it('slot fingerprint is stable and changes when slot datetime changes', () => {
    const a = fingerprintRescheduleAvailabilitySlot({
      ...base,
      startsAt: '2026-09-02T10:00:00.000Z',
      endsAt: '2026-09-02T11:00:00.000Z',
    });
    const b = fingerprintRescheduleAvailabilitySlot({
      ...base,
      startsAt: '2026-09-02T10:00:00.000Z',
      endsAt: '2026-09-02T11:00:00.000Z',
    });
    const c = fingerprintRescheduleAvailabilitySlot({
      ...base,
      startsAt: '2026-09-02T11:00:00.000Z',
      endsAt: '2026-09-02T12:00:00.000Z',
    });

    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it('provider fingerprint binds slot set deterministically', () => {
    const slots = ['slot-a', 'slot-b'];
    const a = fingerprintRescheduleAvailabilityResponse({
      ...base,
      expectedRevision: base.providerRevision,
      slotFingerprints: [...slots].reverse(),
    });
    const b = fingerprintRescheduleAvailabilityResponse({
      ...base,
      expectedRevision: base.providerRevision,
      slotFingerprints: slots,
    });

    expect(a).toBe(b);
  });
});
