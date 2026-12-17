import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GET } from '@/app/api/internal/bookings/[bookingCode]/payment-status/route';
import { INTERNAL_SERVICE_KEY_HEADER, resetInternalAuthForTests, setInternalAuthSecretForTests } from '@/libs/internalAuth';

import { fetchBookingWithRelations } from './bookings';

const { auditRows } = vi.hoisted(() => ({ auditRows: vi.fn() }));
vi.mock('./bookings', () => ({ fetchBookingWithRelations: vi.fn() }));
vi.mock('@/libs/DB', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ orderBy: auditRows }) }) }) },
}));

const booking = {
  id: 506,
  organizationId: 2,
  customerId: 1,
  catalogItemId: 1,
  endsAt: new Date('2027-01-01T14:45:00Z'),
  updatedAt: new Date('2026-11-29T12:00:00Z'),
  notes: null,
  bookedFor: null,
  customerName: 'Test customer',
  customerEmail: null,
  customerPhone: null,
  itemName: 'Test service',
  staffId: null,
  staffName: null,
  bookingCode: 'ORG2-000037',
  bookingType: 'service',
  status: 'pending',
  startsAt: new Date('2027-01-01T14:00:00Z'),
  createdAt: new Date('2026-11-29T12:00:00Z'),
  totalAmount: '85.00',
  paidAmount: '0.00',
  balanceDue: '85.00',
  itemConfig: { currency: 'gbp' },
  meta: {
    booking_code: 'LEGACY-000037',
    hold_expires_at: '2027-01-01T12:00:00Z',
    payment_required_before_confirmation: true,
    confirmation_reservation_fee: 5,
  },
} satisfies NonNullable<Awaited<ReturnType<typeof fetchBookingWithRelations>>>;

function readStatus(code = 'ORG2-000037', organizationId = 2, key: string | null = 'test-secret') {
  return GET(
    new Request(`http://localhost/api/internal/bookings/${code}/payment-status?organization_id=${organizationId}`, {
      headers: key ? { [INTERNAL_SERVICE_KEY_HEADER]: key } : {},
    }),
    { params: Promise.resolve({ bookingCode: code }) },
  );
}

