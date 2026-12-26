// ADR-012 Phase 6 (6C-1, 6C-2): a signed webhook request becomes durable rows in one transaction.
import type { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';

import type { PoolClient } from 'pg';

import { connection } from '@/libs/DB';

import { LINK_MESSAGE, linkDigest } from './chatLinks';
import { resolveWhatsappEndpoint } from './whatsappEndpoints';
import { errorCode } from './whatsappMeta';
import { applyStatus, expireThread, findDelivery } from './whatsappQueue';
import type { DataKeys, Scope } from './whatsappSecrets';
import { addressAad, contentAad, dataKeys, decrypt, digest, digests, encrypt, signal } from './whatsappSecrets';

export const LIMITS = { text: 4096, perThread: 20, perThreadMinutes: 10, endpointBacklog: 1000 };

type Message = Scope & {
  kind: 'message';
  userId: string;
  waId?: string;
  messageId: string;
  sentAt: Date;
  content: InboundContent;
};
type IdentityChange = Scope & {
  kind: 'identity_change';
  userId: string;
  newUserId: string;
  newWaId?: string;
  messageId: string;
  sentAt: Date;
};
export type Status = Scope & {
  messageId: string;
  callbackId?: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  at: Date;
  code: number | null;
};

// ADR-012 6F-2. The turn adds `reserved` (an upload was already charged) and `attachment` (the stored upload) to a file.
export type FileContent = { type: 'file'; id: string; sha256: string; mime: string; caption?: string; reserved?: true; attachment?: string };
export type InboundContent = { type: 'text'; text: string } | { type: 'audio'; id: string; sha256: string; mime: string } | FileContent | { type: 'unsupported' };

const VOICE_MIME = /^audio\/ogg; *codecs=opus$/i;
// A SHA-256 in hex or base64: which of the two Meta sends is unverified.
const VOICE_DIGEST = /^(?:[a-f0-9]{64}|[\w+/-]{43}=?)$/i;
const MEDIA_ID = /^\w{1,128}$/;
// Any well-formed type is kept, so that the turn can name what it accepts.
const FILE_MIME = /^[\w.+-]{1,80}\/[\w.+-]{1,80}$/;

const typed = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= LIMITS.text && !value.includes('\0');

// A tapped button or list row is stored as text that starts with NUL, which nobody can type.
const tapId = /^c1\.([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.\d$/u;
const tapMarker = /^\0tap:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\0([^\0]+)$/u;

export function decodeTap(stored: string) {
  const match = tapMarker.exec(stored);
  return match ? { deliveryId: match[1]!, title: match[2]! } : null;
}

// A return message is stored as its digest behind NUL, so its secret is never at rest.
const linkMarker = (digest: string) => `\0link:${digest}`;

export const decodeLink = (stored: string) => /^\0link:([0-9a-f]{64})$/u.exec(stored)?.[1] ?? null;

// The file name is never stored. A caption carrying a return message's secret is dropped and the file kept.
function fileContent(media: any): InboundContent {
  const { id, sha256, mime_type: mime, caption } = media ?? {};
  if (typeof id !== 'string' || !MEDIA_ID.test(id) || typeof sha256 !== 'string' || !VOICE_DIGEST.test(sha256)
    || typeof mime !== 'string' || !FILE_MIME.test(mime)) {
    return { type: 'unsupported' };
  }
  if (caption !== undefined && caption !== '' && (typeof caption !== 'string' || caption.includes('\0') || new TextEncoder().encode(caption).length > LIMITS.text)) {
    return { type: 'unsupported' };
  }
  const kept = typeof caption === 'string' && caption !== '' && !LINK_MESSAGE.test(caption.trim()) ? caption : undefined;
  return { type: 'file', id, sha256, mime: mime.toLowerCase(), ...(kept === undefined ? {} : { caption: kept }) };
}

// The one place that decides what is stored from a message.
export function inboundContent(
  message: any,
  native = process.env.WHATSAPP_NATIVE_INTERACTIONS === '1',
  voice = process.env.WHATSAPP_VOICE === '1',
  documents = process.env.WHATSAPP_DOCUMENTS === '1',
): InboundContent {
  if (documents && (message?.type === 'document' || message?.type === 'image')) {
    return fileContent(message[message.type]);
  }
  if (voice && message?.type === 'audio') {
    const { id, sha256, mime_type: mime } = message.audio ?? {};
    if (typeof id === 'string' && MEDIA_ID.test(id) && typeof sha256 === 'string' && VOICE_DIGEST.test(sha256)
      && typeof mime === 'string' && VOICE_MIME.test(mime)) {
      return { type: 'audio', id, sha256, mime };
    }
  }
  const body = message?.text?.body;
  if (message?.type === 'text' && typed(body)) {
    // A return message's secret is never stored: only its digest, whether or not linking is on.
    const secret = LINK_MESSAGE.exec(body.trim())?.[1];
    return { type: 'text', text: secret ? linkMarker(linkDigest(secret)) : body };
  }
  const kind = native && message?.type === 'interactive' ? message.interactive?.type : undefined;
  const reply = kind === 'button_reply' || kind === 'list_reply' ? message.interactive[kind] : undefined;
  const id = typeof reply?.id === 'string' ? tapId.exec(reply.id) : null;
  return id && typed(reply.title)
    ? { type: 'text', text: `\0tap:${id[1]}\0${reply.title}` }
    : { type: 'unsupported' };
}

const text = (value: unknown, limit = 256) => typeof value === 'string' && value.length > 0 && value.length <= limit ? value : undefined;

function time(value: unknown) {
  const date = new Date(Number(value) * 1000);
  return /^\d{1,12}$/u.test(String(value)) && !Number.isNaN(date.getTime()) ? date : undefined;
}

export type Counts = Partial<Record<'discarded' | 'invalid' | 'no_user_id' | 'duplicate' | 'unmatched' | 'window_closed' | 'rate_limited' | 'backlog' | 'system_unrecognized', number>>;

const count = (counts: Counts, name: keyof Counts) => {
  counts[name] = (counts[name] ?? 0) + 1;
};

// The identity-change shape is only partly verified against Meta (Q7).
function parseMessage(scope: Scope, message: any, contacts: any[], counts: Counts): Message | IdentityChange | null {
  const messageId = text(message?.id, 512);
  const sentAt = time(message?.timestamp);
  const waId = text(message?.from);
  const contactUser = waId ? text(contacts.find(contact => contact?.wa_id === waId)?.user_id) : undefined;
  const userId = text(message?.from_user_id) ?? contactUser;
  if (!messageId || !sentAt) {
    count(counts, 'invalid');
    return null;
  }
  const change = message.type === 'system' && ['user_changed_number', 'user_changed_user_id'].includes(message.system?.type)
    ? message.system
    : null;
  // A system message Meta sends in a shape this code does not know: counted, never answered, and it
  // opens no reply window.
  if (message.type === 'system' && !change) {
    count(counts, 'system_unrecognized');
    return null;
  }
  if (!userId) {
    count(counts, 'no_user_id');
    return null;
  }
  if (!change) {
    return { ...scope, kind: 'message', userId, waId, messageId, sentAt, content: inboundContent(message) };
  }
  const newUserId = text(change.user_id) ?? (change.type === 'user_changed_number' ? userId : undefined);
  if (!newUserId) {
    count(counts, 'invalid');
    return null;
  }
  return { ...scope, kind: 'identity_change', userId, newUserId, newWaId: text(change.wa_id) ?? text(change.new_wa_id), messageId, sentAt };
}

function parseStatus(scope: Scope, value: any, counts: Counts): Status | null {
  const messageId = text(value?.id, 512);
  const at = time(value?.timestamp);
  const status = value?.status === 'played' ? 'read' : value?.status;
  if (!messageId || !at || !['sent', 'delivered', 'read', 'failed'].includes(status)) {
    count(counts, 'invalid');
    return null;
  }
  return { ...scope, messageId, callbackId: text(value.biz_opaque_callback_data), status, at, code: errorCode(value.errors?.[0]?.code) };
}

// Resolution is by the app whose secret verified the request. Unknown numbers are discarded.
async function parse(appRef: string, payload: any, counts: Counts) {
  const items: (Message | IdentityChange)[] = [];
  const statuses: Status[] = [];
  const list = (value: unknown) => Array.isArray(value) ? value : [];
  for (const entry of list(payload.entry)) {
    for (const change of list(entry?.changes)) {
      const value = change?.value;
      const wabaId = text(entry.id);
      const phoneNumberId = text(value?.metadata?.phone_number_id);
      if (change?.field !== 'messages' || !wabaId || !phoneNumberId) {
        count(counts, 'invalid');
        continue;
      }
      const endpoint = await resolveWhatsappEndpoint({ appRef, wabaId, phoneNumberId });
      if (!endpoint) {
        count(counts, 'discarded');
        continue;
      }
      const scope = { organizationId: endpoint.organizationId, installationId: endpoint.installationId };
      for (const message of list(value.messages)) {
        const item = parseMessage(scope, message, list(value.contacts), counts);
        if (item) {
          items.push(item);
        }
      }
      for (const status of list(value.statuses)) {
        const item = parseStatus(scope, status, counts);
        if (item) {
          statuses.push(item);
        }
      }
    }
  }
  return { items, statuses };
}

type Thread = {
  id: string;
  userDigest: string;
  digestKeyId: string;
  address: Buffer;
  addressKeyId: string;
  // When the message or change that set the address was sent.
  addressSentAt: Date;
};

// --rekey takes no advisory lock, so a row can move between digests while this waits for it:
// a miss is looked up again before it is believed.
async function liveThread(client: PoolClient, scope: Scope, users: string[], lock: 'FOR KEY SHARE' | 'FOR UPDATE' | '') {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { rows: [row] } = await client.query<Thread>(`
      SELECT id, user_digest AS "userDigest", digest_key_id AS "digestKeyId", address, address_key_id AS "addressKeyId",
        COALESCE(address_sent_at, created_at) AS "addressSentAt"
      FROM whatsapp_threads
      WHERE organization_id=$1 AND installation_id=$2 AND user_digest=ANY($3) AND retired_at IS NULL
      ${lock}`, [scope.organizationId, scope.installationId, users]);
    if (row) {
      return row;
    }
  }
  return null;
}

type Address = { userId: string; waId?: string };

// The same user id on another number: a stored and an inbound number that differ, on a message sent
// after the stored one was set. An absent number is never a change.
function numberChanged(keys: DataKeys, item: Message, thread: Thread) {
  if (!item.waId || item.sentAt <= thread.addressSentAt) {
    return false;
  }
  let stored: Address;
  try {
    stored = JSON.parse(decrypt(keys.content, thread.addressKeyId, addressAad(item, thread.userDigest), thread.address));
  } catch (error) {
    // Without the stored number the change cannot be ruled out, so the request is not taken.
    signal('whatsapp_address_unreadable', {}, 'error');
    throw error;
  }
  return Boolean(stored.waId) && stored.waId !== item.waId;
}

async function insertThread(client: PoolClient, scope: Scope, keys: DataKeys, user: { digest: string; keyId: string }, address: Address, sentAt: Date) {
  const id = randomUUID();
  const { rowCount } = await client.query(`
    INSERT INTO whatsapp_threads(organization_id,installation_id,id,user_digest,digest_key_id,address,address_key_id,address_sent_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,LEAST($8::timestamptz, clock_timestamp())) ON CONFLICT DO NOTHING`, [scope.organizationId, scope.installationId, id, user.digest, user.keyId, encrypt(keys.content[0], addressAad(scope, user.digest), JSON.stringify(address)), keys.content[0].id, sentAt]);
  return rowCount ? id : null;
}

async function threadFor(client: PoolClient, scope: Scope, keys: DataKeys, address: Address, sentAt: Date) {
  const users = digests(keys, scope, 'user', address.userId);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const found = await liveThread(client, scope, users, 'FOR KEY SHARE');
    if (found) {
      return found;
    }
    const created = await insertThread(client, scope, keys, { digest: users[0]!, keyId: keys.digest[0].id }, address, sentAt);
    if (created) {
      return { id: created };
    }
  }
  throw new Error('WhatsApp thread could not be resolved');
}

// Retires a thread for a new address and gives the user a successor. Nothing unsent is carried over.
async function replaceThread(client: PoolClient, scope: Scope, keys: DataKeys, previous: Thread, user: { from: string; to: string }, address: Address, sentAt: Date) {
  await client.query(`
    UPDATE whatsapp_threads SET retired_at=clock_timestamp(), address=NULL, address_key_id=NULL
    WHERE organization_id=$1 AND installation_id=$2 AND id=$3`, [scope.organizationId, scope.installationId, previous.id]);
  let successor: string;
  if (user.to === user.from) {
    const created = await insertThread(client, scope, keys, { digest: previous.userDigest, keyId: previous.digestKeyId }, address, sentAt);
    if (!created) {
      throw new Error('WhatsApp successor thread could not be created');
    }
    successor = created;
  } else {
    successor = (await threadFor(client, scope, keys, address, sentAt)).id;
  }
  await expireThread(client, scope, previous.id);
  return successor;
}

// The thread a new message belongs on: a message from a new number starts a successor.
async function messageThread(client: PoolClient, keys: DataKeys, item: Message, change: Change) {
  const address = { userId: item.userId, waId: item.waId };
  const found = await threadFor(client, item, keys, address, item.sentAt);
  if (!('address' in found) || !numberChanged(keys, item, found)) {
    return found.id;
  }
  change.detected = true;
  const previous = await liveThread(client, item, digests(keys, item, 'user', item.userId), 'FOR UPDATE');
  return previous
    ? replaceThread(client, item, keys, previous, { from: item.userId, to: item.userId }, address, item.sentAt)
    : found.id;
}

// Whether a number change was found on a message, which the request's failure has to report.
type Change = { detected: boolean };

// Locks, in one order and ahead of every weaker lock, the threads this request will retire.
async function lockRetiring(client: PoolClient, keys: DataKeys, items: (Message | IdentityChange)[], change: Change) {
  const retiring: string[] = [];
  for (const item of items) {
    const thread = await liveThread(client, item, digests(keys, item, 'user', item.userId), '');
    if (!thread || await seen(client, item, keys, item.messageId)) {
      continue;
    }
    if (item.kind === 'message') {
      if (!numberChanged(keys, item, thread)) {
        continue;
      }
      change.detected = true;
    }
    retiring.push(thread.id);
  }
  if (retiring.length) {
    await client.query('SELECT 1 FROM whatsapp_threads WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [retiring]);
  }
}

async function seen(client: PoolClient, scope: Scope, keys: DataKeys, messageId: string) {
  const { rowCount } = await client.query(`
    SELECT 1 FROM whatsapp_events WHERE organization_id=$1 AND installation_id=$2 AND message_digest=ANY($3)`, [scope.organizationId, scope.installationId, digests(keys, scope, 'message', messageId)]);
  return Boolean(rowCount);
}

async function insertMessage(client: PoolClient, keys: DataKeys, item: Message, counts: Counts, change: Change) {
  if (await seen(client, item, keys, item.messageId)) {
    count(counts, 'duplicate');
    return;
  }
  const threadId = await messageThread(client, keys, item, change);
  const scope = [item.organizationId, item.installationId];
  // The backlog count is approximate under concurrent ingress.
  const { rows: [limits] } = await client.query(`
    SELECT LEAST($3::timestamptz, clock_timestamp()) AS "sentAt",
      $3::timestamptz <= clock_timestamp() - interval '24 hours' AS closed,
      (SELECT count(*) FROM whatsapp_events WHERE organization_id=$1 AND installation_id=$2 AND thread_id=$4
        AND kind='message' AND outcome IS DISTINCT FROM 'rate_limited'
        AND received_at > clock_timestamp() - make_interval(mins => $5))::int AS recent,
      (SELECT count(*) FROM (SELECT 1 FROM whatsapp_events WHERE organization_id=$1 AND installation_id=$2
        AND state='pending' LIMIT $6) AS waiting)::int AS backlog`, [...scope, item.sentAt, threadId, LIMITS.perThreadMinutes, LIMITS.endpointBacklog]);
  let outcome: 'window_closed' | 'rate_limited' | 'backlog' | null = null;
  if (limits.recent >= LIMITS.perThread) {
    outcome = 'rate_limited';
  } else if (limits.closed) {
    outcome = 'window_closed';
  } else if (limits.backlog >= LIMITS.endpointBacklog) {
    outcome = 'backlog';
  }
  if (outcome) {
    count(counts, outcome);
  }
  const id = randomUUID();
  let stored: string | null = null;
  if (item.content.type === 'text') {
    stored = item.content.text;
  } else if (item.content.type !== 'unsupported') {
    const { type: _, ...media } = item.content;
    stored = JSON.stringify(media);
  }
  const content = !outcome && stored !== null ? encrypt(keys.content[0], contentAad('events', item, id), stored) : null;
  await client.query(`
    INSERT INTO whatsapp_events(organization_id,installation_id,id,thread_id,message_digest,digest_key_id,
      kind,content_type,content,content_key_id,sent_at,state,outcome,settled_at)
    VALUES($1,$2,$3,$4,$5,$6,'message',$7,$8,$9,$10,$11,$12::text,CASE WHEN $12::text IS NULL THEN NULL ELSE clock_timestamp() END)`, [...scope, id, threadId, digest(keys.digest[0], item, 'message', item.messageId), keys.digest[0].id, item.content.type, content, content ? keys.content[0].id : null, limits.sentAt, outcome ? 'expired' : 'pending', outcome]);
}

// Plan 6.5.4, applied here so that no unapplied change ever exists.
async function applyIdentityChange(client: PoolClient, keys: DataKeys, item: IdentityChange, counts: Counts) {
  // Checked first: a redelivered old change never reapplies.
  if (await seen(client, item, keys, item.messageId)) {
    count(counts, 'duplicate');
    return;
  }
  const previous = await liveThread(client, item, digests(keys, item, 'user', item.userId), 'FOR UPDATE');
  if (!previous) {
    return;
  }
  const scope = [item.organizationId, item.installationId];
  await replaceThread(client, item, keys, previous, { from: item.userId, to: item.newUserId }, { userId: item.newUserId, waId: item.newWaId }, item.sentAt);
  await client.query(`
    INSERT INTO whatsapp_events(organization_id,installation_id,id,thread_id,message_digest,digest_key_id,
      kind,content_type,sent_at,state,settled_at)
    VALUES($1,$2,$3,$4,$5,$6,'identity_change','unsupported',LEAST($7::timestamptz, clock_timestamp()),'done',clock_timestamp())`, [...scope, randomUUID(), previous.id, digest(keys.digest[0], item, 'message', item.messageId), keys.digest[0].id, item.sentAt]);
}

async function write(keys: DataKeys, items: (Message | IdentityChange)[], statuses: Status[], counts: Counts, lockTimeoutMs: number, change: Change) {
  const client = await connection.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    await client.query('SELECT set_config(\'lock_timeout\', $1, true)', [`${lockTimeoutMs}ms`]);
    // Every digest of every user in the request, in one order, before any row lock.
    const users = items.flatMap(item => [item.userId, ...(item.kind === 'identity_change' ? [item.newUserId] : [])]
      .flatMap(user => digests(keys, item, 'user', user)));
    for (const user of [...new Set(users)].sort()) {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`whatsapp:${user}`]);
    }
    await lockRetiring(client, keys, items, change);
    for (const item of items) {
      if (item.kind === 'message') {
        await insertMessage(client, keys, item, counts, change);
      } else {
        await applyIdentityChange(client, keys, item, counts);
      }
    }
    const matched: { status: Status; id: string }[] = [];
    for (const status of statuses) {
      const id = await findDelivery(client, keys, status);
      if (id) {
        matched.push({ status, id });
      } else {
        count(counts, 'unmatched');
      }
    }
    const order = (item: typeof matched[number]) => `${item.status.organizationId}:${item.status.installationId}:${item.id}`;
    for (const { status, id } of matched.sort((left, right) => order(left).localeCompare(order(right)))) {
      await applyStatus(client, status, id);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {
      broken = true;
    });
    throw error;
  } finally {
    client.release(broken);
  }
}

