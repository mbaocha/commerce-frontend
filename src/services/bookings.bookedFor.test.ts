import { beforeEach, describe, expect, it, vi } from 'vitest';

import { db } from '@/libs/DB';
import { bookingsSchema, catalogItemsSchema } from '@/models/Schema';
import { getAvailabilitySettings } from '@/services/availabilitySettings';
import { createBooking } from '@/services/bookings';

vi.mock('@/utils/whatsapp-formatting', () => ({ getOrganizationTimezone: vi.fn(async () => 'UTC') }));
vi.mock('@/services/serviceIntervalValidation', () => ({ validateServiceStaffInterval: vi.fn(async () => ({ ok: true })) }));
vi.mock('@/libs/clock', async importOriginal => ({ ...await importOriginal<typeof import('@/libs/clock')>(), clock: { now: () => new Date('2026-08-10T00:00:00Z') } }));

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

vi.mock('@/services/reservationAvailability', () => ({
  findAvailableReservations: vi.fn().mockResolvedValue({
    rooms: [{ id: 3 }],
    violation: null,
  }),
}));

const serviceItem = {
  id: 5,
  organizationId: 1,
  type: 'service',
  name: 'Haircut',
  config: {
    durationMinutes: 45,
    price: 30,
    reservationFee: 0,
  },
};

const staffMember = {
  id: 7,
  workStartTime: null,
  workEndTime: null,
};

function mockServiceSelects() {
  let call = 0;
  vi.mocked(db.select).mockImplementation((() => {
    call += 1;
    if (call === 1) {
      return {
        from: () => ({
          where: () => ({
            limit: vi.fn().mockResolvedValue([{ isActive: true, ...serviceItem }]),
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
      status: 'pending',
      bookingCode: 'TEST-000042',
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
        from: vi.fn((table: unknown) => ({
          where: () => table === catalogItemsSchema ? { for: async () => [{ config: {} }] } : Promise.resolve([]),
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

describe('createBooking — service booked_for persistence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAvailabilitySettings).mockResolvedValue(null);
    mockServiceSelects();
  });

  it('persists normalized booking_subject JSON on insert', async () => {
    const start = new Date('2026-08-11T10:00:00.000Z');
    const insert = mockTransactions({
      id: 100,
      status: 'pending',
      bookingCode: 'TEST-000042',
    });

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
        bookedFor: { name: 'Maya Mbaocha', date_of_birth: '2019-05-10' },
      },
      { holdMinutes: 15 },
    );

    expect(insert.insert).toHaveBeenCalledWith(bookingsSchema);
    expect(insert.values).toHaveBeenCalledTimes(1);

    const inserted = insert.values.mock.calls[0]![0] as Record<string, unknown>;

    expect(inserted.bookingSubject).toEqual({
      name: 'Maya Mbaocha',
      date_of_birth: '2019-05-10',
    });
    expect(inserted.bookingType).toBe('service');
    expect(inserted.startsAt).toEqual(start);
    expect(inserted.endsAt).toEqual(new Date(start.getTime() + 45 * 60 * 1000));
    expect(result.booking.ends_at).toBe(new Date(start.getTime() + 45 * 60 * 1000).toISOString());
  });

  it('persists null bookingSubject when subject is omitted', async () => {
    const start = new Date('2026-08-11T10:00:00.000Z');
    const insert = mockTransactions({
      id: 101,
      status: 'pending',
      bookingCode: 'TEST-000042',
    });

    await createBooking(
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

    const inserted = insert.values.mock.calls[0]![0] as Record<string, unknown>;

    expect(inserted.bookingSubject).toBeNull();
    expect(inserted.endsAt).toEqual(new Date(start.getTime() + 45 * 60 * 1000));
  });

  it('derives ends_at from service duration when end_time is absent', async () => {
    const start = new Date('2026-08-11T14:30:00.000Z');
    const insert = mockTransactions({
      id: 102,
      status: 'pending',
      bookingCode: 'TEST-000042',
    });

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

    const expectedEnd = new Date(start.getTime() + 45 * 60 * 1000);
    const inserted = insert.values.mock.calls[0]![0] as Record<string, unknown>;

    expect(inserted.startsAt).toEqual(start);
    expect(inserted.endsAt).toEqual(expectedEnd);
    expect(result.booking.starts_at).toBe(start.toISOString());
    expect(result.booking.ends_at).toBe(expectedEnd.toISOString());
  });
});

describe('createBooking — room path does not write bookedFor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('room/reservation insert omits bookedFor (unaffected by subject column)', async () => {
    const roomItem = {
      id: 3,
      organizationId: 1,
      type: 'room',
      name: 'Deluxe',
      config: {
        inventoryCount: 5,
        capacity: 2,
        minStayNights: 1,
        maxStayNights: 14,
        pricePerNight: 100,
      },
    };

    let capturedValues: Record<string, unknown> | null = null;

    vi.mocked(db.select).mockImplementation((() => ({
      from: () => ({
        where: () => ({
          limit: vi.fn().mockResolvedValue([roomItem]),
        }),
      }),
    })) as never);

    // Call 1: generateSequentialBookingCode; call 2: inventory lock + insert
    let txCall = 0;
    vi.mocked(db.transaction).mockImplementation(async (cb) => {
      txCall += 1;
      if (txCall === 1) {
        const trx = {
          execute: vi.fn().mockResolvedValue({
            rows: [{ booking_code_prefix: 'TEST', next_booking_number: 99 }],
          }),
          update: vi.fn(() => ({
            set: vi.fn(() => ({
              where: vi.fn().mockResolvedValue([]),
            })),
          })),
        };
        return cb(trx as never);
      }

      const values = vi.fn((v: Record<string, unknown>) => {
        capturedValues = v;
        return {
          returning: vi.fn().mockResolvedValue([
            {
              id: 200,
              status: 'pending',
              bookingCode: 'TEST-000099',
            },
          ]),
        };
      });
      const trx = {
        execute: vi.fn().mockResolvedValue({ rows: [] }),
        select: vi.fn(() => ({
          from: vi.fn(() => ({
            where: vi.fn().mockResolvedValue([{ count: 0 }]),
          })),
        })),
        insert: vi.fn(() => ({ values })),
      };
      return cb(trx as never);
    });

    await createBooking(
      {
        type: 'reservation',
        bookingKind: 'room',
        organizationId: 1,
        customerId: 10,
        itemId: 3,
        checkIn: new Date('2026-08-15T14:00:00.000Z'),
        checkOut: new Date('2026-08-17T11:00:00.000Z'),
        guests: 2,
        extras: [],
        bookedFor: null,
      },
      { holdMinutes: 15 },
    );

    expect(capturedValues).not.toBeNull();
    expect(capturedValues).not.toHaveProperty('bookingSubject');
    expect(capturedValues).not.toHaveProperty('bookedFor');
    expect(capturedValues!.bookingType).toBe('room');
  });
});
