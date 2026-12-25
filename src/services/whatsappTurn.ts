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

import { assistanceOff } from './chatAssistance';
import { auditInsert, auditTime, grantTarget } from './customerBinding';
import { getWhatsappEndpoint } from './whatsappEndpoints';
import { decodeTap } from './whatsappIngress';
import { ABANDONED_REPLY, NEW_CHAT_REPLY, STALE_TAP_REPLY, UNPROCESSED_REPLY, UNREADABLE_REPLY, UNSUPPORTED_REPLY } from './whatsappOutgoing';
import { ATTEMPTS, type EventClaim, key, lockThread, releaseEvent, revokeThreadGrants, settleEvent, type Settlement, transaction, uncleared } from './whatsappQueue';
import { signal } from './whatsappSecrets';

// Core refuses a grant that expires more than an hour after its own clock reads. The margin covers a
// database clock running ahead of Core's by up to a minute; behind, Core tolerates under two
// seconds between `issued` and receipt, transit included.
export const GRANT_SECONDS = 59 * 60;
export const FENCE_LEASE_SECONDS = 120;
const SEND_TIMEOUT_MS = 65_000;
const HISTORY_TIMEOUT_MS = 3000;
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

function coreConfig() {
  const secret = process.env.COMMERCE_TO_CORE_CHAT_KEY;
  const base = process.env.CORE_BASE_URL;
  if (!secret || !/^[a-f0-9]{64}$/.test(secret) || secret === process.env.INTERNAL_API_SECRET
    || (base !== 'https://core:8000' && !(process.env.DIALOGCART_LOCAL_DEVELOPMENT === '1'
      && process.env.NODE_ENV !== 'production' && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(base ?? '')))) {
    return null;
  }
  return { base: base!, secret };
}

// ---- Core ----

const position = z.number().int().safe().nonnegative();
// Not the web receipt: `withhold` is read here, and anything but `false` withholds.
const sendReply = z.union([
  z.object({ failed: z.string() }),
  z.object({ revision: position.positive(), input: position.positive(), reply: position.positive().nullable(), withhold: z.unknown() }),
]);
const historyReply = z.object({
  messages: z.array(z.object({ ordinal: position, kind: z.string(), body: z.string(), presentation: z.unknown().optional() })),
});