// Returns only after commit. Any failure rolls back the whole request, and Meta redelivers it.
export async function ingest(appRef: string, payload: unknown, options: { lockTimeoutMs?: number } = {}) {
  const counts: Counts = {};
  const { items, statuses } = await parse(appRef, payload, counts);
  if (items.length || statuses.length) {
    const keys = await dataKeys();
    for (let attempt = 1; ; attempt += 1) {
      const attempted: Counts = {};
      const change: Change = { detected: false };
      try {
        await write(keys, items, statuses, attempted, options.lockTimeoutMs ?? 2000, change);
        Object.assign(counts, Object.fromEntries(Object.entries(attempted).map(([name, value]) => [name, value + (counts[name as keyof Counts] ?? 0)])));
        break;
      } catch (error) {
        const { code } = error as { code?: string };
        if (code === '40P01' && attempt < 3) {
          continue;
        }
        if ((code === '40P01' || code === '55P03') && (change.detected || items.some(item => item.kind === 'identity_change'))) {
          signal('whatsapp_identity_change_deferred');
        }
        throw error;
      }
    }
  }
  if (Object.keys(counts).length) {
    // A sender without a user id cannot be answered at all, so it alerts.
    signal('whatsapp_ingress', counts, counts.no_user_id || counts.system_unrecognized ? 'error' : 'warn');
  }
  return counts;
}
