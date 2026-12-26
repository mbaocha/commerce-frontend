import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';

import type { PoolClient } from 'pg';
import { z } from 'zod';

import { connection } from '@/libs/DB';
import { attachmentObject } from '@/utils/storage';

import { finishDeletion } from './attachmentDeletion';
import { attachmentPolicy, attachmentsEnabled, attachmentUploadsOpen } from './attachmentGate';
import { deriveImage, type FileType, inspectAttachment, type Inspected, type RejectCode, renderPages } from './attachmentInspect';
import { ChatLimit, reserve, tokenDigest } from './chatAdmission';
import { conversationOpenSql } from './chatConversationBinding';

// ADR-012 5C.1/5C.2: upload, removal, and Core's manifest, bind, content and state. None of these takes the installation or
// grant lock, or references those rows: a send holds both while Core calls back.

// A web grant is held by its token; a WhatsApp grant by its thread, which has none.
export type TokenHolder = { kind: 'token'; digest: string };
export type ThreadHolder = { kind: 'thread'; threadId: string };

export type Grant<Holder = TokenHolder | ThreadHolder> = {
  organizationId: number;
  conversationId: string;
  actorId: string;
  holder: Holder;
  expires: number;
  signedIn: boolean;
};

type Site = { installation: string; origin: string };

const liveGrant = `
  FROM chat_visitor_grants g JOIN chat_installations i
    ON i.organization_id=g.organization_id AND i.id=g.installation_id AND i.revision=g.installation_revision
  WHERE i.enabled AND i.verified_at<=clock_timestamp() AND g.revoked_at IS NULL AND g.expires_at>clock_timestamp()`;

// ADR-012 6F-2: the one rule for Core's manifest, content and state. A live grant of either kind for exactly
// that organization, conversation and actor, on an open conversation. With documents off a web grant is
// read as before; a thread grant is always held to the open conversation.
const readerGrant = () => `SELECT 1 ${liveGrant} AND g.organization_id=$1 AND g.conversation_id=$2 AND g.actor_id=$3
  AND ${process.env.WHATSAPP_DOCUMENTS === '1' ? conversationOpenSql : `(g.thread_id IS NULL OR ${conversationOpenSql})`}`;

// A joined conversation shares its files (ADR-012): the uploader keeps them, and so does an actor holding a
// live grant of its own on that open conversation whose customer binding, if it names one, is still active.
// $1 organization, $2 conversation, $3 actor.
const joinedGrant = () => `SELECT 1 ${liveGrant} AND g.organization_id=$1 AND g.conversation_id=$2 AND g.actor_id=$3
  AND ${conversationOpenSql}
  AND (g.customer_binding_id IS NULL OR EXISTS (SELECT 1 FROM customer_identity_bindings c
    WHERE c.organization_id=g.organization_id AND c.id=g.customer_binding_id AND c.state='active'))`;
export const ownOrJoined = () => `(actor_id=$3 OR EXISTS (${joinedGrant()}))`;

// A thread grant may upload only while it is live, for its own conversation and actor, on an open one.
const threadUpload = `SELECT 1 ${liveGrant} AND g.organization_id=$1 AND g.conversation_id=$2 AND g.actor_id=$3
  AND g.thread_id=$4 AND ${conversationOpenSql}`;
const threadKey = (grant: Grant, holder: ThreadHolder) => [grant.organizationId, grant.conversationId, grant.actorId, holder.threadId];

// `live` is this turn's answer about the bound sign-in; only it makes a thread upload a signed-in one.
export async function threadUploadGrant(thread: { organizationId: number; installationId: string; threadId: string }, live: boolean): Promise<Grant<ThreadHolder> | null> {
  const found = await connection.query<{ conversation_id: string; actor_id: string; expires: number; bound: boolean }>(`
    SELECT g.conversation_id, g.actor_id, floor(extract(epoch FROM g.expires_at)*1000)::float8 AS expires,
      g.customer_binding_id IS NOT NULL AS bound
    ${liveGrant} AND g.organization_id=$1 AND g.installation_id=$2 AND g.thread_id=$3 AND ${conversationOpenSql}`, [thread.organizationId, thread.installationId, thread.threadId]);
  const row = found.rows[0];
  return row
    ? { organizationId: thread.organizationId, conversationId: row.conversation_id, actorId: row.actor_id, holder: { kind: 'thread', threadId: thread.threadId }, expires: row.expires, signedIn: row.bound && live }
    : null;
}

