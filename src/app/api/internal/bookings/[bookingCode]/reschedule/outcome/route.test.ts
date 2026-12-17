import { beforeEach, expect, it, vi } from 'vitest';

import { setInternalAuthSecretForTests } from '@/libs/internalAuth';
import { lookupRescheduleOutcome } from '@/services/rescheduleAppointment';

import { POST } from './route';

vi.mock('@/services/rescheduleAppointment', () => ({ lookupRescheduleOutcome: vi.fn() }));

const context = { params: Promise.resolve({ bookingCode: 'ABC' }) };
const body = {
  organization_id: 1,
  customer_id: 2,
  expected_revision: 'revision-1',
  new_starts_at: '2026-11-25T14:30:00-05:00',
  new_ends_at: '2026-11-25T15:00:00-05:00',
  availability_fingerprint: 'slot-1',
};

function request(payload: object, secret?: string) {
  return new Request('http://localhost/api/internal/bookings/ABC/reschedule/outcome', {
    method: 'POST',
    headers: { 'Idempotency-Key': 'reschedule-1', ...(secret && { 'x-internal-service-key': secret }) },
    body: JSON.stringify(payload),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  setInternalAuthSecretForTests('internal-test');
});

it('requires internal auth and both exact endpoints before looking up a receipt', async () => {
  expect((await POST(request(body), context)).status).toBe(401);
  expect((await POST(request({ ...body, new_ends_at: null }, 'internal-test'), context)).status).toBe(422);
  expect(lookupRescheduleOutcome).not.toHaveBeenCalled();
});

it('passes authenticated scope and canonical instants into the read-only lookup', async () => {
  vi.mocked(lookupRescheduleOutcome).mockResolvedValue({ status: 'uncommitted' });
  const res = await POST(request({ ...body, staff_assignment: 'flexible', preferred_staff_id: 5 }, 'internal-test'), context);

  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ data: { status: 'uncommitted' } });
  expect(lookupRescheduleOutcome).toHaveBeenCalledWith(expect.objectContaining({
    organizationId: 1,
    customerId: 2,
    bookingCode: 'ABC',
    idempotencyKey: 'reschedule-1',
    expectedRevision: 'revision-1',
    availabilityFingerprint: 'slot-1',
    staffAssignment: 'flexible',
    preferredStaffId: 5,
    newStartsAt: new Date('2026-11-25T19:30:00Z'),
    newEndsAt: new Date('2026-11-25T20:00:00Z'),
  }));
});
