import { Buffer } from 'node:buffer';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { auth } from '@clerk/nextjs/server';
import type { PoolClient } from 'pg';
import { z } from 'zod';

import { connection } from '@/libs/DB';
import { INTERNAL_SERVICE_KEY_HEADER } from '@/libs/internalAuth';

import { attachmentsHint, describeAttachments, markSent, type SendRefusal, sendRefusal } from './attachmentGate';
import { assistanceState } from './chatAssistance';
import { conversationAllows, conversationOpenSql, recordConversationBinding } from './chatConversationBinding';
import { boundedText, installed } from './chatEmbed';
import { frame } from './chatFrame';
import { linkingEnabled } from './chatLinks';
import { capabilityHints, lockedChatCategories } from './chatOperators';
import { othersValue } from './chatOthers';
import { emptyPage, historyPage, page, verifiedPage } from './chatPage';
import { auditInsert, auditTime, businessAccount, grantTarget, lockAccount } from './customerBinding';
import { customerModeConfigured } from './customerSession';

const position = z.number().int().safe().nonnegative();
const cursor = z.object({
  revision: position.positive().nullable(),
  after: position,
  read: position.positive().nullable(),
}).strict();
const label = (bytes: number) => z.string().min(1).refine(value => Buffer.byteLength(value) <= bytes && !value.includes('\0'));
const policySchema = z.object({
  version: z.union([z.number().int().safe().positive(), label(64)]),
  fields: z.array(label(128)).max(64),
}).strict();

// The same operator-set policy, in the same form, that WhatsApp turns send.
function restrictedPolicy() {
  try {
    return policySchema.parse(JSON.parse(process.env.WHATSAPP_RESTRICTED_POLICY ?? ''));
  } catch {
    return null;
  }
}

const marker = z.string().regex(/^[0-9a-f]{64}$/);
export const recoveryPage = (after: number) => z.union([
  page.extend({ discard: z.object({ marker, seen: position.positive() }).strict().optional(), control: z.enum(['ai', 'waiting', 'joined']).optional(), pending: z.object({ retry: z.string().uuid(), input: position.positive() }).strict().optional() }).refine((value) => {
    const last = value.messages.at(-1);
    return !value.discard || (value.control === 'ai' && value.revision !== 2 && !value.pending && value.messages.length < 50
      && (last ? last.kind === 'ai' && last.ordinal === value.discard.seen : value.discard.seen === after));
  }),
  emptyPage,
]);

const uuid = z.string().uuid().regex(/^[a-f0-9-]+$/);
const words = z.string().max(4096).refine(value => !!value.trim() && !value.includes('\0') && Buffer.byteLength(value) <= 4096);
// ADR-012 5C.1: files named by a message.
const files = z.array(uuid).min(1).max(3).refine(ids => new Set(ids).size === ids.length);
const identity = z.object({
  contact_phone: z.string().regex(/^\+\d{7,15}$/).optional(),
  revision: position.positive().nullable(),
  retry: uuid,
}).strict();
const send = identity.extend({ text: words });
// What a web page says it still holds: Core's last reply to it, and the others' value of then.
const held = { continuous: z.boolean().optional(), others: z.string().max(64).optional() };
// Only a message with files may have no words. `supersedes` retires an earlier identity.
const message = identity.extend({ text: z.union([words, z.literal('')]), attachments: files.optional(), supersedes: uuid.optional(), displayed: position.positive().optional(), composed_at_ordinal: position.positive().optional(), ...held })
  .refine(value => (value.text || value.attachments) && value.supersedes !== value.retry);
const human = z.object({ revision: position.positive(), seen: position.positive(), retry: send.shape.retry });
export const visitorControl = z.discriminatedUnion('action', [
  human.extend({ action: z.literal('discard'), revision: position.positive().refine(value => value !== 2), marker, confirmed: z.literal(true) }).strict(),
  human.extend({ action: z.literal('takeover') }).strict(),
  human.extend({ action: z.literal('return') }).strict(),
  human.extend({ action: z.literal('message'), text: send.shape.text }).strict(),
]);
type Human = z.infer<typeof visitorControl>;
export function matchesControl(action: Human['action'], seen: number, revision: number, result: { ordinal: number; revision: number }) {
  return result.ordinal === seen + (action === 'discard' ? 2 : 1)
    && result.revision === revision + (action === 'message' || action === 'discard' ? 0 : 1);
}
const controlResult = z.union([z.object({ blocked: z.literal(true) }).strict(), z.object({ revision: position.positive(), ordinal: position.positive() }).strict()]);

const receipt = z.object({
  revision: position.positive(),
  input: position.positive(),
  reply: position.positive().nullable(),
}).strict();

// ADR-012 5B: `audio: null` asks what became of an earlier recording (`resolve`); it sends no bytes,
// reserves no inference and is not gated by activation.
const audioFields = identity.extend({ supersedes: uuid.optional(), attachments: files.optional(), ...held });
export type AudioInput = z.infer<typeof audioFields> & { audio: Uint8Array | null };
const failure = z.object({ failed: z.enum(['retry', 'spent', 'unavailable', 'attachments']) }).strict();
const submitted = z.union([receipt, failure]);
export type SendReceipt = z.infer<typeof submitted> | SendRefusal;
const resolved = z.union([receipt, z.object({ resolved: z.literal('none') }).strict()]);
export type AudioReceipt = z.infer<typeof submitted> | z.infer<typeof resolved>;

const limits = { input: 120, inference: 30, referral: 10, email: 5, upload: 30 } as const;

type Site = { installation: string; origin: string };
type Visitor = Site & { token: string };
type Command = 'read' | 'revoke' | Exclude<keyof typeof limits, 'input' | 'upload'>;

function canonicalSite({ installation, origin }: Site) {
  if (typeof installation !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(installation)
    || !canonicalOrigin(origin)) {
    return false;
  }
  return true;
}

function canonicalOrigin(origin: string) {
  if (typeof origin !== 'string' || origin.length > 512 || origin.includes(',')) {
    return false;
  }
  try {
    const url = new URL(origin);
    return url.protocol === 'https:' && url.origin === origin;
  } catch {
    return false;
  }
}

export class ChatLimit extends Error {}

export function issueVisitor(site: Site, acceptedNotice: boolean, reportLimit = false) {
  if (acceptedNotice !== true) {
    return Promise.resolve(null);
  }
  const token = randomBytes(32).toString('hex');
  return admit(site, 'issue', token, undefined, undefined, undefined, reportLimit).then(scope => scope && { ...scope, token });
}

export function authorizeVisitor(visitor: Visitor, command: Command, reportLimit = false) {
  if (typeof visitor.token !== 'string' || !/^[0-9a-f]{64}$/.test(visitor.token)
    || !['read', 'revoke', 'inference', 'referral', 'email'].includes(command)) {
    return Promise.resolve(null);
  }
  return admit(visitor, command, visitor.token, undefined, undefined, undefined, reportLimit);
}

const visitorScope = z.object({
  organizationId: position.positive(),
  revision: z.string().uuid(),
  actorId: z.string().uuid(),
  conversationId: z.string().uuid(),
}).strict();

const identifier = z.string().min(1).max(256).refine(value => value.trim() === value);
const historyEvidence = visitorScope.extend({
  audience: z.literal('dialogcart-web'),
  purpose: z.literal('ordinary-history'),
  installation: z.string().uuid(),
  origin: z.string().refine(canonicalOrigin),
  bindingId: z.string().uuid(),
  expires: position.positive(),
  // Keyed digests of the verified provider session, current key first, and the account that owns it.
  providerSessions: z.array(z.string().regex(/^[0-9a-f]{64}$/)).min(1).max(2),
  account: z.object({ issuer: identifier, subject: identifier }).strict(),
});

type Evidence = z.infer<typeof historyEvidence>;
type Assurance = { evidence: Evidence; current: () => boolean; clock: ReturnType<typeof authorityClock>; dispatched: boolean };

// Never let a lagging wall clock extend an assurance. Pair DB time with the
// earlier query start, charging query latency conservatively against the grant.
function authorityClock() {
  let previous = performance.now();
  let offset = Date.now() - previous;
  function observe(epoch: number, start: number) {
    const now = performance.now();
    if (!Number.isSafeInteger(epoch) || epoch <= 0 || !Number.isFinite(start)
      || !Number.isFinite(now) || start < 0 || start > now || now < previous) {
      offset = Number.POSITIVE_INFINITY;
    }
    previous = now;
    offset = Math.max(offset, epoch - start);
    return offset + now;
  }
  return {
    observe,
    now() {
      const start = performance.now();
      return observe(Date.now(), start);
    },
  };
}

// Only a trusted host can install this synchronous revocation check. No HTTP issuer.
function assurance(visitor: Visitor, verify: () => unknown, clock = authorityClock()): Assurance | null {
  function read() {
    try {
      const result = historyEvidence.safeParse(verify());
      return result.success && result.data.expires > clock.now() ? result.data : null;
    } catch {
      return null;
    }
  }
  const evidence = read();
  if (!evidence || evidence.installation !== visitor.installation || evidence.origin !== visitor.origin
    || typeof visitor.token !== 'string' || !/^[0-9a-f]{64}$/.test(visitor.token)) {
    return null;
  }
  const pinned = JSON.stringify(evidence);
  return { evidence, clock, current: () => JSON.stringify(read()) === pinned, dispatched: false };
}