export async function visitorGrant(visitor: Site & { token: string }): Promise<Grant<TokenHolder> | null> {
  if (!/^[0-9a-f]{64}$/.test(visitor.token)) {
    return null;
  }
  const digest = tokenDigest(visitor.token);
  const found = await connection.query<{ organization_id: number; conversation_id: string; actor_id: string; expires: number }>(`
    SELECT g.organization_id, g.conversation_id, g.actor_id, floor(extract(epoch FROM g.expires_at)*1000)::float8 AS expires
    ${liveGrant} AND i.id=$1 AND i.origin=$2 AND g.token_digest=$3 AND g.customer_binding_id IS NULL AND ${conversationOpenSql}`, [visitor.installation, visitor.origin, digest]);
  const row = found.rows[0];
  return row
    ? { organizationId: row.organization_id, conversationId: row.conversation_id, actorId: row.actor_id, holder: { kind: 'token', digest }, expires: row.expires, signedIn: false }
    : null;
}

// Gate and rate debit, before any byte of the file is read.
// `charge` records the debit with whatever retries the upload, in the debit's own transaction, so that a
// retry is not charged again. The gate is asked every time.
export async function admitUpload(grant: Grant, installation: string, charge?: { done: boolean; record: (client: PoolClient) => Promise<void> }): Promise<{ status: 503 } | null> {
  if (!await attachmentUploadsOpen(connection, grant.organizationId)
    || (!grant.signedIn && !attachmentPolicy()?.anonymous.enabled)) {
    return { status: 503 };
  }
  const client = await connection.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL lock_timeout = \'1s\'');
    if (!charge?.done) {
      if (!await reserve(client, grant.organizationId, installation, 'upload')) {
        throw new ChatLimit();
      }
      await charge?.record(client);
    }
    await client.query('COMMIT');
    return null;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

const uploads = new Set<string>();

// Two uploads per process, one per installation.
export function claimUpload(installation: string) {
  if (uploads.size >= 2 || uploads.has(installation)) {
    throw new ChatLimit();
  }
  uploads.add(installation);
  return () => {
    uploads.delete(installation);
  };
}