async function callCore(core: { base: string; secret: string }, path: 'send' | 'history', body: unknown): Promise<{ status: number; json?: unknown }> {
  try {
    const response = await fetch(`${core.base}/api/conversations/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [INTERNAL_SERVICE_KEY_HEADER]: core.secret },
      body: JSON.stringify(body),
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(path === 'send' ? SEND_TIMEOUT_MS : HISTORY_TIMEOUT_MS),
    });
    if (response.status >= 500) {
      signal('whatsapp_core_error', { status: response.status }, 'error');
    }
    return response.ok ? { status: response.status, json: await response.json() } : { status: response.status };
  } catch {
    // No answer: the call may or may not have arrived.
    return { status: 0 };
  }
}

// ---- The thread grant and the dispatch record ----

type Grant = { conversationId: string; actorId: string; revision: string; coreRevision: string | null; expiresAt: Date; current: boolean };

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

async function readGrant(client: PoolClient, claim: EventClaim, lock = false) {
  const { rows: [grant] } = await client.query<Grant>(`
    SELECT conversation_id AS "conversationId", actor_id AS "actorId", installation_revision AS revision,
      core_revision AS "coreRevision", expires_at AS "expiresAt", expires_at > clock_timestamp() AS current
    FROM chat_visitor_grants WHERE ${threadGrant} ${lock ? 'FOR UPDATE' : ''}`, [...key(claim), claim.threadId]);
  return grant;
}

async function readDispatch(client: PoolClient, claim: EventClaim) {
  const { rows: [record] } = await client.query<Dispatch>(`
    SELECT dispatch_count AS count, dispatch_restarted AS restarted, dispatch_conversation_id AS "conversationId",
      dispatch_actor_id AS "actorId", dispatch_revision AS revision, dispatch_retry_id AS retry, received_at AS "receivedAt"
    FROM whatsapp_events WHERE organization_id=$1 AND installation_id=$2 AND id=$3`, [...key(claim), claim.eventId]);
  return record!;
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

// Transaction A. An admitted message that was never dispatched renews the grant or replaces a stale
// one; a dispatched one leaves it as it is, so that the fence judges it.
async function ensureGrant(claim: EventClaim) {
  await transaction(async (client) => {
    const revision = await lockInstallation(client, claim);
    let grant = await readGrant(client, claim, true);
    if (!await lockThread(client, claim, claim.threadId) || (await readDispatch(client, claim)).count > 0) {
      return;
    }
    if (grant && grant.revision !== revision) {
      await revokeGrant(client, claim);
      grant = undefined;
    }
    if (grant) {
      await client.query(`UPDATE chat_visitor_grants SET expires_at=clock_timestamp() + make_interval(secs => $4)
        WHERE ${threadGrant}`, [...key(claim), claim.threadId, GRANT_SECONDS]);
      return;
    }
    await client.query(`
      WITH changed AS (INSERT INTO chat_visitor_grants
        (organization_id,installation_id,installation_revision,thread_id,conversation_id,actor_id,issued_at,expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,statement_timestamp(),statement_timestamp() + make_interval(secs => $7))
        RETURNING organization_id,installation_id,installation_revision,conversation_id,actor_id)
      ${auditInsert},'chat_issued',NULL,jsonb_build_object('principal','system',${grantTarget}),${auditTime}`, [...key(claim), revision, claim.threadId, randomUUID(), randomUUID(), GRANT_SECONDS]);
  });
}

// ---- The fence ----

type Fence =
  | { ok: false; reason: 'grant' | 'gate' | 'lost' }
  | { ok: true; grant: Grant; record: Dispatch; issued: number; expires: number };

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
  if (!grant || !grant.current || grant.revision !== installation?.revision
    || (endpoint && endpoint.installationRevision !== grant.revision)
    || (before.count > 0 && (before.conversationId !== grant.conversationId || before.actorId !== grant.actorId))) {
    return { ok: false, reason: 'grant' };
  }
  if (!endpoint || !assistanceOff(claim.organizationId)) {
    return { ok: false, reason: 'gate' };
  }
  const send = call === 'send';
  const record = send
    ? `, dispatch_conversation_id=$6::uuid, dispatch_actor_id=$7::uuid,
      dispatch_revision=CASE WHEN dispatch_count=0 THEN $8::bigint ELSE dispatch_revision END,
      dispatch_retry_id=COALESCE(dispatch_retry_id, $9::uuid), dispatch_count=dispatch_count + 1`
    : '';
  const { rowCount } = await connection.query(`
    UPDATE whatsapp_events SET lease_until=clock_timestamp() + make_interval(secs => $5)${record}
    WHERE organization_id=$1 AND installation_id=$2 AND id=$3 AND lease_token=$4 AND state='claimed'
      AND lease_until > clock_timestamp()`, [...key(claim), claim.eventId, claim.leaseToken, FENCE_LEASE_SECONDS, ...(send ? [grant.conversationId, grant.actorId, grant.coreRevision, claim.requestId] : [])]);
  if (!rowCount) {
    return { ok: false, reason: 'lost' };
  }
  const { rows: [clock] } = await client.query<{ now: string }>('SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now');
  return { ok: true, grant, record: await readDispatch(client, claim), issued: Number(clock!.now), expires: grant.expiresAt.getTime() };
}

// A call that proved not to have been accepted no longer counts. Without any, there is no record.
async function undoDispatch(client: PoolClient, claim: EventClaim) {
  const kept = (column: string) => `${column}=CASE WHEN dispatch_count > 1 THEN ${column} END`;
  const { rows: [row] } = await client.query<{ count: number }>(`
    UPDATE whatsapp_events SET ${kept('dispatch_conversation_id')}, ${kept('dispatch_actor_id')},
      ${kept('dispatch_revision')}, ${kept('dispatch_retry_id')}, dispatch_count=GREATEST(dispatch_count - 1, 0)
    WHERE organization_id=$1 AND installation_id=$2 AND id=$3 AND lease_token=$4 AND state='claimed'
    RETURNING dispatch_count AS count`, [...key(claim), claim.eventId, claim.leaseToken]);
  return row?.count ?? 0;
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

// A tap stands for typing its label only while its delivery is this conversation's latest reply and
// the customer was sent that reply unaltered. Sound while only WhatsApp turns write the
// conversation: a web reply leaves no delivery, so 6E must replace this before linking them.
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

async function inTurn(claim: EventClaim, run: (client: PoolClient) => Promise<End>): Promise<TurnResult> {
  const client = await connection.connect();
  const started = Date.now();
  let broken = false;
  let end: End;
  try {
    await client.query('BEGIN');
    await client.query('SELECT set_config(\'idle_in_transaction_session_timeout\', \'0\', true)');
    await lockInstallation(client, claim);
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
  const text = tap ? tap.title : stored;
  const newChat = !tap && text !== null && /^new chat$/i.test(text.trim());
  const fixed = text === null
    ? UNSUPPORTED_REPLY
    : !text.trim() || text.includes('\0') || Buffer.byteLength(text) > TEXT_BYTES ? UNREADABLE_REPLY : null;
  if (!newChat && !fixed) {
    await ensureGrant(claim);
  }

  return inTurn(claim, async (client) => {
    const settle = async (result: Exclude<Settlement, { failed: string }>) =>
      await settleEvent(client, claim, { ...result, notice }) ? settled : lost;
    // Ends the conversation: the next message starts a new one.
    const abandon = async (reply = ABANDONED_REPLY) => {
      await revokeGrant(client, claim);
      return settle({ parts: [reply], outcome: 'abandoned' });
    };

    const { rowCount: blocked } = await client.query(`
      SELECT 1 FROM whatsapp_events e WHERE e.organization_id=$1 AND e.installation_id=$2 AND e.thread_id=$3 AND e.id<>$4
        AND ${uncleared('e')} LIMIT 1`, [...key(claim), claim.threadId, claim.eventId]);
    if (blocked) {
      return abandon();
    }
    if (newChat && (await readDispatch(client, claim)).count === 0) {
      return abandon(NEW_CHAT_REPLY);
    }
    // Once dispatched, the same text is sent again without another check.
    if (tap && (await readDispatch(client, claim)).count === 0 && !await currentTap(client, claim, tap.deliveryId)) {
      return settle({ parts: [STALE_TAP_REPLY], outcome: 'fixed' });
    }
    if (fixed) {
      return settle({ parts: [fixed], outcome: 'fixed' });
    }

    const fenced = await fence(client, claim, 'send');
    if (!fenced.ok) {
      if (fenced.reason === 'grant') {
        // Never dispatched: the next claim gets a new grant. Dispatched: the conversation ends.
        return (await readDispatch(client, claim)).count > 0 ? abandon() : later(1000);
      }
      return fenced.reason === 'gate' ? later(GATE_DELAY_MS) : lost;
    }
    const { grant, record, issued, expires } = fenced;
    if (issued >= expires) {
      await undoDispatch(client, claim);
      return later(0, true);
    }
    const envelope = {
      organization: claim.organizationId,
      conversation: grant.conversationId,
      actor: grant.actorId,
      issued,
      deadline: Math.min(issued + 60_000, expires),
      expires,
      purpose: 'ordinary-v1',
    };
    const sent = await callCore(core, 'send', {
      ...envelope,
      retry: record.retry,
      revision: record.revision === null ? null : Number(record.revision),
      text,
      channel: 'whatsapp',
      sent_at: Math.min(claim.sentAt.getTime(), record.receivedAt.getTime()),
      restricted: policy,
      displayed: await displayed(client, claim, grant.conversationId),
    });
    const last = claim.attempts + 1 >= ATTEMPTS;
    // The call may have reached Core and finished or not: the same identity and text are sent again.
    const unresolved = async () => last ? abandon() : later(0, false, true);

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
      await revokeGrant(client, claim);
      await undoDispatch(client, claim);
      await client.query(`UPDATE whatsapp_events SET dispatch_restarted=true
        WHERE organization_id=$1 AND installation_id=$2 AND id=$3`, [...key(claim), claim.eventId]);
      return later(0, true);
    }
    if (sent.json === undefined) {
      return [0, 403, 408, 429].includes(sent.status) || sent.status >= 500 || sent.status < 300 ? unresolved() : abandon();
    }
    const parsed = sendReply.safeParse(sent.json);
    if (!parsed.success) {
      return unresolved();
    }
    if ('failed' in parsed.data) {
      return abandon();
    }
    const receipt = parsed.data;
    if (receipt.reply === null) {
      return unresolved();
    }
    await client.query(`UPDATE chat_visitor_grants SET core_revision=$4 WHERE ${threadGrant}`, [...key(claim), claim.threadId, receipt.revision]);

    const reading = await fence(client, claim, 'history');
    if (!reading.ok) {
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
      // Core returns a reply's presentation only to a history read that names a channel.
      ...(native ? { channel: 'whatsapp' } : {}),
    });
    const page = historyReply.safeParse(history.json);
    // Only the reply itself is delivered: never staff text or another turn's.
    const message = page.success
      ? page.data.messages.find(item => item.ordinal === receipt.reply && (item.kind === 'ai' || item.kind === 'system'))
      : undefined;
    if (!message) {
      return unresolved();
    }
    return settle({
      parts: [message.body],
      // A system notice reports no outcome, so it clears nothing.
      outcome: message.kind === 'system' ? 'notice' : 'replied',
      reply: {
        ordinal: receipt.reply,
        withhold: receipt.withhold,
        presentation: native && message.kind === 'ai' ? message.presentation : undefined,
      },
    });
  });
}
