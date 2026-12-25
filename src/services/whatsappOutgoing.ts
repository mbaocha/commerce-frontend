// The last check on text before it is stored for delivery (proposal §3.4). Pure: no database, no log.

/** Sent instead of a reply Core withholds, or one whose `withhold` is absent or unreadable. */
export const WITHHELD_REPLY = 'I can\'t send those details here. A booking may already be in progress, so please check its status with the business, by contacting them directly, before trying again. Send "new chat" to start over.';
/** Only typed messages are handled. Ingress also files over-long and unstorable text as unsupported. */
export const UNSUPPORTED_REPLY = 'I can only read typed messages here. Please send a short typed message.';
export const UNREADABLE_REPLY = 'I could not read that message. Please send a shorter typed message.';
export const ABANDONED_REPLY = 'An earlier message may not have finished, and a booking may already exist. Check with the business before booking again, then send a new message.';
export const UNPROCESSED_REPLY = 'That message could not be processed. Please send it again.';

// Digits or letters separated by the spaces and dashes people type between groups.
const separator = '[ \\-\\u00A0\\u2010-\\u2015\\u202F]';
const digitRun = new RegExp(`\\d+(?:${separator}\\d+)*`, 'g');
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

// The longest IBAN starting at `from`, written together or in space-separated groups.
function ibanAt(text: string, from: number) {
  let value = '';
  let found: { value: string; end: number } | undefined;
  for (let i = from; i < text.length && value.length < 34; i++) {
    const character = text[i]!;
    if (/[A-Z0-9]/i.test(character)) {
      value += character.toUpperCase();
      if (value.length >= 15 && !/[A-Z0-9]/i.test(text[i + 1] ?? '') && mod97(value)) {
        found = { value, end: i + 1 };
      }
    } else if (!ibanSpace.test(character) || !/[A-Z0-9]/i.test(text[i + 1] ?? '')) {
      break;
    }
  }
  return found;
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
