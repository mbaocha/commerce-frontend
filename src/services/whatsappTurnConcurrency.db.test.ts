// ADR-012 6C-2: the concurrency and recovery cases of the approved design (§6) that
// whatsappTurn.db.test.ts does not cover. Same isolated database and fakes.
import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { connection } from '@/libs/DB';

import type { MetaReply, MetaRequest, User } from './whatsapp.fixtures';
import { captureConsole, change, database, entry, fakeMeta, isolated, payload, secretDirectory, text, user } from './whatsapp.fixtures';
import { disableEndpoint } from './whatsappEndpoints';
import { ingest } from './whatsappIngress';
import { createMetaClient } from './whatsappMeta';
import { ABANDONED_REPLY, NEW_CHAT_REPLY, UNPROCESSED_REPLY, UNREADABLE_REPLY, UNSUPPORTED_REPLY } from './whatsappOutgoing';
import { ATTEMPTS, claimDelivery, claimEvent, cleanup, reapLeases, rekey, sendDelivery } from './whatsappQueue';
import { fence, runTurn } from './whatsappTurn';

describe.skipIf(!isolated)('whatsApp text turn concurrency and recovery on PostgreSQL', () => {
  let db: ReturnType<typeof database>;
  let secrets: Awaited<ReturnType<typeof secretDirectory>>;
  let meta: Awaited<ReturnType<typeof fakeMeta>>;
  let core: Awaited<ReturnType<typeof fakeMeta>>;
  let echoed: Awaited<ReturnType<typeof fakeMeta>>['state']['reply'];
  let lines: string[] = [];
  let ordinal = 0;
  let sendStatus: number[] = [];
  let onSend: (() => Promise<void>) | null = null;
  let onHistory: (() => Promise<void>) | null = null;

  function fakeCore(request: MetaRequest): Promise<MetaReply> {
    const body = request.body;
    const failure = request.url.endsWith('/send') ? sendStatus.shift() : undefined;
    const reply = async (): Promise<MetaReply> => {
      if (request.url.endsWith('/history')) {
        await onHistory?.();
        return { body: { messages: [{ ordinal: body.after + 1, kind: 'ai', body: 'the answer' }] } };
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
    lines = captureConsole();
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
    [sendStatus, onSend, onHistory] = [[], null, null];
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
  const grants = () => db.rows(`SELECT conversation_id AS conversation, actor_id AS actor, revoked_at IS NOT NULL AS revoked
    FROM chat_visitor_grants WHERE thread_id IS NOT NULL ORDER BY issued_at`);
  const events = () => db.rows(`SELECT state, outcome, attempts, dispatch_count AS dispatched, dispatch_retry_id AS retry
    FROM whatsapp_events WHERE kind='message' ORDER BY seq`);
  const expireGrants = () => db.rows(`UPDATE chat_visitor_grants SET issued_at=clock_timestamp() - interval '2 hours',
    expires_at=clock_timestamp() - interval '1 hour' WHERE thread_id IS NOT NULL`);
  const lapse = () => db.rows('UPDATE whatsapp_events SET lease_until=clock_timestamp() - interval \'1 second\' WHERE state=\'claimed\'');
  // The terminal state a writer outside the turn leaves behind.
  const terminate = () => db.rows(`UPDATE whatsapp_events SET state='done', outcome='failed', content=NULL, content_key_id=NULL,
    lease_token=NULL, lease_until=NULL, settled_at=clock_timestamp() WHERE state IN ('pending','claimed')`);
  const fenceIn = async (claim: Awaited<ReturnType<typeof claimed>>, call: 'send' | 'history') => {
    const client = await connection.connect();
    try {
      await client.query('BEGIN');
      const result = await fence(client, claim, call);
      await client.query('COMMIT');
      return result;
    } finally {
      client.release();
    }
  };

  async function start(name: string) {
    return { target: await db.endpoint(), from: user(name) };
  }

  // ---- Duplicates, parallel senders and claim order ----

  it('one message delivered and claimed concurrently gives one event, turn and reply', async () => {
    const { target, from } = await start('duplicate');
    const message = text(from, 'hello');
    await Promise.all([deliver(target, message), deliver(target, message), deliver(target, message)]);
    await due();
    const claims = (await Promise.all([claimEvent(), claimEvent()])).filter(claim => claim !== null);

    expect(claims).toHaveLength(1);
    expect(await runTurn(claims[0]!)).toBe('settled');

    await deliver(target, message);
    await due();

    expect(await claimEvent()).toBeNull();
    expect(await events()).toHaveLength(1);
    expect(sends()).toHaveLength(1);
    expect(await flush()).toEqual(['the notice', 'the answer']);
  });

  it('two senders hold turns at the same time in separate conversations', async () => {
    const target = await db.endpoint();
    await deliver(target, text(user('parallel-a'), 'a'), text(user('parallel-b'), 'b'));
    const first = await claimed();
    const second = await claimed();
    let arrived = 0;
    let open: () => void = () => {};
    const both = new Promise<void>((resolve) => {
      open = resolve;
    });
    onSend = async () => {
      arrived += 1;
      if (arrived === 2) {
        open();
      }
      await both;
    };

    expect(await Promise.all([runTurn(first), runTurn(second)])).toEqual(['settled', 'settled']);
    expect(new Set(sends().map(send => send.conversation)).size).toBe(2);
    expect(await grants()).toHaveLength(2);
  });

  it('a second message during a turn is stored at once, waits without charge and continues the conversation', async () => {
    const { target, from } = await start('second');
    let stored = '';
    let claimable: unknown = 'unchecked';
    onSend = async () => {
      onSend = null;
      stored = await deliver(target, text(from, 'second')).then(() => 'stored', (error: Error) => error.message);
      claimable = await claimEvent();
    };

    expect(await say(target, from, 'first')).toBe('settled');
    expect(stored).toBe('stored');
    expect(claimable).toBeNull();
    expect((await events())[1]).toMatchObject({ state: 'pending', attempts: 0 });
    expect(await turn()).toBe('settled');
    expect(sends()[1].conversation).toBe(sends()[0].conversation);
  });

  it('a queued reply and the next message on one thread never overlap, whichever is claimed first', async () => {
    const { target, from } = await start('order');
    await say(target, from, 'one');
    await deliver(target, text(from, 'two'));
    await due();
    const sending = await claimDelivery();

    expect(sending).not.toBeNull();
    expect(await claimEvent()).toBeNull();

    await sendDelivery(sending!, createMetaClient({ baseUrl: meta.url, timeoutMs: 1000 }));
    const claim = await claimed();

    expect(await claimDelivery()).toBeNull();
    expect(await runTurn(claim)).toBe('settled');

    await flush();

    expect(await db.rows('SELECT 1 FROM whatsapp_deliveries WHERE state=\'unknown\'')).toEqual([]);
  });

  // ---- Identity change and endpoint disable during a held turn ----

  it('an identity change during a turn times out, stores nothing, and applies once when redelivered', async () => {
    const { target, from } = await start('identity');
    const message = change(from, user('identity-next'), `wamid.${randomUUID()}`);
    const body = () => payload(entry(target, { messages: [message] }));
    const changes = () => db.rows('SELECT 1 FROM whatsapp_events WHERE kind=\'identity_change\'');
    let during = '';
    let storedDuring = -1;
    onSend = async () => {
      onSend = null;
      during = await ingest(target.appRef, body(), { lockTimeoutMs: 200 }).then(() => 'applied', () => 'refused');
      storedDuring = (await changes()).length;
    };

    expect(await say(target, from, 'hello')).toBe('settled');
    expect(during).toBe('refused');
    expect(storedDuring).toBe(0);
    expect(lines.some(line => line.includes('whatsapp_identity_change_deferred'))).toBe(true);

    await ingest(target.appRef, body());
    await ingest(target.appRef, body());

    expect(await changes()).toHaveLength(1);

    await cleanup();

    expect((await grants()).map(grant => grant.revoked)).toEqual([true]);
  });

  const disable = async (target: Target) => {
    const [endpoint] = await db.rows('SELECT revision FROM whatsapp_endpoints WHERE installation_id=$1', [target.installationId]);
    return disableEndpoint(db.operator, {
      organizationId: target.organizationId,
      installationId: target.installationId,
      actor: 'operator',
      revision: endpoint!.revision,
    }, { lockTimeoutMs: 1000, drainTimeoutMs: 200 });
  };

  it('disabling the endpoint during a turn does not wait for it and stops the next call', async () => {
    const { target, from } = await start('disable');
    let result: Awaited<ReturnType<typeof disable>> | undefined;
    let enabled: unknown;
    onSend = async () => {
      result = await disable(target);
      [enabled] = await db.rows('SELECT enabled FROM chat_installations WHERE id=$1', [target.installationId]);
    };

    expect(await say(target, from, 'hello')).toBe('released');
    expect(result).toMatchObject({ installationDisabled: false, inFlight: { events: 1 } });
    expect(enabled).toEqual({ enabled: true });
    expect(histories()).toEqual([]);
    expect((await grants()).map(grant => grant.revoked)).toEqual([false]);

    core.requests.splice(0);
    await due();

    // The claim reads the stop flag, so nothing is handed to a turn.
    expect(await claimEvent()).toBeNull();
    expect(sends()).toEqual([]);
    expect((await events())[0]).toMatchObject({ state: 'pending', dispatched: 1 });
  });

  it('disabling the endpoint between claim and turn leaves nothing dispatched', async () => {
    const { target, from } = await start('disable-claimed');
    await deliver(target, text(from, 'hello'));
    const claim = await claimed();
    await disable(target);

    expect(await runTurn(claim)).toBe('released');
    expect(sends()).toEqual([]);
    expect((await events())[0]).toMatchObject({ state: 'pending', dispatched: 0 });
  });

  // ---- The fence, one condition at a time ----

  const conditions: [string, 'grant' | 'gate' | 'lost', (target: Target) => unknown][] = [
    ['a revoked grant', 'grant', () => db.rows('UPDATE chat_visitor_grants SET revoked_at=clock_timestamp() WHERE thread_id IS NOT NULL')],
    ['an expired grant', 'grant', () => expireGrants()],
    ['a moved installation revision', 'grant', target => db.rows('UPDATE chat_installations SET revision=gen_random_uuid() WHERE id=$1', [target.installationId])],
    ['another dispatched conversation', 'grant', () => db.rows('UPDATE whatsapp_events SET dispatch_conversation_id=gen_random_uuid()')],
    ['another dispatched actor', 'grant', () => db.rows('UPDATE whatsapp_events SET dispatch_actor_id=gen_random_uuid()')],
    ['an inactive endpoint', 'gate', target => db.rows('UPDATE whatsapp_endpoints SET active=false WHERE installation_id=$1', [target.installationId])],
    ['assistance draining', 'gate', target => vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', String(target.organizationId))],
    ['another lease token', 'lost', () => db.rows('UPDATE whatsapp_events SET lease_token=gen_random_uuid()')],
    ['a lapsed lease', 'lost', () => lapse()],
  ];

  it.each(conditions.flatMap(([name, reason, mutate]) => (['send', 'history'] as const).map(call => [name, call, reason, mutate] as const)))('%s stops the %s call without recording it', async (_name, call, reason, mutate) => {
    const { target, from } = await start('fenced');
    sendStatus = [500];
    await say(target, from, 'hello');
    const claim = await claimed();
    core.requests.splice(0);
    await mutate(target);

    expect(await fenceIn(claim, call)).toEqual({ ok: false, reason });
    expect((await events())[0]).toMatchObject({ state: 'claimed', dispatched: 1 });
    expect(core.requests).toEqual([]);
  });

  // The turn holds the grant row to the settle, so a revocation cannot land between its calls.
  it('a grant cannot be revoked while its turn is calling Core', async () => {
    const { target, from } = await start('revoked-during');
    const revoke = 'UPDATE chat_visitor_grants SET revoked_at=clock_timestamp() WHERE thread_id IS NOT NULL';
    let during: unknown = 'applied';
    onSend = async () => {
      const client = await db.operator.connect();
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL lock_timeout = \'200ms\'');
        await client.query(revoke);
      } catch (error) {
        during = (error as { code?: string }).code;
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    };

    expect(await say(target, from, 'hello')).toBe('settled');
    expect(during).toBe('55P03');
    expect(histories()).toHaveLength(1);
    expect(await flush()).toEqual(['the notice', 'the answer']);

    await db.rows(revoke);

    expect((await grants()).map(grant => grant.revoked)).toEqual([true]);
  });

  // ---- Leases ----

  it('the fence renewal is committed while the turn holds its locks, so the reaper leaves a live turn', async () => {
    const { target, from } = await start('renewal');
    let renewed: unknown;
    let reaped: unknown;
    onSend = async () => {
      [renewed] = await db.rows('SELECT lease_until > clock_timestamp() + interval \'100 seconds\' AS renewed FROM whatsapp_events');
      reaped = await reapLeases();
    };

    expect(await say(target, from, 'hello')).toBe('settled');
    expect(renewed).toEqual({ renewed: true });
    expect(reaped).toMatchObject({ events: 0 });
  });

  it.each([['unreaped', false], ['reaped', true]] as const)('a lease lapsed and %s after the last fence cannot settle', async (name, reap) => {
    const { target, from } = await start(`lapsed-${name}`);
    onHistory = async () => {
      await lapse();
      if (reap) {
        await reapLeases();
      }
    };

    expect(await say(target, from, 'hello')).toBe('lost');
    expect(await flush()).toEqual([]);
    expect((await events())[0]).toMatchObject({ state: reap ? 'pending' : 'claimed', attempts: reap ? 1 : 0, dispatched: 1 });
  });

  // ---- Recovery of an unresolved dispatch ----

  it('a crash between recording the dispatch and calling Core resubmits the recorded identity', async () => {
    const { target, from } = await start('crash');
    await say(target, from, 'hello');
    await flush();
    await deliver(target, text(from, 'again'));

    expect(await fenceIn(await claimed(), 'send')).toMatchObject({ ok: true });

    await lapse();

    expect(await reapLeases()).toMatchObject({ events: 1 });

    core.requests.splice(0);
    const recorded = (await events())[1]!;

    expect(await turn()).toBe('settled');
    expect(sends()).toHaveLength(1);
    expect(sends()[0]).toMatchObject({ retry: recorded.retry, text: 'again', conversation: (await grants())[0]!.conversation });
  });

  it('a key rotation between dispatch and resubmission keeps the identity and text', async () => {
    const { target, from } = await start('rekey');
    sendStatus = [500];
    await say(target, from, 'hello');
    await secrets.keys(['k2', 2], ['k1', 1]);

    expect(await rekey()).toMatchObject({ failed: 0 });
    expect(await turn()).toBe('settled');

    const [first, second] = sends();

    expect(second).toMatchObject({ retry: first.retry, conversation: first.conversation, actor: first.actor, text: 'hello' });
  });

  it.each([403, 408, 429, 500])('a %i is repeated, and on the last attempt ends the conversation', async (status) => {
    const { target, from } = await start(`status-${status}`);
    sendStatus = [status];

    expect(await say(target, from, 'hello')).toBe('released');
    expect((await events())[0]).toMatchObject({ attempts: 1, dispatched: 1 });

    await db.rows('UPDATE whatsapp_events SET attempts=$1', [ATTEMPTS - 1]);
    sendStatus = [status];

    expect(await turn()).toBe('settled');
    expect(await flush()).toContain(ABANDONED_REPLY);
  });

  it('a busy answer after an unresolved call keeps the earlier dispatch and charges nothing', async () => {
    const { target, from } = await start('busy-later');
    sendStatus = [500];
    await say(target, from, 'hello');
    sendStatus = [409];

    expect(await turn()).toBe('released');
    expect((await events())[0]).toMatchObject({ attempts: 1, dispatched: 1 });
  });

  it('a refusal after an unresolved call ends the conversation at exhaustion', async () => {
    const { target, from } = await start('refused-later');
    sendStatus = [500];
    await say(target, from, 'hello');
    await db.rows('UPDATE whatsapp_events SET attempts=$1', [ATTEMPTS - 1]);
    sendStatus = [400];

    expect(await turn()).toBe('settled');

    const replies = await flush();

    expect(replies).toContain(ABANDONED_REPLY);
    expect(replies).not.toContain(UNPROCESSED_REPLY);
  });

  it('a conversation gone on a repeated dispatch is not started over', async () => {
    const { target, from } = await start('gone-later');
    sendStatus = [500];
    await say(target, from, 'hello');
    sendStatus = [410];

    expect(await turn()).toBe('settled');
    expect(await flush()).toContain(ABANDONED_REPLY);
    expect(sends()).toHaveLength(2);
    expect((await grants()).map(grant => grant.revoked)).toEqual([true]);
  });

  it('an expired grant is renewed for a new message but not for a resubmission', async () => {
    const { target, from } = await start('expired');
    await say(target, from, 'hello');
    await expireGrants();

    expect(await say(target, from, 'again')).toBe('settled');
    expect(sends()[1].conversation).toBe(sends()[0].conversation);

    sendStatus = [500];
    await say(target, from, 'unresolved');
    await expireGrants();
    core.requests.splice(0);

    expect(await turn()).toBe('settled');
    expect(sends()).toEqual([]);
    expect(await flush()).toContain(ABANDONED_REPLY);
  });

  it('reaper exhaustion keeps the unresolved dispatch while its thread lives, across delete batches', async () => {
    const { target, from } = await start('exhausted');
    await say(target, from, 'cleared');
    await flush();
    sendStatus = [500];
    await say(target, from, 'hello');
    await db.rows('UPDATE whatsapp_events SET attempts=$1 WHERE state=\'pending\'', [ATTEMPTS - 1]);
    await claimed();
    await lapse();
    await reapLeases();

    expect((await events())[1]).toMatchObject({ state: 'failed', outcome: 'attempts', dispatched: 1 });
    expect(await flush()).toEqual([]);

    // More than one delete batch of each kind.
    await db.rows(`INSERT INTO whatsapp_events(organization_id,installation_id,id,thread_id,message_digest,digest_key_id,
        kind,content_type,sent_at,state,outcome,settled_at,dispatch_count,dispatch_conversation_id,dispatch_actor_id,dispatch_revision,dispatch_retry_id)
      SELECT organization_id,installation_id,gen_random_uuid(),thread_id,'kept'||n,digest_key_id,kind,content_type,sent_at,state,outcome,settled_at,
        dispatch_count,dispatch_conversation_id,dispatch_actor_id,dispatch_revision,dispatch_retry_id
      FROM whatsapp_events, generate_series(1,600) n WHERE outcome='attempts'`);
    await db.rows(`INSERT INTO whatsapp_events(organization_id,installation_id,id,thread_id,message_digest,digest_key_id,
        kind,content_type,sent_at,state,outcome,settled_at)
      SELECT organization_id,installation_id,gen_random_uuid(),thread_id,'gone'||n,digest_key_id,'message','unsupported',now(),'expired','window_closed',now()
      FROM whatsapp_events, generate_series(1,600) n WHERE outcome='replied'`);
    await db.rows('UPDATE whatsapp_events SET received_at=received_at - interval \'31 days\'');
    await cleanup();

    expect(await db.rows('SELECT outcome, count(*)::int AS count FROM whatsapp_events GROUP BY outcome')).toEqual([{ outcome: 'attempts', count: 601 }]);
    expect(lines.some(line => line.includes('whatsapp_dispatch_unresolved'))).toBe(true);

    // Once the thread is idle it is retired, and the evidence goes with the next run.
    await db.rows('UPDATE whatsapp_threads SET created_at=created_at - interval \'31 days\'');
    await cleanup();
    await cleanup();

    expect(await db.rows('SELECT 1 FROM whatsapp_events')).toEqual([]);
  });

  // ---- Messages that never reach Core ----

  it.each([
    ['blank', '   ', UNREADABLE_REPLY],
    ['over the byte limit', 'é'.repeat(3000), UNREADABLE_REPLY],
    ['over the character limit', 'x'.repeat(4097), UNSUPPORTED_REPLY],
    ['with a NUL', 'a\0b', UNSUPPORTED_REPLY],
    ['empty', '', UNSUPPORTED_REPLY],
  ])('text that is %s gets fixed text, or the warning behind an unresolved dispatch', async (name, body, reply) => {
    const { target, from } = await start(`fixed-${name.replaceAll(' ', '-')}`);

    expect(await say(target, from, body)).toBe('settled');
    expect(await flush()).toContain(reply);
    expect(sends()).toEqual([]);
    expect(await grants()).toEqual([]);

    sendStatus = [500];
    await say(target, from, 'hello');
    await terminate();
    core.requests.splice(0);

    expect(await say(target, from, body)).toBe('settled');

    const replies = await flush();

    expect(replies).toContain(ABANDONED_REPLY);
    expect(replies).not.toContain(reply);
    expect(sends()).toEqual([]);
  });

  // ---- New chat ----

  it('new chat inside a sentence is an ordinary message', async () => {
    const { target, from } = await start('sentence');

    await say(target, from, 'start a new chat please');

    expect(sends()).toHaveLength(1);
  });

  it('new chat as a first message creates no grant, and its redelivery adds nothing', async () => {
    const { target, from } = await start('first-new');
    const message = text(from, 'new chat');
    await deliver(target, message);

    expect(await turn()).toBe('settled');

    await deliver(target, message);

    expect(await events()).toHaveLength(1);
    expect(await flush()).toContain(NEW_CHAT_REPLY);
    expect(await grants()).toEqual([]);
    expect(sends()).toEqual([]);
  });

  it('new chat after an unresolved dispatch warns once', async () => {
    const { target, from } = await start('new-unresolved');
    sendStatus = [500];
    await say(target, from, 'hello');
    await terminate();
    core.requests.splice(0);

    expect(await say(target, from, 'new chat')).toBe('settled');
    expect((await flush()).filter(reply => reply === ABANDONED_REPLY)).toHaveLength(1);
    expect(sends()).toEqual([]);
  });

  it('messages queued behind new chat start the next conversation', async () => {
    const { target, from } = await start('queued');
    await say(target, from, 'hello');
    await flush();
    await deliver(target, text(from, 'new chat'), text(from, 'next'));

    expect(await turn()).toBe('settled');
    expect(await flush()).toEqual([NEW_CHAT_REPLY]);
    expect(await turn()).toBe('settled');
    expect(sends()[1].conversation).not.toBe(sends()[0].conversation);
    expect(sends()[1].revision).toBeNull();
  });

  // ---- What Core is told was displayed, and gating ----

  it('omits the displayed reply until every part of it was delivered unaltered', async () => {
    const { target, from } = await start('displayed');
    const delivered = (unaltered: boolean) => db.rows(`UPDATE whatsapp_deliveries SET state='delivered',
      delivered_at=clock_timestamp(), unaltered=$1 WHERE reply_ordinal IS NOT NULL`, [unaltered]);
    await say(target, from, 'hello');
    await flush();
    await say(target, from, 'undelivered');

    expect(sends()[1].displayed).toBeUndefined();

    await flush();
    await delivered(false);
    await say(target, from, 'altered');

    expect(sends()[2].displayed).toBeUndefined();

    await flush();
    await delivered(true);
    await say(target, from, 'whole');

    expect(sends()[3].displayed).toMatchObject({ ordinal: expect.any(Number) });
  });

  it.each(['WHATSAPP_RESTRICTED_POLICY', 'WHATSAPP_NOTICE'])('without %s nothing is sent or charged', async (name) => {
    const { target, from } = await start(`gated-${name}`);
    vi.stubEnv(name, '');

    expect(await say(target, from, 'hello')).toBe('released');
    expect(sends()).toEqual([]);
    expect(await grants()).toEqual([]);
    expect(await flush()).toEqual([]);
    expect((await events())[0]).toMatchObject({ state: 'pending', attempts: 0, dispatched: 0 });
  });

  // ---- W-09: continuous overlapping turns ----

  const bounded = <T>(work: Promise<T>, ms = 15_000) => new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`did not finish in ${ms} ms: deadlock or starvation`)), ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
  const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
  const worker = async (done: () => boolean) => {
    while (!done()) {
      const claim = await claimEvent();
      if (claim) {
        await runTurn(claim);
      } else {
        await pause(10);
      }
    }
  };

  it('disabling the endpoint completes while turns keep overlapping and more messages wait', async () => {
    const target = await db.endpoint();
    let calls = 0;
    let open = 0;
    let most = 0;
    let overlapping = () => {};
    const underway = new Promise<void>((resolve) => {
      overlapping = resolve;
    });
    onSend = async () => {
      calls += 1;
      open += 1;
      most = Math.max(most, open);
      if (calls >= 8 && open >= 2) {
        overlapping();
      }
      await pause(60 + (calls % 4) * 40);
      open -= 1;
    };
    for (let person = 0; person < 6; person += 1) {
      const from = user(`busy${person}`);
      await deliver(target, ...Array.from({ length: 6 }, (_, n) => text(from, `message ${n}`)));
    }
    let stop = false;
    const workers = Promise.all(Array.from({ length: 4 }, () => worker(() => stop)));
    await bounded(underway);
    const revision = (await db.rows('SELECT revision FROM whatsapp_endpoints WHERE installation_id=$1', [target.installationId]))[0].revision;

    const result = await bounded(disableEndpoint(db.operator, { organizationId: target.organizationId, installationId: target.installationId, actor: 'operator', revision }, { lockTimeoutMs: 2000, drainTimeoutMs: 5000 }));
    const after = calls;
    await due();
    await pause(400);
    stop = true;
    await bounded(workers);

    expect(most).toBeGreaterThan(1);
    expect(result).toMatchObject({ installationDisabled: true });
    expect(open).toBe(0);
    expect(calls).toBe(after);
    expect((await events()).some(event => event.state === 'pending')).toBe(true);
  }, 40_000);

  it('turns, erasure, revocation by cleanup, an identity change and disablement run together without deadlock', async () => {
    const target = await db.endpoint();
    const idle = Array.from({ length: 4 }, (_, n) => user(`idle${n}`));
    const busy = Array.from({ length: 5 }, (_, n) => user(`active${n}`));
    await deliver(target, ...idle.map(from => text(from, 'long ago')));
    for (let n = 0; n < idle.length; n += 1) {
      await turn();
    }
    await flush();
    // These threads are old enough for cleanup to retire them and revoke their grants.
    await db.rows('UPDATE whatsapp_threads SET created_at=created_at - interval \'31 days\'');
    await db.rows('UPDATE whatsapp_events SET received_at=received_at - interval \'31 days\'');
    core.requests.splice(0);
    // Core reports some conversations erased while the turns run.
    sendStatus = Array.from({ length: 60 }, (_, n) => n % 3 === 0 ? 410 : 0);
    onSend = () => pause(40);
    for (const from of busy) {
      await deliver(target, ...Array.from({ length: 4 }, (_, n) => text(from, `message ${n}`)));
    }
    let stop = false;
    const workers = Promise.all(Array.from({ length: 4 }, () => worker(() => stop)));
    const others = Promise.all([
      (async () => {
        for (let n = 0; n < 5; n += 1) {
          await cleanup();
          await pause(30);
        }
      })(),
      (async () => {
        await pause(50);
        await deliver(target, change(busy[0]!, user('renumbered')));
      })(),
    ]);
    await bounded(others);
    await bounded((async () => {
      while (sends().length < 12) {
        await due();
        await pause(20);
      }
    })());
    const revision = (await db.rows('SELECT revision FROM whatsapp_endpoints WHERE installation_id=$1', [target.installationId]))[0].revision;
    const result = await bounded(disableEndpoint(db.operator, { organizationId: target.organizationId, installationId: target.installationId, actor: 'operator', revision }, { lockTimeoutMs: 2000, drainTimeoutMs: 5000 }));
    stop = true;
    await bounded(workers);
    const [left] = await db.rows(`SELECT
      (SELECT count(*) FROM whatsapp_events WHERE state='claimed')::int AS claimed,
      (SELECT count(*) FROM chat_visitor_grants g JOIN whatsapp_threads t ON t.id=g.thread_id
        WHERE t.retired_at IS NOT NULL AND g.revoked_at IS NULL)::int AS unrevoked,
      (SELECT count(*) FROM whatsapp_threads WHERE retired_at IS NOT NULL)::int AS retired,
      (SELECT count(*) FROM chat_visitor_grants g JOIN whatsapp_threads t ON t.id=g.thread_id
        WHERE t.retired_at IS NULL AND g.revoked_at IS NOT NULL)::int AS erased`);

    expect(result).toMatchObject({ installationDisabled: true });
    expect(left.claimed).toBe(0);
    expect(left.retired).toBeGreaterThanOrEqual(idle.length);
    // Turns revoked grants of erased conversations on threads that stayed in use.
    expect(left.erased).toBeGreaterThan(0);

    // A grant of a thread retired after the last cleanup pass is revoked by the next one.
    await cleanup();

    expect((await db.rows(`SELECT count(*)::int AS count FROM chat_visitor_grants g JOIN whatsapp_threads t ON t.id=g.thread_id
      WHERE t.retired_at IS NOT NULL AND g.revoked_at IS NULL`))[0].count).toBe(0);
    expect((await grants()).filter(grant => grant.revoked).length).toBeGreaterThan(idle.length);
  }, 60_000);
});
