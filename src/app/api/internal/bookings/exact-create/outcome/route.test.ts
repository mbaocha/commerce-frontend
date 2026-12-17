import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetInternalAuthForTests, setInternalAuthSecretForTests } from '@/libs/internalAuth';
import { lookupExactServiceCreate, resolveExactServiceCreate } from '@/services/bookings';

import { POST } from './route';

const info = vi.hoisted(() => vi.fn());
vi.mock('@/libs/Logger', () => ({ logger: { info } }));

vi.mock('@/services/bookings', () => ({ lookupExactServiceCreate: vi.fn(), resolveExactServiceCreate: vi.fn() }));

const frozen = {
  organization_id: 1,
  customer_id: 2,
  item_id: 18,
  booking_type: 'service',
  start_time: '2099-07-16T08:00:00Z',
  expected_end_time: '2099-07-16T08:30:00Z',
  booking_subject: { name: 'Synthetic Recipient' },
};

function request(secret = 'test-service', payload = frozen, query = '') {
  return new Request(`http://localhost/api/internal/bookings/exact-create/outcome${query}`, {
    method: 'POST',
    headers: { 'x-internal-service-key': secret, 'Idempotency-Key': 'original' },
    body: JSON.stringify(payload),
  });
}

describe('exact-create outcome lookup', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    setInternalAuthSecretForTests('test-service');
  });

  afterEach(() => {
    resetInternalAuthForTests();
    vi.restoreAllMocks();
  });

  it('requires internal service authorization', async () => {
    expect((await POST(request('wrong', frozen, '?mode=resolve'))).status).toBe(401);
    expect(lookupExactServiceCreate).not.toHaveBeenCalled();
    expect(resolveExactServiceCreate).not.toHaveBeenCalled();
  });

  it('returns unknown when no authoritative receipt matches the frozen request', async () => {
    info.mockClear();
    const warn = vi.spyOn(console, 'warn');
    const error = vi.spyOn(console, 'error');
    vi.mocked(lookupExactServiceCreate).mockResolvedValue(null);
    const response = await POST(request());

    expect(await response.json()).toMatchObject({ data: { outcome: { status: 'unknown' } } });
    expect(info).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(lookupExactServiceCreate).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: 1,
      customerId: 2,
      itemId: 18,
      bookedFor: { name: 'Synthetic Recipient' },
    }), 'original');
    expect(resolveExactServiceCreate).not.toHaveBeenCalled();
  });

  it('returns a durable failure without calling create', async () => {
    vi.mocked(lookupExactServiceCreate).mockResolvedValue({ status: 'failed', code: 'INTERNAL_ERROR' });
    const response = await POST(request());

    expect(await response.json()).toMatchObject({
      data: { outcome: { status: 'failed', code: 'INTERNAL_ERROR' } },
    });
  });

  it('requires explicit resolve mode and keeps an unresolved result pending', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(resolveExactServiceCreate).mockResolvedValue(null);

    expect((await POST(request('test-service', frozen, '?mode=invalid'))).status).toBe(422);
    expect(resolveExactServiceCreate).not.toHaveBeenCalled();

    const response = await POST(request('test-service', frozen, '?mode=resolve'));

    expect(await response.json()).toMatchObject({ data: { outcome: { status: 'unknown' } } });
    expect(resolveExactServiceCreate).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 1, customerId: 2 }),
      'original',
    );
    expect(lookupExactServiceCreate).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('booking.exact_create.resolve_outcome', {
      operation: 'booking.create_exact.resolve',
      outcome: 'unknown',
      idempotencyKeyHash: '0682c5f2076f',
    });
  });

  it('warns with the failure receipt code in resolve mode', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(resolveExactServiceCreate).mockResolvedValue({ status: 'failed', code: 'INTERNAL_ERROR' });

    expect((await POST(request('test-service', frozen, '?mode=resolve'))).status).toBe(200);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('booking.exact_create.resolve_outcome', {
      operation: 'booking.create_exact.resolve',
      outcome: 'failed',
      errorCode: 'INTERNAL_ERROR',
      idempotencyKeyHash: '0682c5f2076f',
    });
  });

  it('logs successful recovery without including the booking', async () => {
    info.mockClear();
    vi.mocked(resolveExactServiceCreate).mockResolvedValue({
      status: 'succeeded',
      current_status: 'confirmed',
      booking: { id: 11 } as Extract<NonNullable<Awaited<ReturnType<typeof resolveExactServiceCreate>>>, { status: 'succeeded' }>['booking'],
    });

    expect((await POST(request('test-service', frozen, '?mode=resolve'))).status).toBe(200);
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith({
      operation: 'booking.create_exact.resolve',
      outcome: 'succeeded',
      idempotencyKeyHash: '0682c5f2076f',
    }, 'booking.exact_create.resolve_outcome');
  });

  it('logs safe context and rethrows an unexpected resolution exception', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = new Error('private database details');
    vi.mocked(resolveExactServiceCreate).mockRejectedValue(failure);

    await expect(POST(request('test-service', frozen, '?mode=resolve'))).rejects.toBe(failure);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith('booking.exact_create.resolve_error', {
      operation: 'booking.create_exact.resolve',
      outcome: 'error',
      errorCode: 'INTERNAL_ERROR',
      idempotencyKeyHash: '0682c5f2076f',
    });
  });
});
