import { afterEach, describe, expect, it } from 'vitest';

import {
  BOOKING_SUBJECT_MAX_BYTES,
  BOOKING_SUBJECT_MAX_KEYS,
  BOOKING_SUBJECT_MAX_STRING_LENGTH,
  buildDashboardBookedForNameUpdate,
  parseStoredBookedFor,
  parseStoredBookingSubject,
  projectAdminBookingSubject,
  projectPublicBookedFor,
  resolveBookedForColumnUpdate,
  resolveBookedForCreate,
  resolveBookingSubjectInput,
  validateBookingSubjectWrite,
  validateBookedForWrite,
  validateLegacyBookedForWrite,
} from '@/libs/validation/bookedFor';
import { validateBookingPayload } from '@/libs/validation/booking';
import {
  buildBookedForFromRecipientName,
  resolveServiceRecipient,
} from '@/services/serviceRecipient';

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

describe('booking_subject flat write validation', () => {
  it('accepts flat person subject', () => {
    const result = validateBookingSubjectWrite({
      name: 'Maya Mbaocha',
      date_of_birth: '2019-05-10',
    });
    expect(result).toEqual({
      ok: true,
      value: { name: 'Maya Mbaocha', date_of_birth: '2019-05-10' },
    });
  });

  it('accepts non-person subject when generic writes enabled', () => {
    process.env.BOOKING_SUBJECT_GENERIC_WRITES_ENABLED = 'true';
    const result = validateBookingSubjectWrite({
      registration_number: 'AB12 CDE',
      vehicle_type: 'SUV',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual({
        registration_number: 'AB12 CDE',
        vehicle_type: 'SUV',
      });
    }
  });

  it('rejects non-person subject when generic writes disabled', () => {
    const result = validateBookingSubjectWrite({
      registration_number: 'AB12 CDE',
    });
    expect(result.ok).toBe(false);
  });

  it('rejects empty object, nested values, arrays, null properties and unsafe keys', () => {
    expect(validateBookingSubjectWrite({}).ok).toBe(false);
    expect(validateBookingSubjectWrite({ name: 'Maya', nested: { a: 1 } }).ok).toBe(false);
    expect(validateBookingSubjectWrite({ name: 'Maya', tags: ['a'] }).ok).toBe(false);
    expect(validateBookingSubjectWrite({ name: 'Maya', note: null }).ok).toBe(false);
    expect(
      validateBookingSubjectWrite(JSON.parse('{"__proto__":{"x":1},"name":"Maya"}')).ok,
    ).toBe(false);
    expect(validateBookingSubjectWrite({ constructor: 'x' }).ok).toBe(false);
    expect(validateBookingSubjectWrite({ Name: 'Maya' }).ok).toBe(false);
  });

  it('accepts finite primitives within limits', () => {
    process.env.BOOKING_SUBJECT_GENERIC_WRITES_ENABLED = 'true';
    expect(
      validateBookingSubjectWrite({
        label: 'ok',
        count: 3,
        active: true,
      }).ok,
    ).toBe(true);
    expect(validateBookingSubjectWrite({ count: Number.NaN }).ok).toBe(false);
    expect(validateBookingSubjectWrite({ count: Number.POSITIVE_INFINITY }).ok).toBe(false);

    const tooLong = 'x'.repeat(BOOKING_SUBJECT_MAX_STRING_LENGTH + 1);
    expect(validateBookingSubjectWrite({ name: 'Maya', note: tooLong }).ok).toBe(false);

    const many: Record<string, number> = {};
    for (let i = 0; i < BOOKING_SUBJECT_MAX_KEYS + 1; i += 1) {
      many[`k_${i}`] = i;
    }
    expect(validateBookingSubjectWrite(many).ok).toBe(false);

    expect(
      validateBookingSubjectWrite({
        name: 'Maya',
        big: 'x'.repeat(BOOKING_SUBJECT_MAX_BYTES),
      }).ok,
    ).toBe(false);
  });
});

describe('legacy booked_for write compatibility', () => {
  it('accepts person contract and flattens to storage shape', () => {
    const result = validateLegacyBookedForWrite({
      name: 'Maya',
      fields: { date_of_birth: '2019-05-10' },
    });
    expect(result).toEqual({
      ok: true,
      value: { name: 'Maya', date_of_birth: '2019-05-10' },
    });
  });

  it('rejects arbitrary generic data through legacy booked_for', () => {
    expect(
      validateLegacyBookedForWrite({
        registration_number: 'AB12 CDE',
      }).ok,
    ).toBe(false);
    expect(
      validateBookedForWrite({
        name: 'Maya',
        vehicle_type: 'SUV',
      }).success,
    ).toBe(false);
  });

  it('rejects nested/array field values on legacy write', () => {
    expect(
      validateLegacyBookedForWrite({
        name: 'Maya',
        fields: { nested: { a: 1 } },
      }).ok,
    ).toBe(false);
    expect(
      validateLegacyBookedForWrite({
        name: 'Maya',
        fields: { tags: ['a'] },
      }).ok,
    ).toBe(false);
  });
});

describe('dual-key conflict handling', () => {
  it('rejects conflicting dual keys', () => {
    const result = resolveBookingSubjectInput({
      bookingSubject: { name: 'Maya', date_of_birth: '2019-05-10' },
      bookedFor: { name: 'Other' },
    });
    expect(result.ok).toBe(false);
  });

  it('accepts equivalent dual keys and stores once', () => {
    const result = resolveBookingSubjectInput({
      bookingSubject: { name: 'Maya', date_of_birth: '2019-05-10' },
      bookedFor: {
        name: 'Maya',
        fields: { date_of_birth: '2019-05-10' },
      },
    });
    expect(result).toEqual({
      ok: true,
      value: { name: 'Maya', date_of_birth: '2019-05-10' },
    });
  });

  it('accepts null/null dual clear', () => {
    expect(
      resolveBookingSubjectInput({
        bookingSubject: null,
        bookedFor: null,
      }),
    ).toEqual({ ok: true, value: null });
  });
});

describe('update semantics', () => {
  it('omitted/null/object preserve/clear/replace', () => {
    expect(resolveBookedForColumnUpdate(null)).toEqual({ ok: true, value: null });
    expect(
      resolveBookedForColumnUpdate({
        name: 'Leo',
        date_of_birth: '2018-01-01',
      }),
    ).toEqual({
      ok: true,
      value: { name: 'Leo', date_of_birth: '2018-01-01' },
    });
    // Full replace — no merge of previous keys (caller sends complete object)
    expect(resolveBookedForColumnUpdate({ name: 'Only Name' })).toEqual({
      ok: true,
      value: { name: 'Only Name' },
    });
  });

  it('resolveBookedForCreate validates flat and legacy', () => {
    expect(resolveBookedForCreate({ name: 'Maya', date_of_birth: '2019-05-10' })).toEqual({
      ok: true,
      value: { name: 'Maya', date_of_birth: '2019-05-10' },
    });
    expect(
      resolveBookedForCreate({
        name: 'Maya',
        fields: { date_of_birth: '2019-05-10' },
      }),
    ).toEqual({
      ok: true,
      value: { name: 'Maya', date_of_birth: '2019-05-10' },
    });
    expect(resolveBookedForCreate(null)).toEqual({ ok: true, value: null });
  });
});

describe('read normalization', () => {
  it('reads legacy nested shape as flat', () => {
    expect(
      parseStoredBookingSubject({
        name: 'Maya',
        fields: { date_of_birth: '2019-05-10' },
      }),
    ).toEqual({ name: 'Maya', date_of_birth: '2019-05-10' });
  });

  it('reads flat person and non-person shapes', () => {
    expect(
      parseStoredBookingSubject({
        name: 'Maya',
        date_of_birth: '2019-05-10',
      }),
    ).toEqual({ name: 'Maya', date_of_birth: '2019-05-10' });
    expect(
      parseStoredBookingSubject({
        registration_number: 'AB12 CDE',
      }),
    ).toEqual({ registration_number: 'AB12 CDE' });
  });

  it('preserves recoverable person info from malformed historical data', () => {
    expect(
      parseStoredBookedFor({
        name: 'Maya Mbaocha',
        fields: {
          date_of_birth: '2019-05-10',
          nested: { bad: true },
          tags: ['x'],
          __proto__: 'nope',
        },
      }),
    ).toEqual({
      name: 'Maya Mbaocha',
      date_of_birth: '2019-05-10',
    });
    expect(parseStoredBookedFor({ fields: { date_of_birth: '2019-05-10' } })).toEqual({
      date_of_birth: '2019-05-10',
    });
    expect(parseStoredBookedFor({ name: '  ' })).toBeNull();
  });

  it('does not require migration for old nested rows', () => {
    const nested = { name: 'Legacy', fields: { note: 'ok' } };
    expect(parseStoredBookingSubject(nested)).toEqual({ name: 'Legacy', note: 'ok' });
  });
});

describe('projections', () => {
  it('public booked_for remains name-only', () => {
    expect(
      projectPublicBookedFor({
        name: 'Maya Mbaocha',
        date_of_birth: '2019-05-10',
        registration_number: 'AB12 CDE',
      }),
    ).toEqual({ name: 'Maya Mbaocha' });
  });

  it('generic properties never leak through public projection', () => {
    expect(
      projectPublicBookedFor({
        registration_number: 'AB12 CDE',
        vehicle_type: 'SUV',
      }),
    ).toBeNull();
  });

  it('admin projection returns sanitized flat booking_subject', () => {
    const admin = projectAdminBookingSubject({
      name: 'Maya Mbaocha',
      fields: { date_of_birth: '2019-05-10', bad: { x: 1 } },
    });
    expect(admin).toEqual({
      name: 'Maya Mbaocha',
      date_of_birth: '2019-05-10',
    });
  });
});

describe('resolveServiceRecipient remains person-only', () => {
  it('uses subject.name for display and ignores other keys', () => {
    const resolved = resolveServiceRecipient({
      bookingType: 'service',
      bookedFor: {
        name: 'Maya Mbaocha',
        date_of_birth: '2019-05-10',
      },
      contactName: 'Jane Parent',
    });
    expect(resolved.name).toBe('Maya Mbaocha');
    expect(resolved.source).toBe('booked_for');
    expect(resolved.bookingSubject?.date_of_birth).toBe('2019-05-10');
  });

  it('does not use registration numbers as service_recipient_name', () => {
    const resolved = resolveServiceRecipient({
      bookingType: 'service',
      bookedFor: { registration_number: 'AB12 CDE' },
      contactName: 'Jane Parent',
    });
    expect(resolved.name).toBe('Jane Parent');
    expect(resolved.source).toBe('contact');
    expect(resolved.bookedFor).toBeNull();
  });

  it('falls back to legacy meta then contact', () => {
    expect(
      resolveServiceRecipient({
        bookingType: 'service',
        bookedFor: null,
        meta: { customerName: 'Child' },
        contactName: 'Parent',
      }).source,
    ).toBe('legacy_meta');
  });

  it('ignores subject on room bookings', () => {
    expect(
      resolveServiceRecipient({
        bookingType: 'room',
        bookedFor: { name: 'X' },
        contactName: 'Contact',
      }),
    ).toEqual({
      name: 'Contact',
      source: 'contact',
      bookedFor: null,
      bookingSubject: null,
    });
  });
});

describe('dashboard name edit preserves other subject properties', () => {
  it('preserves flat non-name properties when renaming', () => {
    expect(
      buildDashboardBookedForNameUpdate({
        existing: { name: 'Maya', date_of_birth: '2019-05-10' },
        nextName: 'Meghan',
        initialName: 'Maya',
      }),
    ).toEqual({
      name: 'Meghan',
      date_of_birth: '2019-05-10',
    });
  });

  it('clears subject when name cleared explicitly', () => {
    expect(
      buildDashboardBookedForNameUpdate({
        existing: { name: 'Maya', date_of_birth: '2019-05-10' },
        nextName: '',
        initialName: 'Maya',
      }),
    ).toBeNull();
  });

  it('omits update when name unchanged', () => {
    expect(
      buildDashboardBookedForNameUpdate({
        existing: { name: 'Maya', date_of_birth: '2019-05-10' },
        nextName: 'Maya',
        initialName: 'Maya',
      }),
    ).toBeUndefined();
  });
});

describe('validateBookingPayload — booking_subject / booked_for', () => {
  it('accepts flat booking_subject person create', () => {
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

  it('accepts non-person booking_subject when gate enabled', () => {
    process.env.BOOKING_SUBJECT_GENERIC_WRITES_ENABLED = 'true';
    const result = validateBookingPayload({
      ...baseServicePayload,
      booking_subject: { registration_number: 'AB12 CDE' },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.bookedFor).toEqual({ registration_number: 'AB12 CDE' });
    }
  });

  it('rejects room/reservation payloads with either subject key', () => {
    expect(
      validateBookingPayload({
        ...baseRoomPayload,
        booked_for: { name: 'Nope' },
      }).success,
    ).toBe(false);
    expect(
      validateBookingPayload({
        ...baseRoomPayload,
        booking_subject: { name: 'Nope' },
      }).success,
    ).toBe(false);
  });
});

describe('confirmation safety helpers', () => {
  it('never dumps arbitrary subject properties through public projection', () => {
    const subject = parseStoredBookingSubject({
      name: 'Maya',
      date_of_birth: '2019-05-10',
      registration_number: 'AB12 CDE',
    });
    expect(projectPublicBookedFor(subject)).toEqual({ name: 'Maya' });
    const recipient = resolveServiceRecipient({
      bookingType: 'service',
      bookedFor: subject,
      contactName: 'Parent',
    });
    expect(recipient.name).toBe('Maya');
    expect(Object.keys(projectPublicBookedFor(subject) ?? {})).toEqual(['name']);
  });

  it('buildBookedForFromRecipientName returns flat name-only', () => {
    expect(buildBookedForFromRecipientName('maya', 'Parent')).toEqual({ name: 'Maya' });
  });
});
