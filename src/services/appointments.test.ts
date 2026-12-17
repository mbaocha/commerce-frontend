import { beforeEach, describe, expect, it, vi } from 'vitest';

import { db } from '@/libs/DB';
import { getCanonicalAppointment, toCanonicalAppointment } from '@/services/appointments';

vi.mock('@/libs/DB', () => ({ db: { select: vi.fn(), selectDistinct: vi.fn() } }));
vi.mock('@/services/refund/ServiceRefund', () => ({ readCustomerCancellationRefund: vi.fn() }));
vi.mock('@/utils/whatsapp-formatting', () => ({ getOrganizationTimezone: async () => 'UTC' }));

const query = { organizationId: 1, customerId: 7, bookingCode: 'TEST-123' };
const row = {
  id: 123,
  ...query,
  catalogItemId: 18,
  itemName: 'Premium haircut',
  itemConfig: { currency: 'EUR' },
  bookingType: 'service',
  status: 'pending',
  startsAt: new Date('2026-11-25T10:30:00Z'),
  endsAt: new Date('2026-11-25T11:00:00Z'),
  updatedAt: new Date('2026-11-24T05:02:00Z'),
  paidAmount: '5.00',
  balanceDue: '29.00',
  meta: {
    confirmation_reservation_fee: 5,
    payment_required_before_confirmation: true,
    hold_expires_at: '2026-11-24T05:17:00Z',
  },
};

function setRows(bookings: Array<typeof row>, currencies: Array<{ currency: string }>) {
  const bookingQuery = {
    from: vi.fn().mockReturnThis(),
    innerJoin: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    limit: vi.fn().mockResolvedValue(bookings),
  };
  const paymentQuery = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    limit: vi.fn().mockResolvedValue(currencies),
  };
  vi.mocked(db.select).mockReturnValue(bookingQuery as never);
  vi.mocked(db.selectDistinct).mockReturnValue(paymentQuery as never);
}

describe('getCanonicalAppointment financial evidence', () => {
  beforeEach(() => vi.clearAllMocks());

  it('keeps subtype keys on reservations and omits legacy service-family values', async () => {
    const legacyService = { ...row, itemCanonicalKey: 'haircut' };
    setRows([legacyService], []);

    expect((await getCanonicalAppointment(query))?.item)
      .toEqual({ id: row.catalogItemId, name: row.itemName, canonical_key: null });

    const room = { ...row, bookingType: 'room', itemCanonicalKey: 'room' };
    setRows([room], []);

    expect((await getCanonicalAppointment(query))?.item)
      .toEqual({ id: row.catalogItemId, name: row.itemName, canonical_key: 'room' });
  });

  it('returns booked amounts, payment currency and persisted hold evidence', async () => {
    setRows([row], [{ currency: 'GBP' }]);

    expect(await getCanonicalAppointment(query)).toMatchObject({
      status: 'pending',
      paid_amount: '5.00',
      balance_due: '29.00',
      currency: 'GBP',
      reservation_fee: 5,
      payment_required_before_confirmation: true,
      hold_expires_at: '2026-11-24T05:17:00.000Z',
    });
  });

  it('uses configured currency when no payment exists and preserves unknown payment requirements', async () => {
    setRows([{ ...row, paidAmount: '0.00', meta: {} as typeof row.meta }], []);

    expect(await getCanonicalAppointment(query)).toMatchObject({
      currency: 'EUR',
      payment_required_before_confirmation: undefined,
      reservation_fee: null,
      hold_expires_at: null,
    });
  });

  it('leaves the currency unknown if payment records disagree', async () => {
    setRows([row], [{ currency: 'GBP' }, { currency: 'EUR' }]);

    expect(await getCanonicalAppointment(query)).toMatchObject({ currency: null });
  });

  it('returns a sanitized subject only on the owned detail response', async () => {
    const owned = {
      ...row,
      bookingSubject: {
        name: 'Example',
        fields: { vehicle_identifier: 'XY123', invalid_nested: { private: true } },
      },
      staffId: null,
      itemCanonicalKey: null,
      totalAmount: '34.00',
      refundBalanceVerified: false,
      organizationCountry: null,
    };
    setRows([owned], []);
    const details = await getCanonicalAppointment(query);

    expect(details?.booking_subject).toEqual({ name: 'Example', vehicle_identifier: 'XY123', service_recipient: 'Example' });
    expect(await toCanonicalAppointment(owned)).not.toHaveProperty('booking_subject');
  });

  it('projects the legacy attendee without replacing a stored service recipient', async () => {
    const legacy = { ...row, meta: { ...row.meta, customerName: 'Maya' } };
    setRows([legacy], []);

    expect((await getCanonicalAppointment(query))?.booking_subject).toEqual({ service_recipient: 'Maya' });

    const modern = { ...legacy, bookingSubject: { service_recipient: 'Aisha' } };
    setRows([modern], []);

    expect((await getCanonicalAppointment(query))?.booking_subject).toEqual({ service_recipient: 'Aisha' });
  });

  it('omits missing subject data', async () => {
    setRows([row], []);

    expect(await getCanonicalAppointment(query)).not.toHaveProperty('booking_subject');
  });

  it('never looks up payment details when the owned lookup returns no row', async () => {
    setRows([], []);

    expect(await getCanonicalAppointment(query)).toBeNull();
    expect(db.selectDistinct).not.toHaveBeenCalled();
  });
});
