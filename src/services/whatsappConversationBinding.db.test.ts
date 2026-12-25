// ADR-012 6E-a: a WhatsApp thread grant carries no customer binding, so a conversation record closes the
// conversation to it. Same isolated database and fakes as the turn suites.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { connection } from '@/libs/DB';

import type { MetaReply, MetaRequest, User } from './whatsapp.fixtures';
import { captureConsole, database, entry, fakeMeta, isolated, payload, secretDirectory, text, user } from './whatsapp.fixtures';
import { ingest } from './whatsappIngress';
import { createMetaClient } from './whatsappMeta';
import { BOUND_DISPATCHED_REPLY, BOUND_REPLY, NEW_CHAT_REPLY } from './whatsappOutgoing';
import { ATTEMPTS, claimDelivery, claimEvent, reapLeases, sendDelivery } from './whatsappQueue';
import { runTurn } from './whatsappTurn';

describe.skipIf(!isolated)('whatsApp conversation binding', () => {
  let db: ReturnType<typeof database>;
  let secrets: Awaited<ReturnType<typeof secretDirectory>>;
  let meta: Awaited<ReturnType<typeof fakeMeta>>;
  let core: Awaited<ReturnType<typeof fakeMeta>>;
  let echoed: Awaited<ReturnType<typeof fakeMeta>>['state']['reply'];
  let ordinal = 0;
  let sendStatus: number[] = [];
  let sendAlways: number | null = null;
  let historyStatus: number | null = null;
  let historyKind = 'ai';
  let onSend: (() => Promise<void>) | null = null;
  let onHistory: (() => Promise<void>) | null = null;

  function fakeCore(request: MetaRequest): Promise<MetaReply> {
    const body = request.body;
    const failure = request.url.endsWith('/send') ? sendStatus.shift() ?? sendAlways : historyStatus;
    const reply = async (): Promise<MetaReply> => {
      if (request.url.endsWith('/history')) {
        await onHistory?.();
        return failure
          ? { status: failure }
          : { body: { messages: [{ ordinal: body.after + 1, kind: historyKind, body: `answer for ${body.conversation}` }] } };
      }
      await onSend?.();
      if (failure) {
        return { status: failure };
      }
      ordinal += 2;
      return { body: { revision: ordinal, input: ordinal - 1, reply: ordinal, withhold: false } };
    };
    return reply();
  }

  beforeAll(async () => {
    secrets = await secretDirectory();
    meta = await fakeMeta();
    core = await fakeMeta();
    echoed = meta.state.reply;
    core.state.reply = fakeCore;
    vi.stubEnv('DIALOGCART_WHATSAPP_SECRET_DIR', secrets.dir);
    db = database();

    expect((await connection.query('SELECT current_user AS name')).rows[0].name).toBe('dcart_app');
  });

  beforeEach(async () => {
    captureConsole();
    await secrets.keys(['k1', 1]);
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');
    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '');
    vi.stubEnv('DIALOGCART_LOCAL_DEVELOPMENT', '1');
    vi.stubEnv('CORE_BASE_URL', core.url);
    vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'ab'.repeat(32));
    vi.stubEnv('WHATSAPP_RESTRICTED_POLICY', JSON.stringify({ version: 1, fields: ['card_number'] }));
    vi.stubEnv('WHATSAPP_NOTICE', JSON.stringify({ version: 'n1', text: 'the notice' }));
    await db.clear();
    meta.requests.splice(0);
    core.requests.splice(0);
    meta.state.reply = echoed;
    [sendStatus, onSend, onHistory, sendAlways, historyStatus, historyKind] = [[], null, null, null, null, 'ai'];
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await meta?.close();
    await core?.close();
    await db?.operator.end();
  });

  type Target = Awaited<ReturnType<ReturnType<typeof database>['endpoint']>>;

  const deliver = (target: Target, ...messages: unknown[]) => ingest(target.appRef, payload(entry(target, { messages })));
  const due = () => db.rows('UPDATE whatsapp_events SET available_at=clock_timestamp() - interval \'1 second\'');
  const claimed = async () => {
    await due();
    const claim = await claimEvent();

    expect(claim).not.toBeNull();

    return claim!;
  };
  const turn = async () => runTurn(await claimed());
  const say = async (target: Target, from: User, body: string) => {
    await deliver(target, text(from, body));
    return turn();
  };
  const flush = async () => {
    const client = createMetaClient({ baseUrl: meta.url, timeoutMs: 1000 });
    for (let claim = await claimDelivery(); claim; claim = await claimDelivery()) {
      await sendDelivery(claim, client);
    }
    return meta.requests.splice(0).map(request => request.body.text.body as string);
  };
  const sends = () => core.requests.filter(request => request.url.endsWith('/send')).map(request => request.body);
  const histories = () => core.requests.filter(request => request.url.endsWith('/history'));
  const events = () => db.rows(`SELECT state, outcome, attempts, dispatch_count AS dispatched, dispatch_retry_id AS retry
    FROM whatsapp_events WHERE kind='message' ORDER BY seq`);
  const lapse = () => db.rows('UPDATE whatsapp_events SET lease_until=clock_timestamp() - interval \'1 second\' WHERE state=\'claimed\'');

  const bind = (conversation: string, org = 1) => db.rows(`INSERT INTO chat_conversation_bindings(organization_id,conversation_id,binding_id)
    VALUES($1,$2,NULL)`, [org, conversation]);
  const grantState = () => db.rows(`SELECT conversation_id AS conversation, revoked_at IS NOT NULL AS revoked, expires_at
    FROM chat_visitor_grants WHERE thread_id IS NOT NULL ORDER BY issued_at`);
  const unsupported = async (target: Awaited<ReturnType<ReturnType<typeof database>['endpoint']>>, from: User) => {
    const { text: _, ...message } = text(from, 'x');
    await deliver(target, { ...message, type: 'location', location: { latitude: 0, longitude: 0 } });
    return turn();
  };

  // One answered message, so the thread has a grant and nothing is pending.
  async function talking(name: string) {
    const target = await db.endpoint();
    const from = user(name);
    await say(target, from, 'hello');
    await flush();
    const [grant] = await grantState();
    core.requests.splice(0);
    return { target, from, grant: grant!, conversation: grant!.conversation as string };
  }

  it('makes no Core call, keeps the grant as it is, and leaves "new chat" working', async () => {
    const { target, from, grant, conversation } = await talking('closed');
    await bind(conversation);
    await say(target, from, 'book a haircut');

    expect(await flush()).toEqual([BOUND_REPLY]);
    expect(core.requests).toEqual([]);
    expect((await events()).at(-1)).toMatchObject({ outcome: 'fixed', dispatched: 0 });
    expect(await grantState()).toEqual([grant]);

    await unsupported(target, from);

    expect(await flush()).toEqual([BOUND_REPLY]);
    expect(await grantState()).toEqual([grant]);

    await say(target, from, 'new chat');

    expect(await flush()).toEqual([NEW_CHAT_REPLY]);

    await say(target, from, 'again');

    expect(sends()).toHaveLength(1);
    expect(sends()[0].conversation).not.toBe(conversation);
  });

  it('is not affected by a record in another tenant', async () => {
    const { target, from, conversation } = await talking('elsewhere');
    await bind(conversation, 2);
    await say(target, from, 'two');

    expect(sends()).toHaveLength(1);
  });

  it('after a send, warns once that it may have gone through, then only that the chat cannot continue', async () => {
    const { target, from, grant, conversation } = await talking('dispatched');
    sendStatus = [500];
    await say(target, from, 'book it');
    await bind(conversation);
    core.requests.splice(0);
    await turn();

    expect(await flush()).toEqual([BOUND_DISPATCHED_REPLY]);
    expect((await events()).at(-1)).toMatchObject({ outcome: 'abandoned', dispatched: 1 });

    await say(target, from, 'hello?');

    expect(await flush()).toEqual([BOUND_REPLY]);
    expect(core.requests).toEqual([]);
    expect(await grantState()).toMatchObject([{ conversation, revoked: false }]);
    expect(grant.revoked).toBe(false);
  });

  it.each(['text', 'unsupported'] as const)('gives the dispatched notice to a later %s message while an earlier one is uncleared', async (kind) => {
    const { target, from, conversation } = await talking(`uncleared-${kind}`);
    sendStatus = [500];
    await say(target, from, 'book it');
    await db.rows('UPDATE whatsapp_events SET attempts=$1 WHERE state=\'pending\'', [ATTEMPTS]);
    await claimed();
    await lapse();
    await reapLeases();
    await flush();

    expect((await events()).at(-1)).toMatchObject({ state: 'failed', dispatched: 1 });

    await bind(conversation);
    core.requests.splice(0);
    await (kind === 'text' ? say(target, from, 'something else') : unsupported(target, from));

    expect(await flush()).toEqual([BOUND_DISPATCHED_REPLY]);

    await say(target, from, 'and now');

    expect(await flush()).toEqual([BOUND_REPLY]);
    expect(core.requests).toEqual([]);
    expect(await grantState()).toMatchObject([{ conversation, revoked: false }]);
  });

  it('asks Core for no history when the record commits during the send', async () => {
    const { target, from, conversation } = await talking('midway');
    onSend = async () => {
      await bind(conversation);
    };
    await say(target, from, 'two');

    expect(histories()).toEqual([]);
    expect(await flush()).toEqual([BOUND_DISPATCHED_REPLY]);
    expect(await grantState()).toMatchObject([{ conversation, revoked: false }]);
  });

  // The failures that would otherwise revoke the grant: a restart, a refusal status, and a last attempt.
  it.each([
    ['send', 410, BOUND_REPLY],
    ['send', 422, BOUND_DISPATCHED_REPLY],
    ['history', 500, BOUND_DISPATCHED_REPLY],
  ] as const)('does not revoke a closed grant when %s ends the turn with %d', async (step, status, notice) => {
    const { target, from, conversation } = await talking(`terminal-${step}-${status}`);
    const close = async () => {
      await bind(conversation);
    };
    if (step === 'send') {
      [onSend, sendStatus] = [close, [status]];
    } else {
      [onHistory, historyStatus] = [close, status];
    }
    await deliver(target, text(from, 'two'));
    await db.rows('UPDATE whatsapp_events SET attempts=$1 WHERE state=\'pending\'', [ATTEMPTS - 1]);
    await turn();

    expect(await flush()).toEqual([notice]);
    expect(await grantState()).toMatchObject([{ conversation, revoked: false }]);
  });

  it('expires a queued reply part once the conversation is closed', async () => {
    const { target, from, conversation } = await talking('queued');
    await say(target, from, 'two');
    await bind(conversation);

    expect(await flush()).toEqual([]);
    expect(await db.rows('SELECT state FROM whatsapp_deliveries ORDER BY created_at DESC, part LIMIT 1')).toEqual([{ state: 'expired' }]);
  });

  it('refuses a turn that was waiting on the grant when the record committed', async () => {
    const { target, from, conversation } = await talking('waiting');
    await deliver(target, text(from, 'two'));
    const claim = await claimed();
    const other = await db.holder();
    await other.query('SELECT 1 FROM chat_visitor_grants WHERE conversation_id=$1 FOR UPDATE', [conversation]);
    await other.query('INSERT INTO chat_conversation_bindings(organization_id,conversation_id,binding_id) VALUES(1,$1,NULL)', [conversation]);
    const running = runTurn(claim);
    await db.waiting();
    await other.query('COMMIT');
    await other.end();
    await running;

    expect(core.requests).toEqual([]);
    expect(await flush()).toEqual([BOUND_REPLY]);
  });
});
