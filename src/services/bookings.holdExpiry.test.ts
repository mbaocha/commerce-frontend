import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clock } from '@/libs/clock';
import { db } from '@/libs/DB';
import { catalogItemsSchema } from '@/models/Schema';
import { getAvailabilitySettings } from '@/services/availabilitySettings';
import { createBooking } from '@/services/bookings';

vi.mock('@/utils/whatsapp-formatting', () => ({ getOrganizationTimezone: vi.fn(async () => 'UTC') }));

vi.mock('@/services/serviceIntervalValidation', () => ({ validateServiceStaffInterval: vi.fn(async () => ({ ok: true })) }));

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

describe('createBooking — service hold_expires_at', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    vi.mocked(getAvailabilitySettings).mockResolvedValue(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('defaults to a 15-minute hold when organization setting is missing', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-31T11:57:28.955Z'));

    mockServiceSelects({
      id: 5,
      organizationId: 1,
      type: 'service',
      name: 'Brake Pad change',
      config: { durationMinutes: 60, price: 25, reservationFee: 5, currency: 'GBP' },
    });
    const { values } = mockTransactions({
      id: 101,
      status: 'pending',
      bookingCode: 'ORG2-000024',
      createdAt: new Date('2026-08-31T11:57:28.955Z'),
    });

    const appointmentStart = new Date('2026-08-31T15:00:00.000Z');
    const result = await createBooking(
      {
        type: 'service',
        organizationId: 2,
        customerId: 10,
        itemId: 5,
        staffId: null,
        startTime: appointmentStart,
        windowEndTime: null,
        addons: [],
        bookedFor: null,
      },
      { holdMinutes: 60 },
    );

    const inserted = values.mock.calls[0]![0] as Record<string, unknown>;
    const meta = inserted.meta as Record<string, unknown>;
    const createdAt = inserted.createdAt as Date;

    expect(createdAt.toISOString()).toBe('2026-08-31T11:57:28.955Z');
    expect(meta.hold_expires_at).toBe('2026-08-31T12:12:28.955Z');
    expect(new Date(meta.hold_expires_at as string).getTime() - createdAt.getTime()).toBe(15 * 60 * 1000);
    expect(result.booking.hold_expires_at).toBe(meta.hold_expires_at);
    expect('next_action' in result.booking && result.booking.next_action.expires_at).toBe(meta.hold_expires_at);
  });

  it('uses the exact configured organization hold duration', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-31T09:00:00.000Z'));

    vi.mocked(getAvailabilitySettings).mockResolvedValue({
      id: 'settings-1',
      organizationId: 1,
      config: {
        business_hours: [],
        booking_rules: { earliestBookingHours: 2, latestBookingHours: 720 },
        cancellation_rules: { refundType: 'free', cancelBeforeHours: 24, refundPercent: 100 },
        rescheduling_policy: { type: 'always' },
        service_payment_settings: { serviceBookingHoldMinutes: 45 },
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    mockServiceSelects({
      id: 5,
      organizationId: 1,
      type: 'service',
      name: 'Configured hold',
      config: { durationMinutes: 60, price: 25, reservationFee: 5, currency: 'GBP' },
    });
    const { values } = mockTransactions({
      id: 106,
      status: 'pending',
      bookingCode: 'TEST-000047',
      createdAt: new Date('2026-08-31T09:00:00.000Z'),
    });

    const result = await createBooking(
      {
        type: 'service',
        organizationId: 1,
        customerId: 10,
        itemId: 5,
        staffId: null,
        startTime: new Date('2026-08-31T15:00:00.000Z'),
        windowEndTime: null,
        addons: [],
        bookedFor: null,
      },
      { holdMinutes: 15 },
    );

    const inserted = values.mock.calls[0]![0] as Record<string, unknown>;
    const meta = inserted.meta as Record<string, unknown>;
    const createdAt = inserted.createdAt as Date;

    expect(meta.hold_expires_at).toBe('2026-08-31T09:45:00.000Z');
    expect(new Date(meta.hold_expires_at as string).getTime() - createdAt.getTime()).toBe(45 * 60 * 1000);
    expect(result.booking.hold_expires_at).toBe(meta.hold_expires_at);
  });

  it('does not derive hold expiry from appointment starts_at', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-05T08:00:00.000Z'));

    mockServiceSelects({
      id: 5,
      organizationId: 1,
      type: 'service',
      name: 'Oil Change',
      config: { durationMinutes: 30, price: 80, reservationFee: 10, currency: 'USD' },
    });
    const { values } = mockTransactions({
      id: 102,
      status: 'pending',
      bookingCode: 'TEST-000043',
      createdAt: new Date('2026-01-05T08:00:00.000Z'),
    });

    const farFutureAppointment = new Date('2026-06-15T18:00:00.000Z');
    await createBooking(
      {
        type: 'service',
        organizationId: 1,
        customerId: 10,
        itemId: 5,
        staffId: null,
        startTime: farFutureAppointment,
        windowEndTime: null,
        addons: [],
        bookedFor: null,
      },
      { holdMinutes: 15 },
    );

    const inserted = values.mock.calls[0]![0] as Record<string, unknown>;
    const meta = inserted.meta as Record<string, unknown>;

    expect(meta.hold_expires_at).toBe('2026-01-05T08:15:00.000Z');
    expect(meta.hold_expires_at).not.toContain('2026-06-15');
  });

  it('respects the shared clock abstraction for deterministic expiry', async () => {
    const frozen = new Date('2026-08-31T09:00:00.000Z');
    vi.spyOn(clock, 'now').mockReturnValue(frozen);

    mockServiceSelects({
      id: 5,
      organizationId: 1,
      type: 'service',
      name: 'Haircut',
      config: { durationMinutes: 45, price: 80, reservationFee: 20, currency: 'GBP' },
    });
    const { values } = mockTransactions({
      id: 103,
      status: 'pending',
      bookingCode: 'TEST-000044',
      createdAt: frozen,
    });

    await createBooking(
      {
        type: 'service',
        organizationId: 1,
        customerId: 10,
        itemId: 5,
        staffId: null,
        startTime: new Date('2026-08-31T16:00:00.000Z'),
        windowEndTime: null,
        addons: [],
        bookedFor: null,
      },
      { holdMinutes: 15 },
    );

    const inserted = values.mock.calls[0]![0] as Record<string, unknown>;
    const meta = inserted.meta as Record<string, unknown>;

    expect(meta.hold_expires_at).toBe('2026-08-31T09:15:00.000Z');
    expect(clock.now).toHaveBeenCalled();
  });

  it('preserves the absolute instant across midnight in tenant-local terms', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-31T23:50:00.000Z'));

    mockServiceSelects({
      id: 5,
      organizationId: 1,
      type: 'service',
      name: 'Late Service',
      config: { durationMinutes: 30, price: 50, reservationFee: 5, currency: 'GBP' },
    });
    const { values } = mockTransactions({
      id: 104,
      status: 'pending',
      bookingCode: 'TEST-000045',
      createdAt: new Date('2026-08-31T23:50:00.000Z'),
    });

    await createBooking(
      {
        type: 'service',
        organizationId: 1,
        customerId: 10,
        itemId: 5,
        staffId: null,
        startTime: new Date('2026-09-01T09:00:00.000Z'),
        windowEndTime: null,
        addons: [],
        bookedFor: null,
      },
      { holdMinutes: 15 },
    );

    const inserted = values.mock.calls[0]![0] as Record<string, unknown>;
    const meta = inserted.meta as Record<string, unknown>;

    expect(meta.hold_expires_at).toBe('2026-09-01T00:05:00.000Z');
  });

  it('creates a confirmed booking without hold when reservation fee is zero', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-31T09:00:00.000Z'));

    mockServiceSelects({
      id: 5,
      organizationId: 1,
      type: 'service',
      name: 'Complimentary consult',
      config: { durationMinutes: 30, price: 0, reservationFee: 0, currency: 'GBP' },
    });
    const { values } = mockTransactions({
      id: 105,
      status: 'confirmed',
      bookingCode: 'TEST-000046',
      createdAt: new Date('2026-08-31T09:00:00.000Z'),
    });

    const result = await createBooking(
      {
        type: 'service',
        organizationId: 1,
        customerId: 10,
        itemId: 5,
        staffId: null,
        startTime: new Date('2026-08-31T12:00:00.000Z'),
        windowEndTime: null,
        addons: [],
        bookedFor: null,
      },
      { holdMinutes: 15 },
    );

    const inserted = values.mock.calls[0]![0] as Record<string, unknown>;
    const meta = inserted.meta as Record<string, unknown>;

    expect(inserted.status).toBe('confirmed');
    expect(meta.hold_expires_at).toBeUndefined();
    expect(result.booking.hold_expires_at).toBeNull();
  });
});
