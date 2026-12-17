import { formatInTimeZone } from 'date-fns-tz';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { updateBooking } from '@/app/actions/dashboard';
import { db } from '@/libs/DB';
import { validateServiceStaffInterval } from '@/services/serviceIntervalValidation';
import { getOrganization } from '@/utils/organization';

vi.mock('@clerk/nextjs/server', () => ({ auth: async () => ({ userId: 'staff' }) }));
vi.mock('@/utils/organization', () => ({ getOrganization: vi.fn() }));
vi.mock('@/libs/DB', () => ({ db: { select: vi.fn(), update: vi.fn(), transaction: vi.fn(), execute: vi.fn() } }));
vi.mock('@/services/serviceIntervalValidation', () => ({
  validateServiceStaffInterval: vi.fn(async () => ({ ok: true })),
}));
vi.mock('@/services/bookings', () => ({ generateSequentialBookingCode: vi.fn() }));
vi.mock('@/services/customers', () => ({ searchCustomers: vi.fn(), upsertCustomer: vi.fn() }));

describe('dashboard booking subject updates', () => {
  const updatedAt = new Date('2026-10-01T00:00:00Z');
  const expectedRevision = updatedAt.toISOString();
  const subject = { registration_number: 'AB12 CDE' };
  const set = vi.fn();
  const organization = { id: 1, timezone: 'America/New_York' };
  const startsAt = new Date('2026-11-01T06:30:00Z');
  const endsAt = new Date('2026-11-01T07:00:00Z');

  let status = 'pending';

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(validateServiceStaffInterval).mockResolvedValue({ ok: true });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-02T00:00:00Z'));
    vi.mocked(getOrganization).mockResolvedValue(organization as Awaited<ReturnType<typeof getOrganization>>);
    vi.mocked(db.transaction).mockImplementation(async run => run(db as never));
    const booking = {
      id: 1,
      bookingType: 'service',
      customerId: 10,
      get status() {
        return status;
      },
      totalAmount: '30.00',
      paidAmount: '0.00',
      balanceDue: '30.00',
      bookingSubject: subject,
      startsAt,
      endsAt,
      updatedAt,
      staffId: 2,
    };
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValueOnce([booking]).mockResolvedValueOnce([booking])
        .mockResolvedValueOnce([{ name: 'Maya' }]),
    } as never);
    set.mockReturnValue({ where: vi.fn().mockResolvedValue([]) });
    vi.mocked(db.update).mockReturnValue({ set } as never);
  });

  afterEach(() => {
    status = 'pending';
    vi.useRealTimers();
  });

  it.each([
    [{ bookedFor: subject }, subject],
    [{ bookedFor: { ...subject, name: 'Maya' } }, subject],
    [{ bookedFor: { ...subject, name: 'Meghan' } }, { ...subject, name: 'Meghan' }],
    [{ bookedFor: null }, null],
  ])('writes the validated replacement for %j', async (payload, expected) => {
    await expect(updateBooking(1, { ...payload, expectedRevision })).resolves.toMatchObject({ success: true });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ bookingSubject: expected }));
  });

  it('leaves the subject untouched on an ordinary edit', async () => {
    await expect(updateBooking(1, { expectedRevision, adminNotes: 'Updated note' })).resolves.toMatchObject({ success: true });

    const [updates] = set.mock.calls[0]!;
    for (const key of ['bookingSubject', 'meta', 'totalAmount', 'paidAmount', 'balanceDue']) {
      expect(updates).not.toHaveProperty(key);
    }

    expect(updates.updatedAt.getTime()).toBeGreaterThan(updatedAt.getTime());
  });

  it.each([undefined, 'stale'])('rejects revision %j before related writes', async (revision) => {
    await expect(updateBooking(1, {
      expectedRevision: revision,
      bookedFor: subject,
      customerName: 'Changed',
    })).resolves.toMatchObject({ success: false, stale: true });
    expect(db.execute).toHaveBeenCalledTimes(1);
    expect(db.update).not.toHaveBeenCalled();
  });

  it('keeps the saved occurrence when an edit repeats the same folded clock', async () => {
    await expect(updateBooking(1, { expectedRevision, time: '01:30' })).resolves.toMatchObject({ success: true });
    expect(set.mock.calls[0]?.[0]).not.toHaveProperty('startsAt');
  });

  it('preserves both endpoints when an edit repeats the refreshed clock after a timezone change', async () => {
    const originalClock = formatInTimeZone(startsAt, organization.timezone, 'HH:mm');
    const refreshedOrganization = { ...organization, timezone: 'Europe/London' };
    vi.mocked(getOrganization).mockResolvedValue(refreshedOrganization as Awaited<ReturnType<typeof getOrganization>>);
    const refreshedClock = formatInTimeZone(startsAt, refreshedOrganization.timezone, 'HH:mm');

    expect(originalClock).toBe('01:30');
    expect(refreshedClock).toBe('06:30');

    await expect(updateBooking(1, { expectedRevision, time: refreshedClock, adminNotes: 'Updated note' }))
      .resolves.toMatchObject({ success: true });

    const [updates] = set.mock.calls[0]!;

    expect(updates).toMatchObject({ notes: 'Updated note' });
    expect(updates).not.toHaveProperty('startsAt');
    expect(updates).not.toHaveProperty('endsAt');
  });

  it('binds an edited service clock in the organization timezone', async () => {
    status = 'confirmed';

    await expect(updateBooking(1, { expectedRevision, time: '10:00' })).resolves.toMatchObject({ success: true });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({
      startsAt: new Date('2026-11-01T15:00:00Z'),
      endsAt: new Date('2026-11-01T15:30:00Z'),
    }));
  });
});