const declared: Record<string, FileType> = { 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpeg' };
const mime: Record<FileType, string> = { pdf: 'application/pdf', png: 'image/png', jpeg: 'image/jpeg' };
const sha256 = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');

// `received` has no confirmed objects. Every later state holds the file; interpretation moves between them.
export type AttachmentState = 'received' | 'stored' | 'processing' | 'ready' | 'failed' | 'unknown';

type Row = {
  id: string;
  type: FileType;
  state: AttachmentState;
  content_revision: number;
  bytes: number;
  pages: number;
  input_sha256: string;
  object_key: string;
  text_key: string | null;
  expires: number;
  gone: boolean;
};

const columns = `id, type, state, content_revision, bytes, pages, input_sha256, object_key, text_key,
  floor(extract(epoch FROM expires_at)*1000)::float8 AS expires,
  delete_requested_at IS NOT NULL OR expires_at<=clock_timestamp() AS gone`;

type Outcome = { status: 200; body: { id: string; revision: number; type: FileType; bytes: number; pages: number; expires: number } | { rejected: RejectCode } } | { status: 403 | 409 };

const rejected = (code: RejectCode): Outcome => ({ status: 200, body: { rejected: code } });
const record = (row: Row): Outcome => ({ status: 200, body: { id: row.id, revision: row.content_revision, type: row.type, bytes: row.bytes, pages: row.pages, expires: row.expires } });

const uploadKey = (grant: Grant, upload: string) => [grant.organizationId, grant.conversationId, grant.actorId, upload];

async function findUpload(querier: Pick<typeof connection, 'query'>, grant: Grant, upload: string) {
  const found = await querier.query<Row>(`SELECT ${columns} FROM chat_attachments
    WHERE organization_id=$1 AND conversation_id=$2 AND actor_id=$3 AND upload=$4`, uploadKey(grant, upload));
  return found.rows[0];
}

// The row an upload identity has, for a caller that must know before it fetches the bytes again.
export async function lookupUpload(grant: Grant, upload: string) {
  const row = await findUpload(connection, grant, upload);
  return row ? { id: row.id, state: row.state, gone: row.gone, input: row.input_sha256 } : undefined;
}

// What an upload identity that already has a row answers; null when its objects still need to be put.
function answered(row: Row, input: string): Outcome | null {
  if (row.gone) {
    return rejected('removed');
  }
  if (row.input_sha256 !== input) {
    return { status: 409 };
  }
  return row.state !== 'received' ? record(row) : null;
}

// The row is committed before any put, so every object has one.
async function insert(grant: Grant, current: () => Promise<Grant | null>, upload: string, input: string, file: Inspected): Promise<Row | Outcome> {
  const policy = attachmentPolicy();
  const fresh = await current();
  if (!policy || !fresh || fresh.organizationId !== grant.organizationId || fresh.conversationId !== grant.conversationId || fresh.actorId !== grant.actorId) {
    return { status: 403 };
  }
  const client = await connection.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL lock_timeout = \'4s\'');
    // Serializes counting and inserting per conversation; never held over parsing or storage.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`chat-attachments:${grant.organizationId}:${grant.conversationId}`]);
    const { holder } = grant;
    const live = holder.kind === 'token'
      ? await client.query(`SELECT 1 ${liveGrant} AND g.token_digest=$1 AND ${conversationOpenSql}`, [holder.digest])
      : await client.query(threadUpload, threadKey(grant, holder));
    const existing = live.rowCount ? await findUpload(client, grant, upload) : undefined;
    let outcome: Row | Outcome;
    if (!live.rowCount) {
      outcome = { status: 403 };
    } else if (existing) {
      outcome = answered(existing, input) ?? existing;
    } else {
      const used = (await client.query<{ files: number; bytes: number }>(`SELECT count(*)::int AS files, coalesce(sum(bytes),0)::int AS bytes
        FROM chat_attachments WHERE organization_id=$1 AND conversation_id=$2`, [grant.organizationId, grant.conversationId])).rows[0]!;
      if (!grant.signedIn && (used.files >= policy.anonymous.files || used.bytes + file.data.length > policy.anonymous.bytes)) {
        outcome = rejected('quota');
      } else {
        const id = randomUUID();
        const key = () => `attachments/${grant.organizationId}/${randomUUID()}`;
        const text = file.type === 'pdf' ? key() : null;
        outcome = (await client.query<Row>(`INSERT INTO chat_attachments
          (organization_id, id, conversation_id, actor_id, upload, input_sha256, type, bytes, sha256, pages, object_key, text_key, extracted_chars, showable, channel, expires_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$16,$17,
            least(clock_timestamp()+make_interval(secs => $14::int), to_timestamp($15::float8/1000)))
          RETURNING ${columns}`, [grant.organizationId, id, grant.conversationId, grant.actorId, upload, input, file.type, file.data.length, sha256(file.data), file.pages, key(), text, file.chars, policy.unsent_seconds, grant.expires, file.showable, holder.kind === 'thread' ? 'whatsapp' : 'web'])).rows[0]!;
      }
    }
    await client.query('COMMIT');
    return outcome;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// The conversation can be closed to the uploader between the insert and a put.
async function uploadOpen(grant: Grant) {
  const { holder } = grant;
  const open = holder.kind === 'token'
    ? await connection.query(`SELECT 1 FROM chat_visitor_grants g WHERE g.token_digest=$1 AND ${conversationOpenSql}`, [holder.digest])
    : await connection.query(threadUpload, threadKey(grant, holder));
  return !!open.rowCount;
}

async function put(grant: Grant, row: Row, file: Inspected): Promise<Outcome> {
  const key = [grant.organizationId, row.id];
  if (!await uploadOpen(grant)) {
    return { status: 403 };
  }
  // Each attempt records its start first; none can start after a delete intent.
  const started = await connection.query(`UPDATE chat_attachments SET puts_started=puts_started+1, last_put_at=clock_timestamp()
    WHERE organization_id=$1 AND id=$2 AND state='received' AND delete_requested_at IS NULL AND expires_at>clock_timestamp()`, key);
  if (!started.rowCount) {
    const latest = await connection.query<Row>(`SELECT ${columns} FROM chat_attachments WHERE organization_id=$1 AND id=$2`, key);
    return answered(latest.rows[0]!, row.input_sha256) ?? rejected('removed');
  }
  await attachmentObject('put', row.object_key, file.data, [mime[file.type]]);
  if (row.text_key) {
    if (!await uploadOpen(grant)) {
      return { status: 403 };
    }
    // One string per page, in page order; an empty page is "".
    await attachmentObject('put', row.text_key, Buffer.from(JSON.stringify(file.text)), ['application/json']);
  }
  const done = await connection.query<Row>(`UPDATE chat_attachments SET puts_confirmed=puts_confirmed+1,
      state=CASE WHEN state='received' AND delete_requested_at IS NULL AND expires_at>clock_timestamp() THEN 'stored' ELSE state END,
      state_version=state_version+CASE WHEN state='received' THEN 1 ELSE 0 END, bytes=$3, sha256=$4
    WHERE organization_id=$1 AND id=$2 RETURNING ${columns}`, [...key, file.data.length, sha256(file.data)]);
  const stored = done.rows[0]!;
  if (stored.state !== 'received' && !stored.gone) {
    return record(stored);
  }
  // The intent landed while the put ran: purge what it wrote.
  await finishDeletion(grant.organizationId, row.id);
  return rejected('removed');
}

// The same upload id and bytes return the same record; a retry after a failed put puts again.
export async function storeUpload(grant: Grant, current: () => Promise<Grant | null>, upload: string, type: string, bytes: Uint8Array): Promise<Outcome> {
  const source = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const input = sha256(source);
  const existing = await findUpload(connection, grant, upload);
  const settled = existing && answered(existing, input);
  if (settled) {
    return settled;
  }
  const fileType = declared[type];
  if (!fileType) {
    return rejected('unsupported');
  }
  const file = await inspectAttachment(fileType, source);
  if ('rejected' in file) {
    return rejected(file.rejected);
  }
  try {
    const row = existing ?? await insert(grant, current, upload, input, file);
    if ('status' in row) {
      return row;
    }
    return await put(grant, row, file);
  } finally {
    if (file.data !== source) {
      file.data.fill(0);
    }
  }
}

// Commits the intent conditional on a still-valid grant, so it can stop an in-flight send. Removal is
// never gated by activation. 'retained': the file leaves the chat at once but stays with a booking.
export async function removeAttachment(grant: Grant<TokenHolder>, id: string): Promise<'removed' | 'retained' | null> {
  const changed = await connection.query<{ retained: boolean }>(`
    UPDATE chat_attachments SET delete_reason=coalesce(delete_reason,'removed'),
      delete_requested_at=coalesce(delete_requested_at,clock_timestamp()), state_version=state_version+1
    WHERE organization_id=$1 AND conversation_id=$2 AND ${ownOrJoined()} AND id=$4
      AND EXISTS (SELECT 1 ${liveGrant} AND g.token_digest=$5 AND ${conversationOpenSql})
    RETURNING hold_key IS NOT NULL OR coalesce(retain_until>clock_timestamp(),false) AS retained`, [grant.organizationId, grant.conversationId, grant.actorId, id, grant.holder.digest]);
  if (!changed.rowCount) {
    return null;
  }
  // The file is unusable now; anything unfinished is retried by reconciliation.
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    finishDeletion(grant.organizationId, id).catch(() => {}),
    new Promise((resolve) => {
      timer = setTimeout(resolve, 8000);
    }),
  ]);
  clearTimeout(timer);
  return changed.rows[0]!.retained ? 'retained' : 'removed';
}

