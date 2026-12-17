import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GET } from '@/app/api/internal/availability/services/route';
import { resetInternalAuthForTests, setInternalAuthSecretForTests } from '@/libs/internalAuth';
import { findAvailableServiceSlots } from '@/services/serviceAvailability';

vi.mock('@/services/serviceAvailability', () => ({
  findAvailableServiceSlots: vi.fn(),
}));

vi.mock('@/utils/whatsapp-formatting', () => ({
  getOrganizationTimezone: vi.fn(),
  formatAvailabilitySlots: vi.fn(),
}));

function makeRequest(params: Record<string, string>, key = 'availability-test-key') {
  const url = new URL('http://localhost/api/internal/availability/services');
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  return new Request(url.toString(), { headers: { 'x-internal-service-key': key } });
}

const baseParams = {
  organization_id: '1',
  service_id: '2',
  date: '2026-01-05',
};

const servicePayload = {
  service: {
    id: 2,
    name: 'Haircut',
    duration_minutes: 60,
    price: 30,
    currency: 'USD',
  },
  date: '2026-01-05',
  available_slots: [] as Array<{ start_time: string; end_time: string; slot_interval_minutes: number; staff: { id: number; name: string } }>,
};

describe('GET /api/internal/availability/services', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setInternalAuthSecretForTests('availability-test-key');
  });

  afterEach(resetInternalAuthForTests);

  it('passes the optional staff ID to the service query', async () => {
    vi.mocked(findAvailableServiceSlots).mockResolvedValue({ data: servicePayload });
    const response = await GET(makeRequest({ ...baseParams, staff_id: '7' }));

    expect(response.status).toBe(200);
    expect(findAvailableServiceSlots).toHaveBeenCalledWith(expect.objectContaining({ staffId: 7 }));
  });

  it.each(['0', '-1', '1.5', '2147483648', 'unknown'])('rejects invalid staff_id %s', async (staffId) => {
    const response = await GET(makeRequest({ ...baseParams, staff_id: staffId }));

    expect(response.status).toBe(422);
    expect(findAvailableServiceSlots).not.toHaveBeenCalled();
  });

  it('denies an unrelated caller before querying availability', async () => {
    const response = await GET(makeRequest(baseParams, 'unrelated-service-key'));

    expect(response.status).toBe(401);
    expect(findAvailableServiceSlots).not.toHaveBeenCalled();
  });

  it('returns BUSINESS_CLOSED in data when the provider policy marks the date closed', async () => {
    vi.mocked(findAvailableServiceSlots).mockResolvedValue({
      violation: {
        message: 'Business is closed on the selected date.',
        code: 'BUSINESS_CLOSED',
      },
    });

    const response = await GET(makeRequest(baseParams));
    const json = await response.json();

    expect(response.status).toBe(422);
    expect(json).toEqual({
      success: false,
      data: { code: 'BUSINESS_CLOSED' },
      message: 'Business is closed on the selected date.',
    });
  });

  it('keeps the human-readable closure message separate from the structured code', async () => {
    vi.mocked(findAvailableServiceSlots).mockResolvedValue({
      violation: {
        message: 'Business is closed on the selected date.',
        code: 'BUSINESS_CLOSED',
      },
    });

    const response = await GET(makeRequest(baseParams));
    const json = await response.json();

    expect(json.message).toBe('Business is closed on the selected date.');
    expect(json.data).toEqual({ code: 'BUSINESS_CLOSED' });
    expect(json.data).not.toHaveProperty('message');
  });

  it('returns an ordinary empty success when the business is open but fully booked', async () => {
    vi.mocked(findAvailableServiceSlots).mockResolvedValue({
      data: servicePayload,
      message: 'No available slots for the selected date.',
    });

    const response = await GET(makeRequest(baseParams));
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(json).toEqual({
      success: true,
      data: servicePayload,
      message: 'No available slots for the selected date.',
    });
    expect(json.data?.code).toBeUndefined();
  });

  it('does not attach BUSINESS_CLOSED for unrelated provider violations', async () => {
    vi.mocked(findAvailableServiceSlots).mockResolvedValue({
      violation: { message: 'Selected date is marked as a holiday.' },
    });

    const response = await GET(makeRequest(baseParams));
    const json = await response.json();

    expect(response.status).toBe(422);
    expect(json).toEqual({
      success: false,
      data: null,
      message: 'Selected date is marked as a holiday.',
    });
  });

  it('does not attach BUSINESS_CLOSED for validation errors', async () => {
    const response = await GET(makeRequest({
      organization_id: 'abc',
      service_id: '2',
      date: '2026-01-05',
    }));
    const json = await response.json();

    expect(response.status).toBe(422);
    expect(json.success).toBe(false);
    expect(json.data?.code).toBeUndefined();
    expect(findAvailableServiceSlots).not.toHaveBeenCalled();
  });

  it('does not attach BUSINESS_CLOSED when the service layer throws', async () => {
    vi.mocked(findAvailableServiceSlots).mockRejectedValue(new Error('Database unavailable'));

    const response = await GET(makeRequest(baseParams));
    const json = await response.json();

    expect(response.status).toBe(500);
    expect(json).toEqual({
      success: false,
      data: null,
      message: 'Database unavailable',
    });
  });
});
