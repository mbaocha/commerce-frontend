import { Buffer } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';

import type { PoolClient } from 'pg';

import { INTERNAL_SERVICE_KEY_HEADER } from '@/libs/internalAuth';

import { dataKeys, decrypt, encrypt } from './whatsappSecrets';

// ADR-012 6E-b: single-use channel links and the Core calls their redemption needs. Callers own transactions.
type Query = Pick<PoolClient, 'query'>;

export type LinkPurpose = 'whatsapp_verify' | 'join_whatsapp' | 'join_web';

export const LINK_MINUTES = 10;
// One reply for every failed redemption, so it tells nothing about the link.
export const LINK_FAILED = 'That link can\'t be used. Please start again.';
export const LINK_MESSAGE = /^DCLINK1 ([\w-]{43})$/u;

export const linkingEnabled = () => process.env.CHAT_CHANNEL_LINKING === '1';
export const linkSecret = () => randomBytes(32).toString('base64url');
export const linkDigest = (secret: string) => createHash('sha256').update(secret).digest('hex');

export type NewLink = {
  organizationId: number;
  purpose: LinkPurpose;
  conversationId: string;
  actorId: string;
  bindingId: string | null;
  endpoint?: { id: string; revision: string };
  web?: { installationId: string; revision: string };
};

export type Link = {
  id: string;
  organizationId: number;
  purpose: LinkPurpose;
  conversationId: string;
  actorId: string;
  bindingId: string | null;
  endpointId: string | null;
  endpointRevision: string | null;
  webInstallationId: string | null;
  webRevision: string | null;
  sessionDigest: string | null;
  sessionCiphertext: string | null;
  issuedAt: Date;
};

const columns = `id, organization_id AS "organizationId", purpose, conversation_id AS "conversationId", actor_id AS "actorId",
  binding_id AS "bindingId", endpoint_id AS "endpointId", endpoint_revision AS "endpointRevision",
  web_installation_id AS "webInstallationId", web_installation_revision AS "webRevision",
  session_digest AS "sessionDigest", session_ciphertext AS "sessionCiphertext", issued_at AS "issuedAt"`;

/** A new link for the same actor and purpose supersedes the earlier one. */
export async function issueLink(client: Query, link: NewLink) {
  const secret = linkSecret();
  await client.query(`UPDATE chat_channel_links SET superseded_at=clock_timestamp()
    WHERE organization_id=$1 AND actor_id=$2 AND purpose=$3 AND used_at IS NULL AND superseded_at IS NULL`, [link.organizationId, link.actorId, link.purpose]);
  const { rows: [row] } = await client.query<{ id: string }>(`INSERT INTO chat_channel_links
      (organization_id, purpose, secret_digest, issued_at, expires_at, endpoint_id, endpoint_revision,
       web_installation_id, web_installation_revision, conversation_id, actor_id, binding_id)
    VALUES ($1,$2,$3,clock_timestamp(),clock_timestamp() + make_interval(mins => $4::int),$5,$6,$7,$8,$9,$10,$11) RETURNING id`, [link.organizationId, link.purpose, linkDigest(secret), LINK_MINUTES, link.endpoint?.id ?? null, link.endpoint?.revision ?? null, link.web?.installationId ?? null, link.web?.revision ?? null, link.conversationId, link.actorId, link.bindingId]);
  return { id: row!.id, secret };
}

/** Only an unused, unsuperseded, unexpired link. `lock` holds it to commit. */
export async function findLink(client: Query, digest: string, lock = false): Promise<Link | null> {
  const { rows: [row] } = await client.query<Link>(`SELECT ${columns} FROM chat_channel_links
    WHERE secret_digest=$1 AND used_at IS NULL AND superseded_at IS NULL AND expires_at > clock_timestamp()
    ${lock ? 'FOR UPDATE' : ''}`, [digest]);
  return row ?? null;
}

/**
 * Web confirmation of flow 1: the web secret is spent and replaced by the return secret, and the proven
 * session is kept for the return message. Null when the link stopped being usable.
 */
export async function confirmLink(client: Query, digest: string, proof: { bindingId: string; sessionDigest: string; sessionCiphertext: string }) {
  const secret = linkSecret();
  const { rowCount } = await client.query(`UPDATE chat_channel_links
    SET secret_digest=$2, binding_id=$3, session_digest=$4, session_ciphertext=$5
    WHERE secret_digest=$1 AND used_at IS NULL AND superseded_at IS NULL AND expires_at > clock_timestamp()
      AND (binding_id IS NULL OR binding_id=$3) AND session_digest IS NULL`, [digest, linkDigest(secret), proof.bindingId, proof.sessionDigest, proof.sessionCiphertext]);
  return rowCount === 1 ? secret : null;
}

/** Marks the link spent by the grant it produced. False when another redemption won. */
export async function useLink(client: Query, id: string, grant: { conversationId: string; actorId: string; expiresAt: Date }) {
  const { rowCount } = await client.query(`UPDATE chat_channel_links
    SET used_at=clock_timestamp(), grant_conversation_id=$2, grant_actor_id=$3, actor_expires_at=$4
    WHERE id=$1 AND used_at IS NULL AND superseded_at IS NULL`, [id, grant.conversationId, grant.actorId, grant.expiresAt]);
  return rowCount === 1;
}

// The provider session id is stored encrypted, bound to its business and link.
const sessionAad = (organizationId: number, linkId: string) => ['chat-link-session', organizationId, linkId.toLowerCase()];

