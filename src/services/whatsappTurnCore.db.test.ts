// ADR-012 6C-2 contract recheck §3: WhatsApp turns against a real Core with NLU stubbed. Run by a harness that
// starts Core and stubs its engine: a text containing "fail-turn" raises; one containing "offer-options" asks
// QUESTION and offers OPTIONS, with Core's DIALOGCART_SERVICE_IMAGES set to 1 ("images-off": 0); a later turn
// answers what the engine was given (seen()); anything else answers ANSWER.
// Core reads the business's restricted fields from Commerce before each turn: this file serves the real route on
// CORE_CONTRACT_INTERNAL_PORT, and the harness points Core's INTERNAL_API_BASE_URL at it (same INTERNAL_API_SECRET).
// CORE_CONTRACT_GAPS names what that Core has not built yet (default: M1 `withhold`, M2 410).
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { INTERNAL_SERVICE_KEY_HEADER } from '@/libs/internalAuth';

import type { User } from './whatsapp.fixtures';
import { captureConsole, database, entry, fakeMeta, isolated, payload, secretDirectory, text, user } from './whatsapp.fixtures';
import { ingest } from './whatsappIngress';
import { createMetaClient } from './whatsappMeta';
import { ABANDONED_REPLY, WITHHELD_REPLY } from './whatsappOutgoing';
import { ATTEMPTS, claimDelivery, claimEvent, cleanup, runWorker, sendDelivery } from './whatsappQueue';
import { runTurn } from './whatsappTurn';

const coreUrl = process.env.CORE_CONTRACT_URL ?? '';
const gaps = (process.env.CORE_CONTRACT_GAPS ?? 'M1,M2').split(',');
const ANSWER = 'the stubbed answer';
// Core's fixed reply to a turn that failed and is proven to have written nothing (6i).
const FAILED_REPLY = 'I couldn\'t complete that request. Please try again.';
const OPTIONS = ['White', 'Silver'];
const QUESTION = 'Which finish: White or Silver?';
// The harness's echo of the engine's input: the turn's text and the displayed choices Core holds for it.
const seen = (value: string) => `engine saw '${value}' against ['White', 'Silver']`;

type Exchange = { scenario: string; path: string; request: any; status: number; response: any; lost: boolean };

