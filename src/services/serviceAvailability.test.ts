import { beforeEach, describe, expect, it, vi } from 'vitest';

import { db } from '@/libs/DB';
import {
  findAvailableServiceSlots,
  SERVICE_AVAILABILITY_VIOLATION_CODE,
} from '@/services/serviceAvailability';

vi.mock('@/libs/DB', () => ({
  db: {
    select: vi.fn(),
  },
}));

const serviceRecord = {
  id: 2,
  organizationId: 1,
  type: 'service',
  name: 'Haircut',
  isActive: true,
  config: { durationMinutes: 60, price: 30, currency: 'USD' },
};

const staffMember = {
  id: 7,
  name: 'Alex',
  organizationId: 1,
  isAvailable: true,
  workStartTime: '09:00:00',
  workEndTime: '17:00:00',
  breakStartTime: null,
  breakEndTime: null,
};

function mockAvailabilitySelects(options: {
  settingsConfig: Record<string, unknown>;
  leave?: Array<{ staffId: number; startDate: Date; endDate: Date }>;
  conflicts?: Array<{
    staffId: number;
    start: Date;
    end: Date;
    status?: string;
    meta?: Record<string, unknown>;
    createdAt?: Date;
  }>;
  holidays?: Array<{ date: Date }>;
}) {
  let call = 0;
  vi.mocked(db.select).mockImplementation((() => {
    call += 1;
    if (call === 1) {
      return {
        from: () => ({
          where: () => ({
            limit: vi.fn().mockResolvedValue([serviceRecord]),
          }),
        }),
      } as never;
    }
    if (call === 2) {
      return {
        from: () => ({
          where: () => ({
            limit: vi.fn().mockResolvedValue([{ config: options.settingsConfig }]),
          }),
        }),
      } as never;
    }
    if (call === 3) {
      return {
        from: () => ({
          innerJoin: () => ({
            where: vi.fn().mockResolvedValue([staffMember]),
          }),
        }),
      } as never;
    }
    if (call === 4) {
      return {
        from: () => ({
          where: vi.fn().mockResolvedValue(options.holidays ?? []),
        }),
      } as never;
    }
    if (call === 5) {
      return {
        from: () => ({
          where: vi.fn().mockResolvedValue(options.leave ?? []),
        }),
      } as never;
    }
    if (call === 6) {
      return {
        from: () => ({
          where: vi.fn().mockResolvedValue(options.conflicts ?? []),
        }),
      } as never;
    }
    return {
      from: () => ({
        where: vi.fn().mockResolvedValue([]),
      }),
    } as never;
  }) as never);
}

