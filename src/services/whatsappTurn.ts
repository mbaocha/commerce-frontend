// ADR-012 Phase 6 (6C-2): one claimed message, from thread grant to settled reply.
//
// Transaction A creates or renews the thread grant and commits. Transaction B holds the
// installation, the grant and the thread through every Core call to the settle, and never locks the
// event row before it settles: the fence writes that row from a second connection.
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';

import type { PoolClient } from 'pg';
import { z } from 'zod';

import { connection } from '@/libs/DB';
import { INTERNAL_SERVICE_KEY_HEADER } from '@/libs/internalAuth';

import { markSent, sendRefusal } from './attachmentGate';
import { assistanceOff } from './chatAssistance';
import { lookupUpload, threadUploadGrant } from './chatAttachments';
import { conversationAllows, recordConversationBinding, recordedBinding, revokeUnrecorded } from './chatConversationBinding';
import { frame } from './chatFrame';
import { coreConfig, findLink, LINK_FAILED, linkingEnabled, useLink } from './chatLinks';
import { othersValue } from './chatOthers';
import { auditInsert, auditTime, grantTarget } from './customerBinding';
import { speechSettings } from './speechSettings';
import { decodeVoice } from './voiceDecode';
import { getWhatsappEndpoint } from './whatsappEndpoints';
import { type FileClaim, type FileLoad, holdLease, loadFile } from './whatsappFile';
import { decodeLink, decodeTap } from './whatsappIngress';
import { admitLinkedActor, boundLiveness, conversationMember, forEndpoint, LIVENESS_MS, signInAvailable, verificationLink, webLink, webSignInStands } from './whatsappLinks';
import { createMetaClient } from './whatsappMeta';
import { ABANDONED_REPLY, BOUND_DISPATCHED_REPLY, BOUND_REPLY, CONTINUE_WEB_REPLY, FILE_BUSY_REPLY, FILE_EXPIRED_REPLY, FILE_OFF_REPLY, FILE_TOO_LARGE_REPLY, JOIN_OFFER_REPLY, JOIN_VERIFY_REPLY, JOINED_REPLY, LINKED_REPLY, NEW_CHAT_FILE_REPLY, NEW_CHAT_REPLY, STALE_TAP_REPLY, UNCHECKED_REPLY, UNPROCESSED_REPLY, UNREADABLE_REPLY, UNSUPPORTED_REPLY, UNSUPPORTED_WITH_FILES_REPLY, verificationChoices, VOICE_SPENT_REPLY, VOICE_TOO_LONG_REPLY, VOICE_UNAVAILABLE_REPLY, VOICE_UNCLEAR_REPLY, VOICE_UNOPENED_REPLY } from './whatsappOutgoing';
import { ATTEMPTS, type EventClaim, key, lockThread, releaseEvent, revokeThreadGrants, settleEvent, type Settlement, transaction, uncleared } from './whatsappQueue';
import { signal } from './whatsappSecrets';

// Core refuses a grant that expires more than an hour after its own clock reads. The margin covers a
// database clock running ahead of Core's by up to a minute; behind, Core tolerates under two
// seconds between `issued` and receipt, transit included.
export const GRANT_SECONDS = 59 * 60;
export const FENCE_LEASE_SECONDS = 120;
const SEND_TIMEOUT_MS = 65_000;
const HISTORY_TIMEOUT_MS = 3000;
const RESOLVE_TIMEOUT_MS = 5000;
// Core limits a voice header to 4096 bytes; the rest of it needs about 700.
const VOICE_POLICY_BYTES = 3072;
const GATE_DELAY_MS = 30_000;
const BUSY_DELAY_MS = 5000;
const TEXT_BYTES = 4096;

// ---- Operator configuration. Anything missing or malformed means no turn is taken. ----

function fromEnv<T>(name: string, schema: z.ZodType<T>): T | null {
  try {
    return schema.parse(JSON.parse(process.env[name] ?? ''));
  } catch {
    return null;
  }
}

const label = (bytes: number) => z.string().min(1).refine(value => Buffer.byteLength(value) <= bytes && !value.includes('\0'));
const policySchema = z.object({
  version: z.union([z.number().int().safe().positive(), label(64)]),
  fields: z.array(label(128)).max(64),
}).strict();
const noticeSchema = z.object({ version: label(64), text: label(TEXT_BYTES) }).strict();

// ---- Core ----

const position = z.number().int().safe().nonnegative();
// Not the web receipt: `withhold` is read here, and anything but `false` withholds.
const sendReply = z.union([
  z.object({ failed: z.string() }),
  z.object({ revision: position.positive(), input: position.positive(), reply: position.positive().nullable(), withhold: z.unknown(), continue_on_web: z.unknown().optional() }),
]);
const resolveReply = z.union([z.object({ resolved: z.literal('none') }), ...sendReply.options]);
const historyReply = z.object({
  messages: z.array(z.object({ ordinal: position, kind: z.string(), body: z.string(), presentation: z.unknown().optional() })),
});

type Path = 'send' | 'history' | 'send-audio' | 'resolve';

// `resolve` is a send-audio call whose header asks for it and which carries no audio.
async function callCore(core: { base: string; secret: string }, path: Path, body: object, audio: Uint8Array = new Uint8Array(0)): Promise<{ status: number; json?: unknown }> {
  const voice = path === 'send-audio' || path === 'resolve';
  let framed: ReturnType<typeof frame> | undefined;
  try {
    framed = voice ? frame(body, audio) : undefined;
    const response = await fetch(`${core.base}/api/conversations/${path === 'resolve' ? 'send-audio' : path}`, {
      method: 'POST',
      headers: { 'Content-Type': voice ? 'application/octet-stream' : 'application/json', [INTERNAL_SERVICE_KEY_HEADER]: core.secret },
      body: framed ?? JSON.stringify(body),
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(path === 'history' ? HISTORY_TIMEOUT_MS : path === 'resolve' ? RESOLVE_TIMEOUT_MS : SEND_TIMEOUT_MS),
    });
    if (response.status >= 500) {
      signal('whatsapp_core_error', { status: response.status }, 'error');
    }
    return response.ok ? { status: response.status, json: await response.json() } : { status: response.status };
  } catch {
    // No answer: the call may or may not have arrived.
    return { status: 0 };
  } finally {
    framed?.fill(0);
  }
}

// ---- Voice (6F-1) ----

// Either the recording as WAV, the reply that says why there is none, or `retry` to fetch it again.
type Voice = { wav: Buffer } | { refusal: string } | { retry: true };