// Read the clock last. Even a synchronous host callback can outlive a grant.
function timelyAuthority(proof: Assurance | undefined, deadline: number) {
  return proof
    ? proof.current() && proof.clock.now() < Math.min(deadline, proof.evidence.expires)
    : Date.now() < deadline;
}

// Signed-in history: past only the request's 2s window the outcome is unknown (throws, 503);
// past the grant or the proof, authority has lapsed (false, 403).
function timelyRead(proof: Assurance, deadline: number, limit: number) {
  // One session read, then the clock, so both limits judge the same instant.
  const current = proof.current();
  const now = proof.clock.now();
  if (!current || now >= Math.min(limit, proof.evidence.expires)) {
    return false;
  }
  if (now >= deadline) {
    throw new Error('History uncertain');
  }
  return true;
}

export function verifiedDigest(token: string, evidence: Pick<Evidence, 'organizationId' | 'bindingId'>) {
  return createHash('sha256').update(`verified-history-v2:${evidence.organizationId}:${evidence.bindingId}:${token}`).digest('hex');
}

// The unrevoked, unexpired grant of this site that the presented credential, binding and provider session
// name. Locator only: admission revalidates all three under lock.
export async function findAssociation(visitor: Visitor, organizationId: number, bindingId: string, providerSessions: string[]) {
  const found = await connection.query<{ revision: string; actor_id: string; conversation_id: string; expires: number }>(`
    SELECT g.installation_revision AS revision, g.actor_id, g.conversation_id,
      floor(extract(epoch FROM g.expires_at)*1000)::float8 AS expires
    FROM chat_visitor_grants g JOIN chat_installations i
      ON i.organization_id=g.organization_id AND i.id=g.installation_id AND i.revision=g.installation_revision
    WHERE g.organization_id=$1 AND i.id=$2 AND i.origin=$3 AND i.enabled AND i.verified_at<=clock_timestamp()
      AND g.token_digest=$4 AND g.customer_binding_id=$5 AND g.provider_session_digest = ANY($6::text[])
      AND g.revoked_at IS NULL AND g.expires_at>clock_timestamp() AND ${conversationOpenSql}`, [organizationId, visitor.installation, visitor.origin, verifiedDigest(visitor.token, { organizationId, bindingId }), bindingId, providerSessions]);
  const row = found.rows[0];
  return row && Number.isSafeInteger(row.expires)
    ? { scope: { organizationId, revision: row.revision, actorId: row.actor_id, conversationId: row.conversation_id }, expires: row.expires }
    : null;
}

// The digests the credential would have under each binding of this site that may still hold its chat.
export async function candidateDigests(db: Pick<import('pg').PoolClient, 'query'>, visitor: Visitor, only?: string) {
  const candidates = await db.query<{ organization_id: number; binding: string }>(`
    SELECT DISTINCT g.organization_id, g.customer_binding_id AS binding
    FROM chat_visitor_grants g
    JOIN chat_installations i ON i.organization_id=g.organization_id AND i.id=g.installation_id
    JOIN customer_identity_bindings b ON b.organization_id=g.organization_id AND b.id=g.customer_binding_id AND b.state='active'
    WHERE i.id=$1 AND i.origin=$2 AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp() - interval '30 days'`, [visitor.installation, visitor.origin]);
  return candidates.rows.filter(row => only === undefined || row.binding === only)
    .map(row => verifiedDigest(visitor.token, { organizationId: row.organization_id, bindingId: row.binding }));
}

// Withdrawal only reduces authority, so possession of the slot credential is enough. The raw credential
// never reaches the database: its digest is computed for each candidate binding. A browser keeps a bound
// chat's credential for 30 days, so an older grant has no credential left to present.
// True when the presented grant was revoked; `only` restricts it to one binding.
export async function withdrawAssociation(visitor: Visitor, only?: string) {
  const site = [visitor.installation, visitor.origin];
  const digests = await candidateDigests(connection, visitor, only);
  if (!digests.length) {
    return false;
  }
  const client = await connection.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL lock_timeout = \'4s\'');
    await client.query('SELECT 1 FROM chat_installations WHERE id=$1 AND origin=$2 FOR NO KEY UPDATE', site);
    const presented = 'installation_id=$1 AND token_digest = ANY($2::text[]) AND revoked_at IS NULL';
    await client.query(`SELECT 1 FROM chat_visitor_grants WHERE ${presented} FOR UPDATE`, [visitor.installation, digests]);
    const revoked = await client.query(`
      WITH changed AS (UPDATE chat_visitor_grants SET revoked_at=clock_timestamp() WHERE ${presented}
        RETURNING organization_id,installation_id,installation_revision,conversation_id,actor_id)
      ${auditInsert},'chat_revoked',NULL,jsonb_build_object('principal','visitor',${grantTarget}),${auditTime}`, [visitor.installation, digests]);
    await client.query('COMMIT');
    return !!revoked.rowCount;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function upgradeVisitor(visitor: Visitor, verify: () => unknown) {
  const result = await rotateCustomer(visitor, verify, randomBytes(32).toString('hex'));
  return result && timelyAuthority(result.proof, result.until) ? { token: result.token } : null;
}

async function rotateCustomer(visitor: Visitor, verify: () => unknown, token: string, clock = authorityClock()) {
  const proof = assurance(visitor, verify, clock);
  if (!proof) {
    return null;
  }
  const result = await admit(visitor, 'read', visitor.token, undefined, {
    expected: proof.evidence,
    replacement: verifiedDigest(token, proof.evidence),
  }, proof);
  return result && 'rotated' in result && result.rotated && timelyAuthority(proof, result.until)
    ? { token, until: result.until, proof }
    : null;
}

export async function verifiedHistory(visitor: Visitor, input: z.infer<typeof cursor>, verify: () => unknown) {
  const result = await readCustomer(visitor, input, verify);
  return result && timelyRead(result.proof, result.until, result.limit) ? result.page : null;
}

async function readCustomer(visitor: Visitor, input: z.infer<typeof cursor>, verify: () => unknown, clock = authorityClock(), recover?: true) {
  const proof = assurance(visitor, verify, clock);
  const parsed = cursor.safeParse(input);
  if (!proof || !parsed.success || (parsed.data.read !== null && parsed.data.revision === null)) {
    return null;
  }
  const result = await admit(visitor, 'read', visitor.token, recover ? { ...parsed.data, recover } : parsed.data, undefined, proof, true);
  return result && 'page' in result && timelyRead(proof, result.until, result.limit)
    ? { page: result.page, until: result.until, limit: result.limit, proof }
    : null;
}

export function tokenDigest(token: string) {
  return createHash('sha256').update('ordinary-v1:').update(token).digest('hex');
}

// Server-only rotation preserves ordinary scope. It never verifies identity.
export async function replaceVisitorCredential(visitor: Visitor, expected: z.infer<typeof visitorScope>) {
  const scope = visitorScope.safeParse(expected);
  if (!scope.success || typeof visitor.token !== 'string' || !/^[0-9a-f]{64}$/.test(visitor.token)) {
    return null;
  }
  const token = randomBytes(32).toString('hex');
  const result = await admit(visitor, 'read', visitor.token, undefined, {
    expected: scope.data,
    replacement: tokenDigest(token),
  });
  return result && 'rotated' in result && result.rotated ? { ...scope.data, token } : null;
}

export async function visitorHistory(visitor: Visitor, input: z.infer<typeof cursor>) {
  const parsed = cursor.safeParse(input);
  if (typeof visitor.token !== 'string' || !/^[0-9a-f]{64}$/.test(visitor.token)
    || !parsed.success || (parsed.data.read !== null && parsed.data.revision === null)) {
    return null;
  }
  const result = await admit(visitor, 'read', visitor.token, parsed.data);
  return result && 'page' in result ? result.page : null;
}

export async function widgetHistory(visitor: Visitor, input: z.infer<typeof cursor>) {
  const parsed = cursor.safeParse(input);
  if (!/^[a-f0-9]{64}$/.test(visitor.token) || !parsed.success
    || (parsed.data.read !== null && parsed.data.revision === null)) {
    return null;
  }
  const result = await admit(visitor, 'read', visitor.token, { ...parsed.data, recover: true }, undefined, undefined, true);
  return result && 'page' in result ? result.page : null;
}

// Leave pool capacity for the short independent debit while the grant is locked.
let activeSends = 0;

const audioSites = new Set<string>();

// ADR-012 5B load bound. A recording holds one of the four send slots, one of two audio slots of this
// process and the only one of its installation; `resolve` holds a send slot only.
export function claimAudio(installation: string, bytes: boolean) {
  if (activeSends >= 4 || (bytes && (audioSites.size >= 2 || audioSites.has(installation)))) {
    throw new ChatLimit();
  }
  activeSends++;
  if (bytes) {
    audioSites.add(installation);
  }
  return () => {
    activeSends--;
    if (bytes) {
      audioSites.delete(installation);
    }
  };
}