describe('findAvailableServiceSlots — business closure evidence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('emits BUSINESS_CLOSED when business hours mark the requested date closed', async () => {
    mockAvailabilitySelects({
      settingsConfig: {
        business_hours: [
          { dayOfWeek: 1, isOpen: false, startTime: '09:00', endTime: '17:00' },
        ],
        booking_rules: { earliestBookingHours: 0, latestBookingHours: 720 },
      },
    });

    const result = await findAvailableServiceSlots({
      organizationId: 1,
      serviceId: 2,
      date: new Date('2026-01-05T00:00:00.000Z'),
      dateString: '2026-01-05',
    });

    expect(result).toEqual({
      violation: {
        message: 'Business is closed on the selected date.',
        code: SERVICE_AVAILABILITY_VIOLATION_CODE.BUSINESS_CLOSED,
      },
    });
  });

  it('returns an open-but-full day as an ordinary empty success', async () => {
    mockAvailabilitySelects({
      settingsConfig: {
        business_hours: [
          { dayOfWeek: 1, isOpen: true, startTime: '09:00', endTime: '17:00' },
        ],
        booking_rules: { earliestBookingHours: 0, latestBookingHours: 720 },
      },
      conflicts: [{
        staffId: 7,
        start: new Date('2026-01-05T09:00:00.000Z'),
        end: new Date('2026-01-05T17:00:00.000Z'),
        status: 'confirmed',
        meta: {},
        createdAt: new Date('2026-01-05T08:00:00.000Z'),
      }],
    });

    const result = await findAvailableServiceSlots({
      organizationId: 1,
      serviceId: 2,
      date: new Date('2026-01-05T00:00:00.000Z'),
      dateString: '2026-01-05',
    });

    expect(result).toEqual({
      data: {
        service: {
          id: 2,
          name: 'Haircut',
          duration_minutes: 60,
          price: 30,
          currency: 'USD',
        },
        date: '2026-01-05',
        available_slots: [],
      },
      message: 'No available slots for the selected date.',
    });
  });

  it('does not emit BUSINESS_CLOSED for blackout dates', async () => {
    mockAvailabilitySelects({
      settingsConfig: {
        business_hours: [
          { dayOfWeek: 1, isOpen: true, startTime: '09:00', endTime: '17:00' },
        ],
        booking_rules: { earliestBookingHours: 0, latestBookingHours: 720 },
        hotel_settings: {
          blackoutDates: [{ dateFrom: '2026-01-05', dateTo: '2026-01-05' }],
        },
      },
    });

    const result = await findAvailableServiceSlots({
      organizationId: 1,
      serviceId: 2,
      date: new Date('2026-01-05T00:00:00.000Z'),
      dateString: '2026-01-05',
    });

    expect(result).toEqual({
      violation: { message: 'Selected date falls within blackout dates.' },
    });
  });

  it('does not emit BUSINESS_CLOSED for holidays', async () => {
    mockAvailabilitySelects({
      settingsConfig: {
        business_hours: [
          { dayOfWeek: 1, isOpen: true, startTime: '09:00', endTime: '17:00' },
        ],
        booking_rules: { earliestBookingHours: 0, latestBookingHours: 720 },
      },
      holidays: [{ date: new Date('2026-01-05T00:00:00.000Z') }],
    });

    const result = await findAvailableServiceSlots({
      organizationId: 1,
      serviceId: 2,
      date: new Date('2026-01-05T00:00:00.000Z'),
      dateString: '2026-01-05',
    });

    expect(result).toEqual({
      violation: { message: 'Selected date is marked as a holiday.' },
    });
  });

  it('does not emit BUSINESS_CLOSED for missing availability settings', async () => {
    let call = 0;
    vi.mocked(db.select).mockImplementation((() => {
      call += 1;
      if (call === 1) {
        return {
          from: () => ({
            where: () => ({
              limit: vi.fn().mockResolvedValue([serviceRecord]),
            }),
          }),
        } as never;
      }
      return {
        from: () => ({
          where: () => ({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
      } as never;
    }) as never);

    const result = await findAvailableServiceSlots({
      organizationId: 1,
      serviceId: 2,
      date: new Date('2026-01-05T00:00:00.000Z'),
      dateString: '2026-01-05',
    });

    expect(result).toEqual({
      violation: { message: 'Availability settings not configured for this organization.' },
    });
  });

  it('does not treat expired pending holds as availability conflicts', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-05T12:00:00.000Z'));

    mockAvailabilitySelects({
      settingsConfig: {
        business_hours: [
          { dayOfWeek: 1, isOpen: true, startTime: '09:00', endTime: '17:00' },
        ],
        booking_rules: { earliestBookingHours: 0, latestBookingHours: 720 },
      },
      conflicts: [{
        staffId: 7,
        start: new Date('2026-01-05T09:00:00.000Z'),
        end: new Date('2026-01-05T10:00:00.000Z'),
        status: 'pending',
        meta: { hold_expires_at: '2026-01-05T11:00:00.000Z' },
        createdAt: new Date('2026-01-05T08:00:00.000Z'),
      }],
    });

    const result = await findAvailableServiceSlots({
      organizationId: 1,
      serviceId: 2,
      date: new Date('2026-01-05T00:00:00.000Z'),
      dateString: '2026-01-05',
    });

    expect('data' in result && result.data.available_slots.length).toBeGreaterThan(0);

    vi.useRealTimers();
  });

  it('treats unexpired pending holds as availability conflicts', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-05T08:00:00.000Z'));

    mockAvailabilitySelects({
      settingsConfig: {
        business_hours: [
          { dayOfWeek: 1, isOpen: true, startTime: '09:00', endTime: '17:00' },
        ],
        booking_rules: { earliestBookingHours: 0, latestBookingHours: 720 },
      },
      conflicts: [{
        staffId: 7,
        start: new Date('2026-01-05T09:00:00.000Z'),
        end: new Date('2026-01-05T17:00:00.000Z'),
        status: 'pending',
        meta: { hold_expires_at: '2026-01-05T18:00:00.000Z' },
        createdAt: new Date('2026-01-05T07:00:00.000Z'),
      }],
    });

    const result = await findAvailableServiceSlots({
      organizationId: 1,
      serviceId: 2,
      date: new Date('2026-01-05T00:00:00.000Z'),
      dateString: '2026-01-05',
    });

    expect('data' in result && result.data.available_slots.length).toBe(0);

    vi.useRealTimers();
  });
});