const voiceRefusals = { unavailable: VOICE_UNAVAILABLE_REPLY, too_long: VOICE_TOO_LONG_REPLY, unclear: VOICE_UNCLEAR_REPLY } as const;
// Core refusals which prove that the turn was not accepted and leave the conversation usable.
const voiceFailures: Record<string, string> = { unavailable: VOICE_UNAVAILABLE_REPLY, retry: VOICE_UNCLEAR_REPLY, spent: VOICE_SPENT_REPLY };

// Runs before any lock is taken: at most two Meta calls and one decode, ten seconds each.
async function loadVoice(claim: EventClaim & { content: { type: 'audio' } }, credentialRef: string, policy: unknown): Promise<Voice> {
  if (process.env.WHATSAPP_VOICE !== '1') {
    return { refusal: UNSUPPORTED_REPLY };
  }
  if (Buffer.byteLength(JSON.stringify(policy)) > VOICE_POLICY_BYTES || !(await speechSettings(claim.organizationId)).incoming) {
    return { refusal: VOICE_UNAVAILABLE_REPLY };
  }
  const media = await createMetaClient().media({ credentialRef, id: claim.content.id, sha256: claim.content.sha256 });
  if (!media.ok) {
    return media.reason === 'transient' ? { retry: true } : { refusal: VOICE_UNOPENED_REPLY };
  }
  const decoded = await decodeVoice(media.bytes);
  return decoded.ok ? { wav: decoded.wav } : { refusal: voiceRefusals[decoded.reason] };
}

// ---- The thread grant and the dispatch record ----

type Grant = { conversationId: string; actorId: string; revision: string; coreRevision: string | null; expiresAt: Date; current: boolean; bindingId: string | null; linkId: string | null; sealed: string | null };

type Dispatch = {
  count: number;
  restarted: boolean;
  conversationId: string | null;
  actorId: string | null;
  revision: string | null;
  retry: string | null;
  receivedAt: Date;
};

const threadGrant = 'organization_id=$1 AND installation_id=$2 AND thread_id=$3 AND revoked_at IS NULL';

async function readGrant(client: Pick<PoolClient, 'query'>, claim: EventClaim, lock = false) {
  const { rows: [grant] } = await client.query<Grant>(`
    SELECT conversation_id AS "conversationId", actor_id AS "actorId", installation_revision AS revision,
      core_revision AS "coreRevision", expires_at AS "expiresAt", expires_at > clock_timestamp() AS current,
      customer_binding_id AS "bindingId", link_id AS "linkId", session_ciphertext AS sealed
    FROM chat_visitor_grants WHERE ${threadGrant} ${lock ? 'FOR UPDATE' : ''}`, [...key(claim), claim.threadId]);
  return grant;
}

async function readDispatch(client: Pick<PoolClient, 'query'>, claim: EventClaim) {
  const { rows: [record] } = await client.query<Dispatch>(`
    SELECT dispatch_count AS count, dispatch_restarted AS restarted, dispatch_conversation_id AS "conversationId",
      dispatch_actor_id AS "actorId", dispatch_revision AS revision, dispatch_retry_id AS retry, received_at AS "receivedAt"
    FROM whatsapp_events WHERE organization_id=$1 AND installation_id=$2 AND id=$3`, [...key(claim), claim.eventId]);
  return record!;
}

// Closed to the grant: the conversation record names another customer than the grant's own, or none.
// Read in its own statement, after the grant.
const isBound = async (client: PoolClient, claim: EventClaim, grant: Grant | undefined) =>
  !!grant && !await conversationAllows(client, claim.organizationId, grant.conversationId, grant.bindingId);

// Ahead of the grant in the lock order. False when the binding no longer stands.
async function lockBinding(client: PoolClient, claim: EventClaim, bindingId: string | null | undefined) {
  if (!bindingId) {
    return true;
  }
  const { rowCount } = await client.query(
    'SELECT 1 FROM customer_identity_bindings WHERE organization_id=$1 AND id=$2 AND state=\'active\' FOR SHARE',
    [claim.organizationId, bindingId],
  );
  return rowCount === 1;
}

// Held to the end of the transaction, ahead of the grant and the thread.
async function lockInstallation(client: PoolClient, claim: EventClaim) {
  await client.query('SELECT set_config(\'lock_timeout\', \'5000ms\', true)');
  const { rows: [installation] } = await client.query<{ revision: string }>(
    'SELECT revision FROM chat_installations WHERE organization_id=$1 AND id=$2 FOR SHARE',
    key(claim),
  );
  return installation!.revision;
}

const revokeGrant = (client: PoolClient, claim: EventClaim) => revokeThreadGrants(
  client,
  '',
  'g.organization_id=$1 AND g.installation_id=$2 AND g.thread_id=$3',
  [...key(claim), claim.threadId],
);

// The turn's own revocation. False means the conversation is recorded, so the thread stays on it.
async function detach(client: PoolClient, claim: EventClaim) {
  const grant = await readGrant(client, claim);
  return !grant || revokeUnrecorded(client, claim.organizationId, grant.conversationId, () => revokeGrant(client, claim));
}

type NewGrant = {
  revision: string;
  conversationId: string;
  actorId: string;
  // Epoch milliseconds Core was told, or null for a grant of the usual length.
  expires: number | null;
  coreRevision: number | null;
  bound: { bindingId: string; linkId: string; sealed: string } | null;
};

async function insertGrant(client: PoolClient, claim: EventClaim, grant: NewGrant) {
  await client.query(`
    WITH changed AS (INSERT INTO chat_visitor_grants
      (organization_id,installation_id,installation_revision,thread_id,conversation_id,actor_id,issued_at,expires_at,
        core_revision,customer_binding_id,link_id,session_ciphertext,customer_upgraded_at)
    VALUES ($1,$2,$3,$4,$5,$6,statement_timestamp(),
      COALESCE(to_timestamp($7::bigint / 1000.0), statement_timestamp() + make_interval(secs => $8)),
      $9,$10::uuid,$11,$12,CASE WHEN $10::uuid IS NOT NULL THEN statement_timestamp() END)
      RETURNING organization_id,installation_id,installation_revision,conversation_id,actor_id)
    ${auditInsert},'chat_issued',NULL,jsonb_build_object('principal','system',${grantTarget}),${auditTime}`, [
    ...key(claim),
    grant.revision,
    claim.threadId,
    grant.conversationId,
    grant.actorId,
    grant.expires,
    GRANT_SECONDS,
    grant.coreRevision,
    grant.bound?.bindingId ?? null,
    grant.bound?.linkId ?? null,
    grant.bound?.sealed ?? null,
  ]);
}

