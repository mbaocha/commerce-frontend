import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildCreateServiceBookingResponse,
  buildServiceBookingLifecycleEvidence,
  extractServiceReservationFee,
  isServicePaymentRequiredBeforeConfirmation,
  isServicePendingHoldExpired,
  resolveServiceConfirmationPaymentAmount,
  serviceBookingBlocksAvailability,
} from '@/services/serviceBookingLifecycle';

describe('serviceBookingLifecycle — catalogue reservation fee', () => {
  it('reads reservationFee, reservation_fee, and deposit from service config', () => {
    expect(extractServiceReservationFee({ reservationFee: 25 })).toBe(25);
    expect(extractServiceReservationFee({ reservation_fee: 15 })).toBe(15);
    expect(extractServiceReservationFee({ deposit: 10 })).toBe(10);
    expect(extractServiceReservationFee({})).toBe(0);
  });

  it('treats zero or missing fee as payment not required', () => {
    expect(isServicePaymentRequiredBeforeConfirmation(0)).toBe(false);
    expect(isServicePaymentRequiredBeforeConfirmation(-0)).toBe(false);
    expect(isServicePaymentRequiredBeforeConfirmation(0.01)).toBe(true);
  });
});

describe('serviceBookingLifecycle — create response contract', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-31T09:05:00.000Z'));
  });

  afterEach(() => vi.useRealTimers());

  it('zero fee → confirmed, no hold, not_required payment', () => {
    const { booking } = buildCreateServiceBookingResponse({
      id: 42,
      bookingCode: 'ORG-000042',
      status: 'confirmed',
      totalAmount: 80,
      holdExpiresAt: null,
      startsAt: '2026-08-31T09:00:00.000Z',
      endsAt: '2026-08-31T09:30:00.000Z',
      reservationFee: 0,
      paymentRequiredBeforeConfirmation: false,
      currency: 'GBP',
    });

    expect(booking.status).toBe('confirmed');
    expect(booking.booking_code).toBe('ORG-000042');
    expect(booking.id).toBe(42);
    expect(booking.hold_expires_at).toBeNull();
    expect(booking.lifecycle_status).toBe('confirmed');
    expect(booking.payment).toEqual({
      required: false,
      status: 'not_required',
      amount_due: 0,
      currency: 'GBP',
    });
    expect(booking.next_action).toEqual({ type: 'none', expires_at: null });
    expect(booking.total_amount).toBe(80);
  });

  it('positive fee → pending, reserved_pending_payment, pay next action', () => {
    const hold = new Date('2026-08-31T09:15:00.000Z');
    const { booking } = buildCreateServiceBookingResponse({
      id: 43,
      bookingCode: 'ORG-000043',
      status: 'pending',
      totalAmount: 80,
      holdExpiresAt: hold,
      startsAt: '2026-08-31T09:00:00.000Z',
      endsAt: '2026-08-31T09:30:00.000Z',
      reservationFee: 25,
      paymentRequiredBeforeConfirmation: true,
      currency: 'USD',
    });

    expect(booking.status).toBe('pending');
    expect(booking.lifecycle_status).toBe('reserved_pending_payment');
    expect(booking.payment).toEqual({
      required: true,
      status: 'pending',
      amount_due: 25,
      currency: 'USD',
    });
    expect(booking.next_action).toEqual({
      type: 'pay',
      expires_at: hold.toISOString(),
    });
    expect(booking.reservation_fee).toBe(25);
    expect(booking.payment.amount_due).not.toBe(booking.total_amount);
  });
});

describe('serviceBookingLifecycle — hold expiry and availability', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-31T09:20:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('expired pending hold does not block availability', () => {
    const expiredHold = new Date('2026-08-31T09:10:00.000Z');

    expect(
      serviceBookingBlocksAvailability('pending', expiredHold, new Date('2026-08-31T09:00:00.000Z')),
    ).toBe(false);
  });

  it('unexpired pending hold still blocks availability', () => {
    const activeHold = new Date('2026-08-31T09:30:00.000Z');

    expect(
      serviceBookingBlocksAvailability('pending', activeHold, new Date('2026-08-31T09:00:00.000Z')),
    ).toBe(true);
  });

  it('confirmed bookings always block overlapping slots', () => {
    expect(serviceBookingBlocksAvailability('confirmed', null, null)).toBe(true);
  });

  it('detects expired hold for payment intent gate', () => {
    const expiredHold = new Date('2026-08-31T09:10:00.000Z');

    expect(
      isServicePendingHoldExpired('pending', expiredHold, new Date('2026-08-31T09:00:00.000Z')),
    ).toBe(true);
  });
});

describe('serviceBookingLifecycle — payment intent amount', () => {
  it('uses stored confirmation fee from meta, not full service price', () => {
    const amount = resolveServiceConfirmationPaymentAmount(
      { confirmation_reservation_fee: 20 },
      { price: 80, reservationFee: 20 },
    );

    expect(amount).toBe(20);
  });

  it('falls back to catalogue fee when meta missing', () => {
    const amount = resolveServiceConfirmationPaymentAmount(
      {},
      { reservation_fee: 15, price: 100 },
    );

    expect(amount).toBe(15);
  });
});

describe('serviceBookingLifecycle — payment completion evidence', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-31T09:05:00.000Z'));
  });

  afterEach(() => vi.useRealTimers());

  it('confirmed after payment shows paid lifecycle', () => {
    const evidence = buildServiceBookingLifecycleEvidence({
      status: 'confirmed',
      meta: {
        payment_required_before_confirmation: true,
        confirmation_reservation_fee: 25,
      },
      holdExpiresAt: new Date('2026-08-31T09:15:00.000Z'),
      confirmationReservationFee: 25,
      paymentRequiredBeforeConfirmation: true,
      currency: 'GBP',
    });

    expect(evidence.lifecycle_status).toBe('confirmed');
    expect(evidence.payment.status).toBe('paid');
    expect(evidence.payment.amount_due).toBe(0);
    expect(evidence.next_action.type).toBe('none');
  });

  it('failed payment leaves pending lifecycle', () => {
    const evidence = buildServiceBookingLifecycleEvidence({
      status: 'pending',
      meta: {
        payment_required_before_confirmation: true,
        confirmation_reservation_fee: 25,
        hold_expires_at: '2026-08-31T09:30:00.000Z',
      },
      holdExpiresAt: new Date('2026-08-31T09:30:00.000Z'),
      confirmationReservationFee: 25,
      paymentRequiredBeforeConfirmation: true,
      currency: 'GBP',
    });

    expect(evidence.lifecycle_status).toBe('reserved_pending_payment');
    expect(evidence.payment.status).toBe('pending');
  });
});