const uuid = z.string().uuid().regex(/^[a-f0-9-]+$/);
const positive = z.number().int().positive().safe();
const scope = z.object({
  organization: positive,
  conversation: uuid,
  actor: uuid,
  attachments: z.array(uuid).min(1).max(3).refine(ids => new Set(ids).size === ids.length),
});
// `showable` is asked for, so a Core that does not know it keeps its exact row keys.
export const manifestRequest = scope.extend({ showable: z.literal(true).optional() }).strict();
export const bindRequest = scope.extend({ retry: uuid, ordinal: positive, message_expires: positive }).strict();

// All or nothing, without saying why or whether an id exists.
export async function attachmentManifest({ organization, conversation, actor, attachments, showable }: z.infer<typeof manifestRequest>) {
  if (!await attachmentsEnabled(connection, organization)) {
    return null;
  }
  const grant = await connection.query(readerGrant(), [organization, conversation, actor]);
  if (!grant.rowCount) {
    return null;
  }
  const found = await connection.query<{ id: string; revision: number; state_version: number; type: FileType; bytes: number; sha256: string; pages: number; extracted_chars: number; expires: number; used?: boolean; showable?: string | null }>(`
    SELECT id, content_revision AS revision, state_version, type, bytes, sha256, pages, extracted_chars,
      floor(extract(epoch FROM expires_at)*1000)::float8 AS expires,
      -- A booking, or a hold whose claim is durable. An unbound hold is judged only by hold itself.
      booking_id IS NOT NULL OR (hold_key IS NOT NULL AND hold_bound) AS used${showable ? ', showable' : ''}
    FROM chat_attachments WHERE organization_id=$1 AND conversation_id=$2 AND ${ownOrJoined()} AND id=ANY($4::uuid[])
      AND state<>'received' AND delete_requested_at IS NULL AND expires_at>clock_timestamp()`, [organization, conversation, actor, attachments]);
  const rows = attachments.map(id => found.rows.find(row => row.id === id)!);
  if (found.rows.length !== attachments.length || rows.reduce((sum, row) => sum + row.pages, 0) > 10
    || rows.reduce((sum, row) => sum + row.extracted_chars, 0) > 60000) {
    return null;
  }
  return rows.map(({ used, ...row }) => used ? { ...row, used: true as const } : row);
}

