import { describe, expect, it } from 'vitest';

import {
  buildBookedForFromRecipientName,
  parseBookedFor,
  resolveServiceRecipient,
  toPublicBookedFor,
} from '@/services/serviceRecipient';

describe('parseBookedFor dual-shape reads', () => {
  it('parses flat name-only', () => {
    expect(parseBookedFor({ name: 'Maya Mbaocha' })).toEqual({ name: 'Maya Mbaocha' });
  });

  it('normalizes legacy nested fields to flat', () => {
    expect(
      parseBookedFor({
        name: 'Maya Mbaocha',
        fields: { date_of_birth: '2019-05-10' },
      }),
    ).toEqual({
      name: 'Maya Mbaocha',
      date_of_birth: '2019-05-10',
    });
  });

  it('public projection strips non-name properties', () => {
    expect(
      toPublicBookedFor({
        name: 'Maya Mbaocha',
        date_of_birth: '2019-05-10',
      }),
    ).toEqual({ name: 'Maya Mbaocha' });
  });
});

describe('resolveServiceRecipient', () => {
  it('uses subject.name for display', () => {
    expect(
      resolveServiceRecipient({
        bookingType: 'service',
        bookedFor: { name: 'Maya Mbaocha', note: 'x' },
        contactName: 'Jane Parent',
      }).name,
    ).toBe('Maya Mbaocha');
  });

  it('falls back to legacy then contact', () => {
    expect(
      resolveServiceRecipient({
        bookingType: 'service',
        bookedFor: null,
        meta: { customerName: 'Child' },
        contactName: 'Parent',
      }).source,
    ).toBe('legacy_meta');
  });

  it('does not treat registration_number as recipient name', () => {
    const resolved = resolveServiceRecipient({
      bookingType: 'service',
      bookedFor: { registration_number: 'AB12 CDE' },
      contactName: 'Parent',
    });

    expect(resolved.name).toBe('Parent');
    expect(resolved.source).toBe('contact');
  });
});

describe('buildBookedForFromRecipientName', () => {
  it('builds name-only flat snapshots for the dashboard helper', () => {
    expect(buildBookedForFromRecipientName('maya', 'Parent')).toEqual({ name: 'Maya' });
  });
});
