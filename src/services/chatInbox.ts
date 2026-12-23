import { createHash } from 'node:crypto';

import type { PoolClient } from 'pg';
import { z } from 'zod';

import { INTERNAL_SERVICE_KEY_HEADER } from '@/libs/internalAuth';

import { assistanceState } from './chatAssistance';
import { boundedText } from './chatEmbed';
import { linkedAnswer, question } from './chatReply';
import { staffTranscript, voiceStatus } from './chatVoice';

const uuid = z.string().uuid();
const positive = z.number().int().positive().safe();
const owner = z.enum(['ai', 'human']);
const kind = z.enum(['visitor', 'customer', 'staff', 'system', 'ai']);
const version = z.number().int().nonnegative().safe();
const archive = z.object({ closed: z.boolean(), version }).strict();
const status = z.enum(['ai', 'waiting', 'joined', 'mine']).optional();
const alerts = z.object({ unknown: z.boolean(), pending: z.boolean(), failed: z.boolean(), skipped: z.boolean() }).strict();
// ADR-012 D03: 'human' is retired (never emitted by Core); still parsed for mixed-version tolerance.
const attention = z.object({ review: z.enum(['human', 'action', 'unknown']).optional(), alerts, open: version, unassigned: version }).strict().refine(v => v.unassigned <= v.open);
const row = z.object({ attention: attention.optional(), control: status, archive: archive.optional(), conversation: uuid, owner, revision: positive, stamp: positive, preview: z.string().max(240), unread: z.boolean(), kind, since: positive.optional() }).strict().refine(v => v.since === undefined || v.control === 'waiting');
// ADR-012 5C.1: a customer message of files alone has no words; staff see no files.
const message = z.object({ question: question.optional(), voice: voiceStatus.optional(), ordinal: positive, kind, body: z.string().max(65536), stamp: positive }).strict().refine(staffTranscript).refine(linkedAnswer)
  .refine(v => !!v.body || v.kind === 'visitor' || v.kind === 'customer');
const summaries = z.object({ rows: z.array(row).max(20), more: z.boolean() }).strict();
const thread = z.object({ control: status, exclude: z.string().regex(/^[a-f0-9]{64}$/).optional(), archive: archive.optional(), owner, revision: positive, messages: z.array(message).min(1).max(20), more: z.boolean() }).strict();
const ack = z.object({ read: positive }).strict();
const open = z.object({ user: z.string().min(1).max(255), org: z.string().min(1).max(255), grant: uuid });
const listing = z.enum(['open', 'closed']).optional();
const detail = open.extend({ conversation: uuid, revision: positive });
const control = detail.extend({ seen: positive, retry: uuid });
const staffControl = z.discriminatedUnion('action', [
  control.extend({ action: z.literal('transfer'), recipient: uuid }).strict(),
  control.extend({ action: z.literal('claim') }).strict(),
  control.extend({ action: z.literal('takeover') }).strict(),
  control.extend({ action: z.literal('return') }).strict(),
  control.extend({ action: z.literal('reply'), text: z.string().min(1).max(4096).refine(v => !!v.trim() && !v.includes('\0') && new TextEncoder().encode(v).length <= 4096) }).strict(),
]);
export type StaffControl = z.infer<typeof staffControl>;
export const inboxInput = z.discriminatedUnion('action', [
  ...staffControl.options,
  open.omit({ grant: true }).extend({ action: z.literal('open'), listing }).strict(),
  open.extend({ action: z.literal('next'), before: positive, cursor: uuid, listing }).strict(),
  detail.extend({ action: z.literal('detail'), after: z.number().int().nonnegative().safe() }).strict(),
  detail.extend({ action: z.literal('archive'), version, closed: z.boolean(), ordinal: positive, retry: uuid }).strict(),
  detail.extend({ action: z.literal('read'), read: positive }).strict(),
]);
export type InboxInput = z.infer<typeof inboxInput>;
export type Summary = z.infer<typeof row>;
export type Entry = z.infer<typeof message>;

export function staffActor(org: string, user: string, membership: string) {
  const bytes = createHash('sha256').update(JSON.stringify(['chat-staff-v1', org, user, membership])).digest('hex');
  return [bytes.slice(0, 8), bytes.slice(8, 12), `8${bytes.slice(13, 16)}`, `a${bytes.slice(17, 20)}`, bytes.slice(20, 32)].join('-');
}

export function localInbox(organization: number) {
  return process.env.DIALOGCART_LOCAL_DEVELOPMENT === '1' && process.env.NODE_ENV !== 'production'
    && process.env.DIALOGCART_LOCAL_CHAT_ORG === String(organization);
}

