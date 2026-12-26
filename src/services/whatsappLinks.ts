import { randomUUID } from 'node:crypto';

import type { PoolClient } from 'pg';

import { connection } from '@/libs/DB';

import { commerceOrigin } from './chatEmbed';
import { authorizeLinkedActor, coreConfig, issueLink, type Link, linkingEnabled, openSession } from './chatLinks';
import { hasActiveSession, sessionLiveness } from './chatSession';
import { findBinding, sessionDigests } from './customerBinding';
import { customerModeConfigured } from './customerSession';

// The WhatsApp side of channel links: the links a chat sends out, and what a return message needs.

// Liveness is asked before any lock. An answer older than this is not acted on.
export const LIVENESS_MS = 10_000;

type Scope = { organizationId: number; installationId: string };
type Conversation = { conversationId: string; actorId: string };

const linkUrl = (secret: string) => `${commerceOrigin()}/chat/link#${secret}`;
const issuable = () => linkingEnabled() && commerceOrigin() !== null;

// A link names its endpoint by the WhatsApp installation's revision, as the web side does.
async function endpointRevision(client: PoolClient, scope: Scope) {
  const { rows: [row] } = await client.query<{ revision: string }>(
    'SELECT revision FROM chat_installations WHERE organization_id=$1 AND id=$2 AND channel=\'whatsapp\'',
    [scope.organizationId, scope.installationId],
  );
  return row?.revision;
}

/** A flow 1 link for this thread's actor, or null when none can be issued. */
export async function verificationLink(client: PoolClient, scope: Scope, grant: Conversation, bindingId: string | null) {
  const revision = issuable() ? await endpointRevision(client, scope) : undefined;
  if (!revision) {
    return null;
  }
  const { secret } = await issueLink(client, { organizationId: scope.organizationId, purpose: 'whatsapp_verify', ...grant, bindingId, endpoint: { id: scope.installationId, revision } });
  return linkUrl(secret);
}

// The endpoint's own web installation, while it is enabled.
async function webInstallationOf(client: PoolClient, scope: Scope) {
  const { rows: [web] } = await client.query<{ installationId: string; revision: string; endpointRevision: string }>(`
    SELECT i.id AS "installationId", i.revision, w.revision AS "endpointRevision"
    FROM whatsapp_endpoints e JOIN chat_installations i ON i.organization_id=e.organization_id AND i.id=e.web_installation_id
    JOIN chat_installations w ON w.organization_id=e.organization_id AND w.id=e.installation_id
    WHERE e.organization_id=$1 AND e.installation_id=$2 AND i.channel='web' AND i.enabled AND i.verified_at<=clock_timestamp()`, [scope.organizationId, scope.installationId]);
  return web;
}

/** Whether Core may ask this turn's customer to sign in: the link that lets them can be issued and used. */
export async function signInAvailable(client: PoolClient, scope: Scope) {
  return issuable() && customerModeConfigured() && Boolean(await webInstallationOf(client, scope));
}

/** A flow 3 link, only to that web installation. */
export async function webLink(client: PoolClient, scope: Scope, grant: Conversation, bindingId: string) {
  const web = issuable() ? await webInstallationOf(client, scope) : undefined;
  if (!web) {
    return null;
  }
  const { secret } = await issueLink(client, { organizationId: scope.organizationId, purpose: 'join_web', conversationId: grant.conversationId, actorId: grant.actorId, bindingId, endpoint: { id: scope.installationId, revision: web.endpointRevision }, web: { installationId: web.installationId, revision: web.revision } });
  return linkUrl(secret);
}

/** Whether a link names this endpoint as it now is. */
export async function forEndpoint(client: PoolClient, scope: Scope, link: Link) {
  return link.organizationId === scope.organizationId && link.endpointId === scope.installationId
    && link.endpointRevision === await endpointRevision(client, scope);
}

/**
 * The session a link or a bound grant proved, asked of the provider. Called with no lock held.
 * `linkId` is the link that sealed it.
 */
export async function boundLiveness(organizationId: number, linkId: string, sealed: string, bindingId: string) {
  let sessionId: string;
  try {
    sessionId = await openSession(organizationId, linkId, sealed);
  } catch {
    return 'unavailable' as const;
  }
  return sessionLiveness(sessionId, async user => await findBinding(organizationId, 'clerk', user) === bindingId);
}

