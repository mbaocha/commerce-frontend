// ADR-012 6C-2 contract recheck §3: WhatsApp turns against a real Core with NLU stubbed. Run by a harness that
// starts Core and stubs its engine: a text containing "fail-turn" raises, anything else answers ANSWER.
// CORE_CONTRACT_GAPS names what that Core has not built yet (default: M1 `withhold`, M2 410).
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { INTERNAL_SERVICE_KEY_HEADER } from '@/libs/internalAuth';

import type { User } from './whatsapp.fixtures';
import { captureConsole, database, entry, fakeMeta, isolated, payload, secretDirectory, text, user } from './whatsapp.fixtures';
import { ingest } from './whatsappIngress';
import { createMetaClient } from './whatsappMeta';
import { ABANDONED_REPLY, WITHHELD_REPLY } from './whatsappOutgoing';
import { ATTEMPTS, claimDelivery, claimEvent, sendDelivery } from './whatsappQueue';
import { runTurn } from './whatsappTurn';

const coreUrl = process.env.CORE_CONTRACT_URL ?? '';
const gaps = (process.env.CORE_CONTRACT_GAPS ?? 'M1,M2').split(',');
const ANSWER = 'the stubbed answer';

type Exchange = { scenario: string; path: string; request: any; status: number; response: any; lost: boolean };