// Transaction A. An admitted message that was never dispatched renews the grant or replaces a stale
// one; a dispatched one leaves it as it is, so that the fence judges it.
async function ensureGrant(claim: EventClaim) {
  await transaction(async (client) => {
    const revision = await lockInstallation(client, claim);
    await lockBinding(client, claim, (await readGrant(client, claim))?.bindingId);
    let grant = await readGrant(client, claim, true);
    if (!await lockThread(client, claim, claim.threadId) || (await readDispatch(client, claim)).count > 0) {
      return;
    }
    if (grant && grant.revision !== revision) {
      // A recorded conversation keeps its grant, neither renewed nor replaced, until it is verified again.
      if (!await detach(client, claim)) {
        return;
      }
      grant = undefined;
    }
    // A closed grant is kept, unrenewed: revoking it would detach the thread. Only "new chat" does.
    if (await isBound(client, claim, grant)) {
      return;
    }
    if (grant) {
      await client.query(`UPDATE chat_visitor_grants SET expires_at=clock_timestamp() + make_interval(secs => $4)
        WHERE ${threadGrant}`, [...key(claim), claim.threadId, GRANT_SECONDS]);
      return;
    }
    await insertGrant(client, claim, { revision, conversationId: randomUUID(), actorId: randomUUID(), expires: null, coreRevision: null, bound: null });
  });
}

// ---- The fence ----

type Fence =
  | { ok: false; reason: 'bound' | 'grant' | 'gate' | 'lost' }
  | { ok: true; grant: Grant; record: Dispatch; issued: number; expires: number; continuous: boolean };

// Whether this thread still holds Core's answer to it: the customer message just before this one was
// answered by Core in this conversation, and nobody else has written since that one was sent.
async function held(client: PoolClient, claim: EventClaim, grant: Grant) {
  const value = await othersValue(client, {
    organizationId: claim.organizationId,
    conversationId: grant.conversationId,
    actorId: grant.actorId,
    thread: { installationId: claim.installationId, threadId: claim.threadId },
  });
  const { rows: [previous] } = await client.query<{ outcome: string | null; conversation: string | null; value: string | null }>(`
    SELECT outcome, dispatch_conversation_id AS conversation, dispatch_others AS value FROM whatsapp_events
    WHERE organization_id=$1 AND installation_id=$2 AND thread_id=$3 AND kind='message'
      AND seq < (SELECT seq FROM whatsapp_events WHERE organization_id=$1 AND installation_id=$2 AND id=$4)
    ORDER BY seq DESC LIMIT 1`, [...key(claim), claim.threadId, claim.eventId]);
  return { value, continuous: previous?.outcome === 'replied' && previous.conversation === grant.conversationId && previous.value === value };
}

// Run before every Core call. The last statement is autocommitted on a second connection: it proves
// the lease, extends it past the call and, before a send, records the dispatch.
export async function fence(client: PoolClient, claim: EventClaim, call: 'send' | 'history'): Promise<Fence> {
  const { rows: [installation] } = await client.query<{ revision: string }>(
    'SELECT revision FROM chat_installations WHERE organization_id=$1 AND id=$2',
    key(claim),
  );
  const grant = await readGrant(client, claim);
  const before = await readDispatch(client, claim);
  const endpoint = await getWhatsappEndpoint(claim);
  if (await isBound(client, claim, grant)) {
    return { ok: false, reason: 'bound' };
  }
  if (!grant || !grant.current || grant.revision !== installation?.revision
    || (endpoint && endpoint.installationRevision !== grant.revision)
    || (before.count > 0 && (before.conversationId !== grant.conversationId || before.actorId !== grant.actorId))) {
    return { ok: false, reason: 'grant' };
  }
  if (!endpoint || !assistanceOff(claim.organizationId)) {
    return { ok: false, reason: 'gate' };
  }
  const send = call === 'send';
  const others = send ? await held(client, claim, grant) : undefined;
  const record = send
    ? `, dispatch_conversation_id=$6::uuid, dispatch_actor_id=$7::uuid,
      dispatch_revision=CASE WHEN dispatch_count=0 THEN $8::bigint ELSE dispatch_revision END,
      dispatch_retry_id=COALESCE(dispatch_retry_id, $9::uuid),
      dispatch_others=CASE WHEN dispatch_count=0 THEN $10::text ELSE dispatch_others END, dispatch_count=dispatch_count + 1`
    : '';
  const { rowCount } = await connection.query(`
    UPDATE whatsapp_events SET lease_until=clock_timestamp() + make_interval(secs => $5)${record}
    WHERE organization_id=$1 AND installation_id=$2 AND id=$3 AND lease_token=$4 AND state='claimed'
      AND lease_until > clock_timestamp()`, [...key(claim), claim.eventId, claim.leaseToken, FENCE_LEASE_SECONDS, ...(others ? [grant.conversationId, grant.actorId, grant.coreRevision, claim.requestId, others.value] : [])]);
  if (!rowCount) {
    return { ok: false, reason: 'lost' };
  }
  const { rows: [clock] } = await client.query<{ now: string }>('SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now');
  return { ok: true, grant, record: await readDispatch(client, claim), issued: Number(clock!.now), expires: grant.expiresAt.getTime(), continuous: !!others?.continuous };
}

// A call that proved not to have been accepted no longer counts. Without any, there is no record.
async function undoDispatch(client: PoolClient, claim: EventClaim) {
  const kept = (column: string) => `${column}=CASE WHEN dispatch_count > 1 THEN ${column} END`;
  const { rows: [row] } = await client.query<{ count: number }>(`
    UPDATE whatsapp_events SET ${kept('dispatch_conversation_id')}, ${kept('dispatch_actor_id')},
      ${kept('dispatch_revision')}, ${kept('dispatch_retry_id')}, ${kept('dispatch_others')}, dispatch_count=GREATEST(dispatch_count - 1, 0)
    WHERE organization_id=$1 AND installation_id=$2 AND id=$3 AND lease_token=$4 AND state='claimed'
    RETURNING dispatch_count AS count`, [...key(claim), claim.eventId, claim.leaseToken]);
  return row?.count ?? 0;
}