// Replaces the unsent expiry once a message holds the file: never past the message or the retention
// maximum, and repeatable.
export async function bindAttachments({ organization, conversation, actor, attachments, ordinal, message_expires }: z.infer<typeof bindRequest>) {
  const retention = attachmentPolicy()?.retention_seconds ?? 604800;
  const bound = await connection.query(`
    UPDATE chat_attachments SET
      expires_at=greatest(least(to_timestamp($5::float8/1000), created_at+make_interval(secs => $6::int)),
        CASE WHEN bound_ordinal IS NULL THEN '-infinity' ELSE expires_at END),
      bound_ordinal=coalesce(bound_ordinal,$7)
    WHERE organization_id=$1 AND conversation_id=$2 AND ${ownOrJoined()} AND id=ANY($4::uuid[])
      AND state<>'received' AND delete_requested_at IS NULL`, [organization, conversation, actor, attachments, message_expires, retention, ordinal]);
  return bound.rowCount === attachments.length;
}

const read = scope.omit({ attachments: true }).extend({ attachment: uuid, revision: positive });
// A photograph is one derived image; a PDF is its text, or images of the pages named. The PDF itself never leaves.
export const contentRequest = read.extend({
  representation: z.enum(['text', 'image']),
  purpose: z.enum(['send', 'continue']),
  pages: z.array(positive.max(10)).min(1).max(10).refine(found => new Set(found).size === found.length).optional(),
}).strict();
export const stateRequest = z.union([
  read.extend({ state_version: positive, retry: uuid, state: z.enum(['processing', 'ready', 'failed', 'unknown', 'stored']) }).strict(),
  read.extend({ state_version: positive, retry: uuid, discard: z.literal('sensitive') }).strict(),
]);

// A send may read again what failed; a continuation only what was never read or was read well.
const readable = { send: ['stored', 'ready', 'failed', 'unknown'], continue: ['stored', 'ready'] };

type Content = { type: FileType; sha256: string; object_key: string; text_key: string | null };