export async function dispatchInbox<T>(client: PoolClient, organization: number, actor: string, query: object, writing: boolean, parse: (data: unknown) => T) {
  const key = process.env.COMMERCE_TO_CORE_CHAT_KEY;
  const base = process.env.CORE_BASE_URL;
  if (!key || !/^[a-f0-9]{64}$/.test(key) || key === process.env.INTERNAL_API_SECRET
    || (base !== 'https://core:8000' && !(process.env.DIALOGCART_LOCAL_DEVELOPMENT === '1' && process.env.NODE_ENV !== 'production' && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(base ?? '')))) {
    throw new Error('Inbox unavailable');
  }
  const issued = Date.now();
  const deadline = issued + 2000;
  try {
    const response = await fetch(`${base}/api/conversations/inbox`, { method: 'POST', headers: { 'Content-Type': 'application/json', [INTERNAL_SERVICE_KEY_HEADER]: key }, body: JSON.stringify({ organization, actor, issued, deadline, ...query }), redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(2500) });
    if (!response.ok) {
      throw new Error('Inbox unavailable');
    }
    const data = JSON.parse(await boundedText(response, 8 * 1024 * 1024));
    return { result: parse(data), deadline };
  } catch {
    if (writing) {
      await client.query('SELECT pg_sleep(greatest(0,$1::double precision/1000-extract(epoch FROM clock_timestamp())))', [deadline]);
    }
    throw new Error('Inbox unavailable');
  }
}

export async function fetchInbox(client: PoolClient, organization: number, membership: string, input: InboxInput, rights: { revision: string;reply: boolean;triage: boolean;reassign: boolean }, recipient?: string) {
  const actor = staffActor(input.org, input.user, membership);
  const state = assistanceState(organization);
  const open = state !== 'off';
  // ADR-012 D08: an off tenant has no staff reads or operations.
  if (!open) {
    throw new Error('Inbox unavailable');
  }
  if (input.action === 'transfer' || input.action === 'takeover' || input.action === 'return' || input.action === 'claim' || input.action === 'reply') {
    if (!open || (state === 'drain' && (input.action === 'takeover' || input.action === 'return')) || (input.action === 'transfer' ? !(rights.triage && rights.reassign && recipient) : !(input.action === 'reply' ? rights.reply : rights.triage && (input.action === 'return' || rights.reply)))) {
      throw new Error('Control unavailable');
    }
    const query = { conversation: input.conversation, revision: input.revision, control: { action: input.action, grant: input.grant, ...(input.action === 'transfer' ? { recipient, recipient_grant: input.recipient, reassign: rights.reassign } : {}), reply: rights.reply, triage: rights.triage, seen: input.seen, retry: input.retry, ...(input.action === 'reply' ? { text: input.text } : {}) } };
    return dispatchInbox(client, organization, actor, query, true, (data) => {
      const result = z.union([z.object({ blocked: z.literal(true) }).strict(), z.object({ revision: positive, ordinal: positive }).strict()]).parse(data);
      if ('blocked' in result ? input.action !== 'return' : result.ordinal !== input.seen + 1 || result.revision !== input.revision + (input.action === 'reply' ? 0 : 1)) {
        throw new Error('Invalid control result');
      }
      return result;
    });
  }
  const listed = (input.action === 'open' || input.action === 'next') && input.listing;
  if ((input.action === 'archive' || listed) && !open) {
    throw new Error('Archive unavailable');
  }
  const counts = open && rights.triage && (input.action === 'open' || input.action === 'next');
  const query = input.action === 'archive'
    ? { conversation: input.conversation, revision: input.revision, retry: input.retry, closed: input.closed, version: input.version, ordinal: input.ordinal }
    : input.action === 'open'
      ? { before: Number.MAX_SAFE_INTEGER, cursor: 'ffffffff-ffff-ffff-ffff-ffffffffffff', ...(listed ? { listing: listed } : {}) }
      : input.action === 'next'
        ? { before: input.before, cursor: input.cursor, ...(listed ? { listing: listed } : {}) }
        : { conversation: input.conversation, revision: input.revision, read: input.action === 'read' ? input.read : null, after: input.action === 'detail' ? input.after : 0 };
  return dispatchInbox(client, organization, actor, { ...(counts ? { attention: true } : {}), ...(open && input.action === 'detail' && rights.triage && rights.reassign ? { routing: true } : {}), ...(open && input.action !== 'read' ? { archive: true, trial_grant: rights.revision } : {}), ...query }, input.action === 'read' || input.action === 'archive', (data) => {
    if (input.action === 'archive') {
      const result = archive.parse(data);
      if (result.closed !== input.closed || result.version !== input.version + 1) {
        throw new Error('Invalid transition');
      }
      return result;
    }
    if (input.action === 'read') {
      const result = ack.parse(data);
      if (result.read < input.read) {
        throw new Error('Invalid progress');
      }
      return result;
    }
    if (input.action === 'detail') {
      const result = thread.parse(data);
      if (!!result.archive !== open || result.revision !== input.revision || result.messages.some((m, i, items) => m.ordinal <= (items[i - 1]?.ordinal ?? input.after))) {
        throw new Error('Invalid page');
      }
      return result;
    }
    const result = summaries.parse(data);
    if (result.rows.some(item => !!item.archive !== open || !!item.attention !== counts || (listed && item.archive?.closed !== (listed === 'closed'))) || (result.more && result.rows.length !== 20)) {
      throw new Error('Invalid page');
    }
    return result;
  });
}