/**
 * Whether a web sign-in in this conversation is proven to stand, asked with no lock held of a customer
 * verifying by `proof`, whose session digest is `verifying`. A different session alone proves nothing
 * either way (a desktop chat verified on a phone), so the provider is asked for the active ones.
 */
export async function webSignInStands(organizationId: number, conversationId: string, bindingId: string, verifying: string, proof: { linkId: string; sealed: string }) {
  const { rows } = await connection.query<{ digest: string }>(`
    SELECT provider_session_digest AS digest FROM chat_visitor_grants
    WHERE organization_id=$1 AND conversation_id=$2 AND customer_binding_id=$3 AND thread_id IS NULL
      AND revoked_at IS NULL AND provider_session_digest IS NOT NULL`, [organizationId, conversationId, bindingId]);
  const held = new Set(rows.map(row => row.digest));
  // The verifying session itself, which admission checks is live.
  if (held.has(verifying)) {
    return true;
  }
  if (!held.size) {
    return false;
  }
  let sessionId: string;
  try {
    sessionId = await openSession(organizationId, proof.linkId, proof.sealed);
  } catch {
    return false;
  }
  return hasActiveSession(sessionId, (subject, session) =>
    sessionDigests(organizationId, 'clerk', subject, session).some(digest => held.has(digest)));
}

export type Target = Conversation & {
  // Null only for a chat joining a conversation that has no customer.
  bindingId: string | null;
  // An actor already in the conversation, and how Core knows it.
  member: { actorId: string; channel: 'web' | 'whatsapp'; binding: string | null };
  // This customer is coming back to a conversation that was already theirs.
  returning?: boolean;
};

export type Admission =
  // `asked` is when the session was checked, on the performance.now() clock.
  | { ok: true; actorId: string; expires: number; revision: number | null; asked: number }
  | { ok: false; reason: 'failed' | 'unchecked' | 'retry' };

/**
 * Between the two redemption transactions, with no Commerce lock held: the proven session is checked,
 * then Core is asked to add the new actor. `expires` is the expiry of the grant written afterwards.
 */
export async function admitLinkedActor(organizationId: number, target: Target, proof: { linkId: string; sealed: string } | null, seconds: number): Promise<Admission> {
  const core = coreConfig();
  if (!core) {
    return { ok: false, reason: 'retry' };
  }
  const asked = performance.now();
  if (target.bindingId) {
    if (!proof) {
      return { ok: false, reason: 'failed' };
    }
    const live = await boundLiveness(organizationId, proof.linkId, proof.sealed, target.bindingId);
    if (live !== 'live') {
      return { ok: false, reason: live === 'lapsed' ? 'failed' : 'retry' };
    }
  }
  const actorId = randomUUID();
  const expires = Date.now() + seconds * 1000;
  const added = await authorizeLinkedActor(core, {
    organizationId,
    conversationId: target.conversationId,
    actorId,
    member: target.member,
    channel: 'whatsapp',
    binding: target.bindingId,
    expires,
    returning: target.returning,
    // Joining another actor's conversation: there has to be one.
    requireHistory: target.member.actorId !== target.actorId,
  });
  if (added.ok) {
    return { ok: true, actorId, expires, revision: added.revision, asked };
  }
  return { ok: false, reason: added.reason === 'boundary' || added.reason === 'empty' ? 'failed' : added.reason === 'unchecked' ? 'unchecked' : 'retry' };
}

/** A grant that can speak for the conversation: a web grant, or a WhatsApp one, with this binding. */
export async function conversationMember(organizationId: number, conversationId: string, bindingId: string | null) {
  const { rows: [row] } = await connection.query<{ actorId: string; channel: 'web' | 'whatsapp' }>(`
    SELECT actor_id AS "actorId", CASE WHEN thread_id IS NULL THEN 'web' ELSE 'whatsapp' END AS channel
    FROM chat_visitor_grants
    WHERE organization_id=$1 AND conversation_id=$2 AND customer_binding_id IS NOT DISTINCT FROM $3
    ORDER BY revoked_at NULLS FIRST, issued_at DESC LIMIT 1`, [organizationId, conversationId, bindingId]);
  return row ? { ...row, binding: bindingId } : null;
}
