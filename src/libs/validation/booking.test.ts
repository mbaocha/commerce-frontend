import { afterEach, describe, expect, it } from 'vitest';

import { validateBookingPayload } from '@/libs/validation/booking';

const baseServicePayload = {
  organization_id: 1,
  customer_id: 10,
  booking_type: 'service' as const,
  item_id: 5,
  start_time: '2026-08-11T10:00:00+01:00',
};

const baseRoomPayload = {
  organization_id: 1,
  customer_id: 10,
  booking_type: 'room' as const,
  item_id: 3,
  check_in: '2026-08-15T14:00:00+01:00',
  check_out: '2026-08-17T11:00:00+01:00',
};

afterEach(() => {
  delete process.env.BOOKING_SUBJECT_GENERIC_WRITES_ENABLED;
});

describe('validateBookingPayload — service booking_subject', () => {
  it('accepts start_time without end_time', () => {
    const result = validateBookingPayload({
      ...baseServicePayload,
      booking_subject: { name: 'Maya Mbaocha' },
    });
    expect(result.success).toBe(true);
    if (result.success && result.data.type === 'service') {
      expect(result.data.startTime).toEqual(new Date(baseServicePayload.start_time));
      expect(result.data.windowEndTime).toBeNull();
      expect(result.data.bookedFor).toEqual({ name: 'Maya Mbaocha' });
    }
  });

  it('accepts name-only booking_subject', () => {
    const result = validateBookingPayload({
      ...baseServicePayload,
      booking_subject: { name: 'Maya Mbaocha' },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.bookedFor).toEqual({ name: 'Maya Mbaocha' });
    }
  });

  it('accepts flat person booking_subject with extra primitives', () => {
    const result = validateBookingPayload({
      ...baseServicePayload,
      booking_subject: {
        name: 'Maya Mbaocha',
        date_of_birth: '2019-05-10',
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.bookedFor).toEqual({
        name: 'Maya Mbaocha',
        date_of_birth: '2019-05-10',
      });
    }
  });

  it('accepts legacy booked_for and flattens', () => {
    const result = validateBookingPayload({
      ...baseServicePayload,
      booked_for: {
        name: 'Maya Mbaocha',
        fields: { date_of_birth: '2019-05-10' },
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.bookedFor).toEqual({
        name: 'Maya Mbaocha',
        date_of_birth: '2019-05-10',
      });
    }
  });

  it('rejects invalid flat booking_subject', () => {
    expect(
      validateBookingPayload({
        ...baseServicePayload,
        booking_subject: { name: 'Maya', nested: { a: 1 } },
      }).success,
    ).toBe(false);
  });
});

describe('validateBookingPayload — room subject rejection', () => {
  it('rejects booked_for on room bookings', () => {
    expect(
      validateBookingPayload({
        ...baseRoomPayload,
        booked_for: { name: 'Should Not Be Here' },
      }).success,
    ).toBe(false);
  });

  it('rejects booking_subject on room bookings', () => {
    expect(
      validateBookingPayload({
        ...baseRoomPayload,
        booking_subject: { name: 'Should Not Be Here' },
      }).success,
    ).toBe(false);
  });
});

describe('exact service interval', () => {
  it('accepts a later aware endpoint without changing window semantics', () => {
    const parsed = validateBookingPayload({
      ...baseServicePayload, expected_end_time: '2026-08-11T10:45:00+01:00',
    });
    expect(parsed).toMatchObject({
      success: true, data: { expectedEndTime: new Date('2026-08-11T09:45:00Z'), windowEndTime: null },
    });
  });

  it.each([
    { expected_end_time: '2026-08-11T10:45:00' },
    { expected_end_time: '2026-08-11T10:00:00+01:00' },
    { expected_end_time: '2026-08-11T09:59:00+01:00' },
    { expected_end_time: '2026-08-11T10:45:00+01:00', end_time: '2026-08-11T10:45:00+01:00' },
  ])('rejects an invalid or mixed interval contract: %j', (interval) => {
    expect(validateBookingPayload({ ...baseServicePayload, ...interval }).success).toBe(false);
  });
});
