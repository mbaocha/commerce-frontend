import { beforeEach, describe, expect, it, vi } from 'vitest';

import { POST } from '@/app/api/internal/bookings/[bookingCode]/reschedule/route';
import {
  INTERNAL_SERVICE_KEY_HEADER,
  setInternalAuthSecretForTests,
} from '@/libs/internalAuth';
import { rescheduleAppointmentByCode } from '@/services/rescheduleAppointment';

vi.mock('@/services/rescheduleAppointment', () => ({
  rescheduleAppointmentByCode: vi.fn(),
}));

function ctx(bookingCode: string) {
  return { params: Promise.resolve({ bookingCode }) };
}

describe('POST /api/internal/bookings/{bookingCode}/reschedule', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setInternalAuthSecretForTests('phase-c-secret');
  });

  it('rejects unauthenticated callers', async () => {
    const res = await POST(
      new Request('http://localhost/api/internal/bookings/ABC/reschedule', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          organization_id: 1,
          customer_id: 2,
          new_starts_at: '2026-09-01T10:00:00.000Z',
          expected_revision: 'rev',
        }),
      }),
      ctx('ABC'),
    );

    expect(res.status).toBe(401);
  });

  it('requires Idempotency-Key', async () => {
    const res = await POST(
      new Request('http://localhost/api/internal/bookings/ABC/reschedule', {
        method: 'POST',
        headers: {
          [INTERNAL_SERVICE_KEY_HEADER]: 'phase-c-secret',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          organization_id: 1,
          customer_id: 2,
          new_starts_at: '2026-09-01T10:00:00.000Z',
          expected_revision: 'rev',
        }),
      }),
      ctx('ABC'),
    );

    expect(res.status).toBe(422);
    expect(rescheduleAppointmentByCode).not.toHaveBeenCalled();
  });

  it('returns structured reason codes from the service', async () => {
    vi.mocked(rescheduleAppointmentByCode).mockResolvedValue({
      ok: false,
      status: 409,
      code: 'stale_revision',
      message: 'stale',
    });

    const res = await POST(
      new Request('http://localhost/api/internal/bookings/ABC/reschedule', {
        method: 'POST',
        headers: {
          [INTERNAL_SERVICE_KEY_HEADER]: 'phase-c-secret',
          'Idempotency-Key': 'k1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          organization_id: 1,
          customer_id: 2,
          new_starts_at: '2026-09-01T10:00:00.000Z',
          expected_revision: 'rev',
        }),
      }),
      ctx('ABC'),
    );
    const json = await res.json();

    expect(res.status).toBe(409);
    expect(json.data.code).toBe('stale_revision');
  });
});