// The caller holds the slot of `claimAudio`. The recording is zeroed once the call settles.
async function dispatchAudio(visitor: Visitor, { audio, ...input }: AudioInput, reportLimit: boolean, proof?: Assurance) {
  try {
    const parsed = audioFields.safeParse(input);
    if (!parsed.success || parsed.data.supersedes === parsed.data.retry
      || (audio ? !audio.length : parsed.data.supersedes !== undefined)) {
      return null;
    }
    const result = await admit(visitor, audio ? 'inference' : 'read', visitor.token, { ...parsed.data, audio }, undefined, proof, reportLimit);
    return result && 'receipt' in result ? result.receipt as AudioReceipt : null;
  } finally {
    audio?.fill(0);
  }
}

export async function audioVisitor(visitor: Visitor, input: AudioInput, reportLimit = false) {
  if (typeof visitor.token !== 'string' || !/^[0-9a-f]{64}$/.test(visitor.token)) {
    input.audio?.fill(0);
    return null;
  }
  return dispatchAudio(visitor, input, reportLimit);
}

// Both switches default off; history and `resolve` never read them.
async function voiceOpen(client: import('pg').PoolClient, organizationId: number) {
  return process.env.DIALOGCART_CUSTOMER_VOICE === '1'
    && !!(await client.query('SELECT 1 FROM organization_speech_settings WHERE organization_id=$1 AND incoming', [organizationId])).rowCount;
}

export async function sendVisitor(visitor: Visitor, input: z.infer<typeof message>, reportLimit = false) {
  const parsed = message.safeParse(input);
  if (!parsed.success || typeof visitor.token !== 'string' || !/^[0-9a-f]{64}$/.test(visitor.token)
    || activeSends >= 4) {
    return null;
  }
  return dispatchSend(visitor, parsed.data, reportLimit);
}

// Anonymous and signed-in sends share one concurrency bound and admission call.
async function dispatchSend(visitor: Visitor, input: z.infer<typeof message>, reportLimit: boolean, proof?: Assurance) {
  activeSends++;
  try {
    const result = await admit(visitor, 'inference', visitor.token, input, undefined, proof, reportLimit);
    return result && 'receipt' in result ? result.receipt as SendReceipt : null;
  } finally {
    activeSends--;
  }
}

export async function controlVisitor(visitor: Visitor, input: Human) {
  const parsed = visitorControl.safeParse(input);
  if (!parsed.success || typeof visitor.token !== 'string' || !/^[0-9a-f]{64}$/.test(visitor.token)
    || activeSends >= 4) {
    return null;
  }
  activeSends++;
  try {
    const { revision, ...control } = parsed.data;
    const result = await admit(visitor, control.action === 'takeover' ? 'referral' : 'read', visitor.token, { revision, control }, undefined, undefined, true);
    return result && 'control' in result ? result.control : null;
  } finally {
    activeSends--;
  }
}

export async function reserve(client: import('pg').PoolClient, organizationId: number, installation: string, command: Command | 'issue' | 'upload', referrals = false) {
  const capabilities: (keyof typeof limits)[] = ['input'];
  if (command !== 'issue' && command !== 'read' && command !== 'revoke') {
    capabilities.push(command);
  }
  if (referrals) {
    capabilities.push('referral');
  }
  for (const capability of capabilities) {
    const reservation = await client.query(`
          INSERT INTO chat_usage (organization_id,installation_id,capability,window_start,consumed)
          VALUES ($1,$2,$3,date_trunc('minute',clock_timestamp()),$5)
          ON CONFLICT (organization_id,installation_id,capability,window_start)
          DO UPDATE SET consumed=chat_usage.consumed+excluded.consumed WHERE chat_usage.consumed+excluded.consumed <= $4`, [organizationId, installation, capability, limits[capability], referrals && capability === 'referral' ? 2 : 1]);
    if (!reservation.rowCount) {
      return false;
    }
  }
  return true;
}

// Append in the caller transaction. Audit metadata is an allowlist, never request JSON.
const principal = z.object({
  issuer: identifier,
  subject: identifier,
  session: identifier,
  organizationId: position.positive(),
}).strict();

const assignment = z.object({
  identity: principal,
  scope: historyEvidence,
}).strict();

const customerSession = principal.extend({
  active: z.literal(true),
  staff: z.literal(false),
  freshUntil: position.positive(),
});

// Server-only, one handle per request. The stored binding and session digest, not process state, decide
// ownership: every operation revalidates them under lock. Never accept a wire assignment.
export function associateCustomer(input: unknown, currentSession: () => unknown) {
  const parsed = assignment.safeParse(input);
  if (!parsed.success || typeof currentSession !== 'function') {
    return null;
  }
  const { identity, scope } = parsed.data;
  const { organizationId, actorId, conversationId, installation, revision, origin } = scope;
  if (identity.organizationId !== organizationId || scope.account.issuer !== identity.issuer || scope.account.subject !== identity.subject) {
    return null;
  }
  let active = true;
  const clock = authorityClock();
  let rotating: ReturnType<typeof rotateCustomer> | undefined;
  let replacement: string | undefined;
  let retirement: Promise<void> | undefined;

  // A lost session, changed identity or missed deadline permanently invalidates this generation.
  function verify() {
    if (!active) {
      return null;
    }
    try {
      const result = customerSession.safeParse(currentSession());
      if (result.success && result.data.issuer === identity.issuer && result.data.subject === identity.subject
        && result.data.session === identity.session && result.data.organizationId === organizationId
        && active && clock.now() < Math.min(result.data.freshUntil, scope.expires)) {
        return scope;
      }
    } catch {
      // Missing synchronous assurance is a denial.
    }
    active = false;
    return null;
  }

  // Invalidate before awaiting anything. Even on a lost COMMIT acknowledgement the
  // proposed digest identifies only our rotation. Never revoke an ordinary grant.
  async function retire() {
    await rotating?.catch(() => null);
    if (replacement) {
      const key = [organizationId, installation, revision, conversationId, actorId];
      const client = await connection.connect();
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL lock_timeout = \'4s\'');
        const locked = await client.query(`
          SELECT token_digest, revoked_at FROM chat_visitor_grants
          WHERE organization_id=$1 AND installation_id=$2 AND installation_revision=$3
            AND conversation_id=$4 AND actor_id=$5 FOR UPDATE`, key);
        if (locked.rows[0]?.token_digest === replacement && !locked.rows[0].revoked_at) {
          const retired = await client.query(`
            WITH changed AS (
              UPDATE chat_visitor_grants SET revoked_at=clock_timestamp()
              WHERE organization_id=$1 AND installation_id=$2 AND installation_revision=$3
                AND conversation_id=$4 AND actor_id=$5 AND token_digest=$6 AND revoked_at IS NULL
              RETURNING organization_id,installation_id,installation_revision,conversation_id,actor_id)
            ${auditInsert},'chat_revoked',NULL,jsonb_build_object('principal','visitor',${grantTarget}),${auditTime}`, [...key, replacement]);
          if (retired.rowCount !== 1) {
            throw new Error('Missing revocation audit');
          }
        }
        await client.query('COMMIT');
      } catch {
        await client.query('ROLLBACK');
        throw new Error('Customer retirement unavailable');
      } finally {
        client.release();
      }
    }
  }

  function withdraw() {
    active = false;
    retirement ??= retire().catch(() => {
      retirement = undefined;
      throw new Error('Customer withdrawal pending');
    });
    return retirement;
  }

  if (!verify()) {
    return null;
  }
  return {
    withdraw,
    async upgrade(token: string) {
      if (rotating || !verify()) {
        return null;
      }
      const successor = randomBytes(32).toString('hex');
      replacement = verifiedDigest(successor, scope);
      rotating = rotateCustomer({ installation, origin, token }, verify, successor, clock);
      try {
        const result = await rotating;
        if (result && timelyAuthority(result.proof, result.until)) {
          return { token: result.token };
        }
      } catch (error) {
        // Best-effort retirement; the caller sees the original failure.
        await withdraw().catch(() => {});
        throw error;
      }
      await withdraw().catch(() => {});
      return null;
    },
    async history(token: string, input: z.infer<typeof cursor>) {
      if (!verify() || typeof token !== 'string' || !marker.safeParse(token).success) {
        return null;
      }
      const result = await readCustomer({ installation, origin, token }, input, verify, clock, true);
      return result && timelyRead(result.proof, result.until, result.limit) ? result.page : null;
    },
    // Send and control return 'changed' when refused while this generation is still current, or after
    // Core was reached without a receipt. A throw is an unknown outcome.
    async send(token: string, input: z.infer<typeof message>) {
      const parsed = message.safeParse(input);
      if (!parsed.success || !verify() || typeof token !== 'string' || !marker.safeParse(token).success) {
        return null;
      }
      const visitor = { installation, origin, token };
      const proof = assurance(visitor, verify, clock);
      if (!proof) {
        return null;
      }
      if (activeSends >= 4) {
        return 'changed' as const;
      }
      const result = await dispatchSend(visitor, parsed.data, true, proof);
      if (result) {
        return result;
      }
      return proof.dispatched || verify() ? 'changed' as const : null;
    },
    // ADR-012 5B: a recording or its `resolve`. The caller holds the slot of `claimAudio`.
    async audio(token: string, input: AudioInput) {
      const visitor = { installation, origin, token };
      const proof = verify() && typeof token === 'string' && marker.safeParse(token).success
        ? assurance(visitor, verify, clock)
        : null;
      if (!proof) {
        input.audio?.fill(0);
        return null;
      }
      const result = await dispatchAudio(visitor, input, true, proof);
      if (result) {
        return result;
      }
      return proof.dispatched || verify() ? 'changed' as const : null;
    },
    async control(token: string, input: Human) {
      const parsed = visitorControl.safeParse(input);
      if (!parsed.success || !verify() || typeof token !== 'string' || !marker.safeParse(token).success) {
        return null;
      }
      const visitor = { installation, origin, token };
      const proof = assurance(visitor, verify, clock);
      if (!proof) {
        return null;
      }
      if (activeSends >= 4) {
        throw new Error('Control busy');
      }
      activeSends++;
      try {
        const { revision, ...control } = parsed.data;
        const result = await admit(visitor, control.action === 'takeover' ? 'referral' : 'read', token, { revision, control }, undefined, proof, true);
        if (result && 'control' in result) {
          return result.control;
        }
        return proof.dispatched || verify() ? 'changed' as const : null;
      } finally {
        activeSends--;
      }
    },
  };
}

