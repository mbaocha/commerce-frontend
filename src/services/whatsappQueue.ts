// ADR-012 Phase 6 (6C-1): claims, leases, settlement, sending, expiry and key rotation over the
// transport tables. Lock order: the claim capacity lock (claim transactions only), then thread,
// then events, then deliveries. Workers never take the ingress advisory locks.
import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';

import type { PoolClient } from 'pg';

import { connection } from '@/libs/DB';

import { assistanceConfigured, assistanceOff } from './chatAssistance';
import { auditInsert, auditTime, grantTarget } from './customerBinding';
import { getWhatsappEndpoint } from './whatsappEndpoints';
import type { FileContent, InboundContent, Status } from './whatsappIngress';
import { boundLiveness, verificationLink } from './whatsappLinks';
import type { MetaClient, SendOutcome } from './whatsappMeta';
import { type Controls, nativeControls, outgoing, PART_NOT_SENT_REPLY, verificationChoices } from './whatsappOutgoing';
import type { DataKeys, Scope } from './whatsappSecrets';
import { addressAad, contentAad, dataKeys, decrypt, digest, digests, encrypt, signal } from './whatsappSecrets';

const LEASE_SECONDS = 60;
const SEND_MARGIN_SECONDS = 15;
const GATE_DELAY_MS = 30_000;
export const ATTEMPTS = 5;
export const WORKER_LIMITS = { total: 4, perEndpoint: 2 };
export type WorkerLimits = typeof WORKER_LIMITS;

// Exponential, from five seconds up to five minutes.
const backoff = (attempts: number) => Math.min(5000 * 2 ** attempts, 300_000);

export async function transaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await connection.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {
      broken = true;
    });
    throw error;
  } finally {
    client.release(broken);
  }
}

export const key = (row: Scope) => [row.organizationId, row.installationId];

// True when the thread is still live. Held until the transaction ends.
export async function lockThread(client: PoolClient, scope: Scope, threadId: string, skip = false) {
  const { rows: [row] } = await client.query<{ retired: boolean }>(`
    SELECT retired_at IS NOT NULL AS retired FROM whatsapp_threads
    WHERE organization_id=$1 AND installation_id=$2 AND id=$3 FOR NO KEY UPDATE ${skip ? 'SKIP LOCKED' : ''}`, [...key(scope), threadId]);
  return row ? !row.retired : false;
}

const expireEventSql = `UPDATE whatsapp_events SET state='expired', outcome=$3::text, content=NULL, content_key_id=NULL,
  lease_token=NULL, lease_until=NULL, settled_at=clock_timestamp()
  WHERE organization_id=$1 AND installation_id=$2 AND state IN ('pending','claimed')`;

// Charges an event's claim: it waits for the backoff, or fails with the reason once out of attempts.
const chargeAttempt = (reason: 'attempts' | 'unreadable') => `
  state=CASE WHEN attempts + 1 >= ${ATTEMPTS} THEN 'failed' ELSE 'pending' END,
  outcome=CASE WHEN attempts + 1 >= ${ATTEMPTS} THEN '${reason}' END,
  content=CASE WHEN attempts + 1 >= ${ATTEMPTS} THEN NULL ELSE content END,
  content_key_id=CASE WHEN attempts + 1 >= ${ATTEMPTS} THEN NULL ELSE content_key_id END,
  settled_at=CASE WHEN attempts + 1 >= ${ATTEMPTS} THEN clock_timestamp() END,
  available_at=clock_timestamp() + LEAST(interval '5 seconds' * 2 ^ (attempts + 1), interval '5 minutes'),
  attempts=attempts + 1, lease_token=NULL, lease_until=NULL`;

// Events that ran out of attempts, reported once the change has committed.
function signalFailed(reason: 'attempts' | 'unreadable', rows: { state: string }[]) {
  const count = rows.filter(row => row.state === 'failed').length;
  if (count) {
    signal('whatsapp_event_failed', { reason, count }, 'error');
  }
}

const finalize = `content=NULL, content_key_id=NULL, final_at=COALESCE(final_at, clock_timestamp())`;

// An identity change retires the thread: nothing unsent on it may still be used.
export async function expireThread(client: PoolClient, scope: Scope, threadId: string) {
  await client.query(`${expireEventSql} AND thread_id=$4`, [...key(scope), 'thread_retired', threadId]);
  await client.query(`
    UPDATE whatsapp_deliveries SET state='expired', lease_token=NULL, lease_until=NULL, ${finalize}
    WHERE organization_id=$1 AND installation_id=$2 AND thread_id=$3 AND state='pending'`, [...key(scope), threadId]);
}

// ---- Delivery status (ingress) ----

// Only inside the resolved endpoint: by provider id, else by the echoed delivery id.
export async function findDelivery(client: PoolClient, keys: DataKeys, status: Status) {
  const ids = digests(keys, status, 'message', status.messageId);
  const { rows: [known] } = await client.query<{ id: string }>(`
    SELECT id FROM whatsapp_deliveries WHERE organization_id=$1 AND installation_id=$2 AND provider_digest=ANY($3)`, [...key(status), ids]);
  if (known) {
    return known.id;
  }
  if (!status.callbackId || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(status.callbackId)) {
    return null;
  }
  const { rows: [echoed] } = await client.query<{ id: string }>(`
    SELECT id FROM whatsapp_deliveries WHERE organization_id=$1 AND installation_id=$2 AND id=$3
      AND (provider_digest IS NULL OR provider_digest=ANY($4))`, [...key(status), status.callbackId, ids]);
  return echoed?.id ?? null;
}

const advancesFrom: Record<Status['status'], string[]> = {
  sent: ['pending', 'sending', 'unknown', 'accepted'],
  delivered: ['pending', 'sending', 'unknown', 'accepted', 'sent', 'failed', 'expired'],
  read: ['pending', 'sending', 'unknown', 'accepted', 'sent', 'failed', 'expired', 'delivered'],
  failed: ['pending', 'sending', 'unknown', 'accepted', 'sent'],
};

// The lease token is left alone, so a late send response still matches its row.
export async function applyStatus(client: PoolClient, status: Status, id: string) {
  const { rows: [row] } = await client.query<{ state: string }>(`
    SELECT state FROM whatsapp_deliveries WHERE organization_id=$1 AND installation_id=$2 AND id=$3 FOR UPDATE`, [...key(status), id]);
  if (!row) {
    return;
  }
  // Meta's times are evidence even when the state does not move; the earliest is kept.
  if (status.status === 'delivered' || status.status === 'read') {
    const column = status.status === 'read' ? 'read_at' : 'delivered_at';
    await client.query(`UPDATE whatsapp_deliveries SET ${column}=LEAST(${column}, $4::timestamptz)
      WHERE organization_id=$1 AND installation_id=$2 AND id=$3`, [...key(status), id, status.at]);
  }
  if (advancesFrom[status.status].includes(row.state)) {
    await client.query(`UPDATE whatsapp_deliveries SET state=$4, error_code=COALESCE($5, error_code), ${finalize}
      WHERE organization_id=$1 AND installation_id=$2 AND id=$3`, [...key(status), id, status.status, status.status === 'failed' ? status.code : null]);
  }
}

