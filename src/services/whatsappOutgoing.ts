// The last check on text before it is stored for delivery (proposal §3.4). Pure: no database, no log.
import { z } from 'zod';

/** Sent instead of a reply Core withholds, or one whose `withhold` is absent or unreadable. */
export const WITHHELD_REPLY = 'I can\'t send those details here. If you\'ve already asked to book, pay for, change or cancel a booking, please check its status directly with the business before trying again. Send "new chat" to start over.';
/** Only typed messages are handled. Ingress also files over-long and unstorable text as unsupported. */
export const UNSUPPORTED_REPLY = 'I can only read typed messages here. Please send a short typed message.';
export const VOICE_UNAVAILABLE_REPLY = 'I can\'t process voice messages here right now. Please type your message.';
export const VOICE_TOO_LONG_REPLY = 'That voice message is too long. Please send one under a minute, or type your message.';
export const VOICE_UNCLEAR_REPLY = 'I couldn\'t make out that voice message. Please record it again in English, or type your message.';
export const VOICE_UNOPENED_REPLY = 'I couldn\'t open that voice message. Please send it again or type your message.';
export const VOICE_SPENT_REPLY = 'I couldn\'t finish processing that voice message. Please type your message instead.';
// ADR-012 6F-2, sent only for files or while WHATSAPP_DOCUMENTS is on.
export const UNSUPPORTED_WITH_FILES_REPLY = 'I can\'t read that kind of message. Please type it, or send a PDF, PNG or JPEG file.';
export const FILE_UNSUPPORTED_REPLY = 'I can only accept PDF, PNG or JPEG files here. Please send one of those, or type your message.';
export const FILE_TOO_LARGE_REPLY = 'That file is too large for me to read. Please send a smaller file, under 5 MB and 10 pages.';
export const FILE_UNREADABLE_REPLY = 'I couldn\'t open that file. Please send an unprotected PDF, PNG or JPEG, or type the details.';
export const FILE_EXPIRED_REPLY = 'That file is no longer available. Please send it again.';
export const FILE_QUOTA_REPLY = 'I can\'t accept any more files in this chat. Please type the details instead.';
export const FILE_OFF_REPLY = 'I can\'t accept files in this chat. Please type your message.';
export const FILE_BUSY_REPLY = 'I couldn\'t receive that file just now. Please send it again shortly, or type your message.';
export const UNREADABLE_REPLY = 'I could not read that message. Please send a shorter typed message.';
export const ABANDONED_REPLY = 'An earlier message may not have finished. A booking may already have been made, changed or cancelled. Please check with the business before trying again, then send a new message.';
/** For `new chat` when no dispatch is unresolved. */
export const NEW_CHAT_REPLY = 'Started a new chat. If you were booking, changing or cancelling, check with the business before trying again.';
export const NEW_CHAT_FILE_REPLY = `${NEW_CHAT_REPLY} Please send your file again.`;
/** The conversation is closed to this thread's grant and nothing dispatched is unresolved. */
export const BOUND_REPLY = 'This chat can\'t continue here. Send "new chat" to start again.';
/** The same refusal while a dispatch is unresolved. */
export const BOUND_DISPATCHED_REPLY = 'I can\'t show the result of an earlier request here. It may already have gone through, so please check with the business before trying again.';
export const UNPROCESSED_REPLY = 'That message could not be processed. Please send it again.';
export const STALE_TAP_REPLY = 'Please use our latest message, or type your choice.';

// ---- Channel links (6E-b). Those that carry a URL are stored as written, without masking. ----

/** A bound chat whose sign-in no longer stands. Without a link only "new chat" is left. */
export const verificationChoices = (url: string | null) => url
  ? `Please verify it's you to continue this chat: ${url}\n\nOr send "new chat" to start again.`
  : BOUND_REPLY;
export const PART_NOT_SENT_REPLY = 'Part of a reply wasn\'t sent because this chat needs you to verify.';
export const JOIN_OFFER_REPLY = (business: string) =>
  `This links to an existing web chat with ${business}. If you join, messages and files you send here will be visible in that web chat. Join only if you started this yourself: tap Join, or reply "join". Any other message keeps your current chat.`;
export const JOIN_VERIFY_REPLY = (url: string) => `To continue your web chat here, please verify it's you: ${url}`;
export const LINKED_REPLY = 'You\'re verified. You can carry on here.';
export const JOINED_REPLY = 'You\'re now continuing your web chat here.';
export const UNCHECKED_REPLY = 'I can\'t continue that web chat here. Send "new chat" to start a new one.';
export const CONTINUE_WEB_REPLY = (url: string) => `Continue on the web to finish: ${url}`;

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

// ---- Native controls (6D-1) ----

export type Controls = { form: 'buttons' | 'list'; labels: string[] };

const optionsPresentation = z.object({ kind: z.literal('options'), options: z.array(z.string()).min(1).max(8) });
// Core sends this only with a complete recap.
const confirmPresentation = z.union([
  z.object({ kind: z.literal('confirm_create'), labels: z.tuple([z.string()]) }),
  // A webchat visitor's create recap. Cancel, move and payment confirmations stay typed.
  z.object({ kind: z.literal('confirm'), operation: z.literal('create'), recap: z.literal(true), labels: z.tuple([z.string()]) }),
]);

/**
 * The controls a published reply may carry, or null for plain text. Lengths are code units, so an
 * error falls toward text. A label is never cut: one that does not fit changes the form.
 */
export function nativeControls(body: string, presentation: unknown): Controls | null {
  const options = optionsPresentation.safeParse(presentation);
  const confirm = confirmPresentation.safeParse(presentation);
  const labels = options.success ? options.data.options : confirm.success ? confirm.data.labels : null;
  if (!labels) {
    return null;
  }
  if (new Set(labels).size !== labels.length
    || !labels.every(label => label.trim() && !label.includes('\0') && outgoing(label).unaltered)) {
    return null;
  }
  const fits = (length: number, bodyLength: number) => body.length <= bodyLength && labels.every(label => label.length <= length);
  if (labels.length <= 3 && fits(20, 1024)) {
    return { form: 'buttons', labels };
  }
  return fits(24, 4096) ? { form: 'list', labels } : null;
}