// Commerce admission is a point-in-time check. It grants no customer or business authority.
async function admit(site: Site, command: Command | 'issue', token: string, request?: (z.infer<typeof cursor> & { recover?: true }) | z.infer<typeof message> | AudioInput | { revision: number;control: Omit<Human, 'revision'> }, rotation?: { expected: z.infer<typeof visitorScope>; replacement: string }, proof?: Assurance, reportLimit = false) {
  const voice = request && 'audio' in request ? request : undefined;
  // A message of the customer, typed or recorded. `resolve` is a read.
  const sending = !!request && ('text' in request || !!voice?.audio);
  const controlling = request && 'control' in request;
  if (!canonicalSite(site)) {
    return null;
  }
  const { installation, origin } = site;
  const digest = proof && !rotation ? verifiedDigest(token, proof.evidence) : tokenDigest(token);
  const client = await connection.connect();
  try {
    await client.query('BEGIN');
    await client.query(sending || controlling ? 'SET LOCAL lock_timeout = \'1s\'' : 'SET LOCAL lock_timeout = \'4s\'');
    const deny = async () => {
      await client.query('ROLLBACK');
      return null;
    };
    // Establishing ownership serializes with legacy business creation and rechecks strict separation.
    if (proof && rotation) {
      const { issuer, subject } = proof.evidence.account;
      await lockAccount(client, issuer, subject);
      if (await businessAccount(client, subject)) {
        return await deny();
      }
    }
    const sites = await client.query<{ organization_id: number; revision: string }>(`
      SELECT organization_id, revision FROM chat_installations
      WHERE id=$1 AND origin=$2 AND enabled AND verified_at <= clock_timestamp()
      FOR NO KEY UPDATE`, [installation, origin]);
    const row = sites.rows[0];
    if (!row || sites.rowCount !== 1) {
      return await deny();
    }
    const { organization_id: organizationId, revision } = row;
    const scope = [organizationId, installation, revision, digest];
    const state = assistanceState(organizationId);
    // Human controls need assistance; drain admits only a visitor message on a thread that staff own.
    // Ordinary sends do not depend on the setting.
    if (controlling && state !== 'on' && !(state === 'drain' && request.control.action === 'message')) {
      return await deny();
    }

    if (!sending && !controlling && command !== 'revoke' && !await reserve(client, organizationId, installation, command)) {
      if (reportLimit) {
        throw new ChatLimit();
      }
      return await deny();
    }
    if (command === 'issue') {
      const conversationId = randomUUID();
      const actorId = randomUUID();
      await client.query(`
        WITH changed AS (INSERT INTO chat_visitor_grants
          (organization_id,installation_id,installation_revision,token_digest,conversation_id,actor_id,issued_at,expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,statement_timestamp(),statement_timestamp()+interval '1 hour')
          RETURNING organization_id,installation_id,installation_revision,conversation_id,actor_id)
        ${auditInsert},'chat_issued',NULL,jsonb_build_object('principal','system',${grantTarget}),${auditTime}`, [...scope, conversationId, actorId]);
      await client.query('COMMIT');
      return { organizationId, revision, conversationId, actorId };
    }

    // Lock order: installation, binding, grant.
    if (proof) {
      if (proof.evidence.organizationId !== organizationId) {
        return await deny();
      }
      const customer = await client.query('SELECT 1 FROM customer_identity_bindings WHERE organization_id=$1 AND id=$2 AND state=\'active\' FOR SHARE', [organizationId, proof.evidence.bindingId]);
      if (customer.rowCount !== 1) {
        return await deny();
      }
    }
    // An upgraded grant is usable only by the binding and provider session stored on it.
    const owner = proof && !rotation ? [proof.evidence.bindingId, proof.evidence.providerSessions] : [];
    const grant = await client.query<{ conversation_id: string; actor_id: string; customer_binding_id: string | null }>(`
      SELECT conversation_id, actor_id, customer_binding_id FROM chat_visitor_grants
      WHERE organization_id=$1 AND installation_id=$2 AND installation_revision=$3 AND token_digest=$4
        ${owner.length ? 'AND customer_binding_id=$5 AND provider_session_digest = ANY($6::text[])' : ''}
      FOR UPDATE`, [...scope, ...owner]);
    const actor = grant.rows[0];
    if (!actor) {
      return await deny();
    }
    // A lock wait can outlive the grant. Check the database clock after acquiring it.
    const valid = `
      WHERE organization_id=$1 AND installation_id=$2 AND installation_revision=$3 AND token_digest=$4
        AND revoked_at IS NULL AND issued_at <= clock_timestamp() AND expires_at > clock_timestamp()`;
    const current = await client.query(command === 'revoke'
      ? `WITH changed AS (
          UPDATE chat_visitor_grants SET revoked_at=clock_timestamp() ${valid}
          RETURNING organization_id,installation_id,installation_revision,conversation_id,actor_id)
        ${auditInsert},'chat_revoked',NULL,jsonb_build_object('principal','visitor',${grantTarget}),${auditTime}`
      : `SELECT 1 FROM chat_visitor_grants ${valid}`, scope);
    if (!current.rowCount) {
      return await deny();
    }
    const open = () => conversationAllows(client, organizationId, actor.conversation_id, actor.customer_binding_id);
    // Withdrawal only reduces authority, and verified sign-in compares the record when it writes it.
    if (command !== 'revoke' && !(proof && rotation) && !await open()) {
      return await deny();
    }
    if (proof) {
      const evidence = proof.evidence;
      const expected = sending ? 'inference' : controlling && request.control.action === 'takeover' ? 'referral' : 'read';
      if (command !== expected || evidence.revision !== revision
        || evidence.conversationId !== actor.conversation_id || evidence.actorId !== actor.actor_id
        || evidence.installation !== installation || evidence.origin !== origin || !proof.current()) {
        return await deny();
      }
      if (!proof.current() || !(await client.query(`
        SELECT 1 FROM chat_visitor_grants ${valid} AND clock_timestamp() < to_timestamp($5::double precision/1000)`, [...scope, evidence.expires])).rowCount) {
        return await deny();
      }
    }
    if (rotation) {
      const { expected, replacement } = rotation;
      if (command !== 'read' || request || expected.organizationId !== organizationId
        || expected.revision !== revision || expected.actorId !== actor.actor_id
        || expected.conversationId !== actor.conversation_id || replacement === digest) {
        return await deny();
      }
      const association = proof ? [proof.evidence.bindingId, proof.evidence.providerSessions[0]] : [];
      const changed = await client.query(`
        WITH changed AS (UPDATE chat_visitor_grants SET token_digest=$5${proof ? ',customer_upgraded_at=clock_timestamp(),customer_binding_id=$6,provider_session_digest=$7' : ''} ${valid}
          RETURNING organization_id,installation_id,installation_revision,conversation_id,actor_id)
        ${auditInsert},${proof ? '\'chat_upgraded\'' : '\'chat_rotated\''},NULL,jsonb_build_object('principal','visitor',${grantTarget}),${auditTime}`, [...scope, replacement, ...association]);
      if (changed.rowCount !== 1
        || (proof && !await recordConversationBinding(client, organizationId, actor.conversation_id, proof.evidence.bindingId))) {
        return await deny();
      }
      const sampled = proof ? performance.now() : 0;
      const clock = await client.query(`
        SELECT floor(extract(epoch FROM expires_at)*1000)::float8 AS expiry,
               floor(extract(epoch FROM clock_timestamp())*1000)::float8 AS observed
        FROM chat_visitor_grants ${valid}`, [organizationId, installation, revision, replacement]);
      const expiry = clock.rows[0]?.expiry;
      proof?.clock.observe(clock.rows[0]?.observed, sampled);
      if (!Number.isSafeInteger(expiry) || !timelyAuthority(proof, expiry)) {
        return await deny();
      }
      await client.query('COMMIT');
      return timelyAuthority(proof, expiry)
        ? {
            organizationId,
            revision,
            actorId: actor.actor_id,
            conversationId: actor.conversation_id,
            rotated: true,
            until: expiry,
          }
        : null;
    }
    if (request) {
      // Recorded bytes only, refused before any debit.
      if (voice?.audio && !await voiceOpen(client, organizationId)) {
        return await deny();
      }
      // The files of this submission. A recording's question (`resolve`) has none.
      const attached = voice ? (voice.audio ? voice.attachments : undefined) : sending ? (request as z.infer<typeof message>).attachments : undefined;
      const owner = { organizationId, conversationId: actor.conversation_id, actorId: actor.actor_id };
      const key = process.env.COMMERCE_TO_CORE_CHAT_KEY;
      const base = process.env.CORE_BASE_URL;
      if (!key || !/^[a-f0-9]{64}$/.test(key) || key === process.env.INTERNAL_API_SECRET
        || (base !== 'https://core:8000' && !(process.env.DIALOGCART_LOCAL_DEVELOPMENT === '1'
          && process.env.NODE_ENV !== 'production' && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(base ?? '')))) {
        return await deny();
      }
      // Held through the Core call; checked before the debit so a refusal is not charged. Return is not gated.
      if (controlling && request.control.action === 'takeover' && !(await lockedChatCategories(client, organizationId)).capabilities.takeover_enabled) {
        return await deny();
      }
      // Checked before the debit, so a refusal is not charged.
      if (attached) {
        const grantEnd = proof?.evidence.expires ?? Number.MAX_SAFE_INTEGER;
        const checked = await sendRefusal(client, owner, attached);
        if (!checked || !timelyAuthority(proof, grantEnd)) {
          return await deny();
        }
        if (!('ok' in checked)) {
          await client.query('COMMIT');
          return { ...owner, revision, receipt: checked };
        }
      }
      // A recording is never a referral: Core refuses voice in the assisted lane.
      const referrals = sending && !voice && state === 'on';
      const assistance = referrals ? await lockedChatCategories(client, organizationId) : undefined;
      const categories = assistance?.categories;
      if (sending || controlling) {
        const debit = await connection.connect();
        try {
          await debit.query('BEGIN');
          await debit.query('SET LOCAL lock_timeout = \'1s\'');
          const charged = await reserve(debit, organizationId, installation, controlling ? command : 'inference', referrals);
          if (!charged && reportLimit) {
            throw new ChatLimit();
          }
          if (!charged || !(await client.query('SELECT 1 FROM chat_visitor_grants WHERE token_digest=$1 AND expires_at > clock_timestamp() AND revoked_at IS NULL', [digest])).rowCount) {
            await debit.query('ROLLBACK');
            return await deny();
          }
          if (attached) {
            await markSent(debit, owner, attached);
          }
          await debit.query('COMMIT');
        } catch (error) {
          await debit.query('ROLLBACK');
          if (error instanceof ChatLimit) {
            throw error;
          }
          return await deny();
        } finally {
          debit.release();
        }
      }
      const sampled = proof ? performance.now() : 0;
      const clock = await client.query(`
        SELECT floor(extract(epoch FROM clock_timestamp())*1000)::float8 AS issued,
               floor(extract(epoch FROM expires_at)*1000)::float8 AS expiry
        FROM chat_visitor_grants WHERE token_digest=$1`, [digest]);
      const { issued, expiry } = clock.rows[0];
      proof?.clock.observe(issued, sampled);
      const limit = Math.min(expiry, proof?.evidence.expires ?? expiry);
      const deadline = Math.min(issued + (sending ? 60000 : 2000), limit);
      // Signed-in history only: a refusal that merely outlived the 2s window is unknown, not a lapse.
      const reading = !!proof && !sending && !controlling;
      const refuse = () => {
        if (reading && timelyAuthority(proof, limit)) {
          throw new Error('History uncertain');
        }
        return deny();
      };
      if (deadline <= issued || !timelyAuthority(proof, deadline)) {
        return await refuse();
      }
      const { audio: bytes, attachments: _files, continuous: _held, others: _value, ...header } = voice ?? {} as Partial<AudioInput>;
      const { displayed, continuous: _typedHeld, others: _typedValue, ...fields } = (voice ? {} : request ?? {}) as Partial<z.infer<typeof message>>;
      // What the page says it holds counts only while nobody else has written since. Read as late as
      // possible before Core is called; a missing or unequal value is "not continuous".
      const said = sending ? voice ?? request as z.infer<typeof message> : undefined;
      const continuity = said?.continuous === undefined
        ? {}
        : { continuous: said.continuous && !!said.others && said.others === await othersValue(client, owner) };
      // ADR-012 6E: Core refuses a bound conversation's request that names no channel. A
      // recording's question (`resolve`) has none. The restricted policy goes on turns only.
      const linked = linkingEnabled() && !(voice && !bytes);
      const restricted = linked && sending ? restrictedPolicy() : null;
      const channel = linked
        ? {
            channel: 'web',
            ...(actor.customer_binding_id ? { binding: actor.customer_binding_id } : {}),
            ...(restricted ? { restricted } : {}),
            ...(displayed ? { displayed: { ordinal: displayed } } : {}),
          }
        : {};
      const payload = {
        organization: organizationId,
        conversation: actor.conversation_id,
        actor: actor.actor_id,
        issued,
        deadline,
        ...(sending ? { expires: expiry, purpose: 'ordinary-v1' } : {}),
        ...(voice
          ? { ...header, contract: 'voice-v1', ...(bytes ? {} : { resolve: true }), ...(attached ? { attachments: attached, attachment_contract: 'attachment-v1' } : {}) }
          : { ...fields, ...(attached ? { contract: 'attachment-v1' } : {}) }),
        ...channel,
        ...continuity,
        // The Core header of `resolve` carries the send fields.
        ...(voice && !bytes ? { expires: expiry, purpose: 'ordinary-v1' } : {}),
        ...((sending || voice) && !assistance ? { authenticated: proof ? true : undefined, sign_in_available: customerModeConfigured() } : {}),
        // ADR-012 1E: capabilities travel only with categories (Core accepts them only there).
        // Core refuses the web booking fields beside categories: the assisted lane drops them.
        ...(assistance ? { assistance_categories: assistance.categories, human_interaction: assistance.capabilities, contact_phone: undefined } : {}),
        ...(controlling ? { control: { ...request.control, expires: expiry } } : {}),
      };
      let result;
      let encoded = JSON.stringify(payload);
      if (categories?.length && Buffer.byteLength(encoded) > 16384) {
        encoded = JSON.stringify({ ...payload, assistance_categories: [] });
      }
      if (referrals && Buffer.byteLength(encoded) > 16384) {
        return await deny();
      }
      const framed = voice ? frame(payload, bytes ?? new Uint8Array(0)) : undefined;
      try {
        if (proof) {
          proof.dispatched = true;
        }
        const response = await fetch(`${base}/api/conversations/${voice ? 'send-audio' : sending ? 'send' : 'history'}`, {
          method: 'POST',
          headers: { 'Content-Type': framed ? 'application/octet-stream' : 'application/json', [INTERNAL_SERVICE_KEY_HEADER]: key },
          body: framed ?? encoded,
          redirect: 'error',
          cache: 'no-store',
          signal: AbortSignal.timeout(sending ? 65000 : 3000),
        });
        if (controlling) {
          if (response.status === 403) {
            return await deny();
          }
          if (!response.ok) {
            throw new Error('Control unavailable');
          }
          const outcome = controlResult.parse(JSON.parse(await boundedText(response, 1024)));
          if ('blocked' in outcome
            ? request.control.action !== 'return'
            : !matchesControl(request.control.action, request.control.seen, request.revision, outcome)) {
            throw new Error('Invalid control receipt');
          }
          if (!(await client.query('SELECT 1 WHERE clock_timestamp() < to_timestamp($1::double precision/1000)', [deadline])).rowCount) {
            if (proof) {
              throw new Error('Control uncertain');
            }
            return await deny();
          }
          // Core has applied the control: a signed-in generation that lapsed meanwhile gets an unknown outcome.
          if (proof && !timelyAuthority(proof, deadline)) {
            throw new Error('Control uncertain');
          }
          // The conversation can be closed to this actor while Core works; Core has still applied the control.
          if (!await open()) {
            throw new Error('Control uncertain');
          }
          await client.query('COMMIT');
          if (timelyAuthority(proof, deadline)) {
            return { organizationId, revision, conversationId: actor.conversation_id, actorId: actor.actor_id, control: outcome };
          }
          if (proof) {
            throw new Error('Control uncertain');
          }
          return null;
        }
        if ((referrals || proof) && !response.ok && response.status !== 400 && response.status !== 403 && response.status !== 401) {
          throw new Error('Uncertain outcome');
        }
        if (!response.ok) {
          return timelyAuthority(proof, deadline) ? await deny() : await refuse();
        }
        result = (voice ? (voice.audio ? submitted : resolved) : sending ? submitted : ('recover' in request ? recoveryPage((request as z.infer<typeof cursor>).after) : historyPage)).parse(await response.json());
      } catch {
        // Core may still have the cursor write in flight. Keep the locks until its authority ends.
        await client.query('SELECT pg_sleep(greatest(0, $1::double precision/1000-extract(epoch FROM clock_timestamp())))', [deadline]);
        if (controlling || proof) {
          throw new Error('Outcome uncertain');
        }
        return await deny();
      } finally {
        framed?.fill(0);
      }
      // By request kind: a recording answers with a receipt, a failure or `none`, never a page.
      const messaging = sending || !!voice;
      const hints = messaging
        ? undefined
        : {
            // The page saves this beside its next message and sends it back with the one after.
            others: await othersValue(client, owner),
            ...await capabilityHints(client, organizationId),
            ...await attachmentsHint(client, organizationId, !!proof).then(attachments => attachments ? { attachments } : {}),
            ...(state !== 'on' && await voiceOpen(client, organizationId) ? { voice: true as const } : {}),
          };
      const shown = !messaging && 'messages' in result
        ? { ...result, messages: await describeAttachments(client, owner, (result as z.infer<typeof page>).messages) }
        : result;
      const timely = await client.query('SELECT 1 WHERE clock_timestamp() < to_timestamp($1::double precision/1000)', [deadline]);
      if (request.revision !== null && 'revision' in result && result.revision !== request.revision) {
        return await deny();
      }
      if (!timely.rowCount || !timelyAuthority(proof, deadline) || !await open()) {
        return await refuse();
      }
      await client.query('COMMIT');
      if (reading ? !timelyRead(proof, deadline, limit) : !timelyAuthority(proof, deadline)) {
        return null;
      }
      return { organizationId, revision, conversationId: actor.conversation_id, actorId: actor.actor_id, ...(messaging
        ? { receipt: result as SendReceipt | AudioReceipt }
        : { page: { ...shown as z.infer<ReturnType<typeof recoveryPage>>, ...hints }, until: deadline, limit }) };
    }
    await client.query('COMMIT');
    return { organizationId, revision, conversationId: actor.conversation_id, actorId: actor.actor_id };
  } catch (error) {
    await client.query('ROLLBACK');
    if (error instanceof ChatLimit) {
      throw error;
    }
    throw new Error('Visitor admission unavailable');
  } finally {
    client.release();
  }
}