// ---- Events (6C-2 builds on these) ----

export type EventClaim = Scope & {
  threadId: string;
  eventId: string;
  leaseToken: string;
  requestId: string;
  content: InboundContent;
  sentAt: Date;
  // Attempts already charged when the claim was made.
  attempts: number;
};

// A dispatch that may have reached Core and that nothing has since cleared. It blocks its thread.
const clearing = (row: string) => `${row}.state='done' AND ${row}.outcome IN ('replied','abandoned')`;
export const uncleared = (row: string) => `
  ${row}.dispatch_count > 0 AND NOT COALESCE(${clearing(row)}, false)
  AND NOT EXISTS (SELECT 1 FROM whatsapp_events AS cleared WHERE cleared.organization_id=${row}.organization_id
    AND cleared.installation_id=${row}.installation_id AND cleared.thread_id=${row}.thread_id
    AND cleared.seq > ${row}.seq AND ${clearing('cleared')})`;

// UUIDv5 over the endpoint and the message digest: the same for every claim of one message.
function requestId(scope: Scope, messageDigest: string) {
  const hash = createHash('sha1')
    .update(Buffer.from('6c1e0c9a2b0d4f7e9d3a5b7c1d2e3f40', 'hex'))
    .update(`${scope.organizationId}:${scope.installationId}:${messageDigest}`)
    .digest()
    .subarray(0, 16);
  hash[6] = (hash[6]! & 0x0F) | 0x50;
  hash[8] = (hash[8]! & 0x3F) | 0x80;
  return hash.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})/u, '$1-$2-$3-$4-');
}

// Claimed events and sends in progress, the concurrency the limits bound.
const inFlight = `(
  SELECT organization_id, installation_id FROM whatsapp_events WHERE state='claimed' AND lease_until > clock_timestamp()
  UNION ALL
  SELECT organization_id, installation_id FROM whatsapp_deliveries WHERE state='sending' AND lease_until > clock_timestamp()
)`;

// The total limit is $first, the per-endpoint limit the parameter after it.
const capacity = (row: string, first: number) => `
  (SELECT count(*) FROM ${inFlight} AS busy) < $${first}
  AND (SELECT count(*) FROM ${inFlight} AS busy
       WHERE busy.organization_id=${row}.organization_id AND busy.installation_id=${row}.installation_id) < $${first + 1}`;

// A claim counts what is in flight and then adds to it, so claims of events and of deliveries, in
// every process, take turns. Taken before any row lock and held only until the claim commits; the
// count is in a later statement, which therefore sees the claims already made. No lock in a claim
// transaction is waited for longer than five seconds; a timeout rolls the claim back.
const lockCapacity = async (client: PoolClient) => {
  await client.query('SELECT set_config(\'lock_timeout\', \'5000ms\', true)');
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended(\'whatsapp:claim-capacity\', 0))');
};

// Content whose key is not configured is sealed: it is not claimed, so it costs no attempt, and it
// waits for the key or for age expiry. $param is the list of configured content key ids.
const readableEvent = (param: number) => `(e.content_key_id IS NULL OR e.content_key_id = ANY($${param}))`;

const readableDelivery = (param: number) => `(d.content_key_id = ANY($${param}) AND t.address_key_id = ANY($${param}))`;

// A voice or file turn holds its slot for the download, the decode or inspection and Core, so together they may not
// take them all.
const MEDIA_IN_FLIGHT = 2;

const claimableEvent = `
  e.kind='message' AND e.state='pending' AND e.available_at <= clock_timestamp()
  AND e.received_at > clock_timestamp() - interval '24 hours' AND e.sent_at > clock_timestamp() - interval '24 hours'
  AND NOT EXISTS (SELECT 1 FROM whatsapp_events AS earlier WHERE earlier.organization_id=e.organization_id
    AND earlier.installation_id=e.installation_id AND earlier.thread_id=e.thread_id
    AND (earlier.state='claimed' OR (earlier.state='pending' AND earlier.seq < e.seq)))
  AND NOT EXISTS (SELECT 1 FROM whatsapp_deliveries AS unfinished WHERE unfinished.organization_id=e.organization_id
    AND unfinished.installation_id=e.installation_id AND unfinished.thread_id=e.thread_id AND unfinished.state='sending')
  AND (e.content_type NOT IN ('audio','file') OR (SELECT count(*) FROM whatsapp_events AS media
    WHERE media.state='claimed' AND media.lease_until > clock_timestamp() AND media.content_type IN ('audio','file')) < ${MEDIA_IN_FLIGHT})`;

type Candidate = Scope & { threadId: string; id: string };

export async function claimEvent(limits: WorkerLimits = WORKER_LIMITS): Promise<EventClaim | null> {
  const keys = await dataKeys();
  const configured = keys.content.map(item => item.id);
  await reapLeases();
  const { rows } = await connection.query<Candidate>(`
    SELECT e.organization_id AS "organizationId", e.installation_id AS "installationId", e.thread_id AS "threadId", e.id
    FROM whatsapp_events e WHERE ${claimableEvent} AND ${capacity('e', 1)} AND ${readableEvent(3)}
    ORDER BY e.seq LIMIT 20`, [limits.total, limits.perEndpoint, configured]);
  for (const candidate of rows) {
    let unreadable: { state: string }[] = [];
    const claim = await transaction(async (client) => {
      await lockCapacity(client);
      // The thread before its rows, so a claim and an identity change cannot interleave.
      if (!await lockThread(client, candidate, candidate.threadId, true)) {
        return null;
      }
      const leaseToken = randomUUID();
      const { rows: [event] } = await client.query(`
        UPDATE whatsapp_events AS e SET state='claimed', lease_token=$4, lease_until=clock_timestamp() + make_interval(secs => $5)
        WHERE e.organization_id=$1 AND e.installation_id=$2 AND e.id=$3 AND ${claimableEvent} AND ${capacity('e', 6)}
          AND ${readableEvent(8)}
        RETURNING message_digest AS "messageDigest", content_type AS "contentType", content, content_key_id AS "keyId", sent_at AS "sentAt", attempts`, [...key(candidate), candidate.id, leaseToken, LEASE_SECONDS, limits.total, limits.perEndpoint, configured]);
      if (!event) {
        return null;
      }
      let content: EventClaim['content'] = { type: 'unsupported' };
      try {
        if (event.contentType === 'text') {
          content = { type: 'text', text: decrypt(keys.content, event.keyId, contentAad('events', candidate, candidate.id), event.content) };
        } else if (event.contentType === 'audio' || event.contentType === 'file') {
          content = { ...JSON.parse(decrypt(keys.content, event.keyId, contentAad('events', candidate, candidate.id), event.content)), type: event.contentType };
        }
      } catch {
        // Committed, so that an unreadable row cannot hold its place ahead of the readable ones.
        ({ rows: unreadable } = await client.query(`UPDATE whatsapp_events SET ${chargeAttempt('unreadable')}
          WHERE organization_id=$1 AND installation_id=$2 AND id=$3 AND lease_token=$4 RETURNING state`, [...key(candidate), candidate.id, leaseToken]));
        signal('whatsapp_event_unreadable', {}, 'error');
        return null;
      }
      return {
        organizationId: candidate.organizationId,
        installationId: candidate.installationId,
        threadId: candidate.threadId,
        eventId: candidate.id,
        leaseToken,
        requestId: requestId(candidate, event.messageDigest),
        content,
        sentAt: event.sentAt as Date,
        attempts: event.attempts as number,
      };
    });
    signalFailed('unreadable', unreadable);
    if (claim) {
      // Checked after the claim committed, which closes the race with disable.
      if (await getWhatsappEndpoint(claim) && assistanceOff(claim.organizationId)) {
        return claim;
      }
      await releaseEvent(claim, GATE_DELAY_MS);
    }
  }
  return null;
}