describe.skipIf(!isolated || !coreUrl)('whatsApp turns against real Core', () => {
  let db: ReturnType<typeof database>;
  let secrets: Awaited<ReturnType<typeof secretDirectory>>;
  let meta: Awaited<ReturnType<typeof fakeMeta>>;
  let coreDb: pg.Client;
  let lose: 'send' | 'history' | null = null;
  let commerce: Server;
  let down = false;
  const reads: number[] = [];
  const exchanges: Exchange[] = [];
  const realFetch = globalThis.fetch;

  beforeAll(async () => {
    secrets = await secretDirectory();
    meta = await fakeMeta();
    vi.stubEnv('DIALOGCART_WHATSAPP_SECRET_DIR', secrets.dir);
    db = database();
    coreDb = new pg.Client({ host: process.env.CORE_CONTRACT_DB_HOST, port: Number(process.env.CORE_CONTRACT_DB_PORT), user: process.env.CHAT_FIXTURE_USER, database: 'dialogcart_core' });
    await coreDb.connect();
    const { GET } = await import('@/app/api/internal/organizations/[organizationId]/details/route');
    commerce = createServer(async (req, res) => {
      const url = new URL(req.url!, 'http://127.0.0.1');
      const organizationId = /^\/api\/internal\/organizations\/(\d+)\/details$/u.exec(url.pathname)?.[1];
      const response = down || !organizationId
        ? new Response(null, { status: down ? 503 : 404 })
        : await GET(new Request(url, { headers: req.headers as Record<string, string> }), { params: Promise.resolve({ organizationId }) });
      reads.push(response.status);
      res.writeHead(response.status, { 'content-type': 'application/json' });
      res.end(Buffer.from(await response.arrayBuffer()));
    });
    await new Promise<void>(resolve => commerce.listen(Number(process.env.CORE_CONTRACT_INTERNAL_PORT), '127.0.0.1', resolve));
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
    vi.stubEnv('WHATSAPP_NATIVE_INTERACTIONS', '');
    vi.stubEnv('CORE_BASE_URL', coreUrl);
    vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
    vi.stubEnv('WHATSAPP_RESTRICTED_POLICY', JSON.stringify({ version: 1, fields: ['card_number'] }));
    vi.stubEnv('WHATSAPP_NOTICE', JSON.stringify({ version: 'n1', text: 'the notice' }));
    await db.clear();
    meta.requests.splice(0);
    lose = null;
    down = false;
    reads.splice(0);
  });

  afterAll(async () => {
    if (process.env.CORE_CONTRACT_CAPTURE) {
      writeFileSync(process.env.CORE_CONTRACT_CAPTURE, `${JSON.stringify({ coreHead: process.env.CORE_CONTRACT_HEAD, gaps, exchanges }, null, 1)}\n`);
    }
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    commerce?.close();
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
  const failedReply = gaps.includes('M1') ? WITHHELD_REPLY : FAILED_REPLY;
  // Keeps a failed turn open: while `run` runs, Core cannot store its fixed failed-turn reply.
  const unanswered = async <T>(run: () => Promise<T>) => {
    await coreDb.query(`CREATE FUNCTION public.refuse_failed_reply() RETURNS trigger LANGUAGE plpgsql
      AS $fn$ BEGIN RAISE EXCEPTION 'uncommittable reply'; END $fn$;
      CREATE TRIGGER refuse_failed_reply BEFORE INSERT ON core_state.conversation_messages FOR EACH ROW
      WHEN (NEW.body = $body$${FAILED_REPLY}$body$) EXECUTE FUNCTION public.refuse_failed_reply()`);
    try {
      return await run();
    } finally {
      await coreDb.query('DROP TRIGGER refuse_failed_reply ON core_state.conversation_messages; DROP FUNCTION public.refuse_failed_reply()');
    }
  };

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

  it('while the organization cannot be read no turn runs; the message waits, then is answered or recorded as expired', async () => {
    const chat = await start('outage');
    await say(chat, 'hello');
    await flush();
    const taken = async () => Number((await coreDb.query('SELECT count(*) FROM core_state.conversation_messages m JOIN core_state.conversation_actors a USING (organization_id,conversation_id,actor_id) WHERE m.conversation_id=$1 AND a.kind=\'visitor\'', [conversationOf()])).rows[0].count);

    expect(reads).toEqual([200]);

    down = true;

    expect(await say(chat, 'do you have a slot')).toBe('released');

    for (let run = 0; run < ATTEMPTS; run += 1) {
      expect(await turn()).toBe('released');
    }

    // More runs than there are attempts, and none is charged: the message is still held.
    expect(sends().slice(1).map(item => item.status)).toEqual(Array.from({ length: ATTEMPTS + 1 }, () => 409));
    expect(reads.slice(1)).toEqual(Array.from({ length: ATTEMPTS + 1 }, () => 503));
    expect(await taken()).toBe(1);
    expect((await events())[1]).toMatchObject({ state: 'pending', outcome: null, attempts: 0, dispatched: 0 });
    expect(await flush()).toEqual([]);

    down = false;

    expect(await turn()).toBe('settled');
    expect(await taken()).toBe(2);
    expect(await flush()).toEqual([reply]);

    // An outage outlasting the queue's own age limit ends the message with a recorded outcome and no reply.
    down = true;

    expect(await say(chat, 'and tomorrow')).toBe('released');

    await db.rows('UPDATE whatsapp_events SET received_at=received_at - interval \'23 hours\' WHERE state=\'pending\'');
    await cleanup();

    expect((await events())[2]).toMatchObject({ state: 'expired', outcome: 'retention' });
    expect(await taken()).toBe(2);
    expect(await flush()).toEqual([]);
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

    expect((await unanswered(direct)).reply).toBeNull();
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

  it('a failed turn that wrote nothing is answered with the fixed reply on the first run (M3)', async () => {
    const chat = await start('failed');

    expect(await say(chat, 'fail-turn now')).toBe('settled');
    expect(sends().map(item => item.status)).toEqual([200]);
    expect(sends()[0]!.response.reply).toBeGreaterThan(0);
    expect((await events())[0]).toMatchObject({ state: 'done', outcome: 'replied', attempts: 0, dispatched: 1 });
    expect(mine().find(item => item.path === 'history')!.response.messages).toMatchObject([{ kind: 'ai', body: FAILED_REPLY }]);
    expect(await flush()).toEqual([failedReply]);
  });

  // The queue's own schedule: nothing here makes a released message claimable early.
  it('under the worker\'s natural schedule a failed turn is answered without waiting for the cutoff', async () => {
    const chat = await start('timing');
    vi.stubEnv('WHATSAPP_TEXT_TURNS', '1');
    const delivered = () => meta.requests.map(request => request.body.text.body as string).filter(body => body !== 'the notice');
    const stop = new AbortController();
    const started = performance.now();
    await deliver(chat, chat.from, 'fail-turn now');
    const worker = runWorker({ signal: stop.signal, meta: createMetaClient({ baseUrl: meta.url, timeoutMs: 1000 }), turn: runTurn });
    try {
      while (delivered().length === 0 && performance.now() - started < 150_000) {
        await sleep(100);
      }
    } finally {
      stop.abort();
      await worker;
    }
    const milliseconds = Math.round(performance.now() - started);
    process.stdout.write(`natural schedule (node ${process.version}): reply delivered after ${milliseconds} ms, ${sends().length} send(s), ${JSON.stringify(delivered())}\n`);

    expect(milliseconds).toBeLessThan(10_000);
    expect(delivered()).toEqual([failedReply]);
    expect(sends()).toHaveLength(1);
  }, 180_000);

  it('a failed turn whose reply cannot be stored answers reply null until the cutoff, then recovers on the same retry', async () => {
    const chat = await start('unknown');

    expect(await unanswered(() => say(chat, 'fail-turn now'))).toBe('released');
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
    process.stdout.write(`cutoff recovery event: ${JSON.stringify(event)}\n`);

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

  // 6D-1: the stubbed engine stands for the question only. The options, their history and the turn a tap
  // makes are real Core's; binding the label to a choice happens in the engine and is not shown here.
  it('native controls come from real Core history, and a tap is the typed label to Core, also after the grant lapses', async () => {
    vi.stubEnv('WHATSAPP_NATIVE_INTERACTIONS', '1');
    const target = await db.endpoint();
    const client = createMetaClient({ baseUrl: meta.url, timeoutMs: 1000 });
    const received = async () => {
      for (let claim = await claimDelivery(); claim; claim = await claimDelivery()) {
        await sendDelivery(claim, client);
      }
      return meta.requests.splice(0).map(request => request.body).filter(body => body.text?.body !== 'the notice');
    };
    // One inbound message, run to the end: what it sent to Core and what Meta received.
    const exchange = async (from: User, message: object) => {
      const before = mine().length;
      await ingest(target.appRef, payload(entry(target, { messages: [message] })));

      expect(await turn()).toBe('settled');

      const calls = mine().slice(before);
      return {
        sends: calls.filter(item => item.path === 'send'),
        history: calls.filter(item => item.path === 'history'),
        sent: await received(),
      };
    };
    const offer = async (name: string, body = 'offer-options') => {
      const from = user(name);
      return { from, ...await exchange(from, text(from, body)) };
    };
    const tap = (from: User, id: string, title: string) => (
      { ...text(from, 'x'), type: 'interactive', text: undefined, interactive: { type: 'button_reply', button_reply: { id, title } } });
    const buttons = (sent: any[]) => sent.find(body => body.type === 'interactive')!.interactive.action.buttons.map((button: any) => button.reply);
    const visitorMessages = async (conversation: string) => (await coreDb.query(
      'SELECT count(*)::int AS count FROM core_state.conversation_messages m JOIN core_state.conversation_actors a '
      + 'USING (organization_id,conversation_id,actor_id) WHERE m.conversation_id=$1 AND a.kind=\'visitor\'',
      [conversation],
    )).rows[0].count as number;

    // Real Core history carries the options, which leave as buttons.
    const tapper = await offer('tapper');

    expect(tapper.history[0]!.request.channel).toBe('whatsapp');
    expect(tapper.history[0]!.response.messages.at(-1).presentation).toMatchObject({ kind: 'options', options: OPTIONS });

    const choices = buttons(tapper.sent);

    expect(choices.map((choice: any) => choice.title)).toEqual(OPTIONS);
    expect(tapper.sent.at(-1).interactive.body.text).toBe(QUESTION);

    // A tap and the typed label reach Core as the same turn, with the same displayed choices.
    const typist = await offer('typist');
    const tapped = await exchange(tapper.from, tap(tapper.from, choices[1].id, choices[1].title));
    const typed = await exchange(typist.from, text(typist.from, 'Silver'));
    const turnOf = ({ request }: Exchange) => ({ members: Object.keys(request).filter(key => key !== 'tapped').sort(), text: request.text, channel: request.channel, restricted: request.restricted });

    expect([tapped.sends.length, typed.sends.length]).toEqual([1, 1]);
    expect(turnOf(tapped.sends[0]!)).toEqual(turnOf(typed.sends[0]!));
    // Only a tap names the reply it answered.
    expect([tapped.sends[0]!.request.tapped, typed.sends[0]!.request.tapped]).toEqual([expect.any(Number), undefined]);
    expect(tapped.sends[0]!.request).toMatchObject({ text: 'Silver', channel: 'whatsapp' });
    expect(tapped.sent.map(body => body.text?.body)).toEqual([seen('Silver')]);
    expect(typed.sent.map(body => body.text?.body)).toEqual([seen('Silver')]);

    // Core's images flag off: no presentation, so the same question is plain text.
    const plain = await offer('plain', 'images-off offer-options');

    expect(plain.history[0]!.request.channel).toBe('whatsapp');
    expect(plain.history[0]!.response.messages.at(-1).presentation ?? null).toBeNull();
    expect(plain.sent.map(body => [body.type, body.text?.body])).toEqual([['text', QUESTION]]);

    // More than an hour later both sides' grant has expired: it is renewed and the tap is one turn.
    const late = await offer('late');
    const conversation = late.sends[0]!.request.conversation as string;
    await coreDb.query(`UPDATE core_state.conversation_actors SET created_at=created_at - interval '61 minutes',
      expires_at=expires_at - interval '61 minutes' WHERE conversation_id=$1 AND kind='visitor'`, [conversation]);
    await db.rows('UPDATE chat_visitor_grants SET issued_at=issued_at - interval \'61 minutes\', expires_at=expires_at - interval \'61 minutes\'');
    const lapsed = async () => (await coreDb.query(
      'SELECT bool_and(expires_at <= clock_timestamp()) AS lapsed FROM core_state.conversation_actors WHERE conversation_id=$1 AND kind=\'visitor\'',
      [conversation],
    )).rows[0].lapsed as boolean;

    // Both of Commerce's grants are backdated; only this thread's is used again.
    const current = async () => (await db.rows(
      `SELECT expires_at > clock_timestamp() AS current FROM chat_visitor_grants WHERE conversation_id='${conversation}'`,
    ) as { current: boolean }[]).map(row => row.current);

    expect([await lapsed(), await current()]).toEqual([true, [false]]);

    const before = await visitorMessages(conversation);
    const after = await exchange(late.from, tap(late.from, buttons(late.sent)[0].id, 'White'));

    expect(after.sends.map(item => [item.status, item.request.text, item.request.conversation])).toEqual([[200, 'White', conversation]]);
    expect(after.sent.map(body => body.text?.body)).toEqual([seen('White')]);
    expect(await visitorMessages(conversation)).toBe(before + 1);
    expect([await lapsed(), await current()]).toEqual([false, [true]]);
    // Nothing is left to run or send.
    expect(await claimEvent()).toBeNull();
    expect(await received()).toEqual([]);
  });
});