// The bytes of one representation, or null without saying why. 'unreadable': the file is there, but no image
// of it can be made. Nothing derived is stored.
export async function attachmentContent({ organization, conversation, actor, attachment, revision, representation, purpose, pages }: z.infer<typeof contentRequest>) {
  if (!await attachmentsEnabled(connection, organization)) {
    return null;
  }
  const current = async () => (await connection.query<Content>(`
    SELECT type, sha256, object_key, text_key FROM chat_attachments
    WHERE organization_id=$1 AND conversation_id=$2 AND ${ownOrJoined()} AND id=$4 AND content_revision=$5 AND state=ANY($6::text[])
      AND delete_requested_at IS NULL AND expires_at>clock_timestamp()
      AND EXISTS (${readerGrant()})`, [organization, conversation, actor, attachment, revision, readable[purpose]])).rows[0];
  const row = await current();
  const scanned = representation === 'image' && row?.type === 'pdf';
  if (!row || (representation === 'text' && !row.text_key) || scanned !== (pages !== undefined)) {
    return null;
  }
  // A file never read becomes `failed`, so no later turn renders it again unless it is sent again. One already
  // read keeps its state. A busy slot throws and changes nothing.
  const unreadable = async () => {
    if (!await current()) {
      return null;
    }
    await connection.query(`
      UPDATE chat_attachments SET state='failed', state_version=state_version+1, state_at=clock_timestamp()
      WHERE organization_id=$1 AND conversation_id=$2 AND ${ownOrJoined()} AND id=$4 AND content_revision=$5 AND state='stored'
        AND delete_requested_at IS NULL AND expires_at>clock_timestamp()`, [organization, conversation, actor, attachment, revision]);
    return 'unreadable' as const;
  };
  let data = await attachmentObject('get', representation === 'text' ? row.text_key! : row.object_key);
  let contentType = representation === 'text' ? 'application/json' : mime[row.type];
  if (representation !== 'text' && sha256(data) !== row.sha256) {
    return null;
  }
  if (scanned) {
    const images = await renderPages(data, pages!);
    if ('rejected' in images) {
      // A page the file does not have is a wrong request, not an unreadable file.
      return images.rejected === 'pages' ? null : unreadable();
    }
    data = Buffer.from(JSON.stringify(images));
    contentType = 'application/json';
  } else if (representation === 'image') {
    const copy = await deriveImage(row.type as 'png' | 'jpeg', data);
    if ('rejected' in copy) {
      return unreadable();
    }
    data = copy.data;
    contentType = mime[copy.type];
  }
  // Removed or expired while it was being read: nothing leaves.
  return await current() ? { data, contentType } : null;
}

// Compare-and-set on `state_version`, the writer of `state` for readings Core reports; `attachmentContent` also
// moves a `stored` file it cannot make readable to `failed`. The new version, or null for a
// stale, removed, expired or disallowed change. `processing` needs a live grant and attachments on, as it
// precedes a dispatch; how a reading ended is taken from the turn that started it.
export async function attachmentState(input: z.infer<typeof stateRequest>) {
  const { organization, conversation, actor, attachment, revision, state_version: version, retry } = input;
  const key = [organization, conversation, actor, attachment];
  if ('discard' in input) {
    return discardSensitive(organization, conversation, attachment);
  }
  const { state } = input;
  if (state === 'processing' && !await attachmentsEnabled(connection, organization)) {
    return null;
  }
  const live = `organization_id=$1 AND conversation_id=$2 AND ${ownOrJoined()} AND id=$4 AND content_revision=$5
    AND delete_requested_at IS NULL AND expires_at>clock_timestamp()
    AND EXISTS (${readerGrant()})`;
  const from = state === 'processing' ? 'state IN (\'stored\', \'failed\', \'unknown\')' : 'state=\'processing\' AND state_retry=$7';
  const moved = await connection.query<{ state_version: number }>(`
    UPDATE chat_attachments SET state=$6, state_version=state_version+1, state_retry=$7, state_at=clock_timestamp()
    WHERE ${live} AND state_version=$8 AND ${from} RETURNING state_version`, [...key, revision, state, retry, version]);
  if (moved.rows[0]) {
    return moved.rows[0].state_version;
  }
  // The same report again: this turn already put the file in this state.
  const repeated = await connection.query<{ state_version: number }>(`
    SELECT state_version FROM chat_attachments WHERE ${live} AND state=$6 AND state_retry=$7`, [...key, revision, state, retry]);
  return repeated.rows[0]?.state_version ?? null;
}

// Commits delete intent `sensitive` from any state: no grant, expiry, version or switch can hold it back.
// Core's deletion and the purge follow without holding up the turn that asked; reconciliation retries them.
// Scoped to the conversation, not the uploader: the turn that found it may be another participant's.
async function discardSensitive(organization: number, conversation: string, attachment: string) {
  const key = [organization, conversation, attachment];
  await connection.query(`
    UPDATE chat_attachments SET delete_reason='sensitive', delete_requested_at=clock_timestamp(), state_version=state_version+1
    WHERE organization_id=$1 AND conversation_id=$2 AND id=$3 AND delete_requested_at IS NULL`, key);
  const found = await connection.query<{ state_version: number }>(`
    SELECT state_version FROM chat_attachments
    WHERE organization_id=$1 AND conversation_id=$2 AND id=$3 AND delete_requested_at IS NOT NULL`, key);
  if (!found.rows[0]) {
    return null;
  }
  void finishDeletion(organization, attachment).catch(() => {});
  return found.rows[0].state_version;
}