export async function renewEvent(claim: EventClaim, seconds = LEASE_SECONDS) {
  const { rowCount } = await connection.query(`
    UPDATE whatsapp_events SET lease_until=clock_timestamp() + make_interval(secs => $5)
    WHERE organization_id=$1 AND installation_id=$2 AND id=$3 AND lease_token=$4 AND state='claimed'
      AND lease_until > clock_timestamp()`, [...key(claim), claim.eventId, claim.leaseToken, seconds]);
  return Boolean(rowCount);
}

// ADR-012 6F-2: a file event records what its turn has already done, so a later claim does not repeat it.
export async function keepContent(querier: Pick<PoolClient, 'query'>, claim: EventClaim, content: FileContent) {
  const keys = await dataKeys();
  const { type: _, ...kept } = content;
  const { rowCount } = await querier.query(`
    UPDATE whatsapp_events SET content=$5, content_key_id=$6
    WHERE organization_id=$1 AND installation_id=$2 AND id=$3 AND lease_token=$4 AND state='claimed'
      AND lease_until > clock_timestamp()`, [...key(claim), claim.eventId, claim.leaseToken, encrypt(keys.content[0], contentAad('events', claim, claim.eventId), JSON.stringify(kept)), keys.content[0].id]);
  return Boolean(rowCount);
}

// Waiting is not an attempt; an unresolved or refused call is charged, and backs off instead.
export async function releaseEvent(claim: EventClaim, delayMs: number, charge = false) {
  const released = await transaction(async (client) => {
    if (!await lockThread(client, claim, claim.threadId)) {
      await client.query(`${expireEventSql} AND id=$4 AND lease_token=$5`, [...key(claim), 'thread_retired', claim.eventId, claim.leaseToken]);
      return [];
    }
    const set = charge
      ? chargeAttempt('attempts')
      : 'state=\'pending\', lease_token=NULL, lease_until=NULL, available_at=clock_timestamp() + make_interval(secs => $5)';
    const { rows, rowCount } = await client.query<{ state: string }>(`
      UPDATE whatsapp_events SET ${set}
      WHERE organization_id=$1 AND installation_id=$2 AND id=$3 AND lease_token=$4 AND state='claimed'
      RETURNING state`, [...key(claim), claim.eventId, claim.leaseToken, ...(charge ? [] : [delayMs / 1000])]);
    // A charged release may also have to wait: the later of the backoff and `delayMs`.
    if (charge && delayMs > 0 && rowCount) {
      await client.query(`
        UPDATE whatsapp_events SET available_at=GREATEST(available_at, clock_timestamp() + make_interval(secs => $4))
        WHERE organization_id=$1 AND installation_id=$2 AND id=$3 AND state='pending'`, [...key(claim), claim.eventId, delayMs / 1000]);
    }
    return rows;
  });
  signalFailed('attempts', released);
}

// An interactive delivery's content starts with this; a plain part has every NUL stripped.
const INTERACTIVE = '\0i:';
type Interactive = Controls & { body: string; ids: string[] };

// The best place to end a part of `text`: a blank line, else a newline, else a space, in the second
// half of the limit; else the last of them anywhere, so no word that fits a part is cut.
function breakAt(text: string, limit: number) {
  const found = ['\n\n', '\n', ' '].map(separator => ({ at: text.lastIndexOf(separator, limit), skip: separator.length }));
  return found.find(({ at }) => at >= limit / 2)
    ?? found.filter(({ at }) => at >= 0).sort((a, b) => b.at - a.at)[0];
}

// Split only above the limit. Only a single token longer than the limit is cut.
export function splitText(text: string, limit = 4096) {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const boundary = breakAt(rest, limit);
    let end = boundary?.at ?? limit;
    if (!boundary && (rest.codePointAt(end - 1) ?? 0) > 0xFFFF) {
      end -= 1;
    }
    parts.push(rest.slice(0, end));
    rest = rest.slice(end + (boundary?.skip ?? 0));
  }
  parts.push(rest);
  return parts.filter(part => part.trim());
}

export type Settlement = { failed: string } | {
  parts: string[];
  // Only 'replied' and 'abandoned' clear a dispatch. Only 'replied' says Core answered this message:
  // the next one relies on it, so every caller says which.
  outcome: 'replied' | 'fixed' | 'notice' | 'abandoned';
  // For a Core reply: its ordinal in the conversation, and whether Core lets it be sent.
  reply?: { ordinal: number; withhold: unknown; presentation?: unknown };
  // Fixed texts carrying a link, stored as written after the parts. They are not what Core said.
  after?: string[];
  // Controls for a fixed reply.
  presentation?: unknown;
  // The privacy notice, sent ahead of the first reply and again only when its version changes.
  notice?: { version: string; text: string };
};

