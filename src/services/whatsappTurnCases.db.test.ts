// ADR-012 6C-2: the cases the contract recheck found unwritten (design §6), the privacy, erasure and
// duplicate-send ones first. Same isolated database and fakes as the concurrency suite.
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { connection } from '@/libs/DB';

import { offboardAttachments } from './attachmentDeletion';
import { attachmentManifest } from './chatAttachments';
import { othersValue } from './chatOthers';
import type { Endpoint, MetaReply, MetaRequest, User } from './whatsapp.fixtures';
import { captureConsole, change, database, entry, fakeMeta, isolated, payload, secretDirectory, text, user } from './whatsapp.fixtures';
import { ingest, LIMITS } from './whatsappIngress';
import { createMetaClient } from './whatsappMeta';
import { ABANDONED_REPLY, UNSUPPORTED_REPLY } from './whatsappOutgoing';
import { ATTEMPTS, claimDelivery, claimEvent, cleanup, purge, reapLeases, sendDelivery, settleEvent, transaction } from './whatsappQueue';
import { FENCE_LEASE_SECONDS, runTurn } from './whatsappTurn';

describe.skipIf(!isolated)('whatsApp turn cases owed before review', () => {
  let db: ReturnType<typeof database>;
  let secrets: Awaited<ReturnType<typeof secretDirectory>>;
  let meta: Awaited<ReturnType<typeof fakeMeta>>;
  let core: Awaited<ReturnType<typeof fakeMeta>>;
  let echoed: Awaited<ReturnType<typeof fakeMeta>>['state']['reply'];
  let lines: string[] = [];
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
  // Who each provider send was addressed to.
  const outbox = async () => {
    const client = createMetaClient({ baseUrl: meta.url, timeoutMs: 1000 });
    for (let claim = await claimDelivery(); claim; claim = await claimDelivery()) {
      await sendDelivery(claim, client);
    }
    return meta.requests.splice(0).map(request => ({ to: String(request.body.to ?? request.body.recipient), text: request.body.text.body as string }));
  };
  const sends = () => core.requests.filter(request => request.url.endsWith('/send')).map(request => request.body);
  const histories = () => core.requests.filter(request => request.url.endsWith('/history'));
  const grants = () => db.rows(`SELECT conversation_id AS conversation, actor_id AS actor, revoked_at IS NOT NULL AS revoked
    FROM chat_visitor_grants WHERE thread_id IS NOT NULL ORDER BY issued_at`);
  const events = () => db.rows(`SELECT state, outcome, attempts, dispatch_count AS dispatched, dispatch_retry_id AS retry
    FROM whatsapp_events WHERE kind='message' ORDER BY seq`);
  const lapse = () => db.rows('UPDATE whatsapp_events SET lease_until=clock_timestamp() - interval \'1 second\' WHERE state=\'claimed\'');

  async function start(name: string) {
    return { target: await db.endpoint(), from: user(name) };
  }

  const conversations = () => sends().map(send => send.conversation as string);
  const threadCount = async (target: Endpoint) => (await db.rows('SELECT 1 FROM whatsapp_threads WHERE installation_id=$1', [target.installationId])).length;
  const messages = async (target: Endpoint) => (await db.rows('SELECT 1 FROM whatsapp_events WHERE installation_id=$1 AND kind=\'message\'', [target.installationId])).length;
  const usableGrants = async () => (await db.rows(`SELECT 1 FROM chat_visitor_grants g JOIN whatsapp_threads t ON t.id=g.thread_id
    WHERE g.revoked_at IS NULL AND g.expires_at>clock_timestamp() AND t.retired_at IS NULL`)).length;
  const moved = (from: User): User => ({ userId: from.userId, waId: `4477111${from.waId!.slice(-5)}` });

  // Meta times are whole seconds, and only a later message can show a new number.
  async function earlier(target: Endpoint, from: User, body: string) {
    await deliver(target, text(from, body, undefined, 1));
    return turn();
  }

  // ---- What goes to Core ----

  it('sends Core exactly the approved fields: never supersedes, authenticated, binding or attachments', async () => {
    const { target, from } = await start('envelope');
    await say(target, from, 'one');
    await flush();
    sendStatus = [500];
    await say(target, from, 'two');
    await turn();
    const shared = ['actor', 'conversation', 'deadline', 'issued', 'organization', 'revision'];
    const sent = [...shared, 'channel', 'continuous', 'expires', 'purpose', 'restricted', 'retry', 'sent_at', 'text'];

    expect(sends()).toHaveLength(3);

    for (const send of sends()) {
      // `displayed` is present only when there is a previous reply to name.
      expect(Object.keys(send).sort()).toEqual([...sent, ...('displayed' in send ? ['displayed'] : [])].sort());
    }
    for (const history of histories()) {
      expect(Object.keys(history.body).sort()).toEqual([...shared, 'after', 'channel', 'read'].sort());
    }
  });

  // ---- Number change and addresses ----

  it('a late message from the old number after user_changed_number is answered at the new number only', async () => {
    const { target, from } = await start('renumber');
    await say(target, from, 'before');
    await outbox();
    const next = moved(from);
    await deliver(target, change(from, next));
    await deliver(target, text(from, 'late, from the old number', `wamid.${randomUUID()}`, 1));

    expect(await turn()).toBe('settled');

    const sent = await outbox();

    expect(sent.length).toBeGreaterThan(0);
    expect(new Set(sent.map(item => item.to))).toEqual(new Set([next.waId]));
    expect(conversations()[1]).not.toBe(conversations()[0]);
  });

  it('a message without a number is no change: same conversation, answered at the stored number', async () => {
    const { target, from } = await start('nonumber');
    await say(target, from, 'before');
    await outbox();

    await say(target, { userId: from.userId }, 'no number');

    expect(conversations()[1]).toBe(conversations()[0]);
    expect((await outbox()).map(item => item.to)).toEqual([from.waId]);
  });

  it('a number change during a turn is deferred; on redelivery nothing goes to the old number', async () => {
    const { target, from } = await start('moving');
    const next = moved(from);
    const changed = text(next, 'from the new number');
    let during = '';
    onSend = async () => {
      onSend = null;
      during = await deliver(target, changed).then(() => 'stored', () => 'refused');
    };

    expect(await earlier(target, from, 'before')).toBe('settled');
    expect(during).toBe('refused');
    expect(lines.join('\n')).toContain('whatsapp_identity_change_deferred');
    expect(await messages(target)).toBe(1);

    // Redelivered before the old reply was sent: it is dropped with the old address.
    await deliver(target, changed);

    expect(await outbox()).toEqual([]);
    expect(await turn()).toBe('settled');
    expect(conversations()[1]).not.toBe(conversations()[0]);
    expect((await outbox()).map(item => item.to)).toEqual([next.waId, next.waId]);

    await cleanup();

    expect((await grants()).map(grant => grant.revoked)).toEqual([true, false]);
  });

  // ---- Mixed batches ----

  async function crowd() {
    const target = await db.endpoint();
    const [other, mover, renumbered, changer] = ['mix-other', 'mix-mover', 'mix-renumbered', 'mix-changer'].map(user) as [User, User, User, User];
    for (const from of [other, mover, renumbered, changer]) {
      await earlier(target, from, 'hello');
    }
    await outbox();
    const batch = [
      text(other, 'again'),
      change(mover, moved(mover)),
      text(moved(renumbered), 'from the new number'),
      change(changer, user('mix-changed')),
    ];
    return { target, other, mover, batch };
  }

  it.each(['mover', 'other'] as const)('a mixed batch during a turn on the %s thread is taken all or none, each once', async (held) => {
    const made = await crowd();
    const { target, batch } = made;
    const before = { threads: await threadCount(target), messages: await messages(target) };
    let during = '';
    onSend = async () => {
      onSend = null;
      during = await deliver(target, ...batch).then(() => 'stored', () => 'refused');

      // The held message is one more than before.
      expect(await messages(target)).toBe(before.messages + 1 + (during === 'stored' ? 2 : 0));
    };

    expect(await say(target, made[held], 'held')).toBe('settled');
    // Only a thread that changes is locked, so a turn on another one holds nothing up.
    expect(during).toBe(held === 'mover' ? 'refused' : 'stored');

    if (held === 'mover') {
      expect(await threadCount(target)).toBe(before.threads);
    }
    await deliver(target, ...batch);
    const after = { threads: await threadCount(target), messages: await messages(target) };

    // The two messages of the batch, and the held one.
    expect(after.messages).toBe(before.messages + 3);

    // Mover, renumbered and changer each have one successor.
    expect(after.threads).toBe(before.threads + 3);

    await Promise.all([deliver(target, ...batch), deliver(target, ...batch)]);

    expect({ threads: await threadCount(target), messages: await messages(target) }).toEqual(after);
  });

  // ---- One reply, on the thread that asked ----

  it('each of two concurrent turns delivers its own reply once, to its own sender', async () => {
    const target = await db.endpoint();
    const a = user('source-a');
    const b = user('source-b');
    await deliver(target, text(a, 'a'), text(b, 'b'));
    const claims = [await claimed(), await claimed()];
    await Promise.all(claims.map(claim => runTurn(claim)));
    const sent = await outbox();

    for (const from of [a, b]) {
      const conversation = sends().find(send => send.text === (from === a ? 'a' : 'b'))!.conversation;

      expect(sent.filter(item => item.to === from.waId && item.text.startsWith('answer'))).toEqual([{ to: from.waId, text: `answer for ${conversation}` }]);
    }

    expect(await outbox()).toEqual([]);
  });

  // ---- Core refuses: erased conversation, revoked actor, expired history ----

  it.each(['send', 'history'] as const)('a conversation Core refuses with 403 on %s is retried unchanged, abandoned once and replaced', async (call) => {
    const { target, from } = await start(`refused-${call}`);
    await say(target, from, 'before');
    await flush();
    core.requests.splice(0);
    if (call === 'send') {
      sendAlways = 403;
    } else {
      historyStatus = 403;
    }
    await deliver(target, text(from, 'after erasure'));
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      expect(await flush()).toEqual([]);

      await turn();
    }

    expect(sends()).toHaveLength(ATTEMPTS);
    expect(new Set(sends().map(send => JSON.stringify([send.retry, send.conversation, send.actor, send.revision, send.text]))).size).toBe(1);
    expect((await events())[1]).toMatchObject({ state: 'done', outcome: 'abandoned' });
    expect(await flush()).toEqual([ABANDONED_REPLY]);
    expect((await grants()).map(grant => grant.revoked)).toEqual([true]);

    [sendAlways, historyStatus] = [null, null];
    const old = conversations()[0]!;
    core.requests.splice(0);
    await say(target, from, 'starting again');

    expect(sends()[0].conversation).not.toBe(old);
    expect((await flush())[0]).toMatch(/^answer for/);
  });

  // ---- A crash between Core's refusal and the count undo ----

  it('a crash before a 409 is undone keeps the count, and resubmits the same identity', async () => {
    const { target, from } = await start('crash');
    await say(target, from, 'before');
    await flush();
    core.requests.splice(0);
    const holder = await db.holder();
    sendStatus = [409];
    onSend = async () => {
      onSend = null;
      // The undo waits on this lock, and is cancelled there.
      await holder.query('SELECT 1 FROM whatsapp_events WHERE state=\'claimed\' FOR UPDATE');
    };
    await deliver(target, text(from, 'busy'));
    const running = turn().then(() => 'returned', () => 'died');
    await db.waiting();
    await db.rows('SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type=\'Lock\'');

    expect(await running).toBe('died');

    await holder.query('ROLLBACK');
    await holder.end();

    expect((await events())[1]).toMatchObject({ state: 'claimed', dispatched: 1 });

    await lapse();
    await reapLeases();

    expect(await turn()).toBe('settled');
    expect(sends()).toHaveLength(2);
    expect({ ...sends()[1], issued: 0, deadline: 0 }).toMatchObject({ retry: sends()[0].retry, conversation: sends()[0].conversation, revision: sends()[0].revision, text: 'busy' });
    expect(await flush()).toEqual([`answer for ${sends()[0].conversation}`]);
  });

  // ---- Call timeouts ----

  it('gives a send 65 s, inside the lease, and resubmits a timed-out call with the same identity', async () => {
    const { target, from } = await start('timeout');
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const asked: number[] = [];
    let short = true;
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      asked.push(ms);
      return timeout(short && ms > 30_000 ? 50 : ms);
    });
    onSend = async () => {
      if (short) {
        await new Promise(resolve => setTimeout(resolve, 200));
      }
    };

    try {
      expect(await say(target, from, 'slow')).toBe('released');

      short = false;

      expect(await turn()).toBe('settled');
    } finally {
      spy.mockRestore();
    }

    expect(asked).toContain(65_000);
    expect(65_000).toBeLessThan(FENCE_LEASE_SECONDS * 1000);
    expect(sends()[1]).toMatchObject({ retry: sends()[0].retry, conversation: sends()[0].conversation, text: 'slow' });
    expect((await flush()).filter(reply => reply.startsWith('answer'))).toHaveLength(1);
  });

  // ---- Terminal writers outside a replied turn (§3.2) ----

  // Each leaves the second message dispatched and nothing to clear it.
  const writers: Record<string, (target: Endpoint) => Promise<void>> = {
    'the reaper': async () => {
      await db.rows('UPDATE whatsapp_events SET attempts=$1 WHERE state=\'pending\'', [ATTEMPTS - 1]);
      await claimed();
      await lapse();
      await reapLeases();
    },
    'an unreadable row': async () => {
      await db.rows('UPDATE whatsapp_events SET attempts=$1, content=$2 WHERE state=\'pending\'', [ATTEMPTS - 1, Buffer.alloc(40)]);
      await due();

      expect(await claimEvent()).toBeNull();
    },
    'a failed settle': async () => {
      const claim = await claimed();

      expect(await transaction(client => settleEvent(client, claim, { failed: 'test' }))).toBe(true);
    },
    'expiry': async () => {
      await db.rows('UPDATE whatsapp_events SET received_at=received_at - interval \'25 hours\', sent_at=sent_at - interval \'25 hours\' WHERE state=\'pending\'');
      await cleanup();
    },
    'purge': async (target) => {
      await db.rows('UPDATE whatsapp_endpoints SET active=false');
      await purge();
      await db.rows('UPDATE whatsapp_endpoints SET active=true WHERE installation_id=$1', [target.installationId]);
    },
    'a system notice': async () => {
      historyKind = 'system';

      expect(await turn()).toBe('settled');

      historyKind = 'ai';
    },
  };
  const cases = Object.keys(writers).flatMap(writer => ['hello', 'new chat', '   '].map(next => [writer, next] as const));

  async function dispatched(writer: string) {
    const { target, from } = await start('writer');
    await say(target, from, 'before');
    await flush();
    sendStatus = [500];
    await say(target, from, 'unresolved');
    await writers[writer]!(target);

    expect((await events())[1]!.state).toMatch(/^(done|failed|expired)$/);

    await flush();
    const old = conversations()[0]!;
    core.requests.splice(0);
    return { target, from, old };
  }

  async function warnedThenFresh(target: Endpoint, from: User, next: string, old: string) {
    await say(target, from, next);

    expect(core.requests).toEqual([]);
    expect(await flush()).toEqual([ABANDONED_REPLY]);
    expect(await usableGrants()).toBe(0);

    await say(target, from, 'after');

    expect(sends()).toHaveLength(1);
    expect(sends()[0]).toMatchObject({ text: 'after' });
    expect(sends()[0].conversation).not.toBe(old);
  }

  it.each(cases)('after %s, "%s" is not sent: one warning, then a new conversation', async (writer, next) => {
    const { target, from, old } = await dispatched(writer);

    await warnedThenFresh(target, from, next, old);
  });

  it('gives the same one warning when the grant was already revoked, and to an unsupported message none of its own', async () => {
    const { target, from, old } = await dispatched('the reaper');
    await db.rows('UPDATE chat_visitor_grants SET revoked_at=clock_timestamp() WHERE thread_id IS NOT NULL');
    await deliver(target, { ...text(from, 'x'), type: 'image', text: undefined, image: { id: '1' } });

    expect(await turn()).toBe('settled');

    const replies = await flush();

    expect(replies).toEqual([ABANDONED_REPLY]);
    expect(replies).not.toContain(UNSUPPORTED_REPLY);
    expect(core.requests).toEqual([]);

    await say(target, from, 'after');

    expect(sends()[0].conversation).not.toBe(old);
  });

  it('a thread retired with a dispatch outstanding sends nothing and does not block its successor', async () => {
    const { target, from } = await start('retired');
    sendStatus = [500];
    await earlier(target, from, 'unresolved');
    await flush();
    const next = moved(from);
    core.requests.splice(0);
    await say(target, next, 'from the new number');

    expect(sends().map(send => send.text)).toEqual(['from the new number']);
    expect((await events())[0]).toMatchObject({ state: 'expired' });

    // §3.6: the old address is gone, so no booking warning can follow.
    expect((await outbox()).map(item => item.text)).not.toContain(ABANDONED_REPLY);

    await cleanup();

    expect((await grants()).map(grant => grant.revoked)).toEqual([true, false]);
  });

  // ---- Offboarding and disabled endpoints ----

  it('tenant offboarding leaves WhatsApp rows; once the endpoint is off they age out and access ends', async () => {
    const { target, from } = await start('offboard');
    await say(target, from, 'hello');
    await flush();
    await db.rows('UPDATE organizations SET clerk_org_id=\'org_offboard\' WHERE id=1');

    await offboardAttachments(1, 'org_offboard');

    expect({ threads: await threadCount(target), messages: await messages(target), usable: await usableGrants() }).toEqual({ threads: 1, messages: 1, usable: 1 });

    await db.rows('UPDATE whatsapp_endpoints SET active=false');
    await db.rows('UPDATE whatsapp_threads SET created_at=created_at - interval \'31 days\'');
    await db.rows('UPDATE whatsapp_events SET received_at=received_at - interval \'31 days\'');
    await cleanup();
    const [thread] = await db.rows('SELECT retired_at IS NOT NULL AS retired, address FROM whatsapp_threads');

    expect(thread).toEqual({ retired: true, address: null });
    expect(await messages(target)).toBe(0);
    expect(await usableGrants()).toBe(0);

    await db.rows('DELETE FROM organization_speech_settings WHERE organization_id=1');
  });

  // ---- The attachment manifest and a thread grant ----

  it('the attachment manifest accepts a thread grant as a live grant, for its own conversation and actor only', async () => {
    const { target, from } = await start('manifest');
    await say(target, from, 'hello');
    const [grant] = await grants();
    vi.stubEnv('DIALOGCART_CUSTOMER_ATTACHMENTS', '1');
    vi.stubEnv('DIALOGCART_ATTACHMENT_POLICY', JSON.stringify({ unsent_seconds: 600, retention_seconds: 604800, anonymous: { enabled: true, files: 5, bytes: 15000000 }, classes: { short: { seconds: 2592000, label: '30 days' } } }));
    for (const [name, value] of Object.entries({ ENDPOINT: 'http://127.0.0.1:1', REGION: 'r', BUCKET: 'files', ENVIRONMENT: 'test', ACCESS_KEY_ID: 'ra', SECRET_ACCESS_KEY: 'rb', CLEANUP_ACCESS_KEY_ID: 'ca', CLEANUP_SECRET_ACCESS_KEY: 'cb' })) {
      vi.stubEnv(`ATTACHMENT_S3_${name}`, value);
    }
    await db.rows(`INSERT INTO organization_speech_settings (organization_id,attachments,revision) VALUES (1,true,gen_random_uuid())
      ON CONFLICT (organization_id) DO UPDATE SET attachments=true`);
    const ask = (conversation: string, actor: string) => attachmentManifest({ organization: 1, conversation, actor, attachments: [] });

    try {
      expect(await ask(grant!.conversation, grant!.actor)).toEqual([]);
      expect(await ask(grant!.conversation, randomUUID())).toBeNull();
      expect(await ask(randomUUID(), grant!.actor)).toBeNull();
      expect(await attachmentManifest({ organization: 1, conversation: grant!.conversation, actor: grant!.actor, attachments: [randomUUID()] })).toBeNull();

      await db.rows('UPDATE chat_visitor_grants SET revoked_at=clock_timestamp() WHERE thread_id IS NOT NULL');

      expect(await ask(grant!.conversation, grant!.actor)).toBeNull();
    } finally {
      await db.rows('DELETE FROM organization_speech_settings WHERE organization_id=1');
    }
  });

  // ---- W-17: erasure of an unbound grant ----

  it('erasing the conversation of an unbound grant leaves no event or delivery content', async () => {
    const { target, from } = await start('erased-content');
    await say(target, from, 'a private question');
    await deliver(target, text(from, 'another private question'));
    const content = () => db.rows(`SELECT
      (SELECT count(*) FROM whatsapp_events WHERE content IS NOT NULL OR content_key_id IS NOT NULL)::int AS events,
      (SELECT count(*) FROM whatsapp_deliveries WHERE content IS NOT NULL OR content_key_id IS NOT NULL)::int AS deliveries`);

    expect(await db.rows('SELECT customer_binding_id AS binding FROM chat_visitor_grants WHERE thread_id IS NOT NULL')).toEqual([{ binding: null }]);

    const [held] = await content();

    expect(held.events).toBeGreaterThan(0);
    expect(held.deliveries).toBeGreaterThan(0);

    // Core has erased the conversation and every one that would replace it.
    sendAlways = 410;
    for (let attempt = 0; attempt <= ATTEMPTS && (await events())[1].state !== 'done'; attempt += 1) {
      await turn();
    }

    expect((await events())[1]).toMatchObject({ state: 'done', outcome: 'abandoned' });
    expect((await grants()).every(grant => grant.revoked)).toBe(true);

    await flush();

    expect(await content()).toEqual([{ events: 0, deliveries: 0 }]);
  });

  // ---- ADR-012 limitation 7: whether this thread still holds Core's answer ----

  const answeredFlags = () => sends().map(send => send.continuous);
  // What Commerce records when another participant's web message reaches it.
  const webMessage = (actor: string = randomUUID()) => db.rows(`
    INSERT INTO chat_web_messages AS m (organization_id, conversation_id, actor_id, attempt_id, recorded_at)
    SELECT organization_id, conversation_id, $1, gen_random_uuid(), clock_timestamp()
    FROM chat_visitor_grants WHERE thread_id IS NOT NULL AND revoked_at IS NULL
    ON CONFLICT (organization_id, conversation_id, actor_id) DO UPDATE SET token=gen_random_uuid()`, [actor]);
  const unsupported = async (target: Target, from: User) => {
    await deliver(target, { ...text(from, 'x'), type: 'image', text: undefined, image: { id: '1' } });
    return turn();
  };

  it('changes a web participant\'s value with each received thread message, and not after the thread lost the conversation', async () => {
    const { target, from } = await start('seen-from-web');
    await say(target, from, 'book');
    const [{ conversation }] = await grants() as [{ conversation: string }];
    const value = () => othersValue(connection, { organizationId: target.organizationId, conversationId: conversation, actorId: randomUUID() });
    const before = await value();

    expect(await value()).toBe(before);

    // Received and still waiting: no outcome, never sent to Core.
    await deliver(target, text(from, 'change it'));
    const waiting = await value();

    expect(waiting).not.toBe(before);

    await turn();

    expect(await value()).toBe(waiting);

    await db.rows('UPDATE chat_visitor_grants SET revoked_at=clock_timestamp() WHERE thread_id IS NOT NULL');
    const revoked = await value();
    await deliver(target, text(from, 'after the thread left'));

    expect(revoked).toBe(waiting);
    expect(await value()).toBe(revoked);
  });

  it('is continuous only once Core has answered the thread\'s previous message', async () => {
    const { target, from } = await start('held');
    await say(target, from, 'book');
    await say(target, from, 'yes');
    await say(target, from, 'thanks');

    expect(answeredFlags()).toEqual([false, true, true]);
  });

  it('counts a previous message that Core never answered, once', async () => {
    const { target, from } = await start('unanswered');
    await say(target, from, 'book');
    await unsupported(target, from);
    await say(target, from, 'yes');
    await say(target, from, 'yes');

    expect(answeredFlags()).toEqual([false, false, true]);

    sendAlways = 400;
    await say(target, from, 'move it');
    while ((await events()).at(-1)!.state !== 'done') {
      await turn();
    }
    sendAlways = null;
    const refused = sends().length;
    await say(target, from, 'yes');
    await say(target, from, 'yes');

    expect((await events())[4]!.outcome).toBe('fixed');
    expect(answeredFlags().slice(refused)).toEqual([false, true]);
  });

  it('counts another participant\'s web message once, and not its own actor\'s', async () => {
    const { target, from } = await start('web-other');
    await say(target, from, 'book');
    await webMessage((await grants())[0]!.actor as string);
    await say(target, from, 'yes');
    const other = randomUUID();
    await webMessage(other);
    await say(target, from, 'yes');
    await say(target, from, 'yes');
    await webMessage(other);
    await say(target, from, 'yes');

    expect(answeredFlags()).toEqual([false, true, false, true, false]);
  });

  it('keeps the value of a message\'s first dispatch across its retries', async () => {
    const { target, from } = await start('retried');
    await say(target, from, 'book');
    sendStatus = [500];
    await say(target, from, 'yes');
    await webMessage();
    await turn();
    await say(target, from, 'yes');
    await say(target, from, 'yes');

    // The write came between the two dispatches: the retry says so, and so does the next message.
    expect(answeredFlags()).toEqual([false, true, false, false, true]);
  });

  it('treats a previous message recorded without a value, as an older worker leaves it, as not held', async () => {
    const { target, from } = await start('older-worker');
    await say(target, from, 'book');
    await db.rows('UPDATE whatsapp_events SET dispatch_others=NULL');
    await say(target, from, 'yes');
    await say(target, from, 'yes');

    expect(answeredFlags()).toEqual([false, false, true]);
  });

  // A web participant of this conversation, as the web routes would see it.
  const webView = (target: Target, conversation: string) => othersValue(connection, { organizationId: target.organizationId, conversationId: conversation, actorId: '00000000-0000-4000-8000-000000000001' });
  const limited = async (limit: 'perThread' | 'endpointBacklog', run: () => Promise<unknown>) => {
    const before = LIMITS[limit];
    LIMITS[limit] = 0;
    try {
      await run();
    } finally {
      LIMITS[limit] = before;
    }
  };
  // Each is received after the recap and never answered by Core.
  const unanswered: Record<string, (target: Target, from: User) => Promise<unknown>> = {
    'a sticker or other unsupported message': unsupported,
    'an over-long message': (target, from) => say(target, from, 'x'.repeat(LIMITS.text + 1)),
    'a stale tap': async (target, from) => {
      await deliver(target, { ...text(from, ''), type: 'interactive', text: undefined, interactive: { type: 'button_reply', button_reply: { id: `c1.${randomUUID()}.0`, title: 'Confirm' } } });
      return turn();
    },
    'a rate-limited message': (target, from) => limited('perThread', () => deliver(target, text(from, 'too fast'))),
    'a backlog refusal': (target, from) => limited('endpointBacklog', () => deliver(target, text(from, 'too busy'))),
    'a message outside the window': (target, from) => deliver(target, text(from, 'late', undefined, 25)),
    'a failed message': async (target, from) => {
      await deliver(target, text(from, 'fails'));
      const claim = await claimed();
      await transaction(client => settleEvent(client, claim, { failed: 'test' }));
    },
    'an expired message': async (target, from) => {
      await deliver(target, text(from, 'waits'));
      await db.rows('UPDATE whatsapp_events SET received_at=received_at - interval \'25 hours\', sent_at=sent_at - interval \'25 hours\' WHERE state=\'pending\'');
      await cleanup();
    },
    'a message whose content cannot be read': async (target, from) => {
      await deliver(target, text(from, 'garbled'));
      await writers['an unreadable row']!(target);
    },
    'a message purged while the endpoint was off': async (target, from) => {
      await deliver(target, text(from, 'purged'));
      await writers.purge!(target);
    },
  };

  it.each(Object.keys(unanswered))('after %s, the next "yes" is not continuous, the one after is, and web sees it', async (name) => {
    const { target, from } = await start('not-answered');
    await say(target, from, 'book');
    const [{ conversation }] = await grants() as [{ conversation: string }];
    const seen = await webView(target, conversation);
    await unanswered[name]!(target, from);

    expect((await events())[1]!.state).not.toBe('pending');
    expect((await events())[1]!.outcome).not.toBe('replied');
    expect(await webView(target, conversation)).not.toBe(seen);

    core.requests.splice(0);
    await say(target, from, 'yes');
    await say(target, from, 'yes');

    expect(answeredFlags()).toEqual([false, true]);
  });

  const age = async (days: number) => {
    await db.rows('UPDATE whatsapp_threads SET created_at=created_at - make_interval(days => $1)', [days]);
    await db.rows('UPDATE whatsapp_events SET received_at=received_at - make_interval(days => $1)', [days]);
    await db.rows('UPDATE chat_web_messages SET recorded_at=recorded_at - make_interval(days => $1)', [days]);
  };

  it('keeps counting an unanswered message of a thread retired as idle', async () => {
    vi.stubEnv('WHATSAPP_THREAD_IDLE_DAYS', '1');
    const { target, from } = await start('idle');
    await say(target, from, 'book');
    const [{ conversation }] = await grants() as [{ conversation: string }];
    const seen = await webView(target, conversation);
    await unsupported(target, from);
    await flush();
    const counted = await webView(target, conversation);

    expect(counted).not.toBe(seen);

    await age(2);
    await cleanup();

    expect(await db.rows('SELECT retired_at IS NOT NULL AS retired FROM whatsapp_threads')).toEqual([{ retired: true }]);
    expect(await messages(target)).toBe(2);
    // Losing the thread takes nothing back: it still counts up to the unanswered message.
    expect(await webView(target, conversation)).toBe(counted);

    core.requests.splice(0);
    await say(target, from, 'yes');

    expect(sends()[0]).toMatchObject({ continuous: false });
    expect(await webView(target, conversation)).not.toBe(seen);
  });

  it('restates once after the 30-day cleanup deletes the other participant\'s web message', async () => {
    const { target, from } = await start('aged-web');
    await say(target, from, 'book');
    await webMessage();
    core.requests.splice(0);
    await say(target, from, 'yes');
    await say(target, from, 'yes');
    await db.rows('UPDATE chat_web_messages SET recorded_at=recorded_at - interval \'31 days\'');
    await cleanup();

    expect(await db.rows('SELECT 1 FROM chat_web_messages')).toEqual([]);

    await say(target, from, 'yes');
    await say(target, from, 'yes');

    expect(answeredFlags()).toEqual([false, true, false, true]);
  });

  it('restates once after the 30-day cleanup deletes the previous thread message', async () => {
    const { target, from } = await start('aged-message');
    await say(target, from, 'book');
    await flush();
    await db.rows('UPDATE whatsapp_events SET received_at=received_at - interval \'31 days\'');
    await cleanup();

    expect(await messages(target)).toBe(0);

    core.requests.splice(0);
    await say(target, from, 'yes');
    await say(target, from, 'yes');

    expect(answeredFlags()).toEqual([false, true]);
  });

  it('does not forget a loss on either channel when the 30-day cleanup deletes it', async () => {
    const { target, from } = await start('aged-loss');
    await say(target, from, 'book');
    const [{ conversation }] = await grants() as [{ conversation: string }];
    const seen = await webView(target, conversation);
    await unsupported(target, from);
    await webMessage();
    await flush();
    await db.rows('UPDATE whatsapp_events SET received_at=received_at - interval \'31 days\'');
    await db.rows('UPDATE chat_web_messages SET recorded_at=recorded_at - interval \'31 days\'');
    await cleanup();

    expect(await messages(target)).toBe(0);
    expect(await webView(target, conversation)).not.toBe(seen);

    core.requests.splice(0);
    await say(target, from, 'yes');

    expect(answeredFlags()).toEqual([false]);
  });

  it('does not count a number change as a received message', async () => {
    const { target, from } = await start('changed-number');
    await say(target, from, 'book');
    const [{ conversation }] = await grants() as [{ conversation: string }];
    const seen = await webView(target, conversation);
    await deliver(target, change(from, moved(from)));

    expect(await webView(target, conversation)).toBe(seen);
  });

  // The loss stays counted for a web participant of the first conversation, whatever the thread does next.
  it.each(['"new chat"', 'a replacement thread'] as const)('keeps a loss counted in the first conversation after %s', async (next) => {
    const { target, from } = await start('moved-on');
    await earlier(target, from, 'book');
    const [{ conversation }] = await grants() as [{ conversation: string }];
    const before = await webView(target, conversation);
    await unsupported(target, from);
    const lost = await webView(target, conversation);

    expect(lost).not.toBe(before);

    const sender = next === '"new chat"' ? from : moved(from);
    if (next === '"new chat"') {
      await say(target, sender, 'new chat');
    }
    // "new chat" is itself received by the first conversation; nothing after it is.
    const left = await webView(target, conversation);
    await say(target, sender, 'book again');

    expect(sends().at(-1)!.conversation).not.toBe(conversation);
    expect(left).not.toBe(before);
    expect(await webView(target, conversation)).toBe(next === '"new chat"' ? left : lost);
  });

  it('keeps counting a message that was waiting when the thread lost the conversation and was answered in another', async () => {
    const { target, from } = await start('answered-elsewhere');
    await say(target, from, 'book');
    const [{ conversation }] = await grants() as [{ conversation: string }];
    const before = await webView(target, conversation);
    await deliver(target, text(from, 'change it'));
    // What "Remove WhatsApp" on the web does to the thread.
    await db.rows('UPDATE chat_visitor_grants SET revoked_at=clock_timestamp() WHERE thread_id IS NOT NULL');
    const removed = await webView(target, conversation);

    expect(removed).not.toBe(before);

    core.requests.splice(0);
    await turn();

    expect(sends()[0]).toMatchObject({ text: 'change it', continuous: false });
    expect(sends()[0].conversation).not.toBe(conversation);
    expect(await webView(target, conversation)).toBe(removed);

    await say(target, from, 'after removal');

    expect(await webView(target, conversation)).toBe(removed);
  });

  it('counts a message a restart moved to a new conversation in both, and restates it there', async () => {
    const { target, from } = await start('restarted');
    await say(target, from, 'book');
    const [{ conversation }] = await grants() as [{ conversation: string }];
    const before = await webView(target, conversation);
    sendStatus = [410];
    core.requests.splice(0);

    expect(await say(target, from, 'yes')).toBe('released');
    expect(await turn()).toBe('settled');

    const moved = sends()[1].conversation as string;

    expect(moved).not.toBe(conversation);
    expect(answeredFlags()).toEqual([true, false]);
    expect(await webView(target, conversation)).not.toBe(before);
    expect(await webView(target, moved)).not.toBe(await webView(target, randomUUID()));
  });

  it('removes the recorded value when the dispatch is undone to nothing, and keeps it otherwise', async () => {
    const { target, from } = await start('undone');
    const recorded = async () => (await db.rows('SELECT dispatch_others AS value, dispatch_count AS count FROM whatsapp_events WHERE kind=\'message\' ORDER BY seq DESC LIMIT 1'))[0]!;
    sendStatus = [409];
    await say(target, from, 'busy');

    expect(await recorded()).toEqual({ value: null, count: 0 });

    sendStatus = [500, 409];
    await turn();
    await turn();

    expect(sends()).toHaveLength(3);
    expect(await recorded()).toEqual({ value: expect.stringMatching(/^[\da-f]{64}$/), count: 1 });
  });

  // A new worker dispatches, an old one dispatches again without knowing the column, and a new one
  // finishes. The release's switch steps clear the column while no worker runs.
  it.each([['with', false], ['without', true]] as const)('%s the switch step, an event an older worker continued is as %s', async (step, kept) => {
    const { target, from } = await start('mixed');
    await say(target, from, 'book');
    sendStatus = [500];
    await say(target, from, 'change it');
    await db.rows('UPDATE whatsapp_events SET dispatch_count=dispatch_count + 1 WHERE state=\'pending\'');
    if (step === 'with') {
      await db.rows('UPDATE whatsapp_events SET dispatch_others=NULL WHERE dispatch_others IS NOT NULL');
    }
    await turn();
    core.requests.splice(0);
    await say(target, from, 'yes');

    expect(answeredFlags()).toEqual([kept]);
  });
});
