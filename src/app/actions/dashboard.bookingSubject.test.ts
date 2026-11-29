import { formatInTimeZone } from 'date-fns-tz';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { updateBooking } from '@/app/actions/dashboard';
import { db } from '@/libs/DB';
import { getOrganization } from '@/utils/organization';

vi.mock('@clerk/nextjs/server', () => ({ auth: async () => ({ userId: 'staff' }) }));
vi.mock('@/utils/organization', () => ({ getOrganization: vi.fn() }));
vi.mock('@/libs/DB', () => ({ db: { select: vi.fn(), update: vi.fn() } }));
vi.mock('@/services/bookings', () => ({ generateSequentialBookingCode: vi.fn() }));
vi.mock('@/services/customers', () => ({ searchCustomers: vi.fn(), upsertCustomer: vi.fn() }));

describe('dashboard booking subject updates', () => {
  const subject = { registration_number: 'AB12 CDE' };
  const set = vi.fn();
  const organization = { id: 1, timezone: 'America/New_York' };
  const startsAt = new Date('2026-11-01T06:30:00Z');
  const endsAt = new Date('2026-11-01T07:00:00Z');

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getOrganization).mockResolvedValue(organization as Awaited<ReturnType<typeof getOrganization>>);
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValueOnce([{
        id: 1, bookingType: 'service', customerId: 10, status: 'pending',
        totalAmount: '30.00', paidAmount: '0.00', bookedFor: subject,
        startsAt, endsAt,
      }]).mockResolvedValueOnce([{ name: 'Maya' }]),
    } as never);
    set.mockReturnValue({ where: vi.fn().mockResolvedValue([]) });
    vi.mocked(db.update).mockReturnValue({ set } as never);
  });

  it.each([
    [{ bookedFor: subject }, subject],
    [{ bookedFor: { ...subject, name: 'Maya' } }, subject],
    [{ bookedFor: { ...subject, name: 'Meghan' } }, { ...subject, name: 'Meghan' }],
    [{ bookedFor: null }, null],
  ])('writes the validated replacement for %j', async (payload, expected) => {
    await expect(updateBooking(1, payload)).resolves.toMatchObject({ success: true });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ bookingSubject: expected }));
  });

  it('leaves the subject untouched on an ordinary edit', async () => {
    await expect(updateBooking(1, { adminNotes: 'Updated note' })).resolves.toMatchObject({ success: true });
    expect(set.mock.calls[0]?.[0]).not.toHaveProperty('bookingSubject');
  });

  it('keeps the saved occurrence when an edit repeats the same folded clock', async () => {
    await expect(updateBooking(1, { time: '01:30' })).resolves.toMatchObject({ success: true });
    expect(set.mock.calls[0]?.[0]).not.toHaveProperty('startsAt');
  });

  it('preserves both endpoints when an edit repeats the refreshed clock after a timezone change', async () => {
    const originalClock = formatInTimeZone(startsAt, organization.timezone, 'HH:mm');
    const refreshedOrganization = { ...organization, timezone: 'Europe/London' };
    vi.mocked(getOrganization).mockResolvedValue(refreshedOrganization as Awaited<ReturnType<typeof getOrganization>>);
    const refreshedClock = formatInTimeZone(startsAt, refreshedOrganization.timezone, 'HH:mm');
    expect(originalClock).toBe('01:30');
    expect(refreshedClock).toBe('06:30');

    await expect(updateBooking(1, { time: refreshedClock, adminNotes: 'Updated note' }))
      .resolves.toMatchObject({ success: true });

    const [updates] = set.mock.calls[0]!;
    expect(updates).toMatchObject({ notes: 'Updated note' });
    expect(updates).not.toHaveProperty('startsAt');
    expect(updates).not.toHaveProperty('endsAt');
  });

  it('binds an edited service clock in the organization timezone', async () => {
    await expect(updateBooking(1, { time: '10:00' })).resolves.toMatchObject({ success: true });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({
      startsAt: new Date('2026-11-01T15:00:00Z'), endsAt: new Date('2026-11-01T15:30:00Z'),
    }));
  });

});