// Core has proved that nothing of this event was accepted: the whole record goes.
async function clearDispatch(client: PoolClient, claim: EventClaim) {
  await client.query(`
    UPDATE whatsapp_events SET dispatch_conversation_id=NULL, dispatch_actor_id=NULL, dispatch_revision=NULL,
      dispatch_retry_id=NULL, dispatch_others=NULL, dispatch_count=0, dispatch_restarted=false
    WHERE organization_id=$1 AND installation_id=$2 AND id=$3 AND lease_token=$4 AND state='claimed'`, [...key(claim), claim.eventId, claim.leaseToken]);
}

// The latest reply of this conversation, if the customer's phone showed all of it unaltered.
async function displayed(client: PoolClient, claim: EventClaim, conversationId: string) {
  const { rows: [latest] } = await client.query<{ ordinal: string; whole: boolean; at: Date | null }>(`
    SELECT d.reply_ordinal AS ordinal,
      bool_and(d.unaltered AND d.state IN ('delivered','read') AND LEAST(d.delivered_at, d.read_at) IS NOT NULL) AS whole,
      max(LEAST(d.delivered_at, d.read_at)) AS at
    FROM whatsapp_deliveries d JOIN whatsapp_events e
      ON e.organization_id=d.organization_id AND e.installation_id=d.installation_id AND e.id=d.event_id
    WHERE d.organization_id=$1 AND d.installation_id=$2 AND d.thread_id=$3 AND d.reply_ordinal IS NOT NULL
      AND e.dispatch_conversation_id=$4
    GROUP BY d.reply_ordinal ORDER BY d.reply_ordinal DESC LIMIT 1`, [...key(claim), claim.threadId, conversationId]);
  return latest?.whole && latest.at ? { ordinal: Number(latest.ordinal), at: latest.at.getTime() } : undefined;
}

// A tap stands for typing its label when its delivery is this conversation's, in this thread, and the
// customer was sent that reply unaltered. Core judges whether the reply is still the latest.
async function tappedOrdinal(client: PoolClient, claim: EventClaim, deliveryId: string) {
  const grant = await readGrant(client, claim);
  if (!grant) {
    return undefined;
  }
  const { rows: [tapped] } = await client.query<{ ordinal: string }>(`
    SELECT d.reply_ordinal AS ordinal
    FROM whatsapp_deliveries d JOIN whatsapp_events e
      ON e.organization_id=d.organization_id AND e.installation_id=d.installation_id AND e.id=d.event_id
    WHERE d.organization_id=$1 AND d.installation_id=$2 AND d.thread_id=$3 AND d.id=$5 AND d.unaltered
      AND d.reply_ordinal IS NOT NULL AND e.dispatch_conversation_id=$4`, [...key(claim), claim.threadId, grant.conversationId, deliveryId]);
  return tapped ? Number(tapped.ordinal) : undefined;
}

// Linking lets the web write a conversation, and a web reply leaves no delivery here. A conversation
// that was ever joined has a web grant, revoked or not, and stays so after linking is switched off.
async function writtenOnWeb(client: PoolClient, claim: EventClaim) {
  const grant = await readGrant(client, claim);
  if (!grant) {
    return false;
  }
  const { rowCount } = await client.query(`
    SELECT 1 FROM chat_visitor_grants WHERE organization_id=$1 AND conversation_id=$2 AND thread_id IS NULL LIMIT 1`, [claim.organizationId, grant.conversationId]);
  return !!rowCount;
}

// For a conversation only WhatsApp writes, a tap is judged here: its delivery is the latest reply and
// was sent unaltered. Core is told nothing about it, so a Core that does not know `tapped` still answers.
async function currentTap(client: PoolClient, claim: EventClaim, deliveryId: string) {
  const grant = await readGrant(client, claim);
  if (!grant) {
    return false;
  }
  const { rows: [latest] } = await client.query<{ id: string; unaltered: boolean }>(`
    SELECT d.id, d.unaltered
    FROM whatsapp_deliveries d JOIN whatsapp_events e
      ON e.organization_id=d.organization_id AND e.installation_id=d.installation_id AND e.id=d.event_id
    WHERE d.organization_id=$1 AND d.installation_id=$2 AND d.thread_id=$3 AND d.reply_ordinal IS NOT NULL
      AND e.dispatch_conversation_id=$4
    ORDER BY d.reply_ordinal DESC LIMIT 1`, [...key(claim), claim.threadId, grant.conversationId]);
  return latest?.id === deliveryId && latest.unaltered;
}

// ---- The turn ----

export type TurnResult = 'settled' | 'released' | 'lost';

// How transaction B ends. Anything it releases is released after it, in releaseEvent's own.
type End =
  | { commit: true; result: 'settled' }
  | { commit: boolean; result: 'released'; delayMs: number; charge?: boolean }
  | { commit: false; result: 'lost' };

const lost: End = { commit: false, result: 'lost' };
const settled: End = { commit: true, result: 'settled' };
const later = (delayMs: number, commit = false, charge = false): End => ({ commit, result: 'released', delayMs, charge });

// `bindingId` is that of a grant this turn is about to write; a bound grant's own is found here.
async function inTurn(claim: EventClaim, run: (client: PoolClient) => Promise<End>, bindingId?: string | null): Promise<TurnResult> {
  const client = await connection.connect();
  const started = Date.now();
  let broken = false;
  let end: End;
  try {
    await client.query('BEGIN');
    await client.query('SELECT set_config(\'idle_in_transaction_session_timeout\', \'0\', true)');
    await lockInstallation(client, claim);
    await lockBinding(client, claim, bindingId ?? (await readGrant(client, claim))?.bindingId);
    await readGrant(client, claim, true);
    // A retired thread: releaseEvent expires the event.
    end = await lockThread(client, claim, claim.threadId) ? await run(client) : later(0);
    await client.query(end.commit ? 'COMMIT' : 'ROLLBACK');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {
      broken = true;
    });
    throw error;
  } finally {
    client.release(broken);
    if (Date.now() - started > 2000) {
      signal('whatsapp_thread_hold', { milliseconds: Date.now() - started }, 'info');
    }
  }
  if (end.result === 'released') {
    await releaseEvent(claim, end.delayMs, end.charge);
  }
  return end.result;
}

// ---- Return messages (6E-b) ----

