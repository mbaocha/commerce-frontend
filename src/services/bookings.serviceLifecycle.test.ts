import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { db } from '@/libs/DB';
import { availabilitySettingsSchema, bookingsSchema, catalogItemsSchema, customersSchema, organizationsSchema, staffLeaveSchema, staffSchema } from '@/models/Schema';
import { getAvailabilitySettings } from '@/services/availabilitySettings';
import { createBooking, resolveExactServiceCreate } from '@/services/bookings';
import { claimIdempotencyKey, completeIdempotencyKey, failIdempotencyKey } from '@/services/idempotency';
import { validateServiceStaffInterval } from '@/services/serviceIntervalValidation';
import type { BookingSubjectSnapshot } from '@/types/bookedFor';

vi.mock('@/utils/whatsapp-formatting', () => ({ getOrganizationTimezone: vi.fn(async () => 'UTC') }));

vi.mock('@/services/serviceIntervalValidation', { spy: true });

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

vi.mock('@/services/idempotency', () => ({
  claimIdempotencyKey: vi.fn(),
  completeIdempotencyKey: vi.fn(),
  failIdempotencyKey: vi.fn(),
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

describe('createBooking — service lifecycle at create', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(validateServiceStaffInterval).mockResolvedValue({ ok: true });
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

describe('exact service placement under the scheduling transaction', () => {
  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('@/services/serviceIntervalValidation')>('@/services/serviceIntervalValidation');
    vi.mocked(validateServiceStaffInterval).mockImplementation(actual.validateServiceStaffInterval);
  });

  const start = new Date('2099-08-31T09:00:00Z');
  const end = new Date('2099-08-31T09:45:00Z');
  const payload = {
    type: 'service' as const,
    organizationId: 1,
    customerId: 10,
    itemId: 5,
    startTime: start,
    expectedEndTime: end,
    windowEndTime: null,
    addons: [],
    bookedFor: null,
  };

  function setup(options: {
    eligible?: number[];
    breaks?: number[];
    leave?: boolean;
    overlap?: boolean;
    duration?: number;
    fee?: number;
    commitError?: boolean;
  } = {}) {
    const record = {
      id: 101,
      organizationId: 1,
      operation: 'booking.create_exact',
      idempotencyKey: 'operation',
      requestFingerprint: 'same',
      status: 'processing' as const,
      response: null,
    };
    vi.mocked(claimIdempotencyKey).mockResolvedValue({ kind: 'claimed', record });
    vi.mocked(completeIdempotencyKey).mockResolvedValue(undefined);
    const values = vi.fn().mockImplementation(row => ({
      returning: async () => [{ id: 100, status: row.status, createdAt: start }],
    }));
    const execute = vi.fn().mockResolvedValue({
      rows: [{ booking_code_prefix: 'TEST', next_booking_number: 42 }],
    });
    vi.mocked(db.transaction).mockImplementation(async (run) => {
      let candidate = 0;
      let staffRead = 0;
      const locks: unknown[] = [];
      const lock = (table: unknown, mode: string) => {
        expect(mode).toBe('share');

        if (table === organizationsSchema) {
          return [{ country: 'GB' }];
        }
        locks.push(table);

        expect(locks).toEqual([customersSchema, catalogItemsSchema, staffSchema].slice(0, locks.length));

        return [{ id: 10 }];
      };
      const trx = {
        transaction: async (work: (tx: unknown) => Promise<unknown>): Promise<unknown> => work(trx),
        execute,
        select: () => ({
          from: (table: unknown) => ({
            innerJoin: () => ({
              where: () => table === catalogItemsSchema
                ? { limit: async () => [{ config: { durationMinutes: options.duration ?? 45 } }] }
                : Promise.resolve(staffRead++ === 0
                  ? [staffMember, { ...staffMember, id: 8 }]
                  : (options.eligible ?? [7, 8]).map(id => ({ id }))),
            }),
            where: () => table === bookingsSchema
              ? Promise.resolve(options.overlap
                ? [{
                    staffId: 7,
                    startTime: start,
                    endTime: end,
                    status: 'confirmed',
                    createdAt: start,
                  }]
                : [])
              : {
                  for: (mode: string) => lock(table, mode),
                  limit: () => {
                    const read = async () => {
                      if (table === customersSchema) {
                        return [{ id: 10 }];
                      }
                      if (table === catalogItemsSchema) {
                        return [{ isActive: true, config: { durationMinutes: 45, reservationFee: options.fee ?? 0 } }];
                      }
                      if (table === staffSchema) {
                        candidate = (options.eligible ?? [7, 8])[candidate === 0 ? 0 : 1] ?? 7;
                        return [{
                          isAvailable: true,
                          ...(options.breaks?.includes(candidate) ? { breakStartTime: '09:00', breakEndTime: '09:20' } : {}),
                        }];
                      }
                      if (table === availabilitySettingsSchema) {
                        return [{ config: { business_hours: [{
                          dayOfWeek: start.getUTCDay(),
                          isOpen: true,
                          startTime: '08:00',
                          endTime: '17:00',
                        }] } }];
                      }
                      return table === staffLeaveSchema && options.leave ? [{ staffId: 7 }] : [];
                    };
                    return {
                      for: (mode: string) => lock(table, mode),
                      then: (resolve: (value: unknown) => void) => read().then(resolve),
                    };
                  },
                },
          }),
        }),
        insert: () => ({ values }),
        update: () => ({ set: () => ({ where: async () => [] }) }),
      };
      const result = await run(trx as never);
      if (options.commitError) {
        throw new Error('connection lost after commit');
      }
      return result;
    });
    return { values, execute, record };
  }

  it.each([
    ['bookings_staff_time_excl', 'BOOKING_CONFLICT'],
    ['unrelated_exclusion', 'INTERNAL_ERROR'],
  ])('handles a wrapped exclusion violation for %s', async (constraint, receiptCode) => {
    const { values, record } = setup();
    const cause = Object.assign(new Error('exclusion violation'), { code: '23P01', constraint });
    const error = Object.assign(new Error('query failed'), { cause });
    values.mockReturnValueOnce({ returning: async () => {
      throw error;
    } });

    await expect(createBooking({ ...payload, staffId: 7 }, { idempotencyKey: 'operation' }))
      .rejects.toEqual(receiptCode === 'BOOKING_CONFLICT'
        ? expect.objectContaining({ code: 'BOOKING_CONFLICT' })
        : error);
    expect(failIdempotencyKey).toHaveBeenCalledWith(expect.anything(), record.id, {
      terminal: true,
      code: receiptCode,
    });
    expect(completeIdempotencyKey).not.toHaveBeenCalled();
  });

  it('assigns another eligible staff member at the exact interval after an overlap', async () => {
    const { values, execute } = setup({ overlap: true });
    await createBooking({ ...payload, staffId: null }, { idempotencyKey: 'operation' });

    expect(execute).toHaveBeenCalled();
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ staffId: 8, startsAt: start, endsAt: end }));
  });

  it('creates a hold for the exact requested staff and interval when payment is required', async () => {
    const { values } = setup({ fee: 10, eligible: [8] });
    const result = await createBooking({ ...payload, staffId: 8 }, { idempotencyKey: 'operation' });

    expect(values).toHaveBeenCalledWith(expect.objectContaining({ staffId: 8, startsAt: start, endsAt: end, status: 'pending' }));
    expect(result.booking.status).toBe('pending');
  });

  it.each([
    { eligible: [8] },
    { duration: 30 },
    { breaks: [7] },
    { leave: true },
    { overlap: true },
  ])('rejects a stale strict interval without substituting staff: %j', async (options) => {
    const { values } = setup(options);

    await expect(createBooking({ ...payload, staffId: 7 }, { idempotencyKey: 'operation' })).rejects.toMatchObject({ code: 'BOOKING_CONFLICT' });
    expect(values).not.toHaveBeenCalled();
  });

  it('does not retry a transaction whose commit outcome is unknown', async () => {
    vi.clearAllMocks();
    const { values } = setup({ commitError: true });

    await expect(createBooking({ ...payload, staffId: null }, { idempotencyKey: 'operation' })).rejects.toThrow('connection lost after commit');
    expect(values).toHaveBeenCalledTimes(1);
    expect(db.transaction).toHaveBeenCalledTimes(1);
  });

  it('seals a rolled-back exact create before returning the failure', async () => {
    const { values, record } = setup({ eligible: [] });
    const args = { ...payload, staffId: null };
    const options = { idempotencyKey: 'operation' };
    vi.mocked(completeIdempotencyKey).mockRejectedValueOnce(new Error('savepoint work failed'));

    await expect(createBooking(args, options)).rejects.toBeDefined();
    expect(failIdempotencyKey).toHaveBeenCalledWith(expect.anything(), record.id, expect.objectContaining({ terminal: true }));

    const response = vi.mocked(failIdempotencyKey).mock.lastCall![2];
    vi.mocked(claimIdempotencyKey).mockResolvedValue({
      kind: 'terminal_failure',
      record: { ...record, status: 'failed', response },
    });
    const inserts = values.mock.calls.length;

    await expect(createBooking(args, options)).rejects.toMatchObject({ code: response.code });
    expect(values).toHaveBeenCalledTimes(inserts);
  });

  it('returns the committed booking on replay after losing the first response', async () => {
    const { values, record } = setup({ commitError: true });
    const options = { idempotencyKey: 'operation' };

    await expect(createBooking({ ...payload, staffId: null }, options))
      .rejects.toThrow('connection lost after commit');

    const response = vi.mocked(completeIdempotencyKey).mock.lastCall![2];

    expect(response).toMatchObject({ booking: { id: 100 } });

    const receipt = { ...record, status: 'completed' as const, response };
    vi.mocked(claimIdempotencyKey).mockResolvedValue({ kind: 'replay', record: receipt });
    vi.mocked(db.transaction).mockImplementation(async run => run({
      execute: vi.fn(),
      select: () => ({ from: () => ({ where: () => ({ limit: () => ({
        for: (mode: string) => {
          expect(mode).toBe('share');

          return [{ id: 10 }];
        },
      }) }) }) }),
    } as never));

    await expect(createBooking({ ...payload, staffId: null }, options)).resolves.toEqual(response);
    expect(values).toHaveBeenCalledTimes(1);
  });

  const subjects: BookingSubjectSnapshot[] = [
    { service_recipient: 'Synthetic Recipient' },
    { registration_number: 'AB12 CDE', engine_type: 'Electric' },
  ];

  it.each(subjects)('persists the validated flat subject %j in exact service creation', async (subject) => {
    const { values } = setup();
    await createBooking({ ...payload, staffId: null, bookedFor: subject }, { idempotencyKey: 'operation' });

    expect(values).toHaveBeenCalledWith(expect.objectContaining({ bookingSubject: subject }));
  });

  it('fingerprints canonical instants and recipient fields but distinguishes required staff', async () => {
    setup();
    const options = { idempotencyKey: 'operation' };
    const bookingSubject = { name: 'Pat', reference: 'x' };
    const first = { ...payload, staffId: null, bookedFor: bookingSubject };
    await createBooking(first, options);
    const original = vi.mocked(claimIdempotencyKey).mock.lastCall!;

    expect(vi.mocked(completeIdempotencyKey).mock.lastCall?.[0]).toBe(original[0]);
    expect(original[1].requestFingerprint).toMatch(/^[a-f0-9]{64}$/);

    await createBooking({
      ...first,
      startTime: new Date('2099-08-31T10:00:00+01:00'),
      bookedFor: { reference: 'x', name: 'Pat' },
    }, options);

    expect(vi.mocked(claimIdempotencyKey).mock.lastCall?.[1].requestFingerprint)
      .toBe(original[1].requestFingerprint);

    await createBooking({ ...first, staffId: 7 }, options);

    expect(vi.mocked(claimIdempotencyKey).mock.lastCall?.[1].requestFingerprint)
      .not.toBe(original[1].requestFingerprint);
  });

  it.each([
    ['conflict', 'IDEMPOTENCY_CONFLICT'],
    ['in_progress', 'IDEMPOTENCY_IN_PROGRESS'],
  ] as const)('returns a typed error for an idempotency %s', async (kind, code) => {
    const { values, record } = setup();
    vi.mocked(claimIdempotencyKey).mockResolvedValue({ kind, record });

    await expect(createBooking({ ...payload, staffId: null }, { idempotencyKey: 'operation' }))
      .rejects.toMatchObject({ code });
    expect(values).not.toHaveBeenCalled();
  });
});

