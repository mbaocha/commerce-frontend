import { beforeEach, describe, expect, it, vi } from 'vitest';

import { GET } from '@/app/api/internal/bookings/[bookingCode]/reschedule/availability/route';
import {
  INTERNAL_SERVICE_KEY_HEADER,
  setInternalAuthSecretForTests,
} from '@/libs/internalAuth';
import { getRescheduleAvailability } from '@/services/rescheduleAvailability';

vi.mock('@/services/rescheduleAvailability', () => ({
  getRescheduleAvailability: vi.fn(),
}));

function ctx(bookingCode: string) {
  return { params: Promise.resolve({ bookingCode }) };
}

const sampleData = {
  target: {
    appointment_id: 1,
    booking_code: 'ABC',
    organization_id: 1,
    customer_id: 2,
    booking_type: 'service',
    status: 'pending',
    starts_at: '2026-09-01T10:00:00.000Z',
    ends_at: '2026-09-01T11:00:00.000Z',
    timezone: 'UTC',
    item: { id: 9, name: 'Cut', canonical_key: null },
    provider_revision: '2026-08-01T00:00:00.000Z',
  },
  query: {
    date: '2026-09-02',
    timezone: 'UTC',
    expected_revision: '2026-08-01T00:00:00.000Z',
    duration_minutes: 60,
  },
  available_slots: [],
  provider_fingerprint: 'abc123',
  generated_at: '2026-08-27T10:00:00.000Z',
  expires_at: '2026-08-27T10:05:00.000Z',
};

describe('GET /api/internal/bookings/{bookingCode}/reschedule/availability', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setInternalAuthSecretForTests('phase-c-secret');
  });

  it('rejects unauthenticated callers', async () => {
    const res = await GET(
      new Request(
        'http://localhost/api/internal/bookings/ABC/reschedule/availability?organization_id=1&customer_id=2&date=2026-09-02&expected_revision=rev',
      ),
      ctx('ABC'),
    );

    expect(res.status).toBe(401);
  });

  it('requires expected_revision and date', async () => {
    const res = await GET(
      new Request(
        'http://localhost/api/internal/bookings/ABC/reschedule/availability?organization_id=1&customer_id=2',
        { headers: { [INTERNAL_SERVICE_KEY_HEADER]: 'phase-c-secret' } },
      ),
      ctx('ABC'),
    );

    expect(res.status).toBe(422);
    expect(getRescheduleAvailability).not.toHaveBeenCalled();
  });

  it('returns structured failure codes from the service', async () => {
    vi.mocked(getRescheduleAvailability).mockResolvedValue({
      ok: false,
      status: 409,
      code: 'stale_revision',
      message: 'stale',
    });

    const res = await GET(
      new Request(
        'http://localhost/api/internal/bookings/ABC/reschedule/availability?organization_id=1&customer_id=2&date=2026-09-02&expected_revision=old',
        { headers: { [INTERNAL_SERVICE_KEY_HEADER]: 'phase-c-secret' } },
      ),
      ctx('ABC'),
    );
    const json = await res.json();

    expect(res.status).toBe(409);
    expect(json.data.code).toBe('stale_revision');
  });

  it('returns canonical availability envelope on success', async () => {
    vi.mocked(getRescheduleAvailability).mockResolvedValue({
      ok: true,
      data: sampleData,
    });

    const res = await GET(
      new Request(
        'http://localhost/api/internal/bookings/ABC/reschedule/availability?organization_id=1&customer_id=2&date=2026-09-02&expected_revision=2026-08-01T00:00:00.000Z',
        { headers: { [INTERNAL_SERVICE_KEY_HEADER]: 'phase-c-secret' } },
      ),
      ctx('ABC'),
    );
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.data.target.booking_code).toBe('ABC');
    expect(json.data.query.duration_minutes).toBe(60);
    expect(json.data.provider_fingerprint).toBe('abc123');
  });
});
