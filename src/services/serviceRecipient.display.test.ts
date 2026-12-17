import { describe, expect, it } from 'vitest';

import { bookingSubjectDisplayFields } from './serviceRecipient';

describe('booking subject display', () => {
  it('uses stable labels and preserves false and zero without repeating the recipient name', () => {
    expect(bookingSubjectDisplayFields({
      name: 'Morgan Reed',
      requirement_appliance_brand_6f84ecab: 'Example brand',
      mileage: 0,
      accessible_entrance: false,
      whitespace: '  ',
      unsafe: { arbitrary: true },
    }).map(({ label, value }) => [label, value])).toEqual([
      ['Appliance brand', 'Example brand'],
      ['Mileage', '0'],
      ['Accessible entrance', 'No'],
    ]);
  });

  it('sanitizes legacy nested fields and ignores malformed records', () => {
    expect(bookingSubjectDisplayFields({
      name: 'Morgan Reed',
      fields: {
        engine_type: 'EV',
        booking_id: 42,
        catalog_item_id: 7,
        technician_id: 9,
        idempotency_key: 'internal',
        asset_id: 'Fixture equipment',
        nested: ['invalid'],
      },
    }).map(({ label, value }) => [label, value])).toEqual([['Engine type', 'EV'], ['Asset id', 'Fixture equipment']]);
    expect(bookingSubjectDisplayFields('invalid')).toEqual([]);
    expect(bookingSubjectDisplayFields({ name: 'Contact only' })).toEqual([]);
  });
});
