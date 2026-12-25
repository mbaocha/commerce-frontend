// The last check on text before it is stored for delivery (proposal §3.4). Pure: no database, no log.

/** Sent instead of a reply Core withholds, or one whose `withhold` is absent or unreadable. */
export const WITHHELD_REPLY = 'I can\'t send those details here. A booking may already be in progress, so please check its status with the business, by contacting them directly, before trying again. Send "new chat" to start over.';
/** Only typed messages are handled. Ingress also files over-long and unstorable text as unsupported. */
export const UNSUPPORTED_REPLY = 'I can only read typed messages here. Please send a short typed message.';
export const UNREADABLE_REPLY = 'I could not read that message. Please send a shorter typed message.';
export const ABANDONED_REPLY = 'An earlier message may not have finished, and a booking may already exist. Check with the business before booking again, then send a new message.';
/** For `new chat` when no dispatch is unresolved. */
export const NEW_CHAT_REPLY = 'Started a new chat. If you were in the middle of booking, check with the business before booking again.';
export const UNPROCESSED_REPLY = 'That message could not be processed. Please send it again.';

// Digits or letters separated by the spaces and dashes people type between groups.
const separator = '[ \\-\\u00A0\\u2010-\\u2015\\u202F]';
const digitRun = new RegExp(`\\d+(?:${separator}\\d+)*`, 'g');
// Country code and exact length. Checksum alone also matches random link IDs.
// First the SWIFT IBAN registry, then codes in use outside it.
const ibanLengths = new Map(`
  AD24 AE23 AL28 AT20 AZ28 BA20 BE16 BG22 BH22 BI27
  BR29 BY28 CH21 CR22 CY28 CZ24 DE22 DJ27 DK18 DO28
  EE20 EG29 ES24 FI18 FK18 FO18 FR27 GB22 GE22 GI23
  GL18 GR27 GT28 HN28 HR21 HU28 IE22 IL23 IQ23 IS26
  IT27 JO30 KW30 KZ20 LB28 LC32 LI21 LT20 LU20 LV21
  LY25 MC27 MD24 ME22 MK19 MN20 MR27 MT31 MU30 NI28
  NL18 NO15 OM23 PK24 PL28 PS29 PT25 QA29 RO24 RS22
  RU33 SA24 SC31 SD18 SE24 SI19 SK24 SM27 SO23 ST25
  SV28 TL23 TN24 TR26 UA29 VA22 VG24 XK20 YE30
  AO25 BF28 BJ28 CF27 CG27 CI28 CM27 CV25 DZ26 GA27
  GQ27 GW25 IR26 KM27 MA28 MG27 ML28 MZ25 NE28 SN28
  TD27 TG28 AX18 BL27 GF27 GP27 MF27 MQ27 NC27 PF27
  PM27 RE27 TF27 WF27 YT27
`.trim().split(/\s+/).map(entry => [entry.slice(0, 2), Number(entry.slice(2))]));

const ibanStart = /(?<![A-Z0-9])[A-Z]{2}\d{2}/gi;
const ibanSpace = /[ \u00A0\u202F]/;

const masked = (value: string) => `**** ${value.slice(-2)}`;

function luhn(digits: string) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    const digit = Number(digits[digits.length - 1 - i]);
    sum += i % 2 ? (digit * 2 > 9 ? digit * 2 - 9 : digit * 2) : digit;
  }
  return sum % 10 === 0;
}

// Within one run of digit groups, every window of whole groups that could be a card number.
function maskCards(run: string) {
  const groups = [...run.matchAll(/\d+/g)].map(match => ({ digits: match[0], start: match.index, end: match.index + match[0].length }));
  let out = '';
  let copied = 0;
  for (let first = 0; first < groups.length; first++) {
    let digits = '';
    let found: { last: number; digits: string } | undefined;
    for (let last = first; last < groups.length; last++) {
      digits += groups[last]!.digits;
      if (digits.length > 19) {
        break;
      }
      if (digits.length >= 13 && luhn(digits)) {
        found = { last, digits };
      }
    }
    if (found) {
      out += run.slice(copied, groups[first]!.start) + masked(found.digits);
      copied = groups[found.last]!.end;
      first = found.last;
    }
  }
  return out + run.slice(copied);
}

function mod97(value: string) {
  let remainder = 0;
  for (const character of value.slice(4) + value.slice(0, 4)) {
    const number = Number.parseInt(character, 36);
    remainder = (number > 9 ? remainder * 100 + number : remainder * 10 + number) % 97;
  }
  return remainder === 1;
}

// The registered IBAN starting at `from`, written together or in space-separated groups.
function ibanAt(text: string, from: number) {
  const length = ibanLengths.get(text.slice(from, from + 2).toUpperCase());
  if (!length) {
    return undefined;
  }
  let value = '';
  for (let i = from; i < text.length && value.length < length; i++) {
    const character = text[i]!;
    if (/[A-Z0-9]/i.test(character)) {
      value += character.toUpperCase();
      if (value.length === length && !/[A-Z0-9]/i.test(text[i + 1] ?? '') && mod97(value)) {
        return { value, end: i + 1 };
      }
    } else if (!ibanSpace.test(character) || !/[A-Z0-9]/i.test(text[i + 1] ?? '')) {
      break;
    }
  }
  return undefined;
}

function maskIbans(text: string) {
  let out = '';
  let copied = 0;
  for (const match of text.matchAll(ibanStart)) {
    const found = match.index >= copied ? ibanAt(text, match.index) : undefined;
    if (found) {
      out += text.slice(copied, match.index) + masked(found.value);
      copied = found.end;
    }
  }
  return out + text.slice(copied);
}

/** Card numbers and IBANs keep their last two characters. */
export const maskAccountNumbers = (text: string) => maskIbans(text).replace(digitRun, maskCards);

/**
 * `withhold` is passed for Core replies only: anything but `false` replaces the whole reply.
 * `unaltered` is true only when the customer receives exactly the text given.
 */
export function outgoing(text: string, core?: { withhold: unknown }) {
  const out = maskAccountNumbers(core && core.withhold !== false ? WITHHELD_REPLY : text);
  return { text: out, unaltered: out === text };
}
