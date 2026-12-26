import { describe, expect, it } from 'vitest';

import {
  ABANDONED_REPLY,
  BOUND_DISPATCHED_REPLY,
  maskAccountNumbers,
  NEW_CHAT_FILE_REPLY,
  NEW_CHAT_REPLY,
  outgoing,
  WITHHELD_REPLY,
} from './whatsappOutgoing';

// SWIFT IBAN registry: country code and total length.
const registry = `AD24 AE23 AL28 AT20 AZ28 BA20 BE16 BG22 BH22 BI27 BR29 BY28 CH21 CR22 CY28 CZ24 DE22 DJ27 DK18 DO28 EE20
EG29 ES24 FI18 FK18 FO18 FR27 GB22 GE22 GI23 GL18 GR27 GT28 HN28 HR21 HU28 IE22 IL23 IQ23 IS26 IT27 JO30 KW30 KZ20 LB28
LC32 LI21 LT20 LU20 LV21 LY25 MC27 MD24 ME22 MK19 MN20 MR27 MT31 MU30 NI28 NL18 NO15 OM23 PK24 PL28 PS29 PT25 QA29 RO24
RS22 RU33 SA24 SC31 SD18 SE24 SI19 SK24 SM27 SO23 ST25 SV28 TL23 TN24 TR26 UA29 VA22 VG24 XK20 YE30`.split(/\s+/);

// In use outside the registry (lengths: ibantools and, for the first 22, Wikipedia's IBAN-style table), and the
// territory codes of the French and Finnish entries.
const inUse = `AO25 BF28 BJ28 CF27 CG27 CI28 CM27 CV25 DZ26 GA27 GQ27 GW25 IR26 KM27 MA28 MG27 ML28 MZ25 NE28 SN28 TD27
TG28 AX18 BL27 GF27 GP27 MF27 MQ27 NC27 PF27 PM27 RE27 TF27 WF27 YT27`.split(/\s+/);

// A checksum-valid value of the given country code and total length, with letters in its account part.
function iban(country: string, length: number) {
  const bban = 'WEST12345698765432109876543210987'.slice(0, length - 4);
  const digits = [...`${bban}${country}00`].map(c => Number.parseInt(c, 36)).join('');
  return `${country}${String(98n - BigInt(digits) % 97n).padStart(2, '0')}${bban}`;
}

const spaced = (value: string) => value.match(/.{1,4}/g)!.join(' ');

describe('whatsApp outgoing check', () => {
  // The approved wording claims neither that something is in progress nor that nothing was booked.
  it('words the withheld reply as approved', () => {
    expect(WITHHELD_REPLY).toBe('I can\'t send those details here. If you\'ve already asked to book, pay for, change or cancel a booking, please check its status directly with the business before trying again. Send "new chat" to start over.');
  });

  // ADR-012 6D-2c: these three cover an earlier change or cancellation, not only a booking.
  it('words the recovery notices as approved and sends them unaltered', () => {
    for (const [reply, approved] of [
      [ABANDONED_REPLY, 'An earlier message may not have finished. A booking may already have been made, changed or cancelled. Please check with the business before trying again, then send a new message.'],
      [NEW_CHAT_REPLY, 'Started a new chat. If you were booking, changing or cancelling, check with the business before trying again.'],
      [NEW_CHAT_FILE_REPLY, 'Started a new chat. If you were booking, changing or cancelling, check with the business before trying again. Please send your file again.'],
      [BOUND_DISPATCHED_REPLY, 'I can\'t show the result of an earlier request here. It may already have gone through, so please check with the business before trying again.'],
    ] as const) {
      expect(reply).toBe(approved);
      expect(outgoing(reply)).toEqual({ text: approved, unaltered: true });
    }
  });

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

  it.each([...registry, ...inUse])('masks an IBAN of %s, compact and spaced', (entry) => {
    const value = iban(entry.slice(0, 2), Number(entry.slice(2)));
    const masked = `pay **** ${value.slice(-2)} now`;

    expect(maskAccountNumbers(`pay ${value} now`)).toBe(masked);
    expect(maskAccountNumbers(`pay ${spaced(value)} now`)).toBe(masked);
    expect(maskAccountNumbers(`pay ${value.toLowerCase()} now`)).toBe(`pay **** ${value.slice(-2).toUpperCase()} now`);
  });

  it('leaves checksum-valid values that are not an IBAN: unknown country or wrong length', () => {
    for (const value of [iban('CG', 16), iban('ZZ', 22), iban('GB', 21), iban('GB', 23), iban('NO', 16), iban('DE', 15)]) {
      for (const written of [value, spaced(value)]) {
        expect(maskAccountNumbers(`ref ${written} end`)).toBe(`ref ${written} end`);
      }
    }
  });

  it('leaves a payment link whose token only passes the checksum', () => {
    const text = 'Pay here:\nhttps://buy.stripe.com/test_Cg36qqnraNrZ3Su8';

    expect(outgoing(text, { withhold: false })).toEqual({ text, unaltered: true });
  });

  it('masks Commerce fixed text as well, and leaves ordinary numbers alone', () => {
    expect(outgoing('card 4111111111111111').text).toBe('card **** 11');

    for (const value of ['order 12345', 'call +44 7700 900123', 'on 2026-12-25 at 10:00', 'ref 4111111111111112']) {
      expect(outgoing(value, { withhold: false })).toEqual({ text: value, unaltered: true });
    }
  });
});
