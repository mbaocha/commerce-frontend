import { beforeEach, describe, expect, it, vi } from 'vitest';

import { db } from '@/libs/DB';
import { bookingsSchema } from '@/models/Schema';
import { createBooking } from '@/services/bookings';
import { getAvailabilitySettings } from '@/services/availabilitySettings';

vi.mock('@/libs/DB', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    transaction: vi.fn(),
    update: vi.fn(),
    execute: vi.fn(),
  },
  connection: {},
}));

vi.mock('@/services/availabilitySettings', () => ({
  getAvailabilitySettings: vi.fn(),
}));

const staffMember = {
  id: 7,
  workStartTime: null,
  workEndTime: null,
};

function mockServiceSelects(serviceItem: Record<string, unknown>) {
  let call = 0;
  vi.mocked(db.select).mockImplementation((() => {
    call += 1;
    if (call === 1) {
      return {
        from: () => ({
          where: () => ({
            limit: vi.fn().mockResolvedValue([serviceItem]),
          }),
        }),
      } as never;
    }
    return {
      from: () => ({
        innerJoin: () => ({
          where: vi.fn().mockResolvedValue([staffMember]),
        }),
      }),
    } as never;
  }) as never);
}

function mockTransactions(returningRow?: Record<string, unknown>) {
  const returning = vi.fn().mockResolvedValue([
    returningRow ?? {
      id: 100,
      status: 'confirmed',
      bookingCode: 'TEST-000042',
      createdAt: new Date('2026-08-31T09:00:00.000Z'),
    },
  ]);
  const values = vi.fn().mockReturnValue({ returning });
  const insert = vi.fn().mockReturnValue({ values });

  vi.mocked(db.transaction).mockImplementation(async (cb) => {
    const trx = {
      execute: vi.fn().mockResolvedValue({
        rows: [{ booking_code_prefix: 'TEST', next_booking_number: 42 }],
      }),
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn().mockResolvedValue([]),
        })),
      })),
      update: vi.fn(() => ({
        set: vi.fn(() => ({
          where: vi.fn().mockResolvedValue([]),
        })),
      })),
      insert,
    };
    return cb(trx as never);
  });

  return { insert, values, returning };
}

describe('createBooking — service lifecycle at create', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAvailabilitySettings).mockResolvedValue(null);
  });

  it('creates confirmed service booking when reservation fee is zero', async () => {
    mockServiceSelects({
      id: 5,
      organizationId: 1,
      type: 'service',
      name: 'Haircut',
      config: { durationMinutes: 45, price: 80, reservationFee: 0, currency: 'GBP' },
    });
    const { values } = mockTransactions({
      id: 100,
      status: 'confirmed',
      bookingCode: 'TEST-000042',
      createdAt: new Date('2026-08-31T09:00:00.000Z'),
    });

    const start = new Date('2026-08-31T09:00:00.000Z');
    const result = await createBooking(
      {
        type: 'service',
        organizationId: 1,
        customerId: 10,
        itemId: 5,
        staffId: null,
        startTime: start,
        windowEndTime: null,
        addons: [],
        bookedFor: null,
      },
      { holdMinutes: 15 },
    );

    const inserted = values.mock.calls[0]![0] as Record<string, unknown>;
    expect(inserted.status).toBe('confirmed');
    const meta = inserted.meta as Record<string, unknown>;
    expect(meta.hold_expires_at).toBeUndefined();
    expect(meta.payment_required_before_confirmation).toBe(false);
    expect(meta.confirmation_reservation_fee).toBe(0);

    expect(result.booking.status).toBe('confirmed');
    expect(result.booking.booking_code).toBe('TEST-000042');
    expect(result.booking.hold_expires_at).toBeNull();
    if ('lifecycle_status' in result.booking) {
      expect(result.booking.lifecycle_status).toBe('confirmed');
      expect(result.booking.payment.required).toBe(false);
      expect(result.booking.next_action.type).toBe('none');
    }
  });

  it('creates pending hold when reservation fee is positive', async () => {
    mockServiceSelects({
      id: 5,
      organizationId: 1,
      type: 'service',
      name: 'Oil Change',
      config: { durationMinutes: 30, price: 80, reservationFee: 25, currency: 'USD' },
    });
    const { values } = mockTransactions({
      id: 101,
      status: 'pending',
      bookingCode: 'TEST-000043',
      createdAt: new Date('2026-08-31T09:00:00.000Z'),
    });

    const start = new Date('2026-08-31T09:00:00.000Z');
    const result = await createBooking(
      {
        type: 'service',
        organizationId: 1,
        customerId: 10,
        itemId: 5,
        staffId: null,
        startTime: start,
        windowEndTime: null,
        addons: [],
        bookedFor: null,
      },
      { holdMinutes: 15 },
    );

    const inserted = values.mock.calls[0]![0] as Record<string, unknown>;
    expect(inserted.status).toBe('pending');
    const meta = inserted.meta as Record<string, unknown>;
    expect(typeof meta.hold_expires_at).toBe('string');
    expect(meta.payment_required_before_confirmation).toBe(true);
    expect(meta.confirmation_reservation_fee).toBe(25);

    expect(result.booking.status).toBe('pending');
    if ('lifecycle_status' in result.booking) {
      expect(result.booking.lifecycle_status).toBe('reserved_pending_payment');
      expect(result.booking.payment.required).toBe(true);
      expect(result.booking.payment.amount_due).toBe(25);
      expect(result.booking.payment.amount_due).not.toBe(result.booking.total_amount);
      expect(result.booking.next_action.type).toBe('pay');
      expect(result.booking.next_action.expires_at).not.toBeNull();
    }
    expect(result.booking.booking_code).toBe('TEST-000042');
    expect(result.booking.id).toBe(101);
  });
});