// In the caller's transaction. False means the caller MUST roll it back.
export async function settleEvent(tx: PoolClient, claim: EventClaim, result: Settlement) {
  const keys = await dataKeys();
  if (!await lockThread(tx, claim, claim.threadId)) {
    return false;
  }
  const failed = 'failed' in result;
  const { rowCount } = await tx.query(`
    UPDATE whatsapp_events SET state=$5, outcome=$6, content=NULL, content_key_id=NULL,
      lease_token=NULL, lease_until=NULL, settled_at=clock_timestamp()
    WHERE organization_id=$1 AND installation_id=$2 AND id=$3 AND lease_token=$4 AND state='claimed'
      AND lease_until > clock_timestamp()`, [...key(claim), claim.eventId, claim.leaseToken, failed ? 'failed' : 'done', failed ? result.failed : result.outcome]);
  if (!rowCount) {
    return false;
  }
  if (failed) {
    return true;
  }
  const deliveries: { text: string; ordinal: number | null; unaltered: boolean; controls?: Controls | null }[] = [];
  if (result.notice) {
    const { rowCount: due } = await tx.query(`
      UPDATE whatsapp_threads SET notice_version=$4
      WHERE organization_id=$1 AND installation_id=$2 AND id=$3 AND notice_version IS DISTINCT FROM $4`, [...key(claim), claim.threadId, result.notice.version]);
    if (due) {
      // No reply ordinal: it is not part of what Core said.
      for (const text of splitText(outgoing(result.notice.text).text)) {
        deliveries.push({ text, ordinal: null, unaltered: false });
      }
    }
  }
  const reply = result.reply;
  for (const part of result.parts) {
    const checked = outgoing(part, reply && { withhold: reply.withhold });
    const clean = checked.text.replaceAll('\0', '');
    const unaltered = checked.unaltered && clean === checked.text;
    const texts = splitText(clean);
    // Controls only on a Core reply that the customer receives whole, as Core wrote it.
    const controls = reply?.withhold === false && unaltered && texts.length === 1 && texts[0] === clean
      ? nativeControls(clean, reply.presentation)
      : !reply && texts.length === 1 ? nativeControls(clean, result.presentation) : null;
    for (const text of texts) {
      deliveries.push({ text, ordinal: reply?.ordinal ?? null, unaltered, controls });
    }
  }
  for (const text of result.after ?? []) {
    deliveries.push({ text, ordinal: null, unaltered: false });
  }
  // A blank reply has nothing to send, yet older controls must stop being current.
  const unsent = reply && !deliveries.some(delivery => delivery.ordinal === reply.ordinal);
  for (const [part, delivery] of deliveries.entries()) {
    const id = randomUUID();
    const content = delivery.controls
      ? INTERACTIVE + JSON.stringify({ ...delivery.controls, body: delivery.text, ids: delivery.controls.labels.map((_, index) => `c1.${id}.${index}`) } satisfies Interactive)
      : delivery.text;
    await tx.query(`
      INSERT INTO whatsapp_deliveries(organization_id,installation_id,id,event_id,thread_id,part,content,content_key_id,reply_ordinal,unaltered)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [...key(claim), id, claim.eventId, claim.threadId, part, encrypt(keys.content[0], contentAad('deliveries', claim, id), content), keys.content[0].id, delivery.ordinal, delivery.unaltered]);
  }
  if (unsent) {
    await tx.query(`
      INSERT INTO whatsapp_deliveries(organization_id,installation_id,id,event_id,thread_id,part,state,final_at,reply_ordinal,unaltered)
      VALUES($1,$2,$3,$4,$5,$6,'expired',clock_timestamp(),$7,false)`, [...key(claim), randomUUID(), claim.eventId, claim.threadId, deliveries.length, reply.ordinal]);
  }
  return true;
}

// ---- Deliveries ----

export type DeliveryClaim = Scope & { deliveryId: string; eventId: string; threadId: string; leaseToken: string };

const claimableDelivery = `
  d.state='pending' AND d.available_at <= clock_timestamp() AND d.created_at > clock_timestamp() - interval '24 hours'
  AND NOT EXISTS (SELECT 1 FROM whatsapp_deliveries AS other
    JOIN whatsapp_events AS before ON before.organization_id=other.organization_id
      AND before.installation_id=other.installation_id AND before.id=other.event_id
    WHERE other.organization_id=d.organization_id AND other.installation_id=d.installation_id
      AND other.thread_id=d.thread_id AND other.state IN ('pending','sending')
      AND (before.seq, other.part) < (e.seq, d.part))
  AND NOT EXISTS (SELECT 1 FROM whatsapp_events AS turn WHERE turn.organization_id=d.organization_id
    AND turn.installation_id=d.installation_id AND turn.thread_id=d.thread_id
    AND turn.state='claimed' AND turn.lease_until > clock_timestamp())`;

const deliveryFrom = `whatsapp_deliveries d JOIN whatsapp_events e
  ON e.organization_id=d.organization_id AND e.installation_id=d.installation_id AND e.id=d.event_id
  JOIN whatsapp_threads t
  ON t.organization_id=d.organization_id AND t.installation_id=d.installation_id AND t.id=d.thread_id`;

// The grant a queued Core reply would be sent under.
const replyGrant = `
  SELECT g.conversation_id AS "conversationId", g.actor_id AS "actorId", g.customer_binding_id AS "bindingId",
    g.link_id AS "linkId", g.session_ciphertext AS sealed, g.revoked_at IS NOT NULL AS revoked,
    g.installation_revision IS DISTINCT FROM i.revision AS stale, c.state='active' AS standing,
    b.binding_id IS NULL OR b.binding_id IS DISTINCT FROM g.customer_binding_id AS closed
  FROM whatsapp_deliveries d
  JOIN whatsapp_events e ON e.organization_id=d.organization_id AND e.installation_id=d.installation_id AND e.id=d.event_id
  JOIN chat_conversation_bindings b ON b.organization_id=e.organization_id AND b.conversation_id=e.dispatch_conversation_id
  LEFT JOIN chat_visitor_grants g ON g.organization_id=e.organization_id AND g.conversation_id=e.dispatch_conversation_id
    AND g.actor_id=e.dispatch_actor_id
  LEFT JOIN chat_installations i ON i.organization_id=g.organization_id AND i.id=g.installation_id
  LEFT JOIN customer_identity_bindings c ON c.organization_id=g.organization_id AND c.id=g.customer_binding_id
  WHERE d.organization_id=$1 AND d.installation_id=$2 AND d.id=$3 AND d.reply_ordinal IS NOT NULL`;

type ReplyGrant = {
  conversationId: string;
  actorId: string;
  bindingId: string | null;
  linkId: string | null;
  sealed: string | null;
  revoked: boolean;
  stale: boolean;
  standing: boolean | null;
  closed: boolean;
};

// Said once for each suspension: the delivery takes the id of the verification that lapsed, and goes
// ahead of the reply's parts so their expiry does not take it too.
async function partNotSent(client: PoolClient, claim: Scope & { threadId: string; eventId: string }, grant: ReplyGrant) {
  // Asked first: a new link would supersede the one the customer already holds.
  const { rowCount: said } = await client.query(
    'SELECT 1 FROM whatsapp_deliveries WHERE organization_id=$1 AND installation_id=$2 AND (id=$3 OR (event_id=$4 AND part=-1))',
    [...key(claim), grant.linkId, claim.eventId],
  );
  if (said) {
    return;
  }
  const url = await verificationLink(client, claim, grant, grant.bindingId);
  const content = (await dataKeys()).content[0];
  const id = grant.linkId!;
  await client.query(`
    INSERT INTO whatsapp_deliveries(organization_id,installation_id,id,event_id,thread_id,part,content,content_key_id,unaltered)
    VALUES($1,$2,$3,$4,$5,-1,$6,$7,false) ON CONFLICT DO NOTHING`, [...key(claim), id, claim.eventId, claim.threadId, encrypt(content, contentAad('deliveries', claim, id), `${PART_NOT_SENT_REPLY}\n\n${verificationChoices(url)}`), content.id]);
}

export async function claimDelivery(limits: WorkerLimits = WORKER_LIMITS): Promise<DeliveryClaim | null> {
  const configured = (await dataKeys()).content.map(item => item.id);
  const { rows } = await connection.query<Candidate & { eventId: string }>(`
    SELECT d.organization_id AS "organizationId", d.installation_id AS "installationId", d.thread_id AS "threadId",
      d.event_id AS "eventId", d.id
    FROM ${deliveryFrom} WHERE ${claimableDelivery} AND ${capacity('d', 1)} AND ${readableDelivery(3)}
    ORDER BY e.seq, d.part LIMIT 20`, [limits.total, limits.perEndpoint, configured]);
  for (const candidate of rows) {
    // Whether the sign-in still stands is asked over the network, before any lock.
    const { rows: [held] } = await connection.query<ReplyGrant>(replyGrant, [...key(candidate), candidate.id]);
    const liveness = held?.bindingId && !held.closed && !held.revoked && !held.stale && held.standing
      ? await boundLiveness(candidate.organizationId, held.linkId!, held.sealed!, held.bindingId)
      : null;
    if (liveness === 'unavailable') {
      continue;
    }
    const claim = await transaction(async (client) => {
      await lockCapacity(client);
      if (!await lockThread(client, candidate, candidate.threadId, true)) {
        return null;
      }
      const { rows: [delivery] } = await client.query(`
        SELECT
          EXISTS (SELECT 1 FROM whatsapp_deliveries AS part WHERE part.organization_id=d.organization_id
            AND part.installation_id=d.installation_id AND part.event_id=d.event_id AND part.part < d.part
            AND part.state IN ('failed','unknown','expired')) AS predecessor,
          COALESCE((SELECT max(inbound.sent_at) FROM whatsapp_events AS inbound
            WHERE inbound.organization_id=d.organization_id AND inbound.installation_id=d.installation_id
              AND inbound.thread_id=d.thread_id AND inbound.kind='message') > clock_timestamp() - interval '24 hours', false) AS open
        FROM ${deliveryFrom} WHERE d.organization_id=$1 AND d.installation_id=$2 AND d.id=$3 AND ${claimableDelivery}
          AND ${capacity('d', 4)} AND ${readableDelivery(6)}
        FOR UPDATE OF d`, [...key(candidate), candidate.id, limits.total, limits.perEndpoint, configured]);
      if (!delivery) {
        return null;
      }
      // A part carrying a Core reply is not sent once its conversation is closed to the grant of the
      // dispatched conversation and actor, or that grant may no longer act for its customer. A thread
      // grant with no binding is closed by any record. Fixed notices have no reply ordinal. Its own
      // statement, after the thread lock; locks neither.
      const { rows: [grant] } = await client.query<ReplyGrant>(replyGrant, [...key(candidate), candidate.id]);
      const detached = !!grant && (grant.closed || (!!grant.bindingId && (grant.revoked || !grant.standing)));
      const suspended = !!grant?.bindingId && !detached && (grant.stale || liveness === 'lapsed');
      // Verified again, or first bound, since it was asked: look again.
      if (grant?.bindingId && !detached && !suspended && (grant.linkId !== held?.linkId || liveness !== 'live')) {
        return null;
      }
      const reason = delivery.predecessor ? 'predecessor' : !delivery.open ? 'window_closed' : detached || suspended ? 'bound' : null;
      if (suspended && reason === 'bound') {
        await partNotSent(client, candidate, grant);
      }
      if (reason) {
        await client.query(`UPDATE whatsapp_deliveries SET state='expired', lease_token=NULL, lease_until=NULL, ${finalize}
          WHERE organization_id=$1 AND installation_id=$2 AND id=$3`, [...key(candidate), candidate.id]);
        signal('whatsapp_delivery_expired', { reason });
        return null;
      }
      const leaseToken = randomUUID();
      await client.query(`UPDATE whatsapp_deliveries SET state='sending', lease_token=$4,
        lease_until=clock_timestamp() + make_interval(secs => $5) WHERE organization_id=$1 AND installation_id=$2 AND id=$3`, [...key(candidate), candidate.id, leaseToken, LEASE_SECONDS]);
      return {
        organizationId: candidate.organizationId,
        installationId: candidate.installationId,
        threadId: candidate.threadId,
        eventId: candidate.eventId,
        deliveryId: candidate.id,
        leaseToken,
      };
    });
    if (claim) {
      return claim;
    }
  }
  return null;
}

type Outcome = Exclude<SendOutcome, { kind: 'aborted' }> | { kind: 'put_back'; delayMs: number };

// Applies the delivery state table to the row this send claimed.
export async function recordOutcome(claim: DeliveryClaim, outcome: Outcome) {
  const keys = outcome.kind === 'accepted' ? await dataKeys() : null;
  return transaction(async (client) => {
    const live = await lockThread(client, claim, claim.threadId);
    const { rows: [row] } = await client.query<{ state: string; attempts: number }>(`
      SELECT state, attempts FROM whatsapp_deliveries
      WHERE organization_id=$1 AND installation_id=$2 AND id=$3 AND lease_token=$4 FOR UPDATE`, [...key(claim), claim.deliveryId, claim.leaseToken]);
    if (!row) {
      return null;
    }
    const where = 'WHERE organization_id=$1 AND installation_id=$2 AND id=$3';
    const target = [...key(claim), claim.deliveryId];
    const settle = async (state: string, code: number | null, attempts = row.attempts) => {
      await client.query(`UPDATE whatsapp_deliveries SET state=$4, error_code=$5, attempts=$6,
        lease_token=NULL, lease_until=NULL, ${finalize} ${where}`, [...target, state, code, attempts]);
      return state;
    };
    const pending = row.state === 'sending' || row.state === 'unknown';
    if (outcome.kind === 'accepted') {
      // A status may have moved the row already: then only the provider id is new.
      await client.query(`UPDATE whatsapp_deliveries SET provider_digest=COALESCE(provider_digest, $4),
        provider_key_id=COALESCE(provider_key_id, $5), accepted_at=COALESCE(accepted_at, clock_timestamp()) ${where}`, [...target, digest(keys!.digest[0], claim, 'message', outcome.messageId), keys!.digest[0].id]);
      return pending ? settle('accepted', null) : row.state;
    }
    if (!pending) {
      return row.state;
    }
    if (outcome.kind === 'unknown') {
      if (row.state !== 'sending') {
        return row.state;
      }
      await client.query(`UPDATE whatsapp_deliveries SET state='unknown', error_code=$4, ${finalize} ${where}`, [...target, outcome.code]);
      return 'unknown';
    }
    if (outcome.kind === 'failed') {
      return settle('failed', outcome.code);
    }
    if (outcome.kind === 'window_closed') {
      return settle('expired', outcome.code);
    }
    // Retry or put back: proven unsent. After the lease expired it is not tried again.
    if (row.state === 'unknown') {
      return settle('failed', outcome.kind === 'retry' ? outcome.code : null);
    }
    if (!live) {
      return settle('expired', null);
    }
    const attempts = row.attempts + (outcome.kind === 'retry' ? 1 : 0);
    if (attempts >= ATTEMPTS) {
      return settle('failed', outcome.kind === 'retry' ? outcome.code : null, attempts);
    }
    await client.query(`UPDATE whatsapp_deliveries SET state='pending', attempts=$4, lease_token=NULL, lease_until=NULL,
      available_at=clock_timestamp() + make_interval(secs => $5) ${where}`, [...target, attempts, ('delayMs' in outcome ? outcome.delayMs : backoff(attempts)) / 1000]);
    return 'pending';
  });
}

// 'sending' committed with the claim, so a crash from here on is never resent.
export async function sendDelivery(claim: DeliveryClaim, meta: MetaClient) {
  const putBack = () => recordOutcome(claim, { kind: 'put_back', delayMs: GATE_DELAY_MS });
  // Checked after the claim, which closes the race with disable.
  const endpoint = await getWhatsappEndpoint(claim);
  if (!endpoint || !assistanceOff(claim.organizationId)) {
    return putBack();
  }
  let message: Pick<Parameters<MetaClient['send']>[0], 'address' | 'text' | 'controls'>;
  try {
    const keys = await dataKeys();
    const { rows: [row] } = await connection.query(`
      SELECT d.content, d.content_key_id AS "contentKey", d.attempts, t.address, t.address_key_id AS "addressKey", t.user_digest AS "userDigest"
      FROM whatsapp_deliveries d JOIN whatsapp_threads t
        ON t.organization_id=d.organization_id AND t.installation_id=d.installation_id AND t.id=d.thread_id
      WHERE d.organization_id=$1 AND d.installation_id=$2 AND d.id=$3 AND d.lease_token=$4 AND d.state='sending'
        AND t.retired_at IS NULL AND d.created_at > clock_timestamp() - interval '24 hours'`, [...key(claim), claim.deliveryId, claim.leaseToken]);
    if (!row) {
      return putBack();
    }
    const address = JSON.parse(decrypt(keys.content, row.addressKey, addressAad(claim, row.userDigest), row.address));
    const content = decrypt(keys.content, row.contentKey, contentAad('deliveries', claim, claim.deliveryId), row.content);
    if (content.startsWith(INTERACTIVE)) {
      const { body, ...controls } = JSON.parse(content.slice(INTERACTIVE.length)) as Interactive;
      // Controls are tried once; any later attempt is the body as text.
      message = { address, text: body, controls: row.attempts === 0 ? controls : undefined };
    } else {
      message = { address, text: content };
    }
  } catch {
    signal('whatsapp_send_unreadable', {}, 'error');
    return recordOutcome(claim, { kind: 'retry', code: null });
  }
  const outcome = await meta.send({
    ...message,
    credentialRef: endpoint.credentialRef,
    phoneNumberId: endpoint.phoneNumberId,
    deliveryId: claim.deliveryId,
    // Immediately before the request: the lease must outlast it.
    ready: async () => {
      const { rowCount } = await connection.query(`
        SELECT 1 FROM whatsapp_deliveries WHERE organization_id=$1 AND installation_id=$2 AND id=$3 AND lease_token=$4
          AND state='sending' AND lease_until > clock_timestamp() + make_interval(secs => $5)`, [...key(claim), claim.deliveryId, claim.leaseToken, SEND_MARGIN_SECONDS]);
      return Boolean(rowCount);
    },
  });
  if (outcome.kind === 'aborted') {
    return putBack();
  }
  const state = await recordOutcome(claim, outcome);
  if (state === 'unknown' || state === 'failed') {
    signal(`whatsapp_send_${state}`, 'code' in outcome && outcome.code !== null ? { code: outcome.code } : {}, 'error');
  }
  return state;
}

// ---- Maintenance: runs whatever the assistance, secret or key state ----

const BATCH = 500;

const eventBatch = (where: string) => `(organization_id, installation_id, id) IN (
  SELECT organization_id, installation_id, id FROM whatsapp_events WHERE ${where} LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)`;
const deliveryBatch = (where: string) => `(organization_id, installation_id, id) IN (
  SELECT organization_id, installation_id, id FROM whatsapp_deliveries WHERE ${where} LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)`;

// An expired event lease charges an attempt; an expired send is unknown and is never resent.
export async function reapLeases() {
  const events = await connection.query<{ state: string }>(`
    UPDATE whatsapp_events SET ${chargeAttempt('attempts')}
    WHERE ${eventBatch(`state='claimed' AND lease_until <= clock_timestamp()`)}
    RETURNING state`);
  signalFailed('attempts', events.rows);
  const sends = await connection.query(`
    UPDATE whatsapp_deliveries SET state='unknown', ${finalize}
    WHERE ${deliveryBatch(`state='sending' AND lease_until <= clock_timestamp()`)}`);
  if (sends.rowCount) {
    signal('whatsapp_send_unknown', { count: sends.rowCount }, 'error');
  }
  return { events: events.rowCount ?? 0, sends: sends.rowCount ?? 0 };
}

async function drainBatches(run: () => Promise<number>) {
  let total = 0;
  for (let pass = 0; pass < 200; pass += 1) {
    const rows = await run();
    total += rows;
    if (rows < BATCH) {
      break;
    }
  }
  return total;
}

const expireEvents = (where: string, reason: string) => drainBatches(async () => (await connection.query(`
  UPDATE whatsapp_events SET state='expired', outcome=$1, content=NULL, content_key_id=NULL,
    lease_token=NULL, lease_until=NULL, settled_at=clock_timestamp()
  WHERE ${eventBatch(where)}`, [reason])).rowCount ?? 0);

const expireDeliveries = (where: string) => drainBatches(async () => (await connection.query(`
  UPDATE whatsapp_deliveries SET state='expired', lease_token=NULL, lease_until=NULL, ${finalize}
  WHERE ${deliveryBatch(where)}`)).rowCount ?? 0);

// Events and their deliveries go by age, in any state, deliveries first, oldest first. A dispatch
// that still blocks a live thread is the evidence that it does, so it stays.
async function deleteOld() {
  return drainBatches(() => transaction(async (client) => {
    const { rows } = await client.query<{ organizationId: number; installationId: string; id: string }>(`
      SELECT e.organization_id AS "organizationId", e.installation_id AS "installationId", e.id FROM whatsapp_events e
      WHERE e.received_at <= clock_timestamp() - interval '30 days'
        AND NOT (${uncleared('e')} AND EXISTS (SELECT 1 FROM whatsapp_threads t WHERE t.organization_id=e.organization_id
          AND t.installation_id=e.installation_id AND t.id=e.thread_id AND t.retired_at IS NULL))
      ORDER BY e.seq LIMIT ${BATCH} FOR UPDATE OF e SKIP LOCKED`);
    if (rows.length) {
      const values = [rows.map(row => row.organizationId), rows.map(row => row.installationId), rows.map(row => row.id)];
      const doomed = 'SELECT * FROM unnest($1::int[], $2::uuid[], $3::uuid[])';
      await client.query(`DELETE FROM whatsapp_deliveries WHERE (organization_id, installation_id, event_id) IN (${doomed})`, values);
      await client.query(`DELETE FROM whatsapp_events WHERE (organization_id, installation_id, id) IN (${doomed})`, values);
    }
    return rows.length;
  }));
}

// Revokes the thread grants a condition selects, each with its audit row. `g` is the grant.
export async function revokeThreadGrants(client: Pick<PoolClient, 'query'>, from: string, where: string, values: unknown[] = []) {
  const { rowCount } = await client.query(`
    WITH changed AS (UPDATE chat_visitor_grants AS g SET revoked_at=clock_timestamp() ${from}
      WHERE g.thread_id IS NOT NULL AND g.revoked_at IS NULL AND ${where}
      RETURNING g.organization_id,g.installation_id,g.installation_revision,g.conversation_id,g.actor_id)
    ${auditInsert},'chat_revoked',NULL,jsonb_build_object('principal','system',${grantTarget}),${auditTime}`, values);
  return rowCount ?? 0;
}

// Days without an admitted message before a thread is retired and its address cleared. Events are
// kept for 30 days, so a longer period could not be measured. Owner decision before deployment.
export function threadIdleDays() {
  const value = process.env.WHATSAPP_THREAD_IDLE_DAYS ?? '30';
  const days = Number(value);
  return /^\d{1,2}$/u.test(value) && days >= 1 && days <= 30 ? days : null;
}

const idleThread = `
  t.retired_at IS NULL AND t.created_at <= clock_timestamp() - make_interval(days => $1)
  AND NOT EXISTS (SELECT 1 FROM whatsapp_events e WHERE e.organization_id=t.organization_id AND e.installation_id=t.installation_id
    AND e.thread_id=t.id AND (e.state IN ('pending','claimed')
      OR (e.kind='message' AND e.received_at > clock_timestamp() - make_interval(days => $1))))
  AND NOT EXISTS (SELECT 1 FROM whatsapp_deliveries d WHERE d.organization_id=t.organization_id AND d.installation_id=t.installation_id
    AND d.thread_id=t.id AND d.state IN ('pending','sending'))`;

async function retireIdleThreads() {
  const days = threadIdleDays();
  if (days === null) {
    signal('whatsapp_thread_idle_invalid', {}, 'error');
    return 0;
  }
  return drainBatches(() => transaction(async (client) => {
    const { rows } = await client.query<{ id: string }>(`
      SELECT t.id FROM whatsapp_threads t WHERE ${idleThread} LIMIT ${BATCH} FOR UPDATE OF t SKIP LOCKED`, [days]);
    if (!rows.length) {
      return 0;
    }
    // Checked again now that no message can be added to these threads.
    const { rowCount } = await client.query(`
      UPDATE whatsapp_threads t SET retired_at=clock_timestamp(), address=NULL, address_key_id=NULL
      WHERE t.id = ANY($2::uuid[]) AND ${idleThread}`, [days, rows.map(row => row.id)]);
    return rowCount ?? 0;
  }));
}

// Web-message rows go after the longest web access. The outer condition is checked again on the locked
// row, so one renewed meanwhile stays.
const deleteWebMessages = () => drainBatches(async () => (await connection.query(`
  DELETE FROM chat_web_messages WHERE recorded_at <= clock_timestamp() - interval '30 days'
    AND (organization_id, conversation_id, actor_id) IN (
      SELECT organization_id, conversation_id, actor_id FROM chat_web_messages
      WHERE recorded_at <= clock_timestamp() - interval '30 days' LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)`)).rowCount ?? 0);

// One age-based pass. Needs only the database.
export async function cleanup() {
  await reapLeases();
  const result = {
    retention: await expireEvents(`state IN ('pending','claimed') AND received_at <= clock_timestamp() - interval '23 hours'`, 'retention'),
    window_closed: await expireEvents(`state='pending' AND kind='message' AND sent_at <= clock_timestamp() - interval '24 hours'`, 'window_closed'),
    deliveries: await expireDeliveries(`state='pending' AND created_at <= clock_timestamp() - interval '23 hours'`),
    idleThreads: await retireIdleThreads(),
    grantsRevoked: await revokeThreadGrants(connection, 'FROM whatsapp_threads AS t', `t.organization_id=g.organization_id
      AND t.installation_id=g.installation_id AND t.id=g.thread_id AND t.retired_at IS NOT NULL`),
    deleted: await deleteOld(),
    webMessages: await deleteWebMessages(),
    // An unused link is kept a day past expiry; a used one goes with its binding or conversation.
    links: (await connection.query(`DELETE FROM chat_channel_links WHERE used_at IS NULL AND expires_at <= clock_timestamp() - interval '1 day'`)).rowCount ?? 0,
  };
  const { rows: [unresolved] } = await connection.query<{ count: number }>(`
    SELECT count(*)::int AS count FROM whatsapp_events e WHERE e.state NOT IN ('pending','claimed') AND ${uncleared('e')}`);
  if (unresolved?.count) {
    signal('whatsapp_dispatch_unresolved', { count: unresolved.count }, 'error');
  }
  const { rows: [oldest] } = await connection.query<{ pending: number; content: number }>(`
    SELECT
      COALESCE(EXTRACT(EPOCH FROM clock_timestamp() - LEAST(
        (SELECT min(received_at) FROM whatsapp_events WHERE state='pending'),
        (SELECT min(created_at) FROM whatsapp_deliveries WHERE state='pending'))), 0)::int AS pending,
      COALESCE(EXTRACT(EPOCH FROM clock_timestamp() - LEAST(
        (SELECT min(received_at) FROM whatsapp_events WHERE content IS NOT NULL),
        (SELECT min(created_at) FROM whatsapp_deliveries WHERE content IS NOT NULL))), 0)::int AS content`);
  signal('whatsapp_maintenance', { ...result, oldestPendingSeconds: oldest!.pending, oldestContentSeconds: oldest!.content }, 'info');
  await signalSealed();
  return result;
}

// Sealed rows are otherwise silent. Runs after the pass, which never depends on the keys.
async function signalSealed() {
  let keys: DataKeys;
  try {
    keys = await dataKeys();
  } catch {
    signal('whatsapp_key_unavailable', {}, 'error');
    return;
  }
  const { rows: [sealed] } = await connection.query<{ events: number; deliveries: number }>(`
    SELECT
      (SELECT count(*) FROM whatsapp_events e
        WHERE e.kind='message' AND e.state='pending' AND NOT ${readableEvent(1)})::int AS events,
      (SELECT count(*) FROM ${deliveryFrom}
        WHERE d.state='pending' AND NOT ${readableDelivery(1)})::int AS deliveries`, [keys.content.map(item => item.id)]);
  if (sealed!.events || sealed!.deliveries) {
    signal('whatsapp_key_unconfigured', sealed!, 'error');
  }
}

// For stop and revert: removes all content, whatever its age. Thread addresses stay.
export async function purge() {
  const { rows: [busy] } = await connection.query<{ active: number; leases: number }>(`
    SELECT (SELECT count(*) FROM whatsapp_endpoints WHERE active)::int AS active,
      (SELECT count(*) FROM ${inFlight} AS busy)::int AS leases`);
  if (busy!.active || busy!.leases) {
    throw new Error(`Refused: ${busy!.active} enabled endpoints and ${busy!.leases} unexpired leases`);
  }
  await reapLeases();
  await expireEvents(`state IN ('pending','claimed')`, 'retention');
  await expireDeliveries(`state='pending'`);
  const { rows: [left] } = await connection.query<{ content: number }>(`
    SELECT ((SELECT count(*) FROM whatsapp_events WHERE content IS NOT NULL)
      + (SELECT count(*) FROM whatsapp_deliveries WHERE content IS NOT NULL))::int AS content`);
  return { remaining: left!.content };
}

// ---- Key rotation ----

// Rows of live data still on a key that is not current, in either ring.
export async function rekeyCheck() {
  const keys = await dataKeys();
  const { rows: [left] } = await connection.query<{ threads: number; events: number; deliveries: number }>(`
    SELECT
      (SELECT count(*) FROM whatsapp_threads WHERE retired_at IS NULL AND (digest_key_id<>$1 OR address_key_id<>$2))::int AS threads,
      (SELECT count(*) FROM whatsapp_events WHERE digest_key_id<>$1 OR content_key_id<>$2)::int AS events,
      (SELECT count(*) FROM whatsapp_deliveries WHERE provider_key_id<>$1 OR content_key_id<>$2)::int AS deliveries`, [keys.digest[0].id, keys.content[0].id]);
  return left!;
}

// Moves every live thread to the current keys, one transaction each.
export async function rekey() {
  const keys = await dataKeys();
  const { rows } = await connection.query<Scope & { id: string }>(`
    SELECT organization_id AS "organizationId", installation_id AS "installationId", id FROM whatsapp_threads
    WHERE retired_at IS NULL AND (digest_key_id<>$1 OR address_key_id<>$2)`, [keys.digest[0].id, keys.content[0].id]);
  let failed = 0;
  for (const thread of rows) {
    try {
      await transaction(async (client) => {
        const { rows: [row] } = await client.query(`
          SELECT address, address_key_id AS "addressKey", user_digest AS "userDigest" FROM whatsapp_threads
          WHERE organization_id=$1 AND installation_id=$2 AND id=$3 AND retired_at IS NULL FOR UPDATE`, [...key(thread), thread.id]);
        if (!row) {
          return;
        }
        const address = decrypt(keys.content, row.addressKey, addressAad(thread, row.userDigest), row.address);
        const user = digest(keys.digest[0], thread, 'user', JSON.parse(address).userId);
        await client.query(`UPDATE whatsapp_threads SET user_digest=$4, digest_key_id=$5, address=$6, address_key_id=$7
          WHERE organization_id=$1 AND installation_id=$2 AND id=$3`, [...key(thread), thread.id, user, keys.digest[0].id, encrypt(keys.content[0], addressAad(thread, user), address), keys.content[0].id]);
      });
    } catch {
      failed += 1;
    }
  }
  return { found: rows.length, failed, left: await rekeyCheck() };
}

// ---- Worker ----

// Sending needs a readable stop list and usable keys; maintenance needs neither.
export async function transportReady() {
  try {
    await dataKeys();
    return assistanceConfigured();
  } catch {
    return false;
  }
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) {
    resolve();
    return;
  }
  let timer: NodeJS.Timeout | undefined;
  const done = () => {
    clearTimeout(timer);
    signal.removeEventListener('abort', done);
    resolve();
  };
  timer = setTimeout(done, ms);
  signal.addEventListener('abort', done);
});

// Message events are claimed only with a handler and the flag; otherwise maintenance expires them.
export async function runWorker(options: {
  signal: AbortSignal;
  meta: MetaClient;
  // Passed in by the entry script, so that this module does not depend on the turn.
  turn?: (claim: EventClaim) => Promise<unknown>;
  maintenanceMs?: number;
  idleMs?: number;
  limits?: WorkerLimits;
}) {
  const { signal: stop, meta, turn, maintenanceMs = 5 * 60_000, idleMs = 1000, limits = WORKER_LIMITS } = options;
  const failed = (event: string) => (error: unknown) => {
    const code = (error as { code?: unknown }).code;
    signal(event, typeof code === 'string' ? { code } : {}, 'error');
  };
  const loop = async (run: () => Promise<number>, event: string) => {
    while (!stop.aborted) {
      const delay = await run().catch((error) => {
        failed(event)(error);
        return idleMs;
      });
      await sleep(delay, stop);
    }
  };
  const loops = [loop(async () => {
    await cleanup();
    return maintenanceMs;
  }, 'whatsapp_maintenance_failed')];
  if (await transportReady()) {
    for (let slot = 0; slot < limits.total; slot += 1) {
      loops.push(loop(async () => {
        // Checked before claiming: a row is never left 'sending' for want of configuration.
        if (!await transportReady()) {
          return idleMs;
        }
        await reapLeases();
        const delivery = await claimDelivery(limits);
        if (delivery) {
          await sendDelivery(delivery, meta);
        }
        // The one read of the flag. Unset or anything but "1": no message is claimed.
        const event = turn && process.env.WHATSAPP_TEXT_TURNS === '1' ? await claimEvent(limits) : null;
        if (event) {
          await turn!(event);
        }
        return delivery || event ? 0 : idleMs;
      }, 'whatsapp_transport_failed'));
    }
  } else {
    signal('whatsapp_transport_not_started', {}, 'error');
  }
  await Promise.all(loops);
}
