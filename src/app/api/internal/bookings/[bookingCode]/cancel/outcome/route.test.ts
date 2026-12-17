import { beforeEach, expect, it, vi } from 'vitest';

import { setInternalAuthSecretForTests } from '@/libs/internalAuth';
import { lookupCancellationOutcome } from '@/services/cancelAppointment';

import { POST } from './route';

vi.mock('@/services/cancelAppointment', () => ({ lookupCancellationOutcome: vi.fn() }));

const context = { params: Promise.resolve({ bookingCode: '12345' }) };
const body = {
  organization_id: '1',
  customer_id: 2,
  cancellation_type: 'user_initiated',
  expected_revision: 'original',
  reason: null,
};

function request({ secret = 'internal-test', key = 'cancel-1', payload = body as object } = {}) {
  return new Request('http://localhost/api/internal/bookings/12345/cancel/outcome', {
    method: 'POST',
    headers: { 'Idempotency-Key': key, 'x-internal-service-key': secret },
    body: JSON.stringify(payload),
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  setInternalAuthSecretForTests('internal-test');
});

it('requires service auth, a valid cancellation payload and a key within the stored limit', async () => {
  expect((await POST(request({ secret: 'wrong' }), context)).status).toBe(401);
  expect((await POST(request({ key: '' }), context)).status).toBe(422);
  expect((await POST(request({ key: 'x'.repeat(256) }), context)).status).toBe(422);
  expect((await POST(request({ payload: { ...body, cancellation_type: 'invalid' } }), context)).status).toBe(422);
  expect(lookupCancellationOutcome).not.toHaveBeenCalled();
});

it('passes the exact submitted operation to the scoped read', async () => {
  vi.mocked(lookupCancellationOutcome).mockResolvedValue({ status: 'processing' });
  const key = 'x'.repeat(255);
  const response = await POST(request({ key: ` ${key} ` }), context);

  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ data: { status: 'processing' } });
  expect(lookupCancellationOutcome).toHaveBeenCalledWith({
    organizationId: 1,
    customerId: 2,
    bookingCode: '12345',
    idempotencyKey: key,
    cancellationType: 'user_initiated',
    expectedRevision: 'original',
    reason: null,
    notes: undefined,
  });
});