const installationCommand = z.discriminatedUnion('action', [
  z.object({ action: z.literal('preview'), origin: z.string().refine(canonicalOrigin) }).strict(),
  z.object({
    action: z.enum(['verify', 'disable']),
    origin: z.string().refine(canonicalOrigin),
    installation: z.string().uuid(),
    revision: z.string().uuid(),
  }).strict(),
]);

export type Installation = {
  installation: string;
  origin: string;
  revision: string;
  enabled: boolean;
  verified: boolean;
};

// The locked tenant this Clerk user administers locally, or null. Runs in the caller's transaction.
async function administratorOrganization(client: PoolClient, orgId: string, userId: string): Promise<number | null> {
  const org = await client.query<{ id: number }>('SELECT id FROM organizations WHERE clerk_org_id=$1 FOR SHARE', [orgId]);
  const id = org.rows[0]?.id;
  if (!id || org.rowCount !== 1) {
    return null;
  }
  // Migration 0005 locks membership without granting UPDATE to the app role.
  const member = await client.query('SELECT public.lock_service_image_member($1,$2) AS locked', [id, userId]);
  if (!member.rows[0]?.locked || !(await client.query(`
      SELECT 1 FROM organization_members WHERE organization_id=$1 AND clerk_user_id=$2
        AND role IN ('owner','admin')`, [id, userId])).rowCount) {
    return null;
  }
  return id;
}