// The join this thread was offered and has not taken up.
async function offeredJoin(claim: EventClaim) {
  const { rows: [offer] } = await connection.query<{ digest: string }>(`
    SELECT l.secret_digest AS digest FROM chat_channel_links l
    JOIN chat_visitor_grants g ON g.organization_id=l.organization_id AND g.actor_id=l.grant_actor_id
    WHERE g.organization_id=$1 AND g.installation_id=$2 AND g.thread_id=$3 AND g.revoked_at IS NULL
      AND l.purpose='join_whatsapp' AND l.used_at IS NULL AND l.superseded_at IS NULL AND l.expires_at > clock_timestamp()
    ORDER BY l.issued_at DESC LIMIT 1`, [...key(claim), claim.threadId]);
  return offer?.digest ?? null;
}

type Notice = z.infer<typeof noticeSchema>;

// Every failed redemption gets the one neutral reply, whatever was wrong with the link.
async function redeem(claim: EventClaim, digest: string, join: boolean, notice: Notice): Promise<TurnResult> {
  const answer = (result: Partial<Exclude<Settlement, { failed: string }>>) => inTurn(claim, async client =>
    await settleEvent(client, claim, { parts: [], outcome: 'fixed', ...result, notice }) ? settled : lost);
  const failed = () => answer({ parts: [LINK_FAILED] });

  const grant = await readGrant(connection, claim);
  const link = linkingEnabled() ? await findLink(connection, digest) : null;
  const client = await connection.connect();
  let here: boolean;
  try {
    here = !!link && await forEndpoint(client, claim, link);
  } finally {
    client.release();
  }
  if (!grant || !link || !here) {
    return failed();
  }

  if (link.purpose === 'join_whatsapp') {
    // Nothing is joined until the customer says so.
    if (!join) {
      const { rows: [business] } = await connection.query<{ name: string }>('SELECT business_name AS name FROM organizations WHERE id=$1', [claim.organizationId]);
      if (!business) {
        return failed();
      }
      return inTurn(claim, async (tx) => {
        await tx.query('UPDATE chat_channel_links SET grant_actor_id=$2 WHERE id=$1 AND used_at IS NULL', [link.id, grant.actorId]);
        return await settleEvent(tx, claim, { parts: [JOIN_OFFER_REPLY(business.name)], outcome: 'fixed', presentation: process.env.WHATSAPP_NATIVE_INTERACTIONS === '1' ? { kind: 'options', options: ['Join'] } : undefined, notice }) ? settled : lost;
      });
    }
    // A conversation with a customer also needs this customer verified from this thread.
    if (link.bindingId) {
      return inTurn(claim, async (tx) => {
        const url = await verificationLink(tx, claim, { conversationId: link.conversationId, actorId: grant.actorId }, link.bindingId);
        await tx.query('UPDATE chat_channel_links SET superseded_at=clock_timestamp() WHERE id=$1 AND used_at IS NULL', [link.id]);
        return await settleEvent(tx, claim, { parts: [], after: [url ? JOIN_VERIFY_REPLY(url) : LINK_FAILED], outcome: 'fixed', notice }) ? settled : lost;
      });
    }
  } else if (link.purpose !== 'whatsapp_verify' || link.actorId !== grant.actorId
    || !link.bindingId || !link.sessionDigest || !link.sessionCiphertext) {
    return failed();
  }

  const { conversationId, bindingId } = link;
  const same = conversationId === grant.conversationId;
  const own = same ? { actorId: grant.actorId, channel: 'whatsapp' as const, binding: grant.bindingId } : null;
  // A thread that joined before the conversation had a customer cannot read it once it does: ask as a
  // grant that carries the customer, when there is one.
  const member = own && own.binding === bindingId
    ? own
    : await conversationMember(claim.organizationId, conversationId, bindingId) ?? own;
  if (!member || !await conversationAllows(connection, claim.organizationId, conversationId, bindingId)) {
    return failed();
  }
  const proof = bindingId ? { linkId: link.id, sealed: link.sessionCiphertext! } : null;
  // Verifying again from a thread already in the customer's conversation is a return. Asked of the
  // conversation, not the grant: a thread that joined as a guest is returning too.
  // Joining that conversation for the first time counts too, unless a web sign-in in it still stands:
  // otherwise an approval asked for before that sign-in ended could be given here.
  const returning = bindingId !== null && await recordedBinding(connection, claim.organizationId, conversationId) === bindingId
    && (same || !await webSignInStands(claim.organizationId, conversationId, bindingId, link.sessionDigest!, proof!));
  const admitted = await admitLinkedActor(claim.organizationId, { conversationId, actorId: grant.actorId, bindingId, member, returning }, proof, GRANT_SECONDS);
  if (!admitted.ok) {
    if (admitted.reason === 'retry' && claim.attempts + 1 < ATTEMPTS) {
      await releaseEvent(claim, BUSY_DELAY_MS, true);
      return 'released';
    }
    return admitted.reason === 'unchecked' ? answer({ parts: [UNCHECKED_REPLY] }) : failed();
  }

  // Core has the actor. Anything that changed meanwhile leaves it with no grant, so nothing admits it.
  return inTurn(claim, async (tx) => {
    const settle = async (result: Exclude<Settlement, { failed: string }>) =>
      await settleEvent(tx, claim, { ...result, notice }) ? settled : lost;
    if (proof && performance.now() - admitted.asked > LIVENESS_MS) {
      return later(BUSY_DELAY_MS, false, true);
    }
    const current = await readGrant(tx, claim);
    const fresh = await findLink(tx, digest, true);
    if (!await lockBinding(tx, claim, bindingId) || current?.actorId !== grant.actorId
      || !fresh || !await forEndpoint(tx, claim, fresh)
      || !await conversationAllows(tx, claim.organizationId, conversationId, bindingId)) {
      return settle({ parts: [LINK_FAILED], outcome: 'fixed' });
    }
    const { rowCount: unsettled } = await tx.query(`
      SELECT 1 FROM whatsapp_events e WHERE e.organization_id=$1 AND e.installation_id=$2 AND e.thread_id=$3
        AND ${uncleared('e')} LIMIT 1`, [...key(claim), claim.threadId]);
    const revision = await lockInstallation(tx, claim);
    await revokeGrant(tx, claim);
    await insertGrant(tx, claim, {
      revision,
      conversationId,
      actorId: admitted.actorId,
      expires: admitted.expires,
      coreRevision: admitted.revision,
      bound: bindingId ? { bindingId, ...proof! } : null,
    });
    // Another writer won: everything here is undone and the message is tried again.
    if ((bindingId && !await recordConversationBinding(tx, claim.organizationId, conversationId, bindingId))
      || !await useLink(tx, link.id, { conversationId, actorId: admitted.actorId, expiresAt: new Date(admitted.expires) })) {
      return later(BUSY_DELAY_MS, false, true);
    }
    const done = same ? LINKED_REPLY : JOINED_REPLY;
    // An earlier message may have gone through; saying so clears it before the chat resumes.
    return unsettled
      ? settle({ parts: [BOUND_DISPATCHED_REPLY, done], outcome: 'abandoned' })
      : settle({ parts: [done], outcome: 'fixed' });
  }, bindingId);
}