describe('Commerce payment status', () => {
  beforeEach(() => {
    vi.useFakeTimers().setSystemTime(new Date('2026-11-29T12:15:00Z'));
    vi.resetAllMocks();
    setInternalAuthSecretForTests('test-secret');
    auditRows.mockResolvedValue([]);
    vi.mocked(fetchBookingWithRelations).mockImplementation(async org =>
      org === 2 ? booking as NonNullable<Awaited<ReturnType<typeof fetchBookingWithRelations>>> : null);
  });

  afterEach(() => {
    vi.useRealTimers();
    resetInternalAuthForTests();
  });

  it('returns unpaid advance and balance from the scoped booking', async () => {
    const response = await readStatus();

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: {
      booking_code: 'ORG2-000037',
      status: 'pending',
      lifecycle_status: 'reserved_pending_payment',
      payment_required: true,
      advance_required: true,
      advance_amount: '5.00',
      payment_summary: { total_amount: '85.00', paid_amount: '0.00', balance_due: '85.00', currency: 'GBP', payment_status: 'no-payment' },
    } });
  });

  it.each([
    ['0.00', '85.00', 'no-payment'],
    ['5.00', '80.00', 'partial-payment'],
    ['85.00', '0.00', 'paid-in-full'],
  ])('uses credited settlement of %s despite unrelated audit amounts', async (paidAmount, balanceDue, settlement) => {
    vi.mocked(fetchBookingWithRelations).mockResolvedValue({
      ...booking,
      status: 'confirmed',
      paidAmount,
      balanceDue,
    } as NonNullable<Awaited<ReturnType<typeof fetchBookingWithRelations>>>);
    auditRows.mockResolvedValue([
      { id: 1, amount: '85.00', status: 'failed', currency: 'GBP' },
      { id: 2, amount: '85.00', status: 'reconciliation', currency: 'GBP' },
      { id: 3, amount: '-5.00', status: 'succeeded', currency: 'GBP' },
    ]);
    const response = await readStatus();

    expect(await response.json()).toMatchObject({ data: {
      payment_required: false,
      lifecycle_status: 'confirmed',
      advance_required: true,
      payment_summary: { paid_amount: paidAmount, balance_due: balanceDue, payment_status: settlement },
      payments: [{ status: 'failed' }, { status: 'reconciliation' }, { amount: '-5.00' }],
    } });
  });

  it('keeps a fee-free legacy booking unpaid without a charge requirement', async () => {
    vi.mocked(fetchBookingWithRelations).mockResolvedValue({
      ...booking,
      bookingCode: null,
      meta: { booking_code: 'LEGACY-000037' },
    } as NonNullable<Awaited<ReturnType<typeof fetchBookingWithRelations>>>);
    const response = await readStatus('LEGACY-000037');

    expect(await response.json()).toMatchObject({ data: {
      booking_code: 'LEGACY-000037',
      payment_required: false,
      advance_required: false,
      payment_summary: { balance_due: '85.00', payment_status: 'no-payment' },
    } });
  });

  it('keeps an elapsed pending hold open until persisted reconciliation closes it', async () => {
    vi.setSystemTime(new Date('2027-01-01T12:01:00Z'));
    const pending = await readStatus();

    expect(await pending.json()).toMatchObject({ data: {
      status: 'pending',
      lifecycle_status: 'reserved_pending_payment',
      payment_required: false,
    } });

    vi.mocked(fetchBookingWithRelations).mockResolvedValue({
      ...booking,
      status: 'expired',
    } as NonNullable<Awaited<ReturnType<typeof fetchBookingWithRelations>>>);
    const expired = await readStatus();

    expect(await expired.json()).toMatchObject({ data: {
      status: 'expired',
      lifecycle_status: 'expired',
      payment_required: false,
    } });
  });

  it('keeps absent advance and canonical currency evidence separate from audit rows', async () => {
    vi.mocked(fetchBookingWithRelations).mockResolvedValue({
      ...booking,
      itemConfig: {},
      meta: {},
    } as NonNullable<Awaited<ReturnType<typeof fetchBookingWithRelations>>>);
    auditRows.mockResolvedValue([{ id: 1, amount: '85.00', status: 'failed', currency: 'JPY' }]);
    const response = await readStatus();

    expect(await response.json()).toMatchObject({ data: {
      status: 'pending',
      lifecycle_status: 'pending',
      payment_required: false,
      payment_summary: { currency: 'GBP', payment_status: 'no-payment' },
    } });
  });

  it('uses the current catalogue advance only for a pending legacy booking without stored terms', async () => {
    const legacy = { ...booking, itemConfig: { currency: 'GBP', reservationFee: 5 }, meta: { hold_expires_at: booking.meta.hold_expires_at } };
    type Booking = NonNullable<Awaited<ReturnType<typeof fetchBookingWithRelations>>>;
    vi.mocked(fetchBookingWithRelations).mockResolvedValue(legacy as Booking);
    const inferred = await readStatus();

    expect(await inferred.json()).toMatchObject({ data: {
      payment_required: true,
      advance_required: true,
      advance_amount: '5.00',
    } });

    vi.mocked(fetchBookingWithRelations).mockResolvedValue({
      ...legacy,
      meta: { ...legacy.meta, payment_required_before_confirmation: false },
    } as Booking);
    const explicit = await readStatus();

    expect(await explicit.json()).toMatchObject({ data: {
      payment_required: false,
      advance_required: false,
      advance_amount: '0.00',
    } });
  });

  it.each([
    ['confirmed', '5.00', true, 5, true],
    ['confirmed', '0.00', false, 0, true],
    ['confirmed', '0.00', undefined, undefined, false],
    ['confirmed', '0.00', true, 0, false],
    ['confirmed', '0.00', false, 5, false],
    ['pending', '5.00', true, 5, false],
    ['expired', '5.00', true, 5, false],
    ['cancelled', '5.00', true, 5, false],
  ])('reports confirmation satisfaction separately for %s / %s', async (status, paidAmount, required, fee, satisfied) => {
    vi.mocked(fetchBookingWithRelations).mockResolvedValue({
      ...booking,
      status,
      paidAmount,
      balanceDue: paidAmount === '5.00' ? '80.00' : '85.00',
      meta: { payment_required_before_confirmation: required, confirmation_reservation_fee: fee },
    } as NonNullable<Awaited<ReturnType<typeof fetchBookingWithRelations>>>);
    const response = await readStatus();

    expect(await response.json()).toMatchObject({ data: { confirmation_payment_satisfied: satisfied } });
  });

  it('does not relabel credited GBP from a failed or reconciled USD row or a catalog change', async () => {
    vi.mocked(fetchBookingWithRelations).mockResolvedValue({
      ...booking,
      status: 'confirmed',
      paidAmount: '5.00',
      balanceDue: '80.00',
      itemConfig: { currency: 'EUR' },
    } as NonNullable<Awaited<ReturnType<typeof fetchBookingWithRelations>>>);
    auditRows.mockResolvedValue([
      { amount: '5.00', status: 'succeeded', currency: 'GBP' },
      { amount: '5.00', status: 'failed', currency: 'USD' },
      { amount: '5.00', status: 'succeeded', currency: 'USD', raw: { reconciliation_required: true } },
      { amount: '5.00', status: 'succeeded', currency: 'USD', raw: { service_refund_unattributed: true } },
    ]);

    expect(await (await readStatus()).json()).toMatchObject({ data: {
      payment_summary: { currency: 'GBP' },
    } });
  });

  it('uses frozen currency or the issuing country when known and fails closed on a conflict', async () => {
    type Booking = NonNullable<Awaited<ReturnType<typeof fetchBookingWithRelations>>>;
    vi.mocked(fetchBookingWithRelations).mockResolvedValue({
      ...booking,
      itemConfig: {},
      organizationCountry: 'GB',
    } as Booking);

    expect(await (await readStatus()).json()).toMatchObject({ data: { payment_summary: { currency: 'GBP' } } });

    vi.mocked(fetchBookingWithRelations).mockResolvedValue({
      ...booking,
      meta: { ...booking.meta, checkout_issuance: { version: 1, currency: 'GBP' } },
      itemConfig: { currency: 'EUR' },
    } as Booking);

    expect(await (await readStatus()).json()).toMatchObject({ data: { payment_summary: { currency: 'GBP' } } });

    auditRows.mockResolvedValue([{ amount: '5.00', status: 'succeeded', currency: 'USD' }]);

    expect(await (await readStatus()).json()).toMatchObject({ data: { payment_summary: { currency: null } } });
  });

  it('rejects missing or invalid service auth before lookup and respects tenant scope', async () => {
    expect((await readStatus('ORG2-000037', 2, null)).status).toBe(401);
    expect((await readStatus('ORG2-000037', 2, 'invalid')).status).toBe(401);
    expect(fetchBookingWithRelations).not.toHaveBeenCalled();
    expect((await readStatus('ORG2-000037', 1)).status).toBe(404);
    expect(fetchBookingWithRelations).toHaveBeenCalledWith(1, 'ORG2-000037', expect.anything());
    expect(auditRows).not.toHaveBeenCalled();
  });
});