export async function sealSession(organizationId: number, linkId: string, sessionId: string) {
  const [key] = (await dataKeys()).content;
  return `${key.id}:${encrypt(key, sessionAad(organizationId, linkId), sessionId).toString('base64')}`;
}

export async function openSession(organizationId: number, linkId: string, sealed: string) {
  const at = sealed.indexOf(':');
  return decrypt((await dataKeys()).content, sealed.slice(0, at), sessionAad(organizationId, linkId), Buffer.from(sealed.slice(at + 1), 'base64'));
}

export function coreConfig() {
  const secret = process.env.COMMERCE_TO_CORE_CHAT_KEY;
  const base = process.env.CORE_BASE_URL;
  if (!secret || !/^[a-f0-9]{64}$/.test(secret) || secret === process.env.INTERNAL_API_SECRET
    || (base !== 'https://core:8000' && !(process.env.DIALOGCART_LOCAL_DEVELOPMENT === '1'
      && process.env.NODE_ENV !== 'production' && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(base ?? '')))) {
    return null;
  }
  return { base: base!, secret };
}

type Core = { base: string; secret: string };
export type AuthorizeResult =
  | { ok: true; revision: number | null }
  // 'refused' is Core's own refusal; 'unavailable' is no usable answer, so the same request may be tried again.
  // 'empty' is Commerce's: the caller needs a conversation Core holds, and Core holds none yet.
  | { ok: false; reason: 'boundary' | 'stale' | 'unchecked' | 'refused' | 'unavailable' | 'empty' };

async function post(core: Core, path: 'history' | 'authorize', body: object) {
  try {
    const response = await fetch(`${core.base}/api/conversations/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [INTERNAL_SERVICE_KEY_HEADER]: core.secret },
      body: JSON.stringify(body),
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
    });
    return { status: response.status, json: response.ok ? await response.json() as { revision?: unknown } : undefined };
  } catch {
    return { status: 0, json: undefined };
  }
}

const refusal = (status: number): AuthorizeResult => ({
  ok: false,
  reason: status === 423 ? 'boundary' : status === 409 ? 'stale' : status === 422 ? 'unchecked' : status === 403 ? 'refused' : 'unavailable',
});

/**
 * Whether Core holds this conversation, asked as its web visitor before another channel is offered into
 * it. The read may record the visitor's binding. Only a numbered revision says yes: an empty
 * conversation, a refusal and an outage all say no.
 */
export async function conversationHeld(core: Core, request: {
  organizationId: number;
  conversationId: string;
  actorId: string;
  binding: string | null;
}) {
  const issued = Date.now();
  const read = await post(core, 'history', { organization: request.organizationId, conversation: request.conversationId, issued, deadline: issued + 2000, actor: request.actorId, revision: null, after: 0, read: null, channel: 'web', ...request.binding ? { binding: request.binding } : {} });
  return read.status === 200 && typeof read.json?.revision === 'number';
}

/**
 * Adds one actor to a conversation, with no Commerce lock held. `member` is an actor already in it,
 * used to read the current ownership revision. A conversation Core has never seen needs no authorization
 * when the added actor is the member itself: its first send creates it with the reference. A different
 * actor's first send would leave the member unauthorized in it, and Core then refuses both; a caller
 * adding one sets `requireHistory` and is answered 'empty'. A member whose own access has lapsed cannot read, so a
 * bound actor is then asked for once with no revision: Core admits only a reference it already holds.
 * A `returning` customer is asked for the same way even when the read succeeds: only that retires an
 * approval left pending from before their access lapsed, so what they approved must be shown again.
 */
export async function authorizeLinkedActor(core: Core, request: {
  organizationId: number;
  conversationId: string;
  actorId: string;
  member: { actorId: string; channel: 'web' | 'whatsapp'; binding: string | null };
  channel: 'web' | 'whatsapp';
  binding: string | null;
  expires: number;
  returning?: boolean;
  requireHistory?: boolean;
}): Promise<AuthorizeResult> {
  const issued = Date.now();
  const envelope = { organization: request.organizationId, conversation: request.conversationId, issued, deadline: Math.min(issued + 2000, request.expires) };
  const read = await post(core, 'history', { ...envelope, actor: request.member.actorId, revision: null, after: 0, read: null, channel: request.member.channel, ...request.member.binding ? { binding: request.member.binding } : {} });
  const lapsed = read.status === 403 && request.binding !== null;
  let revision: number | null = null;
  if (!lapsed) {
    if (read.status !== 200) {
      return refusal(read.status);
    }
    const current = read.json?.revision;
    if (current === null) {
      return request.requireHistory ? { ok: false, reason: 'empty' } : { ok: true, revision: null };
    }
    if (typeof current !== 'number') {
      return { ok: false, reason: 'unavailable' };
    }
    // Never the number on a return: if Core refuses the null, nothing falls back to it.
    revision = request.returning ? null : current;
  }
  const added = await post(core, 'authorize', { ...envelope, actor: request.actorId, expected_revision: revision, channel: request.channel, binding: request.binding, expires: request.expires });
  if (added.status !== 200) {
    // A Core that predates the null revision rejects it as malformed: the read's refusal stands.
    return refusal(lapsed && added.status === 400 ? read.status : added.status);
  }
  return typeof added.json?.revision === 'number' ? { ok: true, revision: added.json.revision } : { ok: false, reason: 'unavailable' };
}
