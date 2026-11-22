import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { POST } from '@/app/api/internal/bookings/route';
import { createBooking } from '@/services/bookings';

vi.mock('@/services/bookings', () => ({
  createBooking: vi.fn(),
}));

function makeServiceRequest(holdHeader?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (holdHeader !== undefined) {
    headers['x-booking-hold-minutes'] = holdHeader;
  }

  return new Request('http://localhost/api/internal/bookings', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      booking_type: 'service',
      organization_id: 1,
      customer_id: 10,
      item_id: 5,
      start_time: '2026-08-31T15:00:00.000Z',
    }),
  });
}

function makeRoomRequest(holdHeader?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (holdHeader !== undefined) {
    headers['x-booking-hold-minutes'] = holdHeader;
  }

  return new Request('http://localhost/api/internal/bookings', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      booking_type: 'room',
      organization_id: 1,
      customer_id: 10,
      item_id: 8,
      check_in: '2026-09-01T15:00:00.000Z',
      check_out: '2026-09-03T11:00:00.000Z',
      guests: 2,
      extras: [],
    }),
  });
}

describe('POST /api/internal/bookings — hold minutes precedence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(createBooking).mockResolvedValue({
      booking: {
        id: 1,
        booking_code: 'TEST-000001',
        status: 'pending',
        total_amount: 100,
        hold_expires_at: '2026-08-31T09:15:00.000Z',
        starts_at: '2026-08-31T15:00:00.000Z',
        ends_at: '2026-08-31T16:00:00.000Z',
        reservation_fee: 5,
        type: 'service',
      },
    } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not pass request-header hold minutes for service bookings', async () => {
    await POST(makeServiceRequest('60'));

    expect(createBooking).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'service' }),
      { holdMinutes: undefined },
    );
  });

  it('continues passing normalized header hold minutes for room bookings', async () => {
    await POST(makeRoomRequest('60'));

    expect(createBooking).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'reservation', bookingKind: 'room' }),
      { holdMinutes: 60 },
    );
  });

  it('keeps room header fallback behaviour when header is absent or invalid', async () => {
    await POST(makeRoomRequest());
    expect(createBooking).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'reservation', bookingKind: 'room' }),
      { holdMinutes: 15 },
    );

    await POST(makeRoomRequest('-3'));
    expect(createBooking).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'reservation', bookingKind: 'room' }),
      { holdMinutes: 15 },
    );
  });
});