describe.skipIf(!isolated || !coreUrl)('whatsApp turns against real Core', () => {
  let db: ReturnType<typeof database>;
  let secrets: Awaited<ReturnType<typeof secretDirectory>>;
  let meta: Awaited<ReturnType<typeof fakeMeta>>;
  let coreDb: pg.Client;
  let lose: 'send' | 'history' | null = null;
  const exchanges: Exchange[] = [];
  const realFetch = globalThis.fetch;

  beforeAll(async () => {
    secrets = await secretDirectory();
    meta = await fakeMeta();
    vi.stubEnv('DIALOGCART_WHATSAPP_SECRET_DIR', secrets.dir);
    db = database();
    coreDb = new pg.Client({ host: process.env.CORE_CONTRACT_DB_HOST, port: Number(process.env.CORE_CONTRACT_DB_PORT), user: process.env.CHAT_FIXTURE_USER, database: 'dialogcart_core' });
    await coreDb.connect();
    // Record what crosses the wire; `lose` drops one answer after Core has handled the request.
    vi.stubGlobal('fetch', async (input: any, init?: any) => {
      const url = String(input);
      const response = await realFetch(input, init);
      if (!url.startsWith(`${coreUrl}/api/conversations/`)) {
        return response;
      }
      const path = url.slice(url.lastIndexOf('/') + 1);
      const lost = lose === path;
      exchanges.push({ scenario: expect.getState().currentTestName!.split(' > ').pop()!, path, request: JSON.parse(init.body), status: response.status, response: await response.clone().json().catch(() => null), lost });
      if (lost) {
        lose = null;
        throw new TypeError('lost answer');
      }
      return response;
    });
  });

  beforeEach(async () => {
    captureConsole();
    await secrets.keys(['k1', 1]);
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');
    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '');
    vi.stubEnv('DIALOGCART_LOCAL_DEVELOPMENT', '1');
    vi.stubEnv('CORE_BASE_URL', coreUrl);
    vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
    vi.stubEnv('WHATSAPP_RESTRICTED_POLICY', JSON.stringify({ version: 1, fields: ['card_number'] }));
    vi.stubEnv('WHATSAPP_NOTICE', JSON.stringify({ version: 'n1', text: 'the notice' }));
    await db.clear();
    meta.requests.splice(0);
    lose = null;
  });

  afterAll(async () => {
    if (process.env.CORE_CONTRACT_CAPTURE) {
      writeFileSync(process.env.CORE_CONTRACT_CAPTURE, `${JSON.stringify({ coreHead: process.env.CORE_CONTRACT_HEAD, gaps, exchanges }, null, 1)}\n`);
    }
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await meta?.close();
    await coreDb?.end();
    await db?.operator.end();
  });

  async function start(name: string) {
    return { target: await db.endpoint(), from: user(name) };
  }
  type Chat = Awaited<ReturnType<typeof start>>;

  const deliver = ({ target }: Chat, from: User, body: string) => ingest(target.appRef, payload(entry(target, { messages: [text(from, body)] })));
  const turn = async () => {
    await db.rows('UPDATE whatsapp_events SET available_at=clock_timestamp() - interval \'1 second\'');
    const claim = await claimEvent();

    expect(claim).not.toBeNull();

    return runTurn(claim!);
  };
  const say = async (chat: Chat, body: string) => {
    await deliver(chat, chat.from, body);
    return turn();
  };
  const flush = async () => {
    const client = createMetaClient({ baseUrl: meta.url, timeoutMs: 1000 });
    for (let claim = await claimDelivery(); claim; claim = await claimDelivery()) {
      await sendDelivery(claim, client);
    }
    return meta.requests.splice(0).map(request => request.body.text.body as string).filter(body => body !== 'the notice');
  };
  const events = () => db.rows(`SELECT state, outcome, attempts, dispatch_count AS dispatched, dispatch_restarted AS restarted
    FROM whatsapp_events WHERE kind='message' ORDER BY seq`);
  const mine = () => exchanges.filter(item => item.scenario === expect.getState().currentTestName!.split(' > ').pop());
  const sends = () => mine().filter(item => item.path === 'send');
  const conversationOf = () => sends()[0]!.request.conversation as string;
  // Runs the oldest unsettled event until it settles.
  const exhaust = async () => {
    for (let run = 0; run < ATTEMPTS + 1; run += 1) {
      if (await turn() === 'settled') {
        return;
      }
    }
    throw new Error('never settled');
  };
  const reply = gaps.includes('M1') ? WITHHELD_REPLY : ANSWER;

  it('first send and history: the reply is stored and delivered (M1: withheld while Core sends no withhold)', async () => {
    const chat = await start('first');

    expect(await say(chat, 'do you have a slot')).toBe('settled');

    const first = await flush();
    // Only a delivered reply is reported back as displayed.
    await db.rows('UPDATE whatsapp_deliveries SET state=\'delivered\', delivered_at=clock_timestamp() WHERE reply_ordinal IS NOT NULL');
    await say(chat, 'and tomorrow');

    expect(sends().map(item => item.status)).toEqual([200, 200]);
    expect(Object.keys(sends()[0]!.response).sort()).toEqual(gaps.includes('M1') ? ['input', 'reply', 'revision'] : ['input', 'reply', 'revision', 'withhold']);
    expect(mine().filter(item => item.path === 'history').map(item => item.status)).toEqual([200, 200]);
    expect(first).toEqual([reply]);
    // A withheld reply is never reported back as displayed.
    expect('displayed' in sends()[1]!.request).toBe(!gaps.includes('M1'));
    expect(sends()[1]!.response.reply).toBeGreaterThan(sends()[0]!.response.reply);
  });

  it.each(['send', 'history'] as const)('a lost %s answer replays the same retry and Core returns the same turn', async (path) => {
    const chat = await start(`lost${path}`);
    lose = path;

    expect(await say(chat, 'do you have a slot')).toBe('released');
    expect(await turn()).toBe('settled');

    const [one, two] = sends();

    expect(two!.request.retry).toBe(one!.request.retry);
    expect(two!.request.text).toBe(one!.request.text);
    expect([one!.status, two!.status]).toEqual([200, 200]);
    expect(two!.response).toEqual(one!.response);
    expect(await flush()).toEqual([reply]);
  });

  // Commerce gives up a turn by starting a new conversation, so the open turn is made directly in Core.
  // Core stays busy past the cutoff: only the open turn's own retry closes it.
  it('a second send while one is open is 409 and not counted, until the open turn is replayed', async () => {
    const chat = await start('busy');
    await say(chat, 'hello');
    await flush();
    const { displayed: _, ...body } = sends()[0]!.request;
    const open = { ...body, revision: sends()[0]!.response.revision, retry: randomUUID(), text: 'fail-turn open' };
    const direct = async () => {
      const issued = Date.now();
      const response = await realFetch(`${coreUrl}/api/conversations/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [INTERNAL_SERVICE_KEY_HEADER]: 'a'.repeat(64) },
        body: JSON.stringify({ ...open, issued, deadline: issued + 60_000, sent_at: issued }),
      });
      return await response.json() as { reply: number | null };
    };

    expect((await direct()).reply).toBeNull();
    expect(await say(chat, 'two')).toBe('released');
    expect((await events())[1]).toMatchObject({ outcome: null, attempts: 0, dispatched: 0 });

    await sleep(65_000);

    expect(await turn()).toBe('released');
    expect((await direct()).reply).toBeGreaterThan(0);
    expect(await turn()).toBe('settled');
    expect(sends().map(item => item.status)).toEqual([200, 409, 409, 200]);
    expect((await events())[1]).toMatchObject({ state: 'done', attempts: 0, dispatched: 1 });
    expect(await flush()).toEqual([reply]);
  }, 120_000);

  it('a failed turn answers reply null until the cutoff, then recovers on the same retry (M3)', async () => {
    const chat = await start('failed');

    expect(await say(chat, 'fail-turn now')).toBe('released');
    expect(await turn()).toBe('released');
    expect(sends().map(item => item.response.reply)).toEqual([null, null]);

    await sleep(65_000);

    expect(await turn()).toBe('settled');

    const retries = new Set(sends().map(item => item.request.retry));

    expect(retries.size).toBe(1);
    expect(sends()[2]!.response.reply).toBeGreaterThan(0);

    const [event] = await events();

    expect(event).toMatchObject({ state: 'done', outcome: 'notice' });

    const history = mine().find(item => item.path === 'history')!.response.messages;
    const notice = 'Your message was saved, but no reply was posted. You can send a new message.';
    process.stdout.write(`M3 event: ${JSON.stringify(event)}\n`);

    expect(history).toMatchObject([{ kind: 'system', body: notice }]);
    // M1 covers Core's own recovery notice too.
    expect(await flush()).toEqual([gaps.includes('M1') ? WITHHELD_REPLY : notice]);
  }, 120_000);

  it.each([
    ['revoked', 'UPDATE core_state.conversation_actors SET revoked_at=clock_timestamp() WHERE conversation_id=$1'],
    ['erased', 'UPDATE core_state.conversations SET erased=true WHERE conversation_id=$1'],
  ])('a %s Core conversation: M2 403 retries to abandonment, 410 restarts once', async (name, change) => {
    const chat = await start(name);
    await say(chat, 'hello');
    await flush();
    await coreDb.query(change, [conversationOf()]);
    await deliver(chat, chat.from, 'again');
    await exhaust();
    const after = sends().slice(1);
    const [, event] = await events();

    if (gaps.includes('M2')) {
      expect(after.map(item => item.status)).toEqual(Array.from({ length: ATTEMPTS }, () => 403));
      expect(event).toMatchObject({ outcome: 'abandoned', restarted: false });
      expect(await flush()).toEqual([ABANDONED_REPLY]);
    } else {
      expect(after.map(item => item.status)).toEqual([410, 200]);
      expect(after[1]!.request.conversation).not.toBe(conversationOf());
      expect(await flush()).toEqual([reply]);
    }
  });

  it('a lapsed Core actor is renewed and the next message answered', async () => {
    const chat = await start('lapsed');
    await say(chat, 'hello');
    await flush();
    await coreDb.query(`UPDATE core_state.conversation_actors SET created_at=clock_timestamp() - interval '1 hour',
      expires_at=clock_timestamp() - interval '1 minute' WHERE conversation_id=$1`, [conversationOf()]);

    expect(await say(chat, 'again')).toBe('settled');
    expect(sends().map(item => item.status)).toEqual([200, 200]);
    expect(await flush()).toEqual([reply]);
  });

  // W-08: Core stamps each message for 7 days. Moving every stored time back stands in for the wait.
  it.each([
    ['a minute short of', '6 days 23 hours 59 minutes', true],
    ['a minute past', '7 days 1 minute', false],
  ] as const)('a thread idle %s the 7-day message expiry resumes only while its history is retained', async (name, idle, retained) => {
    const chat = await start(name);
    await say(chat, 'hello');
    await flush();
    const conversation = conversationOf();
    for (const table of ['conversation_messages', 'conversation_actors']) {
      await coreDb.query(`UPDATE core_state.${table} SET created_at=created_at - $2::interval, expires_at=expires_at - $2::interval WHERE conversation_id=$1`, [conversation, idle]);
    }
    await db.rows(`UPDATE chat_visitor_grants SET issued_at=issued_at - interval '${idle}', expires_at=expires_at - interval '${idle}'`);
    const stored = async () => (await coreDb.query('SELECT ordinal, expires_at FROM core_state.conversation_messages WHERE conversation_id=$1 ORDER BY ordinal', [conversation])).rows;
    const before = await stored();
    await deliver(chat, chat.from, 'back again');
    await exhaust();

    if (retained) {
      expect(sends().map(item => item.status)).toEqual([200, 200]);
      expect(sends()[1]!.request.conversation).toBe(conversation);
      // Renewal does not extend what was already stored.
      expect((await stored()).slice(0, before.length)).toEqual(before);
      expect(await flush()).toEqual([reply]);
    } else {
      expect(sends().slice(1).map(item => item.status)).toEqual(Array.from({ length: ATTEMPTS }, () => 403));
      expect(await stored()).toEqual(before);
      expect(await flush()).toEqual([ABANDONED_REPLY]);
      expect(await say(chat, 'hello again')).toBe('settled');
      expect(sends().at(-1)!.request.conversation).not.toBe(conversation);
      expect(await flush()).toEqual([reply]);
    }
  });
});
