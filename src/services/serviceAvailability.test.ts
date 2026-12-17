import { beforeEach, describe, expect, it, vi } from 'vitest';

import { db } from '@/libs/DB';
import {
  findAvailableServiceSlots,
  SERVICE_AVAILABILITY_VIOLATION_CODE,
} from '@/services/serviceAvailability';
import { getOrganizationTimezone } from '@/utils/whatsapp-formatting';

vi.mock('@/utils/whatsapp-formatting', () => ({ getOrganizationTimezone: vi.fn(async () => 'UTC') }));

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
  staff?: Array<typeof staffMember>;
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
            where: vi.fn().mockResolvedValue(options.staff ?? [staffMember]),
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

  it.each([
    ['2026-03-08', ['2026-03-08T06:00:00.000Z', '2026-03-08T07:00:00.000Z']],
    ['2026-11-01', ['2026-11-01T05:00:00.000Z', '2026-11-01T06:00:00.000Z', '2026-11-01T07:00:00.000Z', '2026-11-01T08:00:00.000Z']],
  ])('generates distinct elapsed offers through the clock transition on %s', async (day, expected) => {
    vi.mocked(getOrganizationTimezone).mockResolvedValueOnce('America/New_York');
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(`${day}T00:00:00Z`));
      mockAvailabilitySelects({
        settingsConfig: {
          business_hours: [{ dayOfWeek: 0, isOpen: true, startTime: '01:00', endTime: '04:00' }],
        },
        staff: [{ ...staffMember, workStartTime: '01:00', workEndTime: '04:00' }],
      });
      const result = await findAvailableServiceSlots({
        organizationId: 1,
        serviceId: 2,
        date: undefined,
        dateString: day,
      });
      if (!('data' in result)) {
        throw new Error(result.violation.message);
      }

      expect(result.data.available_slots.map(slot => slot.start_time)).toEqual(expected);
      expect(result.data.available_slots.every(slot => Date.parse(slot.end_time) - Date.parse(slot.start_time) === 3600000)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips unavailable dates and returns every staff offer for the first three available dates', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-05T08:00:00.000Z'));
      const fixture = {
        settingsConfig: {
          business_hours: [2, 3, 4, 5, 6].map(dayOfWeek => ({
            dayOfWeek,
            isOpen: true,
            startTime: '09:00',
            endTime: '17:00',
          })),
          booking_rules: { earliestBookingHours: 34 },
        },
        staff: [7, 8, 9, 10].map(id => ({ ...staffMember, id })),
      };
      const request = { organizationId: 1, serviceId: 2, date: undefined };
      const expectedDays = ['2026-01-07', '2026-01-08', '2026-01-09'];

      mockAvailabilitySelects(fixture);
      const undated = await findAvailableServiceSlots({ ...request, dateString: null });
      if (!('data' in undated)) {
        throw new Error(undated.violation.message);
      }

      expect(undated.data.date).toBeNull();
      expect(undated.data.available_slots).toHaveLength(96);
      expect([...new Set(undated.data.available_slots.map(slot => slot.start_time.slice(0, 10)))]).toEqual(expectedDays);

      for (const day of expectedDays) {
        mockAvailabilitySelects(fixture);
        const dated = await findAvailableServiceSlots({ ...request, dateString: day });
        if (!('data' in dated)) {
          throw new Error(dated.violation.message);
        }

        expect(dated.data.date).toBe(day);
        expect(dated.data.available_slots).toHaveLength(32);
        expect(dated.data.available_slots[0]?.start_time).toBe(`${day}T09:00:00.000Z`);
        expect(dated.data.available_slots.at(-1)?.start_time).toBe(`${day}T16:00:00.000Z`);
        expect(dated.data.available_slots.slice(0, 4).map(slot => slot.staff.id)).toEqual([7, 8, 9, 10]);
        expect(undated.data.available_slots.filter(slot => slot.start_time.startsWith(day)))
          .toEqual(dated.data.available_slots);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { advanceDays: 58, expectedDays: ['2026-03-04', '2026-03-05'] },
    { advanceDays: 60, expectedDays: [] },
  ])('returns the available dates within the horizon with $advanceDays days of minimum notice', async ({ advanceDays, expectedDays }) => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-05T08:00:00.000Z'));
      mockAvailabilitySelects({
        settingsConfig: {
          business_hours: Array.from({ length: 7 }, (_, dayOfWeek) => ({
            dayOfWeek,
            isOpen: true,
            startTime: '09:00',
            endTime: '17:00',
          })),
          booking_rules: { earliestBookingHours: advanceDays * 24 },
        },
      });

      const result = await findAvailableServiceSlots({
        organizationId: 1,
        serviceId: 2,
        date: undefined,
        dateString: null,
      });
      if (!('data' in result)) {
        throw new Error(result.violation.message);
      }

      expect(result.data.date).toBeNull();
      expect(result.data.available_slots).toHaveLength(expectedDays.length * 8);
      expect([...new Set(result.data.available_slots.map(slot => slot.start_time.slice(0, 10)))]).toEqual(expectedDays);
    } finally {
      vi.useRealTimers();
    }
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
