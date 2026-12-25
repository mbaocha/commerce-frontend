import { describe, expect, it } from 'vitest';

import { maskAccountNumbers, outgoing, WITHHELD_REPLY } from './whatsappOutgoing';

describe('whatsApp outgoing check', () => {
  it('passes text through only when Core says exactly withhold false', () => {
    expect(outgoing('hello', { withhold: false })).toEqual({ text: 'hello', unaltered: true });

    for (const withhold of [true, undefined, null, 0, 'false', {}]) {
      expect(outgoing('private', { withhold })).toEqual({ text: WITHHELD_REPLY, unaltered: false });
    }
  });

  it('masks card numbers and IBANs, including grouped ones, and reports the alteration', () => {
    for (const [value, last] of [['4111111111111111', '11'], ['4111 1111 1111 1111', '11'], ['4111-1111-1111-1111', '11'], ['GB82 WEST 1234 5698 7654 32', '32'], ['GB82WEST12345698765432', '32']] as const) {
      const masked = maskAccountNumbers(`pay ${value} now`);

      expect(masked).toBe(`pay **** ${last} now`);
      expect(outgoing(`pay ${value} now`, { withhold: false })).toEqual({ text: masked, unaltered: false });
    }
  });

  it('masks Commerce fixed text as well, and leaves ordinary numbers alone', () => {
    expect(outgoing('card 4111111111111111').text).toBe('card **** 11');

    for (const value of ['order 12345', 'call +44 7700 900123', 'on 2026-12-25 at 10:00', 'ref 4111111111111112']) {
      expect(outgoing(value, { withhold: false })).toEqual({ text: value, unaltered: true });
    }
  });
});
