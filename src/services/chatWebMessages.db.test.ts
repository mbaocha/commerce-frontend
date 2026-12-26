// ADR-012 limitation 7: a web customer message is recorded as received before anything can refuse it,
// and a browser stays "continuous" only while nobody else has written since its last reply.
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';

import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { POST as audioPost } from '@/app/api/chat/audio/route';
import { POST as chatPost } from '@/app/api/chat/route';
import { connection } from '@/libs/DB';
import { authorizeVisitor, issueVisitor, sendVisitor, upgradeVisitor, widgetHistory } from '@/services/chatAdmission';
import { frame } from '@/services/chatFrame';
import { othersValue } from '@/services/chatOthers';
import { markedAttempts, recordWebMessage } from '@/services/chatWebMessages';
import { sessionDigests } from '@/services/customerBinding';

const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && process.env.DB_NAME === 'dialogcart_test_chat' && process.env.DB_HOST?.startsWith('/');

process.env.CUSTOMER_IDENTITY_KEY_ID = 'k1';
process.env.CUSTOMER_IDENTITY_DIGEST_KEY = Buffer.alloc(32, 7).toString('base64url');

const own = 'https://chat.example.org';
const reply = { revision: 1, input: 1, reply: 2 };

async function participant() {
  const installation = randomUUID();
  const origin = `https://w${installation}.example.org`;
  await connection.query(`
    INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at)
    VALUES (1,$1,$2,true,now())`, [installation, origin]);
  const issued = await issueVisitor({ installation, origin }, true);
  if (!issued) {
    throw new Error('Expected scoped visitor');
  }
  return { installation, origin, token: issued.token };
}

type Visitor = Awaited<ReturnType<typeof participant>>;

async function scope(visitor: Visitor) {
  const { rows: [grant] } = await connection.query<{ organizationId: number; conversationId: string; actorId: string }>(`
    SELECT organization_id AS "organizationId", conversation_id AS "conversationId", actor_id AS "actorId"
    FROM chat_visitor_grants WHERE installation_id=$1 ORDER BY issued_at DESC LIMIT 1`, [visitor.installation]);
  return grant!;
}

const row = async (visitor: Visitor) => (await connection.query<{ attempt: string; token: string }>(`
  SELECT w.attempt_id AS attempt, w.token FROM chat_web_messages w
  JOIN chat_visitor_grants g USING (organization_id, conversation_id, actor_id)
  WHERE g.installation_id=$1 ORDER BY w.recorded_at`, [visitor.installation])).rows;

// Another participant of the same conversation writes.
async function other(visitor: Visitor, actor: string = randomUUID()) {
  const { organizationId, conversationId } = await scope(visitor);
  await connection.query(`
    INSERT INTO chat_web_messages AS m (organization_id, conversation_id, actor_id, attempt_id, recorded_at)
    VALUES ($1, $2, $3, $4, clock_timestamp())
    ON CONFLICT (organization_id, conversation_id, actor_id) DO UPDATE SET token=gen_random_uuid()`, [organizationId, conversationId, actor, randomUUID()]);
}

const usage = async (installation: string) => (await connection.query<{ n: number }>(`
  SELECT COALESCE(sum(consumed), 0)::int AS n FROM chat_usage WHERE installation_id=$1 AND capability='inference'`, [installation])).rows[0]!.n;

function core(answer: (url: string) => unknown = () => reply) {
  const sent: { url: string; body: Record<string, any> }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    sent.push({ url, body: typeof init.body === 'string' ? JSON.parse(init.body) : {} });
    return Response.json(answer(url));
  }));
  return sent;
}

function post(visitor: Visitor, body: object, headers: Record<string, string> = {}, slot = randomUUID(), token = visitor.token) {
  return chatPost(new NextRequest(`${own}/api/chat`, {
    method: 'POST',
    headers: {
      'origin': own,
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
      'cookie': `__Host-dc-${visitor.installation}-${slot}=${token}`,
      ...headers,
    },
    body: JSON.stringify({ installation: visitor.installation, origin: visitor.origin, slot, ...body }),
  }));
}

const send = (change: object = {}) => ({ action: 'send', retry: randomUUID(), revision: null, text: 'yes', attempt: randomUUID(), ...change });
const history = (change: object = {}) => ({ action: 'history', revision: null, after: 0, read: null, ...change });
const marker = (attempt: string = randomUUID()) => ({ retry: randomUUID(), attempt });