// Server-only. Every website of the administrator's own tenant; reads only.
export async function listInstallations(): Promise<Installation[] | null> {
  const { userId, orgId, orgRole } = await auth();
  if (!userId || !orgId || orgRole !== 'org:admin') {
    return null;
  }
  const client = await connection.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL lock_timeout = \'1s\'');
    const id = await administratorOrganization(client, orgId, userId);
    if (!id) {
      await client.query('ROLLBACK');
      return null;
    }
    const result = await client.query<Installation>(`
      SELECT id AS installation, origin, revision, enabled, verified_at IS NOT NULL AS verified
      FROM chat_installations WHERE organization_id=$1 AND origin IS NOT NULL ORDER BY enabled DESC, origin`, [id]);
    await client.query('COMMIT');
    return result.rows;
  } catch {
    await client.query('ROLLBACK');
    throw new Error('Installation unavailable');
  } finally {
    client.release();
  }
}

// Server-only. Browser verification and activation are separate operations.
export async function manageInstallation(input: z.infer<typeof installationCommand>): Promise<Installation | null> {
  const command = installationCommand.safeParse(input);
  if (!command.success) {
    return null;
  }
  const request = command.data;
  if (request.action !== 'verify') {
    return administer(request);
  }
  const draft = await administer(request);
  if (!draft || !await installed(request)) {
    return null;
  }
  return administer(request, draft);
}

async function administer(request: z.infer<typeof installationCommand>, proof?: Installation & { verifier?: string; tenant?: number }): Promise<(Installation & { verifier?: string; tenant?: number }) | null> {
  const { userId, orgId, orgRole } = await auth();
  if (!userId || !orgId || orgRole !== 'org:admin') {
    return null;
  }
  const client = await connection.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL lock_timeout = \'1s\'');
    const deny = async () => {
      await client.query('ROLLBACK');
      return null;
    };
    const id = await administratorOrganization(client, orgId, userId);
    if (!id) {
      return await deny();
    }
    const scope = [id, request.origin];
    if (request.action === 'verify') {
      const params = [...scope, request.installation, request.revision];
      if (!proof) {
        const draft = await client.query<Installation>(`
          SELECT id AS installation, origin, revision, enabled, verified_at IS NOT NULL AS verified
          FROM chat_installations WHERE organization_id=$1 AND origin=$2 AND id=$3 AND revision=$4
            AND NOT enabled AND verified_at IS NULL`, params);
        await client.query('COMMIT');
        return draft.rows[0] ? { ...draft.rows[0], verifier: userId, tenant: id } : null;
      }
      if (proof.verifier !== userId || proof.tenant !== id) {
        return await deny();
      }
      const activated = await client.query(`
        WITH changed AS (UPDATE chat_installations SET enabled=true, verified_at=clock_timestamp(), revision=gen_random_uuid()
          WHERE organization_id=$1 AND origin=$2 AND id=$3 AND revision=$4 AND NOT enabled AND verified_at IS NULL
          RETURNING organization_id,id,revision)
        ${auditInsert},'chat_verified',$5,jsonb_build_object(
          'principal','administrator','installation',id,'revision',revision),${auditTime}`, [...params, userId]);
      if (activated.rowCount !== 1) {
        return await deny();
      }
    } else if (request.action === 'preview') {
      await client.query(`
        WITH changed AS (INSERT INTO chat_installations (organization_id,origin)
        VALUES ($1,$2) ON CONFLICT (organization_id,origin) DO NOTHING RETURNING organization_id,id,revision)
        ${auditInsert},'chat_draft',$3,jsonb_build_object(
          'principal','administrator','installation',id,'revision',revision),${auditTime}`, [...scope, userId]);
    } else {
      const updated = await client.query(`
        WITH changed AS (UPDATE chat_installations SET enabled=false, verified_at=NULL, revision=gen_random_uuid()
        WHERE organization_id=$1 AND origin=$2 AND id=$3 AND revision=$4
        RETURNING organization_id,id,revision)
        ${auditInsert},'chat_disabled',$5,jsonb_build_object(
          'principal','administrator','installation',id,'revision',revision),${auditTime}`, [...scope, request.installation, request.revision, userId]);
      if (updated.rowCount !== 1) {
        return await deny();
      }
      // Shared-order pre-lock: erasure and retention lock the same grants by primary key.
      await client.query(`SELECT 1 FROM chat_visitor_grants WHERE organization_id=$1 AND installation_id=$2 AND revoked_at IS NULL
        ORDER BY organization_id, conversation_id, actor_id FOR UPDATE`, [id, request.installation]);
      await client.query(`
        WITH changed AS (UPDATE chat_visitor_grants SET revoked_at=clock_timestamp()
        WHERE organization_id=$1 AND installation_id=$2 AND revoked_at IS NULL
        RETURNING organization_id,installation_id,installation_revision,conversation_id,actor_id)
        ${auditInsert},'chat_revoked',$3,jsonb_build_object(
          'principal','administrator',${grantTarget}),${auditTime}`, [id, request.installation, userId]);
    }
    const result = await client.query<Installation>(`
      SELECT id AS installation, origin, revision, enabled, verified_at IS NOT NULL AS verified
      FROM chat_installations WHERE organization_id=$1 AND origin=$2 FOR SHARE`, scope);
    await client.query('COMMIT');
    return result.rows[0] ?? null;
  } catch {
    await client.query('ROLLBACK');
    throw new Error('Installation unavailable');
  } finally {
    client.release();
  }
}