describe('exact-create outcome resolution', () => {
  const payload = {
    type: 'service' as const,
    organizationId: 1,
    customerId: 10,
    itemId: 18,
    startTime: new Date('2099-01-01T09:00:00Z'),
    expectedEndTime: new Date('2099-01-01T09:30:00Z'),
    staffId: null,
    windowEndTime: null,
    bookedFor: null,
    addons: [],
  };

  afterEach(() => vi.restoreAllMocks());

  it.each([
    ['conflict', 'IDEMPOTENCY_CONFLICT'],
    ['in_progress', 'IDEMPOTENCY_IN_PROGRESS'],
  ] as const)('logs the reason a %s claim leaves resolution unknown', async (kind, errorCode) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const locked: unknown[] = [];
    vi.mocked(db.transaction).mockImplementationOnce(async run => run({
      execute: vi.fn().mockResolvedValue(undefined),
      select: () => ({ from: (table: unknown) => ({ where: () => ({ limit: () => ({
        for: (mode: string) => {
          expect(mode).toBe('share');

          locked.push(table);
          return [{ id: 10 }];
        },
      }) }) }) }),
    } as never));
    vi.mocked(claimIdempotencyKey).mockResolvedValueOnce({ kind, record: {
      id: 1,
      organizationId: 1,
      operation: 'booking.create_exact',
      idempotencyKey: 'original',
      requestFingerprint: 'fixture',
      status: 'processing',
      response: null,
    } });

    await expect(resolveExactServiceCreate(payload, 'original')).resolves.toBeNull();
    expect(locked).toEqual([customersSchema, catalogItemsSchema]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('booking.exact_create.resolve_unknown', {
      operation: 'booking.create_exact.resolve',
      outcome: 'unknown',
      errorCode,
      idempotencyKeyHash: '0682c5f2076f',
    });
  });

  it('leaves a timed-out claim pending and propagates other database failures', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const lockTimeout = Object.assign(new Error('lock wait exceeded'), { code: '55P03' });
    const wrapped = Object.assign(new Error('query failed'), { cause: lockTimeout });
    vi.mocked(db.transaction).mockRejectedValueOnce(wrapped);

    await expect(resolveExactServiceCreate(payload, 'original')).resolves.toBeNull();

    const disconnected = new Error('connection failed');
    vi.mocked(db.transaction).mockRejectedValueOnce(disconnected);

    await expect(resolveExactServiceCreate(payload, 'original')).rejects.toBe(disconnected);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('booking.exact_create.resolve_unknown', {
      operation: 'booking.create_exact.resolve',
      outcome: 'unknown',
      errorCode: '55P03',
      idempotencyKeyHash: '0682c5f2076f',
    });
  });
});