// The same chat, bound to a signed-in customer under a new credential.
async function bound(who: Visitor) {
  const grant = await authorizeVisitor(who, 'read');
  const { rows: [binding] } = await connection.query(`
    INSERT INTO customer_identity_bindings(organization_id,issuer,subject_digest,key_id)
    VALUES(1,'fixture',md5(random()::text),'k') RETURNING id`);
  const proof = { ...grant!, installation: who.installation, origin: who.origin, audience: 'dialogcart-web' as const, purpose: 'ordinary-history' as const, bindingId: binding.id, expires: Date.now() + 30000, account: { issuer: 'fixture', subject: 'subject' }, providerSessions: sessionDigests(1, 'fixture', 'subject', 'session') };
  core(() => ({ revision: 3, read: 1, unread: false, messages: [] }));
  const successor = { ...who, ...await upgradeVisitor(who, () => proof) };

  return successor;
}

describe.skipIf(!isolated)('a web message is recorded as received', () => {
  const sites: string[] = [];

  async function visitor() {
    const made = await participant();
    sites.push(made.origin);
    vi.stubEnv('CHAT_INSTALL_ORIGINS', sites.join(','));
    return made;
  }

  beforeEach(() => {
    vi.stubEnv('CHAT_COMMERCE_ORIGIN', own);
    vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
    vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('keeps one row per participant; only a new attempt changes it', async () => {
    const who = await visitor();
    const attempt = randomUUID();

    expect(await recordWebMessage(who, false, [attempt])).toBe(true);

    const [first] = await row(who);

    expect(await recordWebMessage(who, false, [attempt])).toBe(true);
    expect(await row(who)).toEqual([first]);

    const next = randomUUID();
    await recordWebMessage(who, false, [next]);
    const [second] = await row(who);

    expect(second!.attempt).toBe(next);
    expect(second!.token).not.toBe(first!.token);

    // A report naming the attempt already stored and another one records the other.
    await recordWebMessage(who, false, [randomUUID(), next]);

    expect((await row(who))[0]!.token).not.toBe(second!.token);
    expect(await row(who)).toHaveLength(1);
  });

  it('writes nothing for a credential that names no chat that may still be written to', async () => {
    const who = await visitor();
    for (const token of ['', 'x'.repeat(64), '0'.repeat(64)]) {
      expect(await recordWebMessage({ ...who, token }, false, [randomUUID()])).toBe(false);
      expect(await recordWebMessage({ ...who, token }, true, [randomUUID()])).toBe(false);
    }

    expect(await recordWebMessage({ ...who, origin: 'https://other.example.org' }, false, [randomUUID()])).toBe(false);

    await connection.query('UPDATE chat_visitor_grants SET issued_at=clock_timestamp()-interval \'40 days\', expires_at=clock_timestamp()-interval \'31 days\' WHERE installation_id=$1', [who.installation]);

    expect(await recordWebMessage(who, false, [randomUUID()])).toBe(false);

    await connection.query('UPDATE chat_visitor_grants SET expires_at=clock_timestamp()-interval \'29 days\' WHERE installation_id=$1', [who.installation]);

    expect(await recordWebMessage(who, false, [randomUUID()])).toBe(true);

    const revoked = await visitor();
    await authorizeVisitor(revoked, 'revoke');

    expect(await recordWebMessage(revoked, false, [randomUUID()])).toBe(false);
    expect(await row(revoked)).toEqual([]);
  });

  it('finds a signed-in chat by its slot credential without a sign-in proof, and no other customer\'s', async () => {
    const who = await visitor();
    const successor = await bound(who);

    expect(successor.token).not.toBe(who.token);
    expect(await recordWebMessage(successor, true, [randomUUID()])).toBe(true);
    expect(await row(who)).toHaveLength(1);
    // The same credential presented as anonymous, and the replaced credential, name nothing.
    expect(await recordWebMessage(successor, false, [randomUUID()])).toBe(false);
    expect(await recordWebMessage(who, true, [randomUUID()])).toBe(false);
  });

  it('reads markers strictly: at most ten well-formed pairs, otherwise nothing', () => {
    const pair = marker();

    expect(markedAttempts([pair])).toEqual([pair.attempt]);

    for (const bad of [undefined, 'x', [{ ...pair, extra: 1 }, { retry: 1 }], [{ attempt: pair.attempt }], Array.from({ length: 11 }, () => marker())]) {
      expect(markedAttempts(bad)).toEqual([]);
    }
  });

  it('writes before every refusal of a send, and not for an unreadable request', async () => {
    const who = await visitor();
    const sent = core();
    const written = async (change: object, status: number, headers?: Record<string, string>) => {
      const before = (await row(who))[0]?.token;
      const response = await post(who, send(change), headers);

      expect(response.status).toBe(status);
      expect((await row(who))[0]!.token).not.toBe(before);
    };

    // A stale revision, a missing sign-in, and a spent limit.
    await written({ revision: 9, text: '' }, 409);
    await connection.query(`
      INSERT INTO chat_usage (organization_id,installation_id,capability,window_start,consumed)
      SELECT 1,$1,'inference',date_trunc('minute',now())+n*interval '1 minute',30
      FROM generate_series(0,1) n ON CONFLICT (organization_id,installation_id,capability,window_start)
      DO UPDATE SET consumed=excluded.consumed`, [who.installation]);
    await written({}, 429);

    expect(sent).toEqual([]);

    const before = await row(who);

    expect((await post(who, { ...send(), unknown: 1 })).status).toBe(403);
    expect(await row(who)).toEqual(before);

    // A signed-in send finds only a signed-in chat, which is all that can reach Core that way.
    expect((await post(who, send({ action: 'customer-send' }))).status).toBe(403);
    expect(await row(who)).toEqual(before);

    const successor = await bound(who);
    for (const headers of [{}, { authorization: 'Bearer a.b.c' }] as Record<string, string>[]) {
      const token = (await row(who))[0]!.token;

      expect((await post(successor, send({ action: 'customer-send' }), headers)).status).toBe(403);
      expect((await row(who))[0]!.token).not.toBe(token);
    }
  });

  it('refuses the send, after about five seconds, when it cannot be recorded', { timeout: 30_000 }, async () => {
    const who = await visitor();
    await recordWebMessage(who, false, [randomUUID()]);
    const sent = core();
    const blocker = await connection.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM chat_web_messages w JOIN chat_visitor_grants g USING (organization_id,conversation_id,actor_id) WHERE g.installation_id=$1 FOR UPDATE OF w', [who.installation]);
      const started = Date.now();
      const response = await post(who, send());
      const took = Date.now() - started;

      expect(response.status).toBe(503);
      expect(took).toBeGreaterThanOrEqual(4500);
      expect(took).toBeLessThan(8000);
      expect(sent).toEqual([]);
      expect(await usage(who.installation)).toBe(0);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    // Nothing is left held, and the next send goes through.
    await vi.waitFor(() => expect(connection.totalCount - connection.idleCount).toBe(0));

    expect((await post(who, send())).status).toBe(200);
  });

  it('records after a brief delay and sends once', { timeout: 20_000 }, async () => {
    const who = await visitor();
    await recordWebMessage(who, false, [randomUUID()]);
    const [before] = await row(who);
    const sent = core();
    const blocker = await connection.connect();
    await blocker.query('BEGIN');
    await blocker.query('SELECT 1 FROM chat_web_messages w JOIN chat_visitor_grants g USING (organization_id,conversation_id,actor_id) WHERE g.installation_id=$1 FOR UPDATE OF w', [who.installation]);
    const pending = post(who, send());
    await new Promise(resolve => setTimeout(resolve, 700));

    expect(sent).toEqual([]);

    await blocker.query('ROLLBACK');
    blocker.release();

    expect((await pending).status).toBe(200);
    expect(sent).toHaveLength(1);
    expect((await row(who))[0]!.token).not.toBe(before!.token);
  });

  it('gives up without leaking a connection when the pool is exhausted', { timeout: 30_000 }, async () => {
    const who = await visitor();
    const held = await Promise.all(Array.from({ length: connection.options.max! }, () => connection.connect()));
    const started = Date.now();

    await expect(recordWebMessage(who, false, [randomUUID()])).rejects.toThrow('not recorded in time');

    expect(Date.now() - started).toBeLessThan(8000);

    held.forEach(client => client.release());
    await vi.waitFor(() => expect({ used: connection.totalCount - connection.idleCount, waiting: connection.waitingCount }).toEqual({ used: 0, waiting: 0 }));

    expect(await recordWebMessage(who, false, [randomUUID()])).toBe(true);
  });

  it('records every one of many concurrent sends to one chat through a full pool', { timeout: 30_000 }, async () => {
    const who = await visitor();
    core();
    const responses = await Promise.all(Array.from({ length: 30 }, () => post(who, send())));

    // Admission allows four at once; the rest are refused, after being recorded.
    expect(responses.every(response => [200, 409, 429, 503].includes(response.status))).toBe(true);
    expect(await Promise.all(Array.from({ length: 40 }, () => recordWebMessage(who, false, [randomUUID()])))).toEqual(Array.from({ length: 40 }, () => true));
    expect(await row(who)).toHaveLength(1);

    await vi.waitFor(() => expect({ used: connection.totalCount - connection.idleCount, waiting: connection.waitingCount }).toEqual({ used: 0, waiting: 0 }));
  });

  it('confirms reported markers in history, repeating nothing for an attempt already recorded', async () => {
    const who = await visitor();
    core(() => ({ revision: 3, messages: [], read: 0, unread: false }));
    const lost = marker();
    const load = async (markers?: unknown) => (await post(who, history(markers === undefined ? {} : { markers }))).json();

    expect(await load()).not.toHaveProperty('recorded');
    expect(await row(who)).toEqual([]);
    expect((await load([lost])).recorded).toEqual([lost.attempt]);

    const [first] = await row(who);

    expect((await load([lost])).recorded).toEqual([lost.attempt]);
    expect(await row(who)).toEqual([first]);

    await load([marker()]);

    expect((await row(who))[0]!.token).not.toBe(first!.token);

    // Two unreported attempts are both confirmed by one report.
    const two = [marker(), marker()];

    expect((await load(two)).recorded).toEqual(two.map(item => item.attempt));
    // An unreadable report is not confirmed and does not refuse the page.
    expect(await load([{ retry: 'x' }])).not.toHaveProperty('recorded');
  });

  it('records markers sent with a later message as well as that message', async () => {
    const who = await visitor();
    core();
    const lost = marker();
    const attempt = randomUUID();
    await post(who, send({ attempt, markers: [lost] }));

    expect((await row(who))[0]!.attempt).toBe(attempt);
  });

  it('sends continuous true only for the value loaded before anyone else wrote', async () => {
    const who = await visitor();
    const sent = core(url => url.endsWith('/history') ? { revision: 3, messages: [], read: 0, unread: false } : reply);
    const load = async () => (await widgetHistory(who, { revision: null, read: null, after: 0 }) as unknown as { others: string }).others;
    const say = async (change: object) => {
      await post(who, send(change));
      return sent.at(-1)!.body;
    };
    const others = await load();

    // A browser's own messages never change its value.
    expect(await say({ continuous: true, others })).toMatchObject({ continuous: true });
    expect(await say({ continuous: true, others })).toMatchObject({ continuous: true });
    expect(await say({ continuous: false, others })).toMatchObject({ continuous: false });
    expect(await say({ continuous: true })).toMatchObject({ continuous: false });
    expect(await say({ continuous: true, others: 'f'.repeat(64) })).toMatchObject({ continuous: false });
    // A page that does not send the member adds nothing to what Core receives.
    expect(await say({ others })).not.toHaveProperty('continuous');
    expect(await say({})).not.toHaveProperty('others');

    await other(who);

    expect(await say({ continuous: true, others })).toMatchObject({ continuous: false });

    const next = await load();

    expect(next).not.toBe(others);
    expect(await say({ continuous: true, others: next })).toMatchObject({ continuous: true });
  });

  it('compares after admission, so a message that arrives while a send waits counts', async () => {
    const who = await visitor();
    const sent = core();
    const others = await othersValue(connection, await scope(who));
    const blocker = await connection.connect();
    await blocker.query('BEGIN');
    await blocker.query('SELECT 1 FROM chat_visitor_grants WHERE installation_id=$1 FOR UPDATE', [who.installation]);
    const pending = sendVisitor(who, { retry: randomUUID(), revision: null, text: 'yes', continuous: true, others });
    await new Promise(resolve => setTimeout(resolve, 300));
    await other(who);
    await blocker.query('ROLLBACK');
    blocker.release();

    expect(await pending).toEqual(reply);
    expect(sent.at(-1)!.body.continuous).toBe(false);
  });

  it('records a recording before its sign-in proof and its bytes, and nothing for a resolve', async () => {
    const who = await visitor();
    const slot = randomUUID();
    const submit = (header: object, authorization?: string) => audioPost(new NextRequest(`${own}/api/chat/audio`, {
      method: 'POST',
      headers: {
        'origin': own,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/octet-stream',
        'cookie': `__Host-dc-${who.installation}-${slot}=${who.token}`,
        ...(authorization ? { authorization } : {}),
      },
      body: frame({ installation: who.installation, origin: who.origin, slot, retry: randomUUID(), revision: null, mode: 'visitor', ...header }, new Uint8Array()) as BodyInit,
    }));

    await submit({ resolve: true });

    expect(await row(who)).toEqual([]);

    const attempt = randomUUID();

    expect((await submit({ attempt }, 'Bearer a.b.c')).status).toBe(403);
    expect((await row(who))[0]!.attempt).toBe(attempt);

    // Voice is off here: refused after the frame was read, still recorded.
    const next = randomUUID();
    await submit({ attempt: next, continuous: true, others: 'f'.repeat(64) });

    expect((await row(who))[0]!.attempt).toBe(next);
  });
});