export async function runTurn(claim: EventClaim): Promise<TurnResult> {
  const endpoint = await getWhatsappEndpoint(claim);
  const policy = fromEnv('WHATSAPP_RESTRICTED_POLICY', policySchema);
  const notice = fromEnv('WHATSAPP_NOTICE', noticeSchema);
  const core = coreConfig();
  const native = process.env.WHATSAPP_NATIVE_INTERACTIONS === '1';
  // Consent by tap ('explicit') is not built, so it is refused.
  const gate = !endpoint || !assistanceOff(claim.organizationId)
    ? 'endpoint'
    : endpoint.consentMode !== 'notice' ? 'consent' : !policy ? 'policy' : !notice ? 'notice' : !core ? 'core' : null;
  if (gate || !policy || !notice || !core) {
    signal('whatsapp_turn_gated', { reason: gate ?? 'policy' });
    await releaseEvent(claim, GATE_DELAY_MS);
    return 'released';
  }

  // A stored tap is resolved whatever the flag says: its label is the message's text.
  const stored = claim.content.type === 'text' ? claim.content.text : null;
  const tap = stored === null ? null : decodeTap(stored);
  // A file's caption is its text: never a tap or a join.
  const file: FileClaim | null = claim.content.type === 'file' ? { ...claim, content: claim.content } : null;
  const text = file ? file.content.caption ?? '' : tap ? tap.title : stored;
  const newChat = !tap && text !== null && /^new chat$/i.test(text.trim());
  const audio = claim.content.type === 'audio' ? { ...claim, content: claim.content } : null;
  const fixed = audio
    ? null
    : text === null
      ? process.env.WHATSAPP_DOCUMENTS === '1' ? UNSUPPORTED_WITH_FILES_REPLY : UNSUPPORTED_REPLY
      : (!file && !text.trim()) || text.includes('\0') || Buffer.byteLength(text) > TEXT_BYTES ? UNREADABLE_REPLY : null;
  const digest = !tap && stored !== null ? decodeLink(stored) : null;
  const join = !file && text !== null && linkingEnabled() && /^join$/i.test(text.trim()) ? await offeredJoin(claim) : null;
  if (digest || join) {
    await ensureGrant(claim);
    return redeem(claim, (digest ?? join)!, !digest, notice);
  }

  // A bound chat is admitted only while the sign-in behind it stands, asked with no lock held.
  const held = !newChat && !fixed ? await readGrant(connection, claim) : undefined;
  let asked = 0;
  const ask = async () => {
    asked = performance.now();
    return held?.bindingId ? boundLiveness(claim.organizationId, held.linkId!, held.sealed!, held.bindingId) : null;
  };
  let liveness = await ask();
  if (liveness === 'unavailable') {
    await releaseEvent(claim, BUSY_DELAY_MS);
    return 'released';
  }
  if (!newChat && !fixed && liveness !== 'lapsed') {
    await ensureGrant(claim);
  }

  // A file turn keeps its claim alive from here to the send fence.
  const lease = file ? holdLease(claim) : null;
  let load: FileLoad | null = null;
  try {
    // Nothing is fetched or stored for "new chat", a fixed reply or a lapsed sign-in. A dispatched file
    // is sent again as it was, without asking Meta or the gate.
    if (file && !newChat && !fixed && liveness !== 'lapsed') {
      load = (await readDispatch(connection, claim)).count > 0
        ? { dispatched: file.content.attachment }
        : await loadFile(file, {
          credentialRef: endpoint!.credentialRef,
          renew: lease!.renew,
          live: async () => {
            if (liveness === 'live' && performance.now() - asked > LIVENESS_MS) {
              liveness = await ask();
            }
            return liveness ?? 'anonymous';
          },
        });
      if ('lost' in load) {
        return 'lost';
      }
      if ('unavailable' in load) {
        await releaseEvent(claim, BUSY_DELAY_MS);
        return 'released';
      }
    }

    const voice = audio ? await loadVoice(audio, endpoint!.credentialRef, policy) : null;
    // A slow download can outlast the answer: it is asked again before anything is sent on it.
    if (liveness === 'live' && performance.now() - asked > LIVENESS_MS) {
      liveness = await ask();
      if (liveness === 'unavailable') {
        if (voice && 'wav' in voice) {
          voice.wav.fill(0);
        }
        await releaseEvent(claim, BUSY_DELAY_MS);
        return 'released';
      }
    }

    const turn = async () => inTurn(claim, async (client) => {
      const settle = async (result: Exclude<Settlement, { failed: string }>) =>
        await settleEvent(client, claim, { ...result, notice }) ? settled : lost;
      const bound = async () => isBound(client, claim, await readGrant(client, claim));
      // Verification choices. Dispatch records stay, to be reported when the chat is verified again.
      const suspended = async (grant: Grant, bindingId = grant.bindingId) => settle({ parts: [], after: [verificationChoices(await verificationLink(client, claim, grant, bindingId))], outcome: 'fixed' });
      // The grant stays. A dispatch of this or an earlier event may have booked something, so its notice
      // says so, and settling 'abandoned' clears it.
      const refused = async () => {
        const { rowCount: unsettled } = await client.query(`
          SELECT 1 FROM whatsapp_events e WHERE e.organization_id=$1 AND e.installation_id=$2 AND e.thread_id=$3
            AND ${uncleared('e')} LIMIT 1`, [...key(claim), claim.threadId]);
        if (unsettled) {
          return settle({ parts: [BOUND_DISPATCHED_REPLY], outcome: 'abandoned' });
        }
        // A thread that joined before its conversation had a customer can still be verified as that one.
        const grant = linkingEnabled() ? await readGrant(client, claim) : undefined;
        const owner = grant && !grant.bindingId ? await recordedBinding(client, claim.organizationId, grant.conversationId) : null;
        return owner ? suspended(grant!, owner) : settle({ parts: [BOUND_REPLY], outcome: 'fixed' });
      };
      // Ends the conversation: the next message starts a new one. A closed conversation is refused
      // instead, except for "new chat", which is the way out of it.
      const abandon = async (reply = ABANDONED_REPLY) => {
        if (!newChat && await bound()) {
          return refused();
        }
        // "new chat" is the customer's own way out; the turn itself never leaves a recorded conversation.
        await (newChat ? revokeGrant(client, claim) : detach(client, claim));
        return settle({ parts: [reply], outcome: 'abandoned' });
      };
      if (!newChat && await bound()) {
        return refused();
      }
      const current = !newChat && !fixed ? await readGrant(client, claim) : undefined;
      if (current?.bindingId) {
        // Verified again, or first bound, since the check above.
        if (current.linkId !== held?.linkId) {
          return later(0);
        }
        if (liveness === 'lapsed' || current.revision !== await lockInstallation(client, claim)) {
          return suspended(current);
        }
      }
      const { rowCount: blocked } = await client.query(`
        SELECT 1 FROM whatsapp_events e WHERE e.organization_id=$1 AND e.installation_id=$2 AND e.thread_id=$3 AND e.id<>$4
          AND ${uncleared('e')} LIMIT 1`, [...key(claim), claim.threadId, claim.eventId]);
      if (blocked) {
        return abandon();
      }
      if (newChat && (await readDispatch(client, claim)).count === 0) {
        return abandon(file ? NEW_CHAT_FILE_REPLY : NEW_CHAT_REPLY);
      }
      // Once dispatched, the same text is sent again without another check.
      const shared = !!tap && (linkingEnabled() || await writtenOnWeb(client, claim));
      const tapped = tap && shared ? await tappedOrdinal(client, claim, tap.deliveryId) : undefined;
      if (tap && (await readDispatch(client, claim)).count === 0
        && (shared ? tapped === undefined : !await currentTap(client, claim, tap.deliveryId))) {
        return settle({ parts: [STALE_TAP_REPLY], outcome: 'fixed' });
      }
      if (fixed) {
        return settle({ parts: [fixed], outcome: 'fixed' });
      }

      const last = claim.attempts + 1 >= ATTEMPTS;
      // The call may have reached Core and finished or not: the same identity and content are sent again.
      const unresolved = async (wait = 0) => last ? abandon() : later(wait, false, true);
      // A voice refusal keeps the grant: the customer may type instead.
      const refuse = async (reply: string) => {
        await clearDispatch(client, claim);
        return settle({ parts: [reply], outcome: 'fixed' });
      };
      const identity = (grant: Grant, issued: number, expires: number) => ({
        organization: claim.organizationId,
        conversation: grant.conversationId,
        actor: grant.actorId,
        issued,
        deadline: Math.min(issued + 60_000, expires),
        expires,
        purpose: 'ordinary-v1',
        // Only the sign-in asked about for this turn: never one that lapsed, or a chat with no customer.
        ...(grant.bindingId
          ? { binding: grant.bindingId, ...(liveness === 'live' && grant.linkId === held?.linkId && performance.now() - asked <= LIVENESS_MS ? { authenticated: true } : {}) }
          : {}),
      });
      const message = (record: Dispatch) => ({
        retry: record.retry,
        revision: record.revision === null ? null : Number(record.revision),
        channel: 'whatsapp',
        sent_at: Math.min(claim.sentAt.getTime(), record.receivedAt.getTime()),
        restricted: policy,
        ...(tapped === undefined ? {} : { tapped }),
      });

      // Core's receipt of an accepted turn: read its reply and settle with it.
      const deliver = async (grant: Grant, receipt: { revision: number; reply: number | null; withhold?: unknown; continue_on_web?: unknown }) => {
        if (receipt.reply === null) {
          return unresolved();
        }
        await client.query(`UPDATE chat_visitor_grants SET core_revision=$4 WHERE ${threadGrant}`, [...key(claim), claim.threadId, receipt.revision]);

        const reading = await fence(client, claim, 'history');
        if (!reading.ok) {
          if (reading.reason === 'bound') {
            return refused();
          }
          if (reading.reason === 'grant') {
            return abandon();
          }
          return reading.reason === 'gate' ? later(GATE_DELAY_MS) : lost;
        }
        if (reading.issued >= reading.expires) {
          return abandon();
        }
        const history = await callCore(core, 'history', {
          organization: claim.organizationId,
          conversation: grant.conversationId,
          actor: grant.actorId,
          issued: reading.issued,
          deadline: Math.min(reading.issued + 2000, reading.expires),
          revision: receipt.revision,
          after: receipt.reply - 1,
          read: null,
          channel: 'whatsapp',
          ...(grant.bindingId ? { binding: grant.bindingId } : {}),
        });
        if (history.status === 423) {
          return refused();
        }
        const page = historyReply.safeParse(history.json);
        // Only the reply itself is delivered: never staff text or another turn's.
        const answer = page.success
          ? page.data.messages.find(item => item.ordinal === receipt.reply && (item.kind === 'ai' || item.kind === 'system'))
          : undefined;
        if (!answer) {
          return unresolved();
        }
        // The rest is finished on the web; a chat with no customer is verified first.
        const url = receipt.continue_on_web !== true
          ? null
          : grant.bindingId
            ? await webLink(client, claim, grant, grant.bindingId)
            : await verificationLink(client, claim, grant, null);
        return settle({
          parts: [answer.body],
          after: url ? [CONTINUE_WEB_REPLY(url)] : undefined,
          // A system notice reports no outcome, so it clears nothing.
          outcome: answer.kind === 'system' ? 'notice' : 'replied',
          reply: {
            ordinal: receipt.reply,
            withhold: receipt.withhold,
            presentation: native && answer.kind === 'ai' ? answer.presentation : undefined,
          },
        });
      };

      if (voice) {
        // A dispatched recording is asked about before anything else may settle it.
        if ((await readDispatch(client, claim)).count > 0) {
          const asking = await fence(client, claim, 'history');
          if (!asking.ok) {
            if (asking.reason === 'bound') {
              return refused();
            }
            if (asking.reason === 'grant') {
              return abandon();
            }
            return asking.reason === 'gate' ? later(GATE_DELAY_MS) : lost;
          }
          const asked = await callCore(core, 'resolve', {
            contract: 'voice-v1',
            resolve: true,
            ...identity(asking.grant, asking.issued, asking.expires),
            ...message(asking.record),
          });
          if (asked.status === 409) {
            return later(BUSY_DELAY_MS, true);
          }
          if (asked.status === 423) {
            return refused();
          }
          // Gone after a dispatch: never a new grant.
          if (asked.status === 410) {
            return abandon();
          }
          const found = resolveReply.safeParse(asked.json);
          if (!found.success) {
            return unresolved();
          }
          if ('failed' in found.data) {
            return Object.hasOwn(voiceFailures, found.data.failed) ? refuse(voiceFailures[found.data.failed]!) : abandon();
          }
          if (!('resolved' in found.data)) {
            return deliver(asking.grant, found.data);
          }
        }
        if ('refusal' in voice) {
          return refuse(voice.refusal);
        }
        if ('retry' in voice) {
          return last ? refuse(VOICE_UNOPENED_REPLY) : later(0, false, true);
        }
      }

      // Retries of what has not been accepted, ending in "busy".
      const busy = async () => last ? refuse(FILE_BUSY_REPLY) : later(BUSY_DELAY_MS, false, true);
      let attached: string | undefined;
      if (file) {
        // Nothing was loaded: the sign-in or the grant moved since the check above.
        if (!load || 'wait' in load) {
          return later(1000);
        }
        if ('refusal' in load) {
          return refuse(load.refusal);
        }
        if ('retry' in load) {
          return busy();
        }
        if ('dispatched' in load) {
          attached = load.dispatched;
          if (!attached) {
            return abandon();
          }
        }
        if ('ready' in load) {
          attached = load.ready;
          const grant = await readGrant(client, claim);
          const checked = grant && await sendRefusal(client, { organizationId: claim.organizationId, conversationId: grant.conversationId, actorId: grant.actorId }, [attached]);
          // Not this conversation's file any more: it is loaded again.
          if (!checked) {
            return busy();
          }
          if ('failed' in checked) {
            return refuse(FILE_OFF_REPLY);
          }
          if ('rejected' in checked) {
            return refuse(checked.rejected === 'removed' ? FILE_EXPIRED_REPLY : FILE_TOO_LARGE_REPLY);
          }
        }
      }

      if (lease && !await lease.renew()) {
        return lost;
      }
      lease?.stop();
      const fenced = await fence(client, claim, 'send');
      if (!fenced.ok) {
        if (fenced.reason === 'bound') {
          return refused();
        }
        if (fenced.reason === 'grant') {
          // Never dispatched: the next claim gets a new grant. Dispatched: the conversation ends.
          return (await readDispatch(client, claim)).count > 0 ? abandon() : later(1000);
        }
        return fenced.reason === 'gate' ? later(GATE_DELAY_MS) : lost;
      }
      const { grant, record, issued, expires, continuous } = fenced;
      if (issued >= expires) {
        await undoDispatch(client, claim);
        return later(0, true);
      }
      // Committed apart from this transaction: once Core may have accepted the turn, the file counts as sent.
      if (load && 'ready' in load) {
        await markSent(connection, { organizationId: claim.organizationId, conversationId: grant.conversationId, actorId: grant.actorId }, [load.ready]);
      }
      // It offers Core the sign-in link deliver() sends; it grants nothing.
      const envelope = { ...identity(grant, issued, expires), ...(await signInAvailable(client, claim) ? { sign_in_available: true } : {}) };
      const began = performance.now();
      const sent = voice && 'wav' in voice
        ? await callCore(core, 'send-audio', {
          contract: 'voice-v1',
          ...envelope,
          ...message(record),
          continuous,
          displayed: await displayed(client, claim, grant.conversationId),
        }, voice.wav)
        : await callCore(core, 'send', {
          ...envelope,
          ...message(record),
          text,
          ...(attached ? { attachments: [attached], contract: 'attachment-v1' } : {}),
          continuous,
          displayed: await displayed(client, claim, grant.conversationId),
        });
      // Audio is never submitted again while the previous call may still be accepted.
      const inFlight = () => voice ? Math.max(0, Math.ceil(envelope.deadline - envelope.issued - (performance.now() - began))) : 0;

      if (sent.status === 400) {
        const earlier = await undoDispatch(client, claim);
        if (!last) {
          return later(0, true, true);
        }
        return earlier > 0 ? abandon() : settle({ parts: [UNPROCESSED_REPLY], outcome: 'fixed' });
      }
      if (sent.status === 409) {
        await undoDispatch(client, claim);
        return later(BUSY_DELAY_MS, true);
      }
      if (sent.status === 410) {
        // Gone on the first dispatch: nothing ran there, so once it starts over on a new grant.
        if (record.count !== 1 || record.restarted) {
          return abandon();
        }
        // Nothing ran there, but a closed grant is not replaced.
        if (await bound()) {
          await undoDispatch(client, claim);
          return refused();
        }
        const moved = await detach(client, claim);
        await undoDispatch(client, claim);
        if (!moved) {
          return refused();
        }
        await client.query(`UPDATE whatsapp_events SET dispatch_restarted=true
          WHERE organization_id=$1 AND installation_id=$2 AND id=$3`, [...key(claim), claim.eventId]);
        return later(0, true);
      }
      // The customer boundary: not accepted, and the thread stays where it is.
      if (sent.status === 423) {
        await undoDispatch(client, claim);
        return refused();
      }
      if (sent.json === undefined) {
        return [0, 403, 408, 429].includes(sent.status) || sent.status >= 500 || sent.status < 300 ? unresolved(inFlight()) : abandon();
      }
      const parsed = sendReply.safeParse(sent.json);
      if (!parsed.success) {
        return unresolved(inFlight());
      }
      if ('failed' in parsed.data) {
        if (file && parsed.data.failed === 'unavailable') {
          return unresolved(BUSY_DELAY_MS);
        }
        // Accepted turns replay first, so this one was not: our own row says what happened to the file.
        if (file && parsed.data.failed === 'attachments') {
          if (await bound()) {
            return refused();
          }
          const open = await threadUploadGrant(claim, false);
          if (!open) {
            return abandon();
          }
          const row = await lookupUpload(open, claim.requestId);
          return !row || row.gone || row.state === 'received' ? refuse(FILE_EXPIRED_REPLY) : busy();
        }
        return voice && Object.hasOwn(voiceFailures, parsed.data.failed) ? refuse(voiceFailures[parsed.data.failed]!) : abandon();
      }
      return deliver(grant, parsed.data);
    });

    try {
      return await turn();
    } finally {
      if (voice && 'wav' in voice) {
        voice.wav.fill(0);
      }
    }
  } finally {
    lease?.stop();
  }
}