const mailbox = z.string().uuid().refine(value => value !== '00000000-0000-0000-0000-000000000000');
const bindingCommand = z.discriminatedUnion('action', [
  z.object({ action: z.literal('disable'), token: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  z.object({ action: z.literal('enroll'), token: z.string().regex(/^[a-f0-9]{64}$/), mailbox, generation: mailbox, alerts: z.boolean(), recovery: z.boolean() }).strict(),
  z.object({ action: z.literal('recover'), mailbox, generation: mailbox }).strict(),
]);
const bindingProof = visitorScope.extend({
  installation: mailbox,
  origin: z.string(),
  digest: z.string(),
  generation: mailbox,
  mailbox,
  purpose: z.enum(['enroll', 'recover']),
  alerts: z.boolean(),
  recovery: z.boolean(),
  consent: z.literal(true),
  ordinary: z.literal(true),
  protected: z.literal(false),
  erased: z.literal(false),
  verified: position.positive(),
  until: position.positive(),
});

// Isolated server fixture only. Pending material has no credential consumer.
export async function changeVisitorBinding(site: Site, input: unknown, verify?: () => unknown) {
  return changeBinding(site, input, verify);
}

const continuation = bindingProof.extend({ purpose: z.enum(['confirm-view', 'confirm-device']) });
const deviceProof = bindingProof.extend({ purpose: z.literal('replace-device'), replaceAccess: z.literal(true), disableAlerts: z.literal(true) });
const deviceTarget = visitorScope.omit({ revision: true }).extend({
  purpose: z.literal('replace-device'),
  deadline: position.positive(),
  cutoff: position.positive(),
});
type BindingEvidence = z.infer<typeof continuation>;
type Target = Pick<BindingEvidence, 'organizationId' | 'conversationId' | 'actorId'> & { deadline: number };
type ViewHost = {
  current: (successor: BindingEvidence) => unknown;
  open: (target: Target) => Promise<{ target: Target; history: unknown; confirm: () => Promise<boolean>; close: () => Promise<void> }>;
  receive: (history: z.infer<typeof page>) => boolean;
};

// Controlled host only. Never return a credential or a reusable snapshot.
export async function verifiedVisitorView(site: Site, input: unknown, verify: () => unknown, host: ViewHost) {
  return !!host && !!await changeBinding(site, input, verify, host);
}

type DeviceTarget = z.infer<typeof deviceTarget>;
type DeviceHost = {
  current: ViewHost['current'];
  open: (target: DeviceTarget) => Promise<{ target: DeviceTarget; confirm: () => Promise<unknown>; close: () => Promise<void> }>;
  receive: (token: string) => boolean;
};

// Only an isolated trusted coordinator can receive an ordinary replacement.
export async function replaceLostDevice(site: Site, input: unknown, verify: () => unknown, device: DeviceHost) {
  return !!device && !!await changeBinding(site, input, verify, undefined, device);
}

async function changeBinding(site: Site, input: unknown, verify?: () => unknown, host?: ViewHost, device?: DeviceHost) {
  // Only a trusted synchronous authority can supply proof.
  const parsed = bindingCommand.safeParse(input);
  if (process.env.NODE_ENV === 'production' || process.env.DIALOGCART_LOCAL_DEVELOPMENT !== '1'
    || !parsed.success || !canonicalSite(site)) {
    return null;
  }
  const cmd = parsed.data;
  if ((host || device) && cmd.action !== 'recover') {
    return null;
  }
  const { installation, origin } = site;
  const client = await connection.connect();
  let committed = false;
  try {
    const lockSite = async () => {
      await client.query('BEGIN; SET LOCAL lock_timeout = \'4s\'');
      const sites = await client.query<{ organization_id: number; revision: string }>(`
        SELECT organization_id,revision FROM chat_installations
        WHERE id=$1 AND origin=$2 AND enabled AND verified_at<=clock_timestamp() FOR NO KEY UPDATE`, [installation, origin]);
      return sites.rowCount === 1 ? sites.rows[0] : undefined;
    };
    const locked = await lockSite();
    if (!locked || String(locked.organization_id) !== process.env.DIALOGCART_LOCAL_CHAT_ORG) {
      return null;
    }
    const { organization_id: organizationId, revision } = locked;
    if (cmd.action !== 'disable') {
      if (!await reserve(client, organizationId, installation, 'email')) {
        return null;
      }
      await client.query('COMMIT');
      const current = await lockSite();
      if (current?.organization_id !== organizationId || current.revision !== revision) {
        return null;
      }
    }
    const recovering = cmd.action === 'recover';
    const grant = await client.query(`
      SELECT actor_id,conversation_id,customer_binding_id,token_digest,binding_revision,email_alerts,allow_recovery,
        floor(extract(epoch FROM expires_at)*1000)::float8 AS expires,
        floor(extract(epoch FROM binding_verified_at)*1000)::float8 AS consumed,
        floor(extract(epoch FROM binding_until)*1000)::float8 AS deadline
      FROM chat_visitor_grants WHERE organization_id=$1 AND installation_id=$2 AND installation_revision=$3
        AND revoked_at IS NULL AND ${recovering
          ? 'mailbox_id=$4 AND binding_digest=token_digest AND allow_recovery AND binding_verified_at<=clock_timestamp()'
          : 'token_digest=$4'} FOR UPDATE`, [organizationId, installation, revision, recovering ? cmd.mailbox : tokenDigest(cmd.token)]);
    const row = grant.rows[0];
    if (!row || grant.rowCount !== 1 || !await conversationAllows(client, organizationId, row.conversation_id, row.customer_binding_id)) {
      return null;
    }
    if (recovering ? row.deadline <= Date.now() : !(await client.query('SELECT 1 FROM chat_visitor_grants WHERE token_digest=$1 AND issued_at<=clock_timestamp() AND expires_at>clock_timestamp()', [row.token_digest])).rowCount) {
      return null;
    }
    const expected = [organizationId, row.conversation_id, row.actor_id];
    const generation = randomUUID();
    let deadline = Number.MAX_SAFE_INTEGER;
    let currentProof = () => true;
    const clear = 'mailbox_id=NULL,binding_digest=NULL,binding_verified_at=NULL,binding_until=NULL,email_alerts=false,allow_recovery=false';
    let update = clear;
    const params = [...expected, generation];
    let pending: string | undefined;
    let successor: BindingEvidence | undefined;
    let cutoff = 0;
    if (cmd.action !== 'disable') {
      if (!verify || cmd.generation !== row.binding_revision) {
        return null;
      }
      const schema = device ? deviceProof : bindingProof;
      const proof = schema.parse(verify());
      const alerts = recovering ? row.email_alerts : cmd.alerts;
      const recovery = recovering ? row.allow_recovery : cmd.recovery;
      if ((recovering && (!Number.isSafeInteger(row.consumed) || proof.verified <= row.consumed))
        || !(alerts || recovery) || proof.organizationId !== organizationId || proof.revision !== revision
        || proof.installation !== installation || proof.origin !== origin || proof.conversationId !== row.conversation_id
        || proof.actorId !== row.actor_id || proof.digest !== row.token_digest || proof.generation !== cmd.generation
        || proof.purpose !== (device ? 'replace-device' : cmd.action) || proof.mailbox !== cmd.mailbox || proof.alerts !== alerts || proof.recovery !== recovery
        || proof.until - proof.verified > 604800000) {
        return null;
      }
      deadline = recovering ? Math.min(row.deadline, proof.until) : proof.until;
      currentProof = () => JSON.stringify(schema.parse(verify())) === JSON.stringify(proof);
      if (recovering) {
        pending = randomBytes(32).toString('hex');
        update += ',token_digest=$5,expires_at=least(clock_timestamp()+interval \'1 hour\',to_timestamp($6::float8/1000))';
        const digest = device ? tokenDigest(pending) : createHash('sha256').update('pending-recovery-v1:').update(pending).digest('hex');
        if (host || device) {
          update = 'token_digest=$5,binding_digest=$5,email_alerts=false,binding_until=to_timestamp($6::float8/1000),binding_verified_at=to_timestamp($7::float8/1000)';
          if (device) {
            cutoff = Math.min(row.expires, deadline);
            if (!Number.isSafeInteger(cutoff) || cutoff <= Date.now() + 2000) {
              return null;
            }
            update += ',expires_at=to_timestamp($8::float8/1000)';
          }
          successor = continuation.strip().parse({ ...proof, purpose: device ? 'confirm-device' : 'confirm-view', digest, generation, alerts: false, until: deadline });
        }
        params.push(digest, deadline);
        if (host || device) {
          params.push(proof.verified);
          if (device) {
            params.push(cutoff);
          }
        }
      } else {
        update = 'mailbox_id=$5,binding_digest=token_digest,binding_verified_at=to_timestamp($6::float8/1000),binding_until=to_timestamp($7::float8/1000),email_alerts=$8,allow_recovery=$9';
        params.push(cmd.mailbox, proof.verified, deadline, alerts, recovery);
      }
      deadline = Math.min(deadline, proof.verified + 60000, device ? cutoff : Infinity);
      if (proof.verified > Date.now()) {
        return null;
      }
    }
    const valid = async () => currentProof() && Date.now() < deadline && (await client.query(`
      SELECT 1 FROM chat_visitor_grants WHERE organization_id=$1 AND conversation_id=$2 AND actor_id=$3
      AND revoked_at IS NULL AND issued_at<=clock_timestamp() AND extract(epoch FROM clock_timestamp())*1000<$4
      ${recovering && !device ? '' : 'AND expires_at>clock_timestamp()'}`, [...expected, deadline])).rowCount === 1;
    if (!await valid()) {
      return null;
    }
    const changed = await client.query(`
      WITH changed AS (UPDATE chat_visitor_grants SET binding_revision=$4,${update}
        WHERE organization_id=$1 AND conversation_id=$2 AND actor_id=$3 RETURNING *)
      ${auditInsert},'${device ? 'chat_rotated' : recovering ? 'chat_recovery_reserved' : 'chat_binding_changed'}',NULL,
        jsonb_build_object('principal','visitor',${grantTarget}),${auditTime}`, params);
    if (changed.rowCount !== 1 || !await valid()) {
      return null;
    }
    await client.query('COMMIT');
    committed = true;
    if (host || device) {
      if (!successor) {
        return null;
      }
      const proof = successor;
      const current = () => Date.now() < deadline && Date.now() >= proof.verified
        && JSON.stringify(continuation.parse((device ?? host)!.current({ ...proof }))) === JSON.stringify(proof);
      deadline = Math.min(deadline, Date.now() + 2000);
      if (!current()) {
        return null;
      }
      committed = false;
      const active = await lockSite();
      if (active?.organization_id !== organizationId || active.revision !== revision) {
        return null;
      }
      const lockedSuccessor = async () => (await client.query(`
        SELECT 1 FROM chat_visitor_grants WHERE organization_id=$1 AND conversation_id=$2 AND actor_id=$3
          AND installation_id=$4 AND installation_revision=$5 AND binding_revision=$6 AND mailbox_id=$7
          AND token_digest=$8 AND binding_digest=$8 AND NOT email_alerts AND allow_recovery
          AND revoked_at IS NULL AND issued_at<=clock_timestamp() AND binding_verified_at<=clock_timestamp()
          AND binding_verified_at=to_timestamp($11::float8/1000) AND binding_until=to_timestamp($9::float8/1000) AND binding_until>clock_timestamp()
          ${device ? 'AND expires_at=to_timestamp($12::float8/1000) AND expires_at>clock_timestamp() AND (SELECT count(*) FROM chat_visitor_grants WHERE mailbox_id=$7)=1' : ''}
          AND extract(epoch FROM clock_timestamp())*1000<$10 FOR UPDATE`, [...expected, installation, revision, generation, proof.mailbox, proof.digest, proof.until, deadline, proof.verified, ...(device ? [cutoff] : [])])).rowCount === 1
          && await conversationAllows(client, organizationId, row.conversation_id, row.customer_binding_id);
      if (!await lockedSuccessor() || !current()) {
        return null;
      }
      const target = { organizationId, conversationId: proof.conversationId, actorId: proof.actorId, deadline };
      if (device && pending) {
        const request = deviceTarget.parse({ ...target, purpose: 'replace-device', cutoff });
        const matches = (ack: unknown) => JSON.stringify(deviceTarget.parse(ack)) === JSON.stringify(request);
        const access = await device.open({ ...request });
        try {
          if (!matches(access.target) || !await lockedSuccessor() || !matches(await access.confirm())
            || !current() || Date.now() >= deadline || device.receive(pending) !== true) {
            return null;
          }
        } finally {
          await access.close();
        }
        return { generation, pending: undefined };
      }
      if (!host) {
        return null;
      }
      const view = await host.open({ ...target });
      try {
        const history = verifiedPage.parse(view.history);
        if (view.target.organizationId !== organizationId || view.target.conversationId !== target.conversationId
          || view.target.actorId !== target.actorId || view.target.deadline !== deadline
          || !await lockedSuccessor() || await view.confirm() !== true || !current() || Date.now() >= deadline
          || host.receive(history) !== true) {
          return null;
        }
      } finally {
        await view.close();
      }
      return { generation, pending: undefined };
    }
    if (cmd.action === 'enroll' && cmd.alerts) {
      await client.query(`UPDATE chat_visitor_grants SET alert_observed_at=clock_timestamp()
        WHERE organization_id=$1 AND conversation_id=$2 AND actor_id=$3 AND binding_revision=$4
          AND alert_activated_at IS NOT NULL AND alert_observed_at IS NULL`, [...expected, generation]);
    }
    return { generation, pending };
  } catch {
    return null;
  } finally {
    const failed = !committed && !await client.query('ROLLBACK').catch(() => null);
    client.release(failed);
  }
}

const settingsAccess = visitorScope.extend({
  installation: mailbox,
  origin: z.string(),
  purpose: z.literal('read-settings'),
  ordinary: z.literal(true),
  protected: z.literal(false),
  erased: z.literal(false),
  expires: position.positive(),
}).strict();

// Controlled host only. A settings snapshot cannot authorize delivery or recovery.
export async function readVisitorOptions(visitor: Visitor, verify: () => unknown) {
  const { installation, origin, token } = visitor;
  const started = Date.now();
  const local = () => process.env.NODE_ENV !== 'production' && process.env.DIALOGCART_LOCAL_DEVELOPMENT === '1';
  if (!local()) {
    return null;
  }
  try {
    const scope = await authorizeVisitor({ installation, origin, token }, 'read');
    if (!scope || String(scope.organizationId) !== process.env.DIALOGCART_LOCAL_CHAT_ORG) {
      return null;
    }
    const { organizationId, revision, conversationId, actorId } = scope;
    const client = await connection.connect();
    let committed = false;
    try {
      await client.query('BEGIN; SET LOCAL lock_timeout=\'1s\'');
      const site = await client.query(`SELECT 1 FROM chat_installations WHERE organization_id=$1 AND id=$2
        AND revision=$3 AND origin=$4 AND enabled AND verified_at<=clock_timestamp() FOR SHARE`, [organizationId, installation, revision, origin]);
      if (site.rowCount !== 1) {
        return null;
      }
      const key = [organizationId, installation, revision, conversationId, actorId, tokenDigest(token)];
      const subject = 'organization_id=$1 AND installation_id=$2 AND installation_revision=$3 AND conversation_id=$4 AND actor_id=$5 AND token_digest=$6';
      const held = await client.query<{ customer_binding_id: string | null }>(`SELECT customer_binding_id FROM chat_visitor_grants WHERE ${subject} FOR SHARE`, key);
      if (held.rowCount !== 1 || !await conversationAllows(client, organizationId, conversationId, held.rows[0]!.customer_binding_id)) {
        return null;
      }
      const proof = settingsAccess.parse(verify());
      const deadline = Math.min(started + 2000, proof.expires);
      const current = () => JSON.stringify(settingsAccess.parse(verify())) === JSON.stringify(proof)
        && local() && String(organizationId) === process.env.DIALOGCART_LOCAL_CHAT_ORG && Date.now() < deadline;
      if (proof.installation !== installation || proof.origin !== origin || proof.organizationId !== organizationId
        || proof.revision !== revision || proof.conversationId !== conversationId || proof.actorId !== actorId || !current()) {
        return null;
      }
      const result = await client.query(`SELECT binding_revision AS generation, email_alerts AS alerts, allow_recovery AS recovery,
        floor(extract(epoch FROM expires_at)*1000)::float8 AS expires,
        floor(extract(epoch FROM binding_until)*1000)::float8 AS until,
        binding_until>clock_timestamp() AS active
        FROM chat_visitor_grants WHERE ${subject} AND revoked_at IS NULL AND issued_at<=clock_timestamp()
          AND expires_at>clock_timestamp() AND extract(epoch FROM clock_timestamp())*1000<$7
          AND (binding_until IS NULL OR binding_until<=clock_timestamp() OR
            (binding_digest=token_digest AND binding_verified_at<=clock_timestamp() AND
              (NOT email_alerts OR (alert_observed_at>=alert_activated_at AND alert_observed_at<=clock_timestamp()))))`, [...key, deadline]);
      if (result.rowCount !== 1 || !current()) {
        return null;
      }
      const row = result.rows[0];
      const generation = mailbox.parse(row.generation);
      await client.query('COMMIT');
      committed = true;
      if (!current() || Date.now() >= row.expires || (row.active && Date.now() >= row.until)) {
        return null;
      }
      return { generation, alerts: !!row.active && row.alerts === true, recovery: !!row.active && row.recovery === true };
    } finally {
      const failed = !committed && !await client.query('ROLLBACK').catch(() => null);
      client.release(failed);
    }
  } catch {
    return null;
  }
}
