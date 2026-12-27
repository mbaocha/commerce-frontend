import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { browseInbox, handleEnquiry } from '@/app/[locale]/(auth)/business-dashboard/conversations/actions';
import { connection } from '@/libs/DB';

import type { MetaReply, MetaRequest, User } from './whatsapp.fixtures';
import { captureConsole, database, entry, fakeMeta, isolated, payload, secretDirectory, text, user } from './whatsapp.fixtures';
import { ingest } from './whatsappIngress';
import { createMetaClient } from './whatsappMeta';
import { ABANDONED_REPLY, NEW_CHAT_REPLY, UNPROCESSED_REPLY, UNSUPPORTED_REPLY, WITHHELD_REPLY } from './whatsappOutgoing';
import { ATTEMPTS, claimDelivery, claimEvent, cleanup, sendDelivery } from './whatsappQueue';
import { runTurn } from './whatsappTurn';

const { auth, list } = vi.hoisted(() => ({ auth: vi.fn(), list: vi.fn() }));
vi.mock('@clerk/nextjs/server', () => ({ auth, clerkClient: async () => ({ organizations: { getOrganizationMembershipList: list } }) }));

describe.skipIf(!isolated)('whatsApp text turns on PostgreSQL', () => {
  let db: ReturnType<typeof database>;
  let secrets: Awaited<ReturnType<typeof secretDirectory>>;
  let meta: Awaited<ReturnType<typeof fakeMeta>>;
  let core: Awaited<ReturnType<typeof fakeMeta>>;
  let echoed: Awaited<ReturnType<typeof fakeMeta>>['state']['reply'];
  // How far Core's clock is from this host's, and what the next sends answer.
  let skew = 0;
  let ordinal = 0;
  let sendStatus: number[] = [];
  let receipt: Record<string, unknown> = {};
  let answer = 'the answer';
  let onSend: (() => Promise<void>) | null = null;

  // The checks the Core candidate makes before anything else; a failure is its 400.
  function fakeCore(request: MetaRequest): MetaReply | Promise<MetaReply> {
    const body = request.body;
    const now = Date.now() + skew;
    if (request.url.endsWith('/history')) {
      return { body: { messages: [{ ordinal: body.after + 1, kind: 'ai', body: answer }] } };
    }
    if (!(body.issued <= now && now < body.deadline && body.deadline <= body.issued + 60_000 && now - body.issued <= 2000
      && body.deadline <= body.expires && body.expires <= now + 3_600_000)) {
      return { status: 400 };
    }
    const failure = sendStatus.shift();
    const reply = async (): Promise<MetaReply> => {
      await onSend?.();
      if (failure) {
        return { status: failure };
      }
      ordinal += 2;
      return { body: { revision: ordinal, input: ordinal - 1, reply: ordinal, withhold: false, ...receipt } };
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
    [skew, sendStatus, receipt, answer, onSend] = [0, [], {}, 'the answer', null];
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
  const turn = async () => {
    await due();
    const claim = await claimEvent();

    expect(claim).not.toBeNull();

    return runTurn(claim!);
  };
  // Sends everything pending and returns the bodies Meta received since the last call.
  const flush = async () => {
    const client = createMetaClient({ baseUrl: meta.url, timeoutMs: 1000 });
    for (let claim = await claimDelivery(); claim; claim = await claimDelivery()) {
      await sendDelivery(claim, client);
    }
    return meta.requests.splice(0).map(request => request.body.text.body as string);
  };
  const sends = () => core.requests.filter(request => request.url.endsWith('/send')).map(request => request.body);
  const grants = () => db.rows(`SELECT token_digest, thread_id, conversation_id AS conversation, actor_id AS actor,
    revoked_at IS NOT NULL AS revoked, core_revision::int FROM chat_visitor_grants WHERE thread_id IS NOT NULL ORDER BY issued_at`);
  const events = () => db.rows('SELECT state, outcome, attempts, dispatch_count AS dispatched FROM whatsapp_events ORDER BY seq');
  const say = async (target: Target, from: User, body: string) => {
    await deliver(target, text(from, body));
    return turn();
  };

  async function start(name: string) {
    return { target: await db.endpoint(), from: user(name) };
  }

  it('grants the thread, notifies once, delivers the reply and continues the conversation', async () => {
    const { target, from } = await start('turn-ok');

    expect(await say(target, from, 'hello')).toBe('settled');
    expect(await flush()).toEqual(['the notice', 'the answer']);

    const [grant] = await grants();

    expect(grant).toMatchObject({ token_digest: null, revoked: false, core_revision: 2 });
    expect(sends()[0]).toMatchObject({ channel: 'whatsapp', text: 'hello', revision: null, conversation: grant!.conversation, actor: grant!.actor });
    expect(sends()[0].displayed).toBeUndefined();
    expect((await db.rows('SELECT action FROM audit_logs WHERE metadata->>\'conversation\'=$1', [grant!.conversation])).map(row => row.action)).toEqual(['chat_issued']);

    const sent = await db.rows('SELECT id FROM whatsapp_deliveries WHERE reply_ordinal IS NOT NULL');
    await db.rows('UPDATE whatsapp_deliveries SET state=\'delivered\', delivered_at=clock_timestamp() WHERE id=$1', [sent[0]!.id]);
    core.requests.splice(0);

    expect(await say(target, from, 'again')).toBe('settled');
    expect(sends()[0]).toMatchObject({ conversation: grant!.conversation, revision: 2 });
    expect(sends()[0].displayed.ordinal).toBe(2);
    expect(await flush()).toEqual(['the answer']);
    expect(await grants()).toHaveLength(1);
  });

  it('p6-d7 sends nothing to WhatsApp for staff handover or enquiry messages', async () => {
    const { target, from } = await start('turn-staff');

    expect(await say(target, from, 'hello')).toBe('settled');

    await flush();
    const [{ conversation }] = await grants() as [{ conversation: string }];
    const deliveries = async () => (await db.rows('SELECT count(*)::int AS n FROM whatsapp_deliveries'))[0]!.n;
    const before = await deliveries();

    const org = 'whatsapp-staff';
    const [grant, catalogue, category] = [randomUUID(), randomUUID(), randomUUID()];
    await db.rows('UPDATE organizations SET clerk_org_id=$1 WHERE id=1', [org]);
    await db.rows('DELETE FROM chat_operator_access WHERE organization_id=1');
    await db.rows('INSERT INTO chat_operator_access(organization_id,user_id,membership_id,revision,reply,triage,history,reassign) VALUES(1,\'s1\',\'ms1\',$1,true,true,true,true)', [grant]);
    await db.rows('INSERT INTO chat_categories(organization_id,revision,categories,takeover_enabled) VALUES(1,$1,$2,true) ON CONFLICT (organization_id) DO UPDATE SET revision=$1, categories=$2, takeover_enabled=true', [catalogue, JSON.stringify([{ id: category, name: 'Access', description: 'Access questions', members: ['ms1'] }])]);
    auth.mockResolvedValue({ orgId: org, userId: 's1', orgRole: 'org:member' });
    list.mockResolvedValue({ totalCount: 1, data: [{ id: 'ms1', role: 'org:member', organization: { id: org }, publicUserData: { userId: 's1', firstName: 's1' } }] });
    const dispatched: string[] = [];
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1');
    vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'b'.repeat(64));
    vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
    vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      const command = body.control ?? body.work.command;
      dispatched.push(`${body.control ? 'control' : 'work'} ${command.action} ${command.text ?? ''}`.trim());
      if (body.work) {
        return Response.json({ version: command.version + 1, ordinal: command.action === 'reply' ? command.seen + 1 : null });
      }
      return Response.json({ revision: body.revision + (command.action === 'reply' ? 0 : 1), ordinal: command.seen + 1 });
    });
    const base = { org, user: 's1', grant, conversation, revision: 1, seen: 2 };

    try {
      expect((await browseInbox({ ...base, action: 'takeover', retry: randomUUID() }))?.result).toBeTruthy();
      expect((await browseInbox({ ...base, action: 'reply', revision: 2, seen: 3, retry: randomUUID(), text: 'staff handover words' }))?.result).toBeTruthy();
      expect(await handleEnquiry({ ...base, action: 'reply', catalogue, enquiry: randomUUID(), version: 0, retry: randomUUID(), text: 'staff enquiry words' })).toEqual({ page: null });
    } finally {
      vi.unstubAllGlobals();
    }

    expect(dispatched).toEqual(['control takeover', 'control reply staff handover words', 'work reply staff enquiry words']);
    expect(await deliveries()).toBe(before);
    expect(await flush()).toEqual([]);

    // The same capture still sees what an ordinary turn delivers. WhatsApp is held while assistance is on.
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');
    vi.stubEnv('CORE_BASE_URL', core.url);
    vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'ab'.repeat(32));

    expect(await say(target, from, 'again')).toBe('settled');
    expect(await flush()).toEqual(['the answer']);
  });

  it.each([[undefined], [true], ['false']])('withholds the reply when Core sends withhold %s', async (withhold) => {
    const { target, from } = await start(`withhold-${String(withhold)}`);
    receipt = { withhold };

    expect(await say(target, from, 'hello')).toBe('settled');
    expect(await flush()).toEqual(['the notice', WITHHELD_REPLY]);
  });

  it('masks a card number Core did not expect', async () => {
    const { target, from } = await start('masked');
    answer = 'card 4111 1111 1111 1111';

    await say(target, from, 'hello');

    expect(await flush()).toEqual(['the notice', 'card **** 11']);
    expect((await db.rows('SELECT unaltered FROM whatsapp_deliveries WHERE reply_ordinal IS NOT NULL'))[0]!.unaltered).toBe(false);
  });

  it('answers media with fixed text, without Core or a grant', async () => {
    const { target, from } = await start('media');
    await deliver(target, { ...text(from, 'x'), type: 'image', text: undefined });

    expect(await turn()).toBe('settled');
    expect(await flush()).toContain(UNSUPPORTED_REPLY);
    expect(sends()).toEqual([]);
    expect(await grants()).toEqual([]);
  });

  it('repeats an unresolved dispatch with one identity, then abandons on the last attempt', async () => {
    const { target, from } = await start('unresolved');
    sendStatus = [500];

    expect(await say(target, from, 'hello')).toBe('released');
    expect((await events())[0]).toMatchObject({ state: 'pending', attempts: 1, dispatched: 1 });

    await db.rows('UPDATE whatsapp_events SET attempts=$1', [ATTEMPTS - 1]);
    sendStatus = [500];

    expect(await turn()).toBe('settled');
    expect(sends()[1].retry).toBe(sends()[0].retry);
    expect(await flush()).toContain(ABANDONED_REPLY);
    expect((await grants())[0]!.revoked).toBe(true);

    core.requests.splice(0);
    await say(target, from, 'next');

    expect(sends()[0].conversation).not.toBe((await grants())[0]!.conversation);
    expect(sends()[0].revision).toBeNull();
  });

  it('does not charge a busy conversation, and charges then gives up on a refused request', async () => {
    const { target, from } = await start('refused');
    sendStatus = [409];

    expect(await say(target, from, 'hello')).toBe('released');
    expect((await events())[0]).toMatchObject({ attempts: 0, dispatched: 0 });

    sendStatus = [400];

    expect(await turn()).toBe('released');
    expect((await events())[0]).toMatchObject({ attempts: 1, dispatched: 0 });

    await db.rows('UPDATE whatsapp_events SET attempts=$1', [ATTEMPTS - 1]);
    sendStatus = [400];

    expect(await turn()).toBe('settled');
    expect(await flush()).toContain(UNPROCESSED_REPLY);
  });

  it('starts over once after a first dispatch finds the conversation gone', async () => {
    const { target, from } = await start('gone');
    sendStatus = [410];

    expect(await say(target, from, 'hello')).toBe('released');
    expect((await grants())[0]!.revoked).toBe(true);

    sendStatus = [410];

    expect(await turn()).toBe('settled');
    expect(sends()[1].conversation).not.toBe(sends()[0].conversation);
    expect(await flush()).toContain(ABANDONED_REPLY);
  });

  it('new chat ends the conversation without calling Core', async () => {
    const { target, from } = await start('newchat');
    await say(target, from, 'hello');
    await flush();
    core.requests.splice(0);

    expect(await say(target, from, ' New Chat ')).toBe('settled');
    expect(await flush()).toEqual([NEW_CHAT_REPLY]);
    expect(sends()).toEqual([]);
    expect((await grants()).map(grant => grant.revoked)).toEqual([true]);
    expect((await db.rows('SELECT action FROM audit_logs WHERE action=\'chat_revoked\'')).length).toBeGreaterThan(0);
  });

  it.each([['terminal', 'UPDATE whatsapp_events SET state=\'done\', outcome=\'failed\', content=NULL, content_key_id=NULL, lease_token=NULL, lease_until=NULL'], ['expired', 'UPDATE whatsapp_events SET state=\'done\', outcome=\'expired\', content=NULL, content_key_id=NULL, lease_token=NULL, lease_until=NULL']])('after a %s unresolved dispatch the next message warns once and sends nothing', async (name, sql) => {
    const { target, from } = await start(`boundary-${name}`);
    sendStatus = [500];
    await say(target, from, 'hello');
    await db.rows(sql);
    core.requests.splice(0);

    expect(await say(target, from, 'next')).toBe('settled');
    expect(sends()).toEqual([]);
    expect(await flush()).toContain(ABANDONED_REPLY);
    expect(await say(target, from, 'after')).toBe('settled');
    expect(sends()).toHaveLength(1);
  });

  it('a stale installation revision replaces the grant before a dispatch and abandons after one', async () => {
    const { target, from } = await start('revision');
    await say(target, from, 'hello');
    // Re-enabled without a disable: only the revision moves.
    const enable = () => db.rows('UPDATE chat_installations SET revision=gen_random_uuid() WHERE id=$1', [target.installationId]);
    await enable();

    expect(await say(target, from, 'fresh')).toBe('settled');
    expect((await grants()).map(grant => grant.revoked)).toEqual([true, false]);

    sendStatus = [500];
    await say(target, from, 'dispatched');
    await enable();
    core.requests.splice(0);

    expect(await turn()).toBe('settled');
    expect(sends()).toEqual([]);
    expect(await flush()).toContain(ABANDONED_REPLY);
  });

  it('keeps the grant when the endpoint credential is rotated', async () => {
    const { target, from } = await start('rotate');
    await say(target, from, 'hello');
    await db.rows('UPDATE whatsapp_endpoints SET revision=gen_random_uuid() WHERE installation_id=$1', [target.installationId]);
    await say(target, from, 'again');

    expect((await grants()).map(grant => grant.revoked)).toEqual([false]);
  });

  it('a grant revoked before dispatch is replaced; after dispatch the conversation ends', async () => {
    const { target, from } = await start('revoked');
    await say(target, from, 'hello');
    const revoke = () => db.rows('UPDATE chat_visitor_grants SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL');
    await revoke();

    expect(await say(target, from, 'before')).toBe('settled');
    expect(await grants()).toHaveLength(2);

    sendStatus = [500];
    await say(target, from, 'after');
    await revoke();
    core.requests.splice(0);

    expect(await turn()).toBe('settled');
    expect(sends()).toEqual([]);
  });

  it('assistance switched on during the call stops the history read and delivers nothing', async () => {
    const { target, from } = await start('drain');
    onSend = async () => {
      vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', String(target.organizationId));
    };

    expect(await say(target, from, 'hello')).toBe('released');
    expect(core.requests.filter(request => request.url.endsWith('/history'))).toEqual([]);
    expect(await flush()).toEqual([]);
  });

  it('a lease lost during the call settles nothing', async () => {
    const { target, from } = await start('lost');
    onSend = async () => {
      await db.rows('UPDATE whatsapp_events SET lease_token=$1', [randomUUID()]);
    };

    expect(await say(target, from, 'hello')).toBe('lost');
    expect(await flush()).toEqual([]);
    expect((await events())[0]).toMatchObject({ state: 'claimed', dispatched: 1 });
  });

  // Behind by less than two seconds including transit, or ahead of Core by less than the margin.
  it.each([[1500, 'settled'], [2500, 'released']] as const)('with Core\'s clock %i ms past the database, the turn is %s', async (offset, result) => {
    const { target, from } = await start(`skew-${offset}`);
    skew = offset;

    expect(await say(target, from, 'hello')).toBe(result);
  });

  it('asks for a grant a minute short of Core\'s hour', async () => {
    const { target, from } = await start('ahead');
    await say(target, from, 'hello');

    expect(sends()[0].expires - sends()[0].issued).toBeLessThanOrEqual(59 * 60_000);
    expect(sends()[0].expires - sends()[0].issued).toBeGreaterThan(58 * 60_000);
  });

  it('the schema allows exactly one holder and one live grant per thread', async () => {
    const { target, from } = await start('constraints');
    await say(target, from, 'hello');
    const copy = (holder: string) => db.rows(`INSERT INTO chat_visitor_grants
      (organization_id,installation_id,installation_revision,token_digest,thread_id,conversation_id,actor_id,issued_at,expires_at)
      SELECT organization_id,installation_id,installation_revision,${holder},gen_random_uuid(),gen_random_uuid(),issued_at,expires_at
      FROM chat_visitor_grants WHERE thread_id IS NOT NULL LIMIT 1`);

    await expect(copy('\'digest\', thread_id')).rejects.toMatchObject({ constraint: 'chat_grant_one_holder' });
    await expect(copy('NULL, NULL')).rejects.toMatchObject({ constraint: 'chat_grant_one_holder' });
    await expect(copy('NULL, thread_id')).rejects.toMatchObject({ constraint: 'chat_visitor_live_thread' });

    // The binding, alert and recovery readers need fields that a thread grant cannot hold.
    // Each change is otherwise valid, so that the thread constraint is the one that refuses it.
    const binding = 'mailbox_id=gen_random_uuid(), binding_digest=repeat(\'a\', 64), binding_verified_at=now(), binding_until=now() + interval \'1 hour\'';
    for (const field of [`${binding}, email_alerts=true`, `${binding}, allow_recovery=true`]) {
      await expect(db.rows(`UPDATE chat_visitor_grants SET ${field} WHERE thread_id IS NOT NULL`))
        .rejects.toMatchObject({ constraint: 'chat_grant_thread_plain' });
    }
  });

  it('removes web-message rows last recorded over 30 days ago, in batches, and keeps one being renewed', async () => {
    await db.rows('DELETE FROM chat_web_messages');
    const add = (count: number, age: string) => db.rows(`INSERT INTO chat_web_messages
      (organization_id,conversation_id,actor_id,attempt_id,recorded_at)
      SELECT 1,gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),clock_timestamp() - interval '${age}'
      FROM generate_series(1,$1) RETURNING actor_id`, [count]);
    await add(1201, '31 days');
    await add(1, '29 days');
    const [renewed] = await add(1, '31 days');
    const writer = await db.operator.connect();
    try {
      await writer.query('BEGIN');
      await writer.query('UPDATE chat_web_messages SET recorded_at=clock_timestamp() WHERE actor_id=$1', [renewed!.actor_id]);

      expect(await cleanup()).toMatchObject({ webMessages: 1201 });

      await writer.query('COMMIT');
    } finally {
      writer.release();
    }

    expect(await cleanup()).toMatchObject({ webMessages: 0 });
    expect(await db.rows('SELECT count(*)::int AS rows FROM chat_web_messages')).toEqual([{ rows: 2 }]);
  });

  it('retiring an idle thread revokes its grant and audits it', async () => {
    const { target, from } = await start('idle');
    await say(target, from, 'hello');
    await flush();
    await db.rows('UPDATE whatsapp_threads SET created_at=created_at - interval \'31 days\'');
    await db.rows('UPDATE whatsapp_events SET received_at=received_at - interval \'31 days\'');

    expect(await cleanup()).toMatchObject({ idleThreads: 1, grantsRevoked: 1 });
    expect((await grants()).map(grant => grant.revoked)).toEqual([true]);
    expect(await db.rows('SELECT 1 FROM audit_logs WHERE action=\'chat_revoked\' AND metadata->>\'conversation\'=$1', [(await grants())[0]!.conversation])).toHaveLength(1);
  });
});
