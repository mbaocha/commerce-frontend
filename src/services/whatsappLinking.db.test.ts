// ADR-012 6E-b: the WhatsApp side of channel links and the customer boundary, against PostgreSQL.
import { Buffer } from 'node:buffer';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { NextRequest } from 'next/server';
import type { PoolClient } from 'pg';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { POST } from '@/app/api/chat/route';
import { connection } from '@/libs/DB';

import contract from '../../tests/contracts/linking/boundary-responses.json';
import { memory } from '../../tests/support/attachmentStore';
import { bindHold, holdAttachments } from './attachmentHold';
import { attachmentContent, attachmentManifest, attachmentState, removeAttachment, storeUpload, threadUploadGrant, visitorGrant } from './chatAttachments';
import { recordConversationBinding } from './chatConversationBinding';
import { customerGrant, startCustomer } from './chatCustomerHost';
import { issueLink, LINK_FAILED, linkDigest, type LinkPurpose, sealSession } from './chatLinks';
import { othersValue } from './chatOthers';
import { joinWeb, joinWhatsapp, verifyWhatsapp } from './chatWebLinks';
import { establishBinding } from './customerBinding';
import { decodeVoice } from './voiceDecode';
import type { MetaReply, MetaRequest, User } from './whatsapp.fixtures';
import { captureConsole, database, entry, fakeMeta, isolated, payload, secretDirectory, text, user } from './whatsapp.fixtures';
import { resolveWhatsappEndpoint } from './whatsappEndpoints';
import { ingest } from './whatsappIngress';
import { LIVENESS_MS } from './whatsappLinks';
import { createMetaClient } from './whatsappMeta';
import { BOUND_DISPATCHED_REPLY, BOUND_REPLY, CONTINUE_WEB_REPLY, FILE_OFF_REPLY, JOIN_OFFER_REPLY, JOINED_REPLY, LINKED_REPLY, PART_NOT_SENT_REPLY, STALE_TAP_REPLY, UNCHECKED_REPLY, WITHHELD_REPLY } from './whatsappOutgoing';
import { claimDelivery, claimEvent, sendDelivery } from './whatsappQueue';
import { runTurn } from './whatsappTurn';

const clerk = vi.hoisted(() => ({ getSession: vi.fn(), memberships: vi.fn(async () => ({ totalCount: 0, data: [] })) }));
vi.mock('@clerk/nextjs/server', () => ({ clerkClient: async () => ({ sessions: clerk, users: { getOrganizationMembershipList: clerk.memberships } }) }));
// The decoder has its own tests, and its pinned `opusdec` is only in the worker image.
vi.mock('./voiceDecode', async original => ({ ...await original<typeof import('./voiceDecode')>(), decodeVoice: vi.fn() }));
vi.mock('@/utils/storage', async importOriginal => ({
  ...await importOriginal<typeof import('@/utils/storage')>(),
  attachmentObject: (await import('../../tests/support/attachmentStore')).memory.object,
}));

const cases = new Map(contract.cases.map(item => [item.name, item]));
const answered = (name: string) => cases.get(name)!.response;

describe.skipIf(!isolated)('whatsApp channel links on PostgreSQL', () => {
  let db: ReturnType<typeof database>;
  let secrets: Awaited<ReturnType<typeof secretDirectory>>;
  let meta: Awaited<ReturnType<typeof fakeMeta>>;
  let core: Awaited<ReturnType<typeof fakeMeta>>;
  let echoed: Awaited<ReturnType<typeof fakeMeta>>['state']['reply'];
  let ordinal = 0;
  let sent: MetaReply[] = [];
  let read: MetaReply[] = [];
  let authorized: MetaReply[] = [];
  let receipt: Record<string, unknown> = {};
  let presentation: unknown;
  let onSend: (() => Promise<void>) | null = null;
  const holders: Awaited<ReturnType<ReturnType<typeof database>['holder']>>[] = [];
  // Clerk: session id to its user; a session that is missing is gone.
  const sessions = new Map<string, string>();
  let outage = false;

  async function fakeCore(request: MetaRequest): Promise<MetaReply> {
    const body = request.body;
    if (request.url.endsWith('/authorize')) {
      return authorized.shift() ?? { body: { revision: ++ordinal } };
    }
    if (request.url.endsWith('/history')) {
      if (body.revision === null) {
        return { body: { revision: ordinal } };
      }
      return read.shift() ?? { body: { messages: [{ ordinal: body.after + 1, kind: 'ai', body: 'the answer', presentation }] } };
    }
    await onSend?.();
    const failure = sent.shift();
    if (failure) {
      return failure;
    }
    ordinal += 2;
    return { body: { revision: ordinal, input: ordinal - 1, reply: ordinal, withhold: false, ...receipt } };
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
    for (const [name, value] of Object.entries({
      DIALOGCART_ASSISTANCE_TENANTS: '',
      DIALOGCART_ASSISTANCE_DRAIN_TENANTS: '',
      DIALOGCART_LOCAL_DEVELOPMENT: '1',
      CORE_BASE_URL: core.url,
      COMMERCE_TO_CORE_CHAT_KEY: 'ab'.repeat(32),
      WHATSAPP_RESTRICTED_POLICY: JSON.stringify({ version: 1, fields: ['card_number'] }),
      WHATSAPP_NOTICE: JSON.stringify({ version: 'n1', text: 'the notice' }),
      WHATSAPP_NATIVE_INTERACTIONS: '',
      CHAT_CHANNEL_LINKING: '1',
      CHAT_COMMERCE_ORIGIN: 'https://shop.example.test',
      CUSTOMER_IDENTITY_KEY_ID: 'k1',
      CUSTOMER_IDENTITY_DIGEST_KEY: randomBytes(32).toString('base64url'),
    })) {
      vi.stubEnv(name, value);
    }
    clerk.getSession.mockReset().mockImplementation(async (id: string) => {
      if (outage) {
        throw Object.assign(new Error('unavailable'), { status: 500 });
      }
      const userId = sessions.get(id);
      if (!userId) {
        throw Object.assign(new Error('gone'), { status: 404 });
      }
      return { status: 'active', userId, expireAt: Date.now() + 3_600_000, abandonAt: Date.now() + 3_600_000 };
    });
    await db.clear();
    meta.requests.splice(0);
    core.requests.splice(0);
    meta.state.reply = echoed;
    [sent, read, authorized, receipt, presentation, onSend, outage] = [[], [], [], {}, undefined, null, false];
  });

  const holder = async () => {
    const client = await db.holder();
    holders.push(client);
    return client;
  };

  // A failed test must not leave a lock for the next one.
  afterEach(async () => {
    vi.unstubAllGlobals();
    for (const client of holders.splice(0)) {
      await client.end();
    }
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
  const say = async (target: Target, from: User, body: string) => {
    await deliver(target, text(from, body));
    return turn();
  };
  const outbox = async () => {
    const client = createMetaClient({ baseUrl: meta.url, timeoutMs: 1000 });
    for (let claim = await claimDelivery(); claim; claim = await claimDelivery()) {
      await sendDelivery(claim, client);
    }
    return meta.requests.splice(0).map(request => request.body);
  };
  const flush = async () => (await outbox())
    .map(body => (body.text?.body ?? body.interactive?.body?.text) as string)
    .filter(body => body !== 'the notice');
  const calls = (path: string) => core.requests.filter(request => request.url.endsWith(`/${path}`)).map(request => request.body);
  const joinOffer = async () => JOIN_OFFER_REPLY((await db.rows('SELECT business_name AS name FROM organizations WHERE id=1'))[0]!.name as string);
  const events = () => db.rows('SELECT state, outcome, attempts, dispatch_count AS dispatched FROM whatsapp_events ORDER BY seq');
  const lastEvent = async () => (await events()).at(-1)!;
  const grantsOf = (target: Target) => db.rows(`SELECT conversation_id AS conversation, actor_id AS actor, customer_binding_id AS binding,
    link_id, session_ciphertext, revoked_at IS NOT NULL AS revoked FROM chat_visitor_grants
    WHERE thread_id IS NOT NULL AND installation_id=$1 ORDER BY issued_at`, [target.installationId]);
  const grantOf = async (target: Target, at = -1) => (await grantsOf(target)).at(at)!;

  async function start(name: string) {
    const made = { target: await db.endpoint(), from: user(name) };
    await say(made.target, made.from, 'hello');
    await flush();
    core.requests.splice(0);
    return made;
  }

  async function transaction<T>(run: (client: PoolClient) => Promise<T>) {
    const client = await connection.connect();
    try {
      await client.query('BEGIN');
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } finally {
      client.release();
    }
  }

  const endpointRevision = async (target: Target) =>
    (await db.rows('SELECT revision FROM chat_installations WHERE id=$1', [target.installationId]))[0]!.revision as string;

  async function link(target: Target, purpose: LinkPurpose, bindingId: string | null, about?: { conversation: string; actor: string }) {
    const grant = about ?? await grantOf(target);
    const revision = await endpointRevision(target);
    return transaction(client => issueLink(client, {
      organizationId: target.organizationId,
      purpose,
      conversationId: grant.conversation,
      actorId: grant.actor,
      bindingId,
      endpoint: { id: target.installationId, revision },
    }));
  }

  // What the web side leaves of a flow 1 link: the customer, their session, and a new secret.
  async function verified(target: Target, subject = `user_${randomUUID().replaceAll('-', '')}`) {
    const session = `sess_${randomUUID().replaceAll('-', '')}`;
    sessions.set(session, subject);
    const bindingId = await transaction(client => establishBinding(client, target.organizationId, 'clerk', subject));
    const issued = await link(target, 'whatsapp_verify', bindingId);
    const [row] = await db.rows('SELECT id FROM chat_channel_links WHERE secret_digest=$1', [linkDigest(issued.secret)]);
    const secret = randomBytes(32).toString('base64url');
    await db.rows('UPDATE chat_channel_links SET secret_digest=$2, session_digest=$3, session_ciphertext=$4 WHERE id=$1', [row!.id, linkDigest(secret), linkDigest(session), await sealSession(target.organizationId, row!.id, session)]);
    return { message: `DCLINK1 ${secret}`, linkId: row!.id as string, session, bindingId: bindingId!, subject };
  }

  async function bound(name: string) {
    const made = await start(name);
    const proof = await verified(made.target);
    await say(made.target, made.from, proof.message);

    expect(await flush()).toEqual([LINKED_REPLY]);

    core.requests.splice(0);
    return { ...made, proof };
  }

  // ADR-012 6F-2: turns documents on for one thread. Anonymous uploads are off, so only a sign-in admits a file.
  async function documents(target: Target, anonymous = false) {
    const image = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).png().toBuffer();
    const media: string[] = [];
    const served = { download: async () => new Response(image) };
    const network = globalThis.fetch;
    memory.reset();
    await db.rows('DELETE FROM chat_attachments');
    await db.rows('DELETE FROM chat_usage');
    vi.stubGlobal('fetch', async (input: any, init?: RequestInit) => {
      if (String(input).startsWith('https://graph.facebook.com/')) {
        media.push('lookup');
        return new Response(JSON.stringify({ url: 'https://media.example.test/private-media-path', mime_type: 'image/png', file_size: image.length }));
      }
      if (String(input).startsWith('https://media.')) {
        media.push('download');
        return served.download();
      }
      return network(input, init);
    });
    for (const [name, value] of Object.entries({
      WHATSAPP_DOCUMENTS: '1',
      WHATSAPP_MEDIA_HOSTS: 'media.example.test',
      DIALOGCART_CUSTOMER_ATTACHMENTS: '1',
      DIALOGCART_ATTACHMENT_POLICY: JSON.stringify({ unsent_seconds: 600, retention_seconds: 604800, anonymous: { enabled: anonymous, files: 5, bytes: 15000000 }, classes: { short: { seconds: 2592000, label: '30 days' } } }),
      ...Object.fromEntries(Object.entries({ ENDPOINT: 'http://127.0.0.1:1', REGION: 'r', BUCKET: 'files', ENVIRONMENT: 'test', ACCESS_KEY_ID: 'ra', SECRET_ACCESS_KEY: 'rb', CLEANUP_ACCESS_KEY_ID: 'ca', CLEANUP_SECRET_ACCESS_KEY: 'cb' }).map(([name, value]) => [`ATTACHMENT_S3_${name}`, value])),
    })) {
      vi.stubEnv(name, value);
    }
    await db.rows(`INSERT INTO chat_attachment_storage (bucket, environment) VALUES ('files','test') ON CONFLICT (singleton) DO NOTHING`);
    await db.rows(`INSERT INTO organization_speech_settings (organization_id,attachments,incoming,revision) VALUES ($1,true,true,gen_random_uuid())
      ON CONFLICT (organization_id) DO UPDATE SET attachments=true`, [target.organizationId]);

    const send = async (from: User, caption?: string) => {
      await deliver(target, { ...text(from, ''), type: 'document', text: undefined, document: { id: '900100200300', sha256: createHash('sha256').update(image).digest('base64'), mime_type: 'image/png', caption } });
      return turn();
    };
    const stored = () => db.rows('SELECT id, conversation_id AS conversation, channel FROM chat_attachments');
    const charges = async () => Number((await db.rows(`SELECT COALESCE(sum(consumed),0) AS total FROM chat_usage WHERE capability='upload'`))[0]!.total);
    return { send, stored, charges, media, served, image };
  }

  async function webInstallation(target: Target) {
    const id = randomUUID();
    await db.rows('INSERT INTO chat_installations(organization_id,id,origin,enabled,verified_at) VALUES($1,$2,$3,true,now()-interval \'1 hour\')', [target.organizationId, id, `https://w${id.slice(0, 8)}.example.test`]);
    await db.rows('UPDATE whatsapp_endpoints SET web_installation_id=$2 WHERE installation_id=$1', [target.installationId, id]);
  }

  // A web visitor and a WhatsApp thread on one conversation. `yes` is what the thread's next "yes" says to Core.
  async function joined(name: string) {
    const { target, from } = await start(name);
    await webInstallation(target);
    const [site] = await db.rows('SELECT i.id, i.origin FROM chat_installations i JOIN whatsapp_endpoints e ON e.web_installation_id=i.id WHERE e.installation_id=$1', [target.installationId]);
    await db.rows('UPDATE whatsapp_endpoints SET display_phone_number=$2 WHERE installation_id=$1', [target.installationId, '+447700900123']);
    const own = 'https://chat.example.org';
    vi.stubEnv('CHAT_COMMERCE_ORIGIN', own);
    vi.stubEnv('CHAT_INSTALL_ORIGINS', site!.origin as string);
    const slot = randomUUID();
    const post = (body: object, cookie = '') => POST(new NextRequest(`${own}/api/chat`, {
      method: 'POST',
      body: JSON.stringify({ installation: site!.id, origin: site!.origin, slot, ...body }),
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'origin': own, cookie },
    }));
    const chat = (await post({ action: 'issue', consent: true })).headers.get('set-cookie')!.split(';')[0]!;
    const web = (body: object) => post(body, chat);
    const join = async () => {
      const offer = await (await web({ action: 'link-whatsapp' })).json();
      await say(target, from, decodeURIComponent((offer.url as string).split('text=')[1]!));
      await say(target, from, 'join');

      expect(await flush()).toEqual([await joinOffer(), JOINED_REPLY]);
    };
    await join();
    const conversation = (await grantOf(target)).conversation as string;
    const flag = () => calls('send').at(-1)!.continuous;
    const wa = async (body: string) => {
      const before = calls('send').length;
      await say(target, from, body);
      await flush();

      expect(calls('send')).toHaveLength(before + 1);

      return flag();
    };
    const history = async (markers?: { retry: string; attempt: string }[]) => {
      core.state.reply = async request => request.url.endsWith('/history') ? { body: { revision: null, read: 0, unread: false, messages: [] } } : fakeCore(request);
      const response = await web({ action: 'history', revision: null, after: 0, read: null, ...(markers ? { markers } : {}) });
      core.state.reply = fakeCore;

      expect(response.status).toBe(200);

      return response.json() as Promise<{ others: string; recorded?: string[] }>;
    };
    const send = (fields: object = {}) => web({ action: 'send', retry: randomUUID(), revision: null, text: 'make it 4pm', attempt: randomUUID(), ...fields });
    // Reaches Commerce, then Core gives no answer.
    const lost = async (retry: string = randomUUID()) => {
      const before = calls('send').length;
      sent = [{ status: 500 }];
      const response = await send({ retry });

      expect(response.ok).toBe(false);
      expect(calls('send')).toHaveLength(before + 1);
    };
    const answer = async (fields: object = {}) => {
      ordinal += 2;
      sent = [{ body: { revision: ordinal, input: ordinal - 1, reply: ordinal } }];
      const response = await send(fields);

      expect(response.status).toBe(200);

      return flag();
    };
    const token = async () => (await db.rows('SELECT token FROM chat_web_messages WHERE conversation_id=$1', [conversation]))[0]?.token as string | undefined;
    // What a second browser of this conversation would be told.
    const second = '00000000-0000-4000-8000-000000000002';
    const view = () => transaction(client => othersValue(client, { organizationId: target.organizationId, conversationId: conversation, actorId: second }));
    return { target, from, web, join, conversation, wa, history, send, lost, answer, token, view };
  }

  describe('a loss on one channel, seen from the other', () => {
    // Terms shown on WhatsApp, and a "yes" there that is continuous while nobody else writes.
    async function terms(name: string) {
      const chat = await joined(name);
      await chat.wa('book it');

      expect(await chat.wa('yes')).toBe(true);

      return chat;
    }

    it('b1: a web message lost, then lost again on its retry, is restated each time and then writes once', async () => {
      const chat = await terms('seq-b1');
      const retry = randomUUID();
      await chat.lost(retry);
      const first = await chat.token();
      const seen = await chat.view();

      expect(await chat.wa('yes')).toBe(false);

      await chat.lost(retry);

      expect(await chat.token()).not.toBe(first);
      // A second browser that stored its value after the first loss no longer holds the current one.
      expect(await chat.view()).not.toBe(seen);
      expect(await chat.wa('yes')).toBe(false);
      expect(await chat.wa('yes')).toBe(true);
    });

    it('b1: the retry answered instead costs one more restatement, as any answered message elsewhere does', async () => {
      const chat = await terms('seq-b1-answered');
      const retry = randomUUID();
      await chat.lost(retry);

      expect(await chat.wa('yes')).toBe(false);

      await chat.answer({ retry });

      expect(await chat.wa('yes')).toBe(false);
      expect(await chat.wa('yes')).toBe(true);
    });

    it('two web messages lost and the first retried and answered: restated once on WhatsApp, then one "yes"', async () => {
      const chat = await terms('seq-two');
      const retry = randomUUID();
      const seen = await chat.view();
      await chat.lost(retry);
      await chat.lost();
      await chat.answer({ retry });

      expect(await chat.view()).not.toBe(seen);
      expect(await chat.wa('yes')).toBe(false);
      expect(await chat.wa('yes')).toBe(true);
    });

    it('two web messages that never reached Commerce are counted once the page reports them', async () => {
      const chat = await terms('seq-unreported');
      const markers = [{ retry: randomUUID(), attempt: randomUUID() }, { retry: randomUUID(), attempt: randomUUID() }];
      const reported = await chat.history(markers);

      expect(reported.recorded).toEqual(markers.map(marker => marker.attempt));

      const token = await chat.token();

      expect(token).toBeDefined();
      expect(await chat.wa('yes')).toBe(false);

      // A repeated report of the attempt now on the row changes nothing.
      await chat.history(markers.slice(-1));

      expect(await chat.token()).toBe(token);
      expect(await chat.wa('yes')).toBe(true);
    });

    it('a web message lost and then one refused for its content keeps a changed token', async () => {
      const chat = await terms('seq-refused');
      const before = await chat.token();
      await chat.lost();
      const sends = calls('send').length;
      // A file of this visitor's that has expired: Commerce refuses the message for what it holds.
      const file = randomUUID();
      await db.rows(`INSERT INTO chat_attachments (organization_id,id,conversation_id,actor_id,type,bytes,sha256,pages,object_key,upload,input_sha256,expires_at,state)
        SELECT organization_id,$2,conversation_id,actor_id,'png',1,'a',1,$3,$2,'a',clock_timestamp() - interval '1 hour','stored'
        FROM chat_web_messages WHERE conversation_id=$1`, [chat.conversation, file, `seq/${file}`]);
      const response = await chat.send({ attachments: [file] });

      expect(await response.json()).toHaveProperty('rejected');
      expect(calls('send')).toHaveLength(sends);
      expect(await chat.token()).not.toBe(before);
      expect(await chat.wa('yes')).toBe(false);
      expect(await chat.wa('yes')).toBe(true);
    });

    it('a message answered on the web costs a WhatsApp "yes" one restatement, not two', async () => {
      const chat = await terms('seq-answered-web');
      await chat.answer();

      expect(await chat.wa('yes')).toBe(false);
      expect(await chat.wa('yes')).toBe(true);
    });

    it('a message answered on WhatsApp costs a web "yes" one restatement, not two', async () => {
      const chat = await terms('seq-answered-wa');
      let held = (await chat.history()).others;

      expect(await chat.answer({ text: 'yes', continuous: true, others: held })).toBe(true);

      await chat.wa('make it 4pm');

      expect(await chat.answer({ text: 'yes', continuous: true, others: held })).toBe(false);

      held = (await chat.history()).others;

      expect(await chat.answer({ text: 'yes', continuous: true, others: held })).toBe(true);
    });

    it('b2: a thread with an unanswered message that loses its link still changes what the web is told, also after it rejoins', async () => {
      const chat = await terms('seq-rejoin');
      const held = (await chat.history()).others;

      expect(await chat.answer({ text: 'yes', continuous: true, others: held })).toBe(true);

      // Not answered, and not abandoned: the thread keeps its link until the web removes it.
      await deliver(chat.target, { ...text(chat.from, 'x'), type: 'image', text: undefined, image: { id: '1' } });
      await turn();

      expect(await lastEvent()).toMatchObject({ outcome: 'fixed' });

      await flush();
      const counted = (await chat.history()).others;

      expect(counted).not.toBe(held);
      expect(await grantOf(chat.target)).toMatchObject({ conversation: chat.conversation, revoked: false });
      expect((await chat.web({ action: 'link-detach' })).status).toBe(200);
      expect(await grantsOf(chat.target)).toSatisfy((grants: { revoked: boolean }[]) => grants.every(grant => grant.revoked));
      // Losing the link takes nothing back: it still counts up to the unanswered message.
      expect((await chat.history()).others).toBe(counted);
      expect(await chat.answer({ text: 'yes', continuous: true, others: held })).toBe(false);

      await chat.join();

      expect((await grantOf(chat.target)).conversation).toBe(chat.conversation);
      expect(await chat.answer({ text: 'yes', continuous: true, others: held })).toBe(false);
      expect(await chat.wa('yes')).toBe(false);
      expect(await chat.wa('yes')).toBe(true);
    });
  });

  it('signs in a thread upload only for a bound grant whose sign-in is live, on an open conversation', async () => {
    const { target } = await bound('link-upload');
    const [thread] = await db.rows('SELECT thread_id AS "threadId", conversation_id AS conversation FROM chat_visitor_grants WHERE installation_id=$1 AND revoked_at IS NULL', [target.installationId]);
    const principal = (live: boolean) => threadUploadGrant({ organizationId: target.organizationId, installationId: target.installationId, threadId: thread!.threadId as string }, live);

    expect(await principal(true)).toMatchObject({ conversationId: thread!.conversation, signedIn: true });
    expect(await principal(false)).toMatchObject({ signedIn: false });

    await db.rows('UPDATE chat_conversation_bindings SET binding_id=$2 WHERE conversation_id=$1', [thread!.conversation, randomUUID()]);

    expect(await principal(true)).toBeNull();
  });

  it('resolves the endpoint under the application role', async () => {
    const target = await db.endpoint();

    await expect(resolveWhatsappEndpoint(target)).resolves.toMatchObject({ organizationId: target.organizationId, installationId: target.installationId });
    await expect(resolveWhatsappEndpoint({ ...target, phoneNumberId: '1' })).resolves.toBeNull();
  });

  describe('a verification return message', () => {
    it('binds the thread, records the conversation and stores no secret', async () => {
      const { target, from } = await start('link-flow1');
      const before = await grantOf(target);
      const proof = await verified(target);

      expect(await say(target, from, proof.message)).toBe('settled');
      expect(await flush()).toEqual([LINKED_REPLY]);

      const grant = await grantOf(target);

      expect(grant).toMatchObject({ conversation: before.conversation, binding: proof.bindingId, link_id: proof.linkId, revoked: false });
      expect(grant.actor).not.toBe(before.actor);
      expect(await db.rows('SELECT binding_id FROM chat_conversation_bindings WHERE conversation_id=$1', [grant.conversation])).toEqual([{ binding_id: proof.bindingId }]);
      expect(calls('authorize')[0]).toMatchObject({ channel: 'whatsapp', binding: proof.bindingId, actor: grant.actor, conversation: grant.conversation });
      expect(JSON.stringify(await db.rows('SELECT content FROM whatsapp_events'))).not.toContain(proof.message.slice(8));

      await say(target, from, 'book me in');

      expect(calls('send')[0]).toMatchObject({ channel: 'whatsapp', binding: proof.bindingId });
      expect(calls('history').at(-1)).toMatchObject({ channel: 'whatsapp', binding: proof.bindingId });
      expect(await flush()).toEqual(['the answer']);
    });

    it('gives one neutral reply to a replayed, expired, superseded, forwarded or foreign link', async () => {
      const { target, from } = await start('link-neutral');
      const refused = async (to: Target, who: User, message: string) => {
        await say(to, who, message);

        expect(await flush()).toEqual([LINK_FAILED]);
      };

      const superseded = await verified(target);
      const current = await verified(target);
      await refused(target, from, superseded.message);

      const forwarded = await start('link-neutral-other');
      await refused(forwarded.target, forwarded.from, current.message);
      const elsewhere = await db.endpoint();
      await refused(elsewhere, from, current.message);
      await refused(target, user('link-neutral-stranger'), current.message);

      await say(target, from, current.message);

      expect(await flush()).toEqual([LINKED_REPLY]);

      await refused(target, from, current.message);

      const late = await start('link-neutral-late');
      const expired = await verified(late.target);
      await db.rows('UPDATE chat_channel_links SET expires_at=issued_at + interval \'1 microsecond\' WHERE id=$1', [expired.linkId]);
      await refused(late.target, late.from, expired.message);
      await refused(late.target, late.from, `DCLINK1 ${randomBytes(32).toString('base64url')}`);
    });

    it('gives the neutral reply for a session of another customer, and with linking off', async () => {
      const { target, from } = await start('link-wrong');
      const wrong = await verified(target);
      sessions.set(wrong.session, 'user_someone_else');
      await say(target, from, wrong.message);

      expect(await flush()).toEqual([LINK_FAILED]);

      const off = await verified(target);
      vi.stubEnv('CHAT_CHANNEL_LINKING', '');
      await say(target, from, off.message);

      expect(await flush()).toEqual([LINK_FAILED]);
      expect(calls('authorize')).toEqual([]);
      expect(await grantOf(target)).toMatchObject({ binding: null });
    });

    it.each([
      ['authorize_boundary', LINK_FAILED],
      ['authorize_unchecked_conversation', UNCHECKED_REPLY],
    ])('replays %s', async (name, reply) => {
      const { target, from } = await start(`link-${name}`);
      const proof = await verified(target);
      const before = await grantOf(target);
      authorized = [answered(name)];
      await say(target, from, proof.message);

      expect(await flush()).toEqual([reply]);
      expect(await grantsOf(target)).toEqual([before]);
    });

    it('replays authorize_stale_revision: tries again and leaves the thread alone meanwhile', async () => {
      const { target, from } = await start('link-stale');
      const proof = await verified(target);
      const before = await grantOf(target);
      authorized = [answered('authorize_stale_revision')];

      expect(await say(target, from, proof.message)).toBe('released');
      expect(await grantsOf(target)).toEqual([before]);
      expect(await turn()).toBe('settled');
      expect(await flush()).toEqual([LINKED_REPLY]);
    });
  });

  describe('files on a signed-in thread', () => {
    const expectNothingFetched = async (files: Awaited<ReturnType<typeof documents>>) => {
      expect(await files.stored()).toEqual([]);
      expect(await files.charges()).toBe(0);
      expect(calls('send')).toEqual([]);
    };

    it('stores the file in the bound conversation and charges it once, where a signed-out thread is refused', async () => {
      const { target, from } = await bound('file-signed');
      const files = await documents(target);
      const held = await grantOf(target);

      expect(await files.send(from, 'my invoice')).toBe('settled');
      expect(await flush()).toEqual(['the answer']);

      const [row, ...rest] = await files.stored();

      expect(rest).toEqual([]);
      expect(row).toMatchObject({ conversation: held.conversation, channel: 'whatsapp' });
      expect(calls('send')).toMatchObject([{ conversation: held.conversation, text: 'my invoice', attachments: [row!.id] }]);
      expect(await files.charges()).toBe(1);

      const anonymous = await start('file-unsigned');
      const refused = await documents(anonymous.target);

      expect(await refused.send(anonymous.from)).toBe('settled');
      expect(await flush()).toEqual([FILE_OFF_REPLY]);

      await expectNothingFetched(refused);
    });

    it('asks a lapsed customer to verify and fetches nothing', async () => {
      const { target, from, proof } = await bound('file-lapsed');
      const files = await documents(target, true);
      sessions.delete(proof.session);

      expect(await files.send(from)).toBe('settled');
      expect((await flush()).join()).toContain('https://shop.example.test');
      expect(await lastEvent()).toMatchObject({ outcome: 'fixed', dispatched: 0 });
      expect(files.media).toEqual([]);

      await expectNothingFetched(files);
    });

    it('stores and sends nothing when the sign-in lapses during the download', async () => {
      const { target, from, proof } = await bound('file-lapsing');
      const files = await documents(target);
      // The download outlasts the answer the turn was admitted on, so it is asked again.
      const now = performance.now.bind(performance);
      let skew = 0;
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => now() + skew);
      files.served.download = async () => {
        sessions.delete(proof.session);
        skew = LIVENESS_MS + 1000;
        return new Response(files.image);
      };

      try {
        expect(await files.send(from)).toBe('settled');
      } finally {
        clock.mockRestore();
      }

      expect((await flush()).join()).toContain('https://shop.example.test');
      expect(files.media).toEqual(['lookup', 'download']);
      expect(await files.stored()).toEqual([]);
      expect(calls('send')).toEqual([]);
    });

    it('defers a file while the sign-in cannot be checked', async () => {
      const { target, from } = await bound('file-unavailable');
      const files = await documents(target);
      outage = true;

      expect(await files.send(from)).toBe('released');
      expect(await flush()).toEqual([]);
      expect(files.media).toEqual([]);

      await expectNothingFetched(files);
      outage = false;

      expect(await turn()).toBe('settled');
      expect(await flush()).toEqual(['the answer']);
      expect(await files.stored()).toHaveLength(1);
      expect(await files.charges()).toBe(1);
    });
  });

  describe('joining a conversation', () => {
    // What the web side leaves of a flow 2 link for `source`, sent from the thread of `second`.
    async function joinMessage(second: Awaited<ReturnType<typeof start>>, source: { conversation: string; actor: string }, bindingId: string | null) {
      const revision = await endpointRevision(second.target);
      const { secret } = await transaction(client => issueLink(client, {
        organizationId: second.target.organizationId,
        purpose: 'join_whatsapp',
        conversationId: source.conversation,
        actorId: source.actor,
        bindingId,
        endpoint: { id: second.target.installationId, revision },
      }));
      return `DCLINK1 ${secret}`;
    }

    it('says whether anyone else in the joined conversation wrote since this thread was answered', async () => {
      const first = await start('others-from');
      const second = await start('others-to');
      const source = await grantOf(first.target);
      await say(second.target, second.from, await joinMessage(second, source, null));
      await say(second.target, second.from, 'join');
      await flush();
      core.requests.splice(0);
      const flags = () => calls('send').map(send => send.continuous);
      const web = () => othersValue(connection, { organizationId: first.target.organizationId, conversationId: source.conversation as string, actorId: randomUUID() });

      // The joined thread was never answered in this conversation: its first message there is not held.
      await say(second.target, second.from, 'hi');
      await say(second.target, second.from, 'yes');

      expect(flags()).toEqual([false, true]);

      await say(first.target, first.from, 'yes');
      await say(first.target, first.from, 'yes');

      expect(flags().at(-1)).toBe(true);

      // The other thread's message counts, even while it still waits and has no outcome.
      const seen = await web();
      await deliver(second.target, text(second.from, 'change it'));
      await db.rows('UPDATE whatsapp_events SET available_at=clock_timestamp() + interval \'1 hour\' WHERE installation_id=$1 AND state<>\'done\'', [second.target.installationId]);
      await deliver(first.target, text(first.from, 'yes'));
      await db.rows('UPDATE whatsapp_events SET available_at=clock_timestamp() - interval \'1 second\' WHERE installation_id=$1 AND state<>\'done\'', [first.target.installationId]);
      await runTurn((await claimEvent())!);

      expect(flags().at(-1)).toBe(false);
      expect(await web()).not.toBe(seen);
    });

    it('redeems the link the web chat issues', async () => {
      const own = 'https://chat.example.org';
      const { target, from } = await start('join-from-web');
      await webInstallation(target);
      const [site] = await db.rows('SELECT i.id, i.origin FROM chat_installations i JOIN whatsapp_endpoints e ON e.web_installation_id=i.id WHERE e.installation_id=$1', [target.installationId]);
      await db.rows('UPDATE whatsapp_endpoints SET display_phone_number=$2 WHERE installation_id=$1', [target.installationId, '+447700900123']);
      vi.stubEnv('CHAT_COMMERCE_ORIGIN', own);
      vi.stubEnv('CHAT_INSTALL_ORIGINS', site!.origin as string);
      const slot = randomUUID();
      const web = (body: object, cookie = '') => POST(new NextRequest(`${own}/api/chat`, {
        method: 'POST',
        body: JSON.stringify({ installation: site!.id, origin: site!.origin, slot, ...body }),
        headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'origin': own, cookie },
      }));
      const chat = (await web({ action: 'issue', consent: true })).headers.get('set-cookie')!.split(';')[0]!;
      const offer = await (await web({ action: 'link-whatsapp' }, chat)).json();

      expect(offer).toMatchObject({ status: 'return', url: expect.stringContaining('https://wa.me/447700900123?text=') });

      const [issued] = await db.rows('SELECT conversation_id AS conversation FROM chat_channel_links WHERE organization_id=$1 AND purpose=\'join_whatsapp\' ORDER BY expires_at DESC LIMIT 1', [target.organizationId]);
      await say(target, from, decodeURIComponent((offer.url as string).split('text=')[1]!));

      expect(await flush()).toEqual([await joinOffer()]);

      await say(target, from, 'join');

      expect(await flush()).toEqual([JOINED_REPLY]);
      expect(await grantOf(target)).toMatchObject({ conversation: issued!.conversation, binding: null, revoked: false });
    });

    it('takes a file captioned "join" as a file, not as the join', async () => {
      const first = await start('caption-from');
      const second = await start('caption-to');
      const source = await grantOf(first.target);
      const own = await grantOf(second.target);
      await say(second.target, second.from, await joinMessage(second, source, null));

      expect(await flush()).toEqual([await joinOffer()]);

      const files = await documents(second.target, true);

      expect(await files.send(second.from, 'join')).toBe('settled');
      expect(await flush()).toEqual(['the answer']);
      expect(await grantsOf(second.target)).toEqual([own]);
      expect(calls('send')).toMatchObject([{ conversation: own.conversation, text: 'join' }]);
    });

    it('joins only on an explicit "join"', async () => {
      const first = await start('join-from');
      const second = await start('join-to');
      const source = await grantOf(first.target);
      const own = await grantOf(second.target);
      // The member Core knows is the other thread; the link itself names the thread it was sent to.
      await say(second.target, second.from, await joinMessage(second, source, null));

      expect(await flush()).toEqual([await joinOffer()]);
      expect(await grantsOf(second.target)).toEqual([own]);
      expect(calls('authorize')).toEqual([]);

      await say(second.target, second.from, 'join');

      expect(await flush()).toEqual([JOINED_REPLY]);
      expect(await grantOf(second.target)).toMatchObject({ conversation: source.conversation, binding: null, revoked: false });
    });

    it('says who the web chat is with and what joining shows, with or without the button', async () => {
      const before = (await db.rows('SELECT business_name AS name FROM organizations WHERE id=1'))[0]!.name;
      const name = (business: string) => db.rows('UPDATE organizations SET business_name=$1 WHERE id=1', [business]);
      try {
        await name('Kemi Hair Studio');
        const expected = 'This links to an existing web chat with Kemi Hair Studio. If you join, messages and files you send here will be visible in that web chat. Join only if you started this yourself: tap Join, or reply "join". Any other message keeps your current chat.';
        const first = await start('warn-from');
        const source = await grantOf(first.target);
        const offerTo = async (from: string) => {
          const second = await start(from);
          await say(second.target, second.from, await joinMessage(second, source, null));
          return outbox();
        };

        vi.stubEnv('WHATSAPP_NATIVE_INTERACTIONS', '1');
        const tapped = await offerTo('warn-button');

        expect(tapped).toMatchObject([{ type: 'interactive', interactive: { body: { text: expected }, action: { buttons: [{ reply: { title: 'Join' } }] } } }]);
        expect(tapped).toHaveLength(1);

        vi.stubEnv('WHATSAPP_NATIVE_INTERACTIONS', '');
        const typed = await offerTo('warn-text');

        expect(typed).toMatchObject([{ type: 'text', text: { body: expected } }]);
        expect(typed).toHaveLength(1);

        // The longest name the column holds still leaves room for the button.
        vi.stubEnv('WHATSAPP_NATIVE_INTERACTIONS', '1');
        await name('n'.repeat(255));
        const [long] = await offerTo('warn-long');

        expect(long!.interactive.body.text.length).toBeLessThanOrEqual(1024);
        expect(long!.interactive.action.buttons[0].reply.title).toBe('Join');
      } finally {
        await name(before as string);
      }
    });

    it('joins on a tap of the Join button', async () => {
      vi.stubEnv('WHATSAPP_NATIVE_INTERACTIONS', '1');
      const first = await start('join-tap-from');
      const second = await start('join-tap-to');
      const source = await grantOf(first.target);
      await say(second.target, second.from, await joinMessage(second, source, null));
      const button = (await outbox()).at(-1)!.interactive.action.buttons[0].reply;

      expect(button).toMatchObject({ title: 'Join', id: expect.stringMatching(/^c1\..+\.0$/u) });

      await deliver(second.target, { ...text(second.from, ''), type: 'interactive', text: undefined, interactive: { type: 'button_reply', button_reply: button } });

      expect(await turn()).toBe('settled');
      expect(await flush()).toEqual([JOINED_REPLY]);
      expect(await grantOf(second.target)).toMatchObject({ conversation: source.conversation, revoked: false });
      expect(calls('send')).toEqual([]);
    });

    it('joins a conversation with a customer only once that customer verifies from the thread', async () => {
      const first = await bound('join-bound-from');
      const second = await start('join-bound-to');
      // The fixture endpoint has no number; the web side builds the return URL from it.
      await db.rows('UPDATE whatsapp_endpoints SET display_phone_number=$2 WHERE installation_id=$1', [second.target.installationId, '+15550100']);
      const source = await grantOf(first.target);
      const own = await grantOf(second.target);
      await say(second.target, second.from, await joinMessage(second, source, first.proof.bindingId));
      await flush();
      await say(second.target, second.from, 'join');
      const [reply] = await flush();
      const secret = /\/chat\/link#([\w-]+)/u.exec(reply!)![1]!;

      expect(reply).toContain('verify it\'s you');
      expect(await grantsOf(second.target)).toEqual([own]);
      expect(calls('authorize')).toEqual([]);

      const identity = (subject: string) => {
        const session = `sess_${randomUUID().replaceAll('-', '')}`;
        sessions.set(session, subject);
        return { issuer: 'clerk' as const, subject, session, factorAge: 0, expiresAt: Date.now() + 60_000, until: performance.now() + 60_000 };
      };
      const stranger = `user_${randomUUID().replaceAll('-', '')}`;
      await transaction(client => establishBinding(client, second.target.organizationId, 'clerk', stranger));

      await expect(verifyWhatsapp(secret, identity(stranger))).resolves.toEqual({ status: 'failed' });
      expect(await grantsOf(second.target)).toEqual([own]);

      const returned = await verifyWhatsapp(secret, identity(first.proof.subject));

      expect(returned).toMatchObject({ status: 'return' });

      await say(second.target, second.from, new URL((returned as { url: string }).url).searchParams.get('text')!);

      expect(await flush()).toEqual([JOINED_REPLY]);
      expect(await grantOf(second.target)).toMatchObject({ conversation: source.conversation, binding: first.proof.bindingId, revoked: false });
    });
  });

  describe('a thread that joined before its conversation had a customer', () => {
    const own = 'https://chat.example.org';
    const identity = (subject: string) => {
      const session = `sess_${randomUUID().replaceAll('-', '')}`;
      sessions.set(session, subject);
      return { issuer: 'clerk' as const, subject, session, factorAge: 0, expiresAt: Date.now() + 60_000, until: performance.now() + 60_000 };
    };

    // An anonymous web chat, joined from WhatsApp, then signed in to on the web.
    async function signedInAfterJoin(name: string) {
      const made = await start(name);
      await webInstallation(made.target);
      const [site] = await db.rows('SELECT i.id, i.origin FROM chat_installations i JOIN whatsapp_endpoints e ON e.web_installation_id=i.id WHERE e.installation_id=$1', [made.target.installationId]);
      await db.rows('UPDATE whatsapp_endpoints SET display_phone_number=$2 WHERE installation_id=$1', [made.target.installationId, '+447700900123']);
      vi.stubEnv('CHAT_COMMERCE_ORIGIN', own);
      vi.stubEnv('CHAT_INSTALL_ORIGINS', site!.origin as string);
      // Only its presence matters: the identity is given as already verified.
      vi.stubEnv('CLERK_JWT_KEY', 'configured');
      const slot = randomUUID();
      const web = (body: object, cookie = '') => POST(new NextRequest(`${own}/api/chat`, {
        method: 'POST',
        body: JSON.stringify({ installation: site!.id, origin: site!.origin, slot, ...body }),
        headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'origin': own, cookie },
      }));
      const chat = (await web({ action: 'issue', consent: true })).headers.get('set-cookie')!.split(';')[0]!;
      const offer = await (await web({ action: 'link-whatsapp' }, chat)).json();
      await say(made.target, made.from, decodeURIComponent((offer.url as string).split('text=')[1]!));
      await say(made.target, made.from, 'join');
      await flush();
      const conversation = (await grantOf(made.target)).conversation as string;
      const subject = `user_${randomUUID().replaceAll('-', '')}`;

      const signIn = async () => {
        // The account is already a customer of this business; this is its first chat with one.
        await transaction(client => establishBinding(client, made.target.organizationId, 'clerk', subject));

        expect(await startCustomer(identity(subject), { installation: site!.id as string, origin: site!.origin as string, token: chat.slice(chat.indexOf('=') + 1) })).toMatchObject({ customer: true });

        const [record] = await db.rows('SELECT binding_id AS binding FROM chat_conversation_bindings WHERE conversation_id=$1', [conversation]);

        expect(record?.binding).toBeTruthy();

        // As Core does: a conversation with a customer is not read without one.
        core.state.reply = async request => request.url.endsWith('/history') && request.body.conversation === conversation && !request.body.binding
          ? answered('whatsapp_boundary_history')
          : fakeCore(request);
        core.requests.splice(0);
        return record!.binding as string;
      };
      return { ...made, conversation, subject, signIn };
    }

    const verifyFrom = async (reply: string, subject: string) => {
      const returned = await verifyWhatsapp(/\/chat\/link#([\w-]+)/u.exec(reply)![1]!, identity(subject));

      expect(returned).toMatchObject({ status: 'return' });

      return new URL((returned as { url: string }).url).searchParams.get('text')!;
    };

    afterEach(() => {
      core.state.reply = fakeCore;
    });

    it('is offered verification, and is back in the conversation once verified', async () => {
      const { target, from, conversation, subject, signIn } = await signedInAfterJoin('join-then-sign-in');
      const bindingId = await signIn();

      expect(await say(target, from, 'hi')).toBe('settled');

      const [reply] = await flush();

      expect(reply).toContain('verify it\'s you');
      expect(calls('send')).toEqual([]);

      await say(target, from, await verifyFrom(reply!, subject));

      expect(await flush()).toEqual([LINKED_REPLY]);
      expect(await grantOf(target)).toMatchObject({ conversation, binding: bindingId, revoked: false });

      await say(target, from, 'hi again');

      expect(await flush()).toEqual(['the answer']);
      expect(calls('send').at(-1)).toMatchObject({ conversation, binding: bindingId, channel: 'whatsapp' });
    });

    it('first says that an uncleared message may have gone through', async () => {
      const { target, from, signIn } = await signedInAfterJoin('join-unsettled');
      sent = [{ status: 500 }];

      expect(await say(target, from, 'book it')).toBe('released');

      await signIn();

      expect(await turn()).toBe('settled');
      expect(await flush()).toEqual([BOUND_DISPATCHED_REPLY]);
      expect(await lastEvent()).toMatchObject({ dispatched: 1, outcome: 'abandoned' });

      await say(target, from, 'hi');

      expect((await flush())[0]).toContain('/chat/link#');
    });

    it('still sends a tap to Core for a joined conversation after linking is switched off', async () => {
      vi.stubEnv('WHATSAPP_NATIVE_INTERACTIONS', '1');
      const { target, from } = await signedInAfterJoin('join-tap');
      vi.stubEnv('CHAT_CHANNEL_LINKING', '');
      presentation = { kind: 'confirm_create', labels: ['Confirm'] };
      await say(target, from, 'book it');
      const recap = ordinal;
      const button = (await outbox()).at(-1)!.interactive.action.buttons[0].reply;
      presentation = undefined;
      // A later reply on the web leaves no delivery here: only Core can tell that the recap is old.
      ordinal += 2;
      core.requests.splice(0);
      await deliver(target, { ...text(from, ''), type: 'interactive', text: undefined, interactive: { type: 'button_reply', button_reply: button } });
      await turn();

      expect(calls('send')[0]).toMatchObject({ text: 'Confirm', tapped: recap });
    });

    it('is only refused while linking is off', async () => {
      const { target, from, signIn } = await signedInAfterJoin('join-off');
      await signIn();
      vi.stubEnv('CHAT_CHANNEL_LINKING', '');
      await say(target, from, 'hi');

      expect(await flush()).toEqual([BOUND_REPLY]);
    });
  });

  it('does not write the grant on a sign-in check older than the liveness bound', async () => {
    const { target, from } = await start('slow-core');
    const before = await grantOf(target);
    const proof = await verified(target);
    const real = performance.now.bind(performance);
    let skew = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => real() + skew);
    // Core takes longer to add the actor than a liveness answer may be acted on.
    authorized = [{ body: { revision: 99 } }];
    core.state.reply = async (request) => {
      if (request.url.endsWith('/authorize') && authorized.length) {
        skew += 11_000;
      }
      return fakeCore(request);
    };
    try {
      expect(await say(target, from, proof.message)).toBe('released');
      expect(await grantsOf(target)).toEqual([before]);
      expect(await turn()).toBe('settled');
      expect(await flush()).toEqual([LINKED_REPLY]);
    } finally {
      clock.mockRestore();
      core.state.reply = fakeCore;
    }
  });

  describe('a bound chat', () => {
    const untouched = async (target: Target) => expect(await grantOf(target)).toMatchObject({ revoked: false });

    it('does not count a previous message as answered when a signed-in thread gave up on it', async () => {
      const { target, from } = await bound('given-up');
      const flags = () => calls('send').map(send => send.continuous);
      await say(target, from, 'book');
      await say(target, from, 'yes');

      expect(flags().at(-1)).toBe(true);

      sent = Array.from({ length: 5 }, () => ({ status: 500 }));
      await say(target, from, 'change it');
      for (let attempt = 1; attempt < 5; attempt++) {
        await turn();
      }

      expect(await lastEvent()).toMatchObject({ outcome: 'abandoned', dispatched: 5 });

      await untouched(target);

      // Same conversation and nobody else wrote: only the missing answer makes it false.
      await say(target, from, 'yes');

      expect(flags().at(-1)).toBe(false);

      await say(target, from, 'yes');

      expect(flags().at(-1)).toBe(true);
    });

    it('replays whatsapp_boundary_send: the dispatch is undone and the thread stays', async () => {
      const { target, from } = await bound('boundary-send');
      sent = [answered('whatsapp_boundary_send')];

      expect(await say(target, from, 'hi')).toBe('settled');
      expect(await flush()).toEqual([BOUND_REPLY]);
      expect(await lastEvent()).toMatchObject({ dispatched: 0, outcome: 'fixed' });

      await untouched(target);
    });

    it('replays whatsapp_boundary_send_earlier_dispatch: the earlier call is reported', async () => {
      const { target, from } = await bound('boundary-earlier');
      sent = [{ status: 500 }, answered('whatsapp_boundary_send_earlier_dispatch')];

      expect(await say(target, from, 'hi')).toBe('released');
      expect(await turn()).toBe('settled');
      expect(await flush()).toEqual([BOUND_DISPATCHED_REPLY]);
      expect(await lastEvent()).toMatchObject({ dispatched: 1, outcome: 'abandoned' });

      await untouched(target);
    });

    it('replays whatsapp_boundary_history after an accepted send', async () => {
      const { target, from } = await bound('boundary-history');
      read = [answered('whatsapp_boundary_history')];

      expect(await say(target, from, 'hi')).toBe('settled');
      expect(await flush()).toEqual([BOUND_DISPATCHED_REPLY]);
      expect(Object.keys(calls('history')[0]!).toSorted()).toEqual(['actor', 'after', 'binding', 'channel', 'conversation', 'deadline', 'issued', 'organization', 'read', 'revision']);

      await untouched(target);
    });

    it('offers verification once the sign-in has lapsed, and charges nothing while it cannot be asked', async () => {
      const { target, from, proof } = await bound('boundary-lapsed');
      outage = true;

      expect(await say(target, from, 'hi')).toBe('released');
      expect(await lastEvent()).toMatchObject({ state: 'pending', attempts: 0, dispatched: 0 });

      outage = false;
      sessions.delete(proof.session);

      expect(await turn()).toBe('settled');

      const [reply] = await flush();

      expect(reply).toMatch(/verify it's you[\s\S]*https:\/\/shop\.example\.test\/chat\/link#/u);
      expect(calls('send')).toEqual([]);

      await untouched(target);

      // Signed in again: the message the lapsed sign-in stopped was never answered.
      sessions.set(proof.session, proof.subject);

      expect(await lastEvent()).not.toMatchObject({ outcome: 'replied' });

      await say(target, from, 'yes');

      expect(calls('send').at(-1)!.continuous).toBe(false);

      await say(target, from, 'yes');

      expect(calls('send').at(-1)!.continuous).toBe(true);
    });

    it('says a turn is authenticated only while the sign-in it asked about stands', async () => {
      const { target, from, proof } = await bound('authenticated');
      await say(target, from, 'book it');

      expect(calls('send')[0]).toMatchObject({ binding: proof.bindingId, authenticated: true });
      expect(calls('send')[0]).not.toHaveProperty('contact_phone');

      core.requests.splice(0);
      outage = true;
      await say(target, from, 'pay');

      expect(calls('send')).toEqual([]);

      outage = false;
      sessions.delete(proof.session);

      expect(await turn()).toBe('settled');
      expect(calls('send')).toEqual([]);
    });

    // Each sign-in answer arrives, then `slow` of them are already older than it may be acted on.
    async function aged(slow: number, run: () => Promise<void>, then?: () => void) {
      const real = performance.now.bind(performance);
      let skew = 0;
      let left = slow;
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => real() + skew);
      const answer = clerk.getSession.getMockImplementation()!;
      clerk.getSession.mockImplementation(async (id: string) => {
        const session = await answer(id);
        if (left > 0) {
          left -= 1;
          skew += 11_000;
          then?.();
        }
        return session;
      });
      try {
        await run();
      } finally {
        clock.mockRestore();
      }
    }

    it('defers a file when an aged sign-in cannot be checked again, rather than refusing it', async () => {
      const { target, from } = await bound('file-aged');
      const files = await documents(target);

      await aged(1, async () => {
        expect(await files.send(from)).toBe('released');
      }, () => {
        outage = true;
      });

      expect(await flush()).toEqual([]);
      expect(files.media).toEqual([]);
      expect(await files.stored()).toEqual([]);
      expect(await files.charges()).toBe(0);
      expect(calls('send')).toEqual([]);

      outage = false;

      expect(await turn()).toBe('settled');
      expect(await flush()).toEqual(['the answer']);
      expect(await files.stored()).toHaveLength(1);
      expect(await files.charges()).toBe(1);
    });

    it('asks again about a sign-in answered too long ago, and sends nothing if it has since ended', async () => {
      const { target, from, proof } = await bound('authenticated-aged');

      await aged(1, async () => {
        await say(target, from, 'pay');
      }, () => sessions.delete(proof.session));

      expect(calls('send')).toEqual([]);
      expect((await flush())[0]).toMatch(/verify it's you/u);
    });

    it('never says authenticated on an answer older than the liveness bound', async () => {
      const { target, from, proof } = await bound('authenticated-stale');

      await aged(2, async () => {
        await say(target, from, 'pay');
      });

      expect(calls('send')[0]).toMatchObject({ binding: proof.bindingId });
      expect(calls('send')[0]).not.toHaveProperty('authenticated');
    });

    // Voice goes to Core framed, which the fake Core cannot read, so these three requests are answered here.
    async function voice(run: (chat: { speak: (target: Target, from: User) => Promise<unknown>; heard: { path: string; header: Record<string, unknown> }[] }) => Promise<void>) {
      const recording = Buffer.from('synthetic recording');
      const heard: { path: string; header: Record<string, unknown> }[] = [];
      const network = globalThis.fetch;
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
      vi.stubGlobal('fetch', async (input: any, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith('https://graph.facebook.com/')) {
          return json({ url: 'https://media.example.test/recording', mime_type: 'audio/ogg', file_size: recording.length });
        }
        if (url.startsWith('https://media.example.test/')) {
          return new Response(recording);
        }
        // A resolve is the same framed request with no audio.
        if (url.startsWith(core.url) && url.endsWith('/send-audio')) {
          const framed = Buffer.from(init!.body as Uint8Array);
          const header = JSON.parse(framed.subarray(4, 4 + framed.readUInt32BE(0)).toString());
          heard.push({ path: header.resolve ? 'resolve' : 'send-audio', header });
          // No usable answer to a recording: it stays on record and the next turn resolves it.
          return header.resolve ? json({ resolved: 'none' }) : json({}, 500);
        }
        return network(input, init);
      });
      vi.mocked(decodeVoice).mockReset().mockResolvedValue({ ok: true, wav: Buffer.from('synthetic wav') });
      vi.stubEnv('WHATSAPP_VOICE', '1');
      vi.stubEnv('WHATSAPP_MEDIA_HOSTS', 'media.example.test');
      await db.rows(`INSERT INTO organization_speech_settings(organization_id,incoming) VALUES (1,true),(2,true)
        ON CONFLICT (organization_id) DO UPDATE SET incoming=true`);
      const speak = async (target: Target, from: User) => {
        await deliver(target, {
          ...text(from, ''),
          type: 'audio',
          text: undefined,
          audio: { id: '900100200300', mime_type: 'audio/ogg; codecs=opus', sha256: createHash('sha256').update(recording).digest('base64'), voice: true },
        });
        return turn();
      };
      try {
        await run({ speak, heard });
      } finally {
        vi.unstubAllGlobals();
        vi.stubEnv('WHATSAPP_VOICE', '');
      }
    }

    it('a lost WhatsApp voice message makes the next web "yes" not continuous', async () => {
      const chat = await joined('seq-voice');
      await chat.wa('book it');
      let held = (await chat.history()).others;

      expect(await chat.answer({ text: 'yes', continuous: true, others: held })).toBe(true);

      await voice(async ({ speak }) => {
        expect(await speak(chat.target, chat.from)).toBe('released');
      });

      expect(await lastEvent()).toMatchObject({ state: 'pending' });
      expect(await chat.answer({ text: 'yes', continuous: true, others: held })).toBe(false);

      held = (await chat.history()).others;

      expect(await chat.answer({ text: 'yes', continuous: true, others: held })).toBe(true);
    });

    it('says so on the audio and resolve requests of a live bound chat', async () => {
      const { target, from, proof } = await bound('voice-authenticated');
      await voice(async ({ speak, heard }) => {
        expect(await speak(target, from)).toBe('released');

        await turn();

        expect(heard.map(item => item.path).slice(0, 2)).toEqual(['send-audio', 'resolve']);

        for (const { header } of heard) {
          expect(header).toMatchObject({ channel: 'whatsapp', binding: proof.bindingId, authenticated: true });
        }
      });
    });

    it('never says so on those requests for an unbound chat', async () => {
      const { target, from } = await start('voice-unbound');
      await voice(async ({ speak, heard }) => {
        expect(await speak(target, from)).toBe('released');

        await turn();

        expect(heard.map(item => item.path).slice(0, 2)).toEqual(['send-audio', 'resolve']);

        for (const { header } of heard) {
          expect(header).not.toHaveProperty('authenticated');
          expect(header).not.toHaveProperty('binding');
        }
      });
    });

    it('never says so on those requests once the sign-in has lapsed', async () => {
      const { target, from, proof } = await bound('voice-lapsed');
      await voice(async ({ speak, heard }) => {
        expect(await speak(target, from)).toBe('released');

        sessions.delete(proof.session);
        heard.splice(0);
        await turn();

        expect(heard.filter(item => 'authenticated' in item.header)).toEqual([]);

        heard.splice(0);
        await speak(target, from);

        expect(heard.filter(item => 'authenticated' in item.header)).toEqual([]);
      });
    });

    it('never says so for a chat with no customer, or once the grant is revoked', async () => {
      const anonymous = await start('authenticated-none');
      await say(anonymous.target, anonymous.from, 'book it');

      expect(calls('send')[0]).not.toHaveProperty('authenticated');

      const { target, from } = await bound('authenticated-revoked');
      await db.rows('UPDATE chat_visitor_grants SET revoked_at=clock_timestamp() WHERE installation_id=$1', [target.installationId]);
      await say(target, from, 'book it');

      expect(calls('send')[0]).not.toHaveProperty('authenticated');
      expect(calls('send')[0]).not.toHaveProperty('binding');
    });

    it('sends nothing for an expired grant that may not be renewed', async () => {
      const { target, from } = await bound('authenticated-expired');
      sent = [{ status: 500 }];
      await say(target, from, 'book it');
      core.requests.splice(0);
      await db.rows('UPDATE chat_visitor_grants SET expires_at=issued_at + interval \'1 microsecond\' WHERE installation_id=$1', [target.installationId]);
      await turn();

      expect(calls('send')).toEqual([]);
    });

    it('judges a tap itself, and tells Core nothing of it, where only WhatsApp has written and linking is off', async () => {
      vi.stubEnv('WHATSAPP_NATIVE_INTERACTIONS', '1');
      vi.stubEnv('CHAT_CHANNEL_LINKING', '');
      const { target, from } = await start('tap-local');
      presentation = { kind: 'confirm_create', labels: ['Confirm'] };
      await say(target, from, 'book it');
      const button = (await outbox()).at(-1)!.interactive.action.buttons[0].reply;
      presentation = undefined;
      const tap = { ...text(from, ''), type: 'interactive', text: undefined, interactive: { type: 'button_reply', button_reply: button } };
      core.requests.splice(0);
      await deliver(target, tap);
      await turn();

      expect(calls('send')[0]).toMatchObject({ text: 'Confirm' });
      expect(calls('send')[0]).not.toHaveProperty('tapped');

      await flush();
      core.requests.splice(0);
      await say(target, from, 'something else');
      await flush();
      core.requests.splice(0);
      await deliver(target, { ...tap, id: `wamid.${randomUUID()}` });
      await turn();

      expect(await flush()).toEqual([STALE_TAP_REPLY]);
      expect(calls('send')).toEqual([]);
    });

    it('neither renews nor replaces a grant of an older installation revision', async () => {
      const { target, from } = await bound('boundary-revision');
      const before = await grantOf(target);
      await db.rows('UPDATE chat_installations SET revision=gen_random_uuid() WHERE id=$1', [target.installationId]);

      expect(await say(target, from, 'hi')).toBe('settled');
      expect((await flush())[0]).toContain('/chat/link#');
      expect(await grantsOf(target)).toContainEqual(before);
      expect(await grantOf(target)).toEqual(before);
      expect(calls('send')).toEqual([]);
    });

    it('withholds a waiting reply from a lapsed sign-in and says so once', async () => {
      const { target, from, proof } = await bound('boundary-recheck');
      await say(target, from, 'hi');
      sessions.delete(proof.session);
      // One pass drops the reply and queues the notice; the next sends it.
      const replies = [...await flush(), ...await flush()];

      expect(replies).toHaveLength(1);
      expect(replies[0]).toContain(PART_NOT_SENT_REPLY);

      sessions.set(proof.session, proof.subject);
      await say(target, from, 'again');
      sessions.delete(proof.session);
      const links = () => db.rows('SELECT id, superseded_at FROM chat_channel_links ORDER BY issued_at');
      const issued = await links();

      expect([...await flush(), ...await flush()]).toEqual([]);
      // Nothing new was said, so the link already sent stays usable.
      expect(await links()).toEqual(issued);
    });
  });

  describe('what a receipt asks for', () => {
    const guidance = (name: string) => {
      const { withhold, continue_on_web: more } = answered(name).body as { withhold: boolean; continue_on_web: boolean };
      return { withhold, continue_on_web: more };
    };
    const webUrl = /^https:\/\/shop\.example\.test\/chat\/link#/u;

    it('sends a chat with no customer to verification first', async () => {
      const { target, from } = await start('web-unbound');
      receipt = guidance('guidance_continue_on_web');
      await say(target, from, 'allergies');
      const [answer, more] = await flush();

      expect(answer).toBe('the answer');
      expect(more!.startsWith(CONTINUE_WEB_REPLY(''))).toBe(true);
      expect((await db.rows('SELECT purpose FROM chat_channel_links WHERE actor_id=$1', [(await grantOf(target)).actor]))).toEqual([{ purpose: 'whatsapp_verify' }]);
    });

    // What Core needs to answer a booking with a sign-in it can hand off to the web.
    const signInConfigured = async (target: Target) => {
      vi.stubEnv('CLERK_JWT_KEY', 'configured');
      await webInstallation(target);
    };

    it('offers Core the sign-in on an unverified chat and sends the verification link with its reply', async () => {
      const { target, from } = await start('web-sign-in');
      await signInConfigured(target);
      receipt = { continue_on_web: true };
      await say(target, from, 'book');
      const [answer, more] = await flush();

      expect(calls('send')[0]).toMatchObject({ sign_in_available: true });
      expect(calls('send')[0]).not.toHaveProperty('authenticated');
      expect(answer).toBe('the answer');
      expect(more!.slice(CONTINUE_WEB_REPLY('').length)).toMatch(webUrl);
      expect(await db.rows('SELECT purpose FROM chat_channel_links WHERE actor_id=$1', [(await grantOf(target)).actor])).toEqual([{ purpose: 'whatsapp_verify' }]);
    });

    it('offers the sign-in beside a verified chat\'s own authentication, with a flow 3 link', async () => {
      const { target, from } = await bound('web-sign-in-bound');
      await signInConfigured(target);
      receipt = { continue_on_web: true };
      await say(target, from, 'book');
      const [, more] = await flush();

      expect(calls('send')[0]).toMatchObject({ sign_in_available: true, authenticated: true });
      expect(more!.slice(CONTINUE_WEB_REPLY('').length)).toMatch(webUrl);
      expect(await db.rows('SELECT 1 FROM chat_channel_links WHERE actor_id=$1 AND purpose=\'join_web\'', [(await grantOf(target)).actor])).toHaveLength(1);
    });

    it.each([
      ['linking is off', 'CHAT_CHANNEL_LINKING'],
      ['customer sign-in is not configured', 'CLERK_JWT_KEY'],
      ['the endpoint names no web installation', null],
    ])('offers no sign-in while %s', async (_case, unset) => {
      const { target, from } = await start(`web-no-sign-in-${unset}`);
      await signInConfigured(target);
      if (unset) {
        vi.stubEnv(unset, '');
      } else {
        await db.rows('UPDATE whatsapp_endpoints SET web_installation_id=NULL WHERE installation_id=$1', [target.installationId]);
      }
      await say(target, from, 'book');

      expect(calls('send')[0]).not.toHaveProperty('sign_in_available');
      expect(await flush()).toEqual(['the answer']);
      expect(await db.rows('SELECT 1 FROM chat_channel_links WHERE actor_id=$1', [(await grantOf(target)).actor])).toEqual([]);
    });

    it.each([
      ['guidance_continue_on_web', 'the answer'],
      ['guidance_withheld', WITHHELD_REPLY],
    ])('replays %s on a bound chat', async (name, first) => {
      const { target, from } = await bound(`web-${name}`);
      await webInstallation(target);
      receipt = guidance(name);
      await say(target, from, 'allergies');
      const [answer, more] = await flush();

      expect(answer).toBe(first);
      expect(more!.slice(CONTINUE_WEB_REPLY('').length)).toMatch(webUrl);
      expect((await db.rows('SELECT purpose FROM chat_channel_links WHERE actor_id=$1 AND purpose=\'join_web\'', [(await grantOf(target)).actor]))).toHaveLength(1);
    });

    it('sends no web link where the endpoint names no web installation', async () => {
      const { target, from } = await bound('web-none');
      receipt = guidance('guidance_continue_on_web');
      await say(target, from, 'allergies');

      expect(await flush()).toEqual(['the answer']);
    });

    it.each(['stale_tap', 'reshow_verified'] as const)('replays %s on a bound chat', async (name) => {
      vi.stubEnv('WHATSAPP_NATIVE_INTERACTIONS', '1');
      const { target, from } = await bound(`web-${name}`);
      const fixture = cases.get(name)!;
      presentation = { kind: 'confirm_create', labels: ['Confirm'] };
      await say(target, from, 'book it');
      const button = (await outbox()).at(-1)!.interactive.action.buttons[0].reply;
      presentation = undefined;
      await say(target, from, 'something else');
      await flush();
      core.requests.splice(0);
      sent = [fixture.response];
      read = [fixture.followup!.response];
      await deliver(target, name === 'stale_tap'
        ? { ...text(from, ''), type: 'interactive', text: undefined, interactive: { type: 'button_reply', button_reply: button } }
        : text(from, 'Can you move it to Friday?'));

      expect(await turn()).toBe('settled');
      expect(await flush()).toEqual([fixture.followup!.response.body.messages[0]!.body]);
      // The shared fixtures were written before a verified WhatsApp turn said it is authenticated, and before every
      // send said whether the conversation is continuous.
      expect(Object.keys(calls('send')[0]!).toSorted()).toEqual([...Object.keys(fixture.request), 'authenticated', 'continuous'].toSorted());
      expect(Object.keys(calls('history')[0]!).toSorted()).toEqual(Object.keys(fixture.followup!.request).toSorted());
      expect(calls('history')[0]).toMatchObject({ after: fixture.followup!.request.after });
      expect(await grantOf(target)).toMatchObject({ revoked: false });
    });

    it('puts a confirm button on a complete recap and sends its tap with that reply\'s ordinal', async () => {
      vi.stubEnv('WHATSAPP_NATIVE_INTERACTIONS', '1');
      const { target, from } = await start('tap-confirm');
      presentation = { kind: 'confirm_create', labels: ['Confirm'] };
      await say(target, from, 'book it');
      const recap = ordinal;
      const button = (await outbox()).at(-1)!.interactive.action.buttons[0].reply;

      expect(button).toMatchObject({ title: 'Confirm', id: expect.stringMatching(/^c1\..+\.0$/u) });

      presentation = undefined;
      core.requests.splice(0);
      await deliver(target, { ...text(from, ''), type: 'interactive', text: undefined, interactive: { type: 'button_reply', button_reply: button } });
      await turn();

      expect(calls('send')[0]).toMatchObject({ text: 'Confirm', tapped: recap, continuous: true });
    });

    it('sends a tap after a message Core never answered as not continuous', async () => {
      vi.stubEnv('WHATSAPP_NATIVE_INTERACTIONS', '1');
      const { target, from } = await start('tap-after-sticker');
      presentation = { kind: 'confirm_create', labels: ['Confirm'] };
      await say(target, from, 'book it');
      const button = (await outbox()).at(-1)!.interactive.action.buttons[0].reply;
      presentation = undefined;
      await deliver(target, { ...text(from, 'x'), type: 'image', text: undefined, image: { id: '1' } });
      await turn();
      core.requests.splice(0);
      await deliver(target, { ...text(from, ''), type: 'interactive', text: undefined, interactive: { type: 'button_reply', button_reply: button } });
      await turn();

      expect(calls('send')[0]).toMatchObject({ text: 'Confirm', continuous: false });
    });
  });

  describe('against a concurrent record of the conversation', () => {
    // Each path detaches the thread from its conversation when nothing protects it.
    const paths = {
      'abandon': {
        arrange: async (_target: Target) => {
          sent = [{ status: 401 }];
        },
        // Where the turn can be stopped once it has revoked, before it commits.
        stop: 'SELECT 1 FROM whatsapp_events WHERE installation_id=$1 FOR UPDATE',
        duringSend: true,
      },
      '410 restart': {
        arrange: async (_target: Target) => {
          sent = [{ status: 410 }];
        },
        stop: 'SELECT 1 FROM whatsapp_events WHERE installation_id=$1 FOR UPDATE',
        duringSend: true,
      },
      'revision replacement': {
        arrange: async (target: Target) => {
          await db.rows('UPDATE chat_installations SET revision=gen_random_uuid() WHERE id=$1', [target.installationId]);
        },
        stop: 'LOCK TABLE audit_logs IN EXCLUSIVE MODE',
        duringSend: false,
      },
    };

    // Another grant of the same conversation signs in: its own connection, grant and binding.
    async function signIn(name: string) {
      const other = await start(name);
      const bindingId = await transaction(client => establishBinding(client, other.target.organizationId, 'clerk', `user_${name.replaceAll(/\W/gu, '')}`));
      const client = await holder();
      return {
        client,
        record: async (conversation: string) => {
          await client.query('SELECT 1 FROM chat_visitor_grants WHERE installation_id=$1 FOR SHARE', [other.target.installationId]);
          await recordConversationBinding(client, other.target.organizationId, conversation, bindingId!);
        },
      };
    }

    it.each(Object.keys(paths) as (keyof typeof paths)[])('%s: a record committed first keeps the grant', async (name) => {
      const path = paths[name];
      const { target, from } = await start(`race-first-${name}`);
      const before = await grantOf(target);
      const recorder = await signIn(`race-first-other-${name}`);
      await path.arrange(target);
      if (path.duringSend) {
        onSend = async () => {
          onSend = null;
          await recorder.record(before.conversation);
        };
      } else {
        await recorder.record(before.conversation);
      }
      await deliver(target, text(from, 'hi'));
      const running = turn();
      await db.waiting();
      await recorder.client.query('COMMIT');
      await running;

      expect(await grantsOf(target)).toEqual([expect.objectContaining({ conversation: before.conversation, actor: before.actor, revoked: false })]);
    });

    it.each(Object.keys(paths) as (keyof typeof paths)[])('%s: a revocation committed first is followed by the record', async (name) => {
      const path = paths[name];
      const { target, from } = await start(`race-second-${name}`);
      const before = await grantOf(target);
      const recorder = await signIn(`race-second-other-${name}`);
      const stopper = await holder();
      await path.arrange(target);
      const stop = () => stopper.query(path.stop, path.stop.includes('$1') ? [target.installationId] : []);
      if (path.duringSend) {
        onSend = async () => {
          onSend = null;
          await stop();
        };
      } else {
        await stop();
      }
      await deliver(target, text(from, 'hi'));
      const running = turn();
      await db.waiting();
      // The turn has revoked and holds the conversation lock, so the record waits for its commit.
      let recorded = false;
      const recording = recorder.record(before.conversation).then(() => {
        recorded = true;
      });
      await vi.waitFor(async () => {
        expect(await db.rows('SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event=\'advisory\'')).toHaveLength(1);
      });

      expect(recorded).toBe(false);

      await stopper.query('ROLLBACK');
      await running;
      await recording;
      await recorder.client.query('COMMIT');

      expect((await grantsOf(target))[0]).toMatchObject({ actor: before.actor, revoked: true });
      expect(await db.rows('SELECT 1 FROM chat_conversation_bindings WHERE conversation_id=$1', [before.conversation])).toHaveLength(1);
    });
  });

  // ADR-012 Phase 6: a supported join keeps the conversation's files usable by the actor it created.
  describe('files after a join', () => {
    const own = 'https://chat.example.org';
    type Who = { conversation: string; actor: string };
    type Files = Awaited<ReturnType<typeof documents>>;

    afterEach(() => {
      vi.stubEnv('WHATSAPP_DOCUMENTS', '');
    });

    const identity = (subject: string) => {
      const session = `sess_${randomUUID().replaceAll('-', '')}`;
      sessions.set(session, subject);
      return { issuer: 'clerk' as const, subject, session, factorAge: 0, expiresAt: Date.now() + 60_000, until: performance.now() + 60_000 };
    };

    async function site(target: Target) {
      await webInstallation(target);
      const [found] = await db.rows('SELECT i.id, i.origin, i.revision FROM chat_installations i JOIN whatsapp_endpoints e ON e.web_installation_id=i.id WHERE e.installation_id=$1', [target.installationId]);
      await db.rows('UPDATE whatsapp_endpoints SET display_phone_number=$2 WHERE installation_id=$1', [target.installationId, '+447700900123']);
      vi.stubEnv('CHAT_COMMERCE_ORIGIN', own);
      vi.stubEnv('CHAT_INSTALL_ORIGINS', found!.origin as string);
      vi.stubEnv('CLERK_JWT_KEY', 'configured');
      return { id: found!.id as string, origin: found!.origin as string, revision: found!.revision as string };
    }

    // A web chat issued through the chat route, as a browser gets one.
    async function webChat(target: Target) {
      const found = await site(target);
      const issued = await POST(new NextRequest(`${own}/api/chat`, {
        method: 'POST',
        body: JSON.stringify({ installation: found.id, origin: found.origin, slot: randomUUID(), action: 'issue', consent: true }),
        headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'origin': own },
      }));
      const chat = issued.headers.get('set-cookie')!.split(';')[0]!;
      const visitor = { installation: found.id, origin: found.origin, token: chat.slice(chat.indexOf('=') + 1) };
      const [grant] = await db.rows('SELECT conversation_id AS conversation, actor_id AS actor FROM chat_visitor_grants WHERE installation_id=$1', [found.id]);
      return { visitor, who: grant as unknown as Who };
    }

    const stored = async (files: Files) => (await files.stored()).map(row => row.id as string);

    async function fromThread(files: Files, from: User) {
      const before = await stored(files);
      await files.send(from);
      await flush();
      const [id] = (await stored(files)).filter(item => !before.includes(item));

      expect(id).toBeTruthy();

      return id!;
    }

    async function fromWeb(files: Files, current: () => ReturnType<typeof visitorGrant>) {
      const outcome = await storeUpload((await current())!, current, randomUUID(), 'image/png', files.image);

      expect(outcome).toMatchObject({ status: 200, body: { id: expect.any(String) } });

      return (outcome as { body: { id: string } }).body.id;
    }

    // What the holder of a file gets by every route Core uses.
    async function uses(organization: number, who: Who, file: string) {
      const scope = { organization, conversation: who.conversation, actor: who.actor };
      const [row] = await db.rows('SELECT content_revision AS revision, sha256 FROM chat_attachments WHERE id=$1', [file]);
      const revision = row!.revision as number;
      const [current] = await db.rows(`UPDATE chat_attachments SET state='stored' WHERE id=$1 RETURNING state_version AS version`, [file]);
      const state = !!await attachmentState({ ...scope, attachment: file, revision, state_version: current!.version as number, retry: randomUUID(), state: 'processing' });
      await db.rows(`UPDATE chat_attachments SET state='ready' WHERE id=$1`, [file]);
      const publication = randomUUID();
      await db.rows(`INSERT INTO organization_entity_publications (organization_id,revision,entity_configuration) VALUES ($1,$2,$3)
        ON CONFLICT DO NOTHING`, [organization, publication, { schema_version: 3, revision: publication, entities: { referral: { type: 'document', formats: ['pdf', 'png'], retention_class: 'short', display_label: 'Referral letter' } }, service_overrides: {} }]);
      const manifest = !!await attachmentManifest({ ...scope, attachments: [file] });
      const content = !!await attachmentContent({ ...scope, attachment: file, revision, representation: 'image', purpose: 'send' });
      const key = `op-${randomUUID()}`;
      const held = 'held_until' in await holdAttachments({ ...scope, operation_key: key, items: [{ attachment: file, revision, sha256: row!.sha256 as string, requirement: 'referral' }] });
      const bound = await bindHold({ ...scope, operation_key: key });
      return { state, manifest, content, held, bound };
    }
    const all = { state: true, manifest: true, content: true, held: true, bound: true };

    const removedAt = async (file: string) => (await db.rows('SELECT delete_requested_at AS at FROM chat_attachments WHERE id=$1', [file]))[0]!.at;

    describe.each(['1', ''])('with WHATSAPP_DOCUMENTS=%j', (flag) => {
      it('a WhatsApp guest who joins a web guest can use its files, both ways, and the issuer can remove them', async () => {
        const { target, from } = await start(`files-guest-${flag}`);
        const files = await documents(target, true);
        const web = await webChat(target);
        const browser = () => visitorGrant(web.visitor);
        const earlier = await fromWeb(files, browser);
        const offer = await joinWhatsapp(web.visitor, null);
        await say(target, from, decodeURIComponent((offer as { url: string }).url.split('text=')[1]!));
        await say(target, from, 'join');

        expect((await flush()).at(-1)).toBe(JOINED_REPLY);

        const joiner = await grantOf(target) as unknown as Who;

        expect(joiner).toMatchObject({ conversation: web.who.conversation });
        expect(joiner.actor).not.toBe(web.who.actor);

        const later = await fromThread(files, from);
        const spare = await fromThread(files, from);
        vi.stubEnv('WHATSAPP_DOCUMENTS', flag);

        expect(!!await attachmentManifest({ organization: target.organizationId, conversation: joiner.conversation, actor: joiner.actor, attachments: [earlier, later] })).toBe(true);
        expect(await uses(target.organizationId, joiner, earlier)).toEqual(all);
        expect(await uses(target.organizationId, web.who, later)).toEqual(all);
        await expect(removeAttachment((await browser())!, spare)).resolves.toBe('removed');
        expect(await removedAt(spare)).not.toBeNull();
      });

      it('a verified WhatsApp customer who joins a verified web chat can use its files, and the issuer can remove them', async () => {
        const { target, from } = await start(`files-verified-${flag}`);
        const files = await documents(target);
        const web = await webChat(target);
        const subject = `user_${randomUUID().replaceAll('-', '')}`;
        const signed = identity(subject);
        await transaction(client => establishBinding(client, target.organizationId, 'clerk', subject));

        const started = await startCustomer(signed, web.visitor);

        expect(started).toMatchObject({ customer: true, token: expect.any(String) });

        // Sign-in replaces the browser's token.
        const visitor = { ...web.visitor, token: (started as { token: string }).token };
        const browser = () => customerGrant(signed, visitor);
        const earlier = await fromWeb(files, browser);
        const offer = await joinWhatsapp(visitor, signed);
        await say(target, from, decodeURIComponent((offer as { url: string }).url.split('text=')[1]!));
        await flush();
        await say(target, from, 'join');
        const [reply] = await flush();
        const returned = await verifyWhatsapp(/\/chat\/link#([\w-]+)/u.exec(reply!)![1]!, identity(subject));
        await say(target, from, new URL((returned as { url: string }).url).searchParams.get('text')!);

        expect((await flush()).at(-1)).toBe(JOINED_REPLY);

        const joiner = await grantOf(target) as unknown as Who;
        const issuer = (await browser())!;

        expect(joiner).toMatchObject({ conversation: issuer.conversationId });
        expect(joiner.actor).not.toBe(issuer.actorId);

        const spare = await fromThread(files, from);
        vi.stubEnv('WHATSAPP_DOCUMENTS', flag);

        expect(await uses(target.organizationId, joiner, earlier)).toEqual(all);
        await expect(removeAttachment((await browser())!, spare)).resolves.toBe('removed');
        expect(await removedAt(spare)).not.toBeNull();
      });

      it('a web browser that joins a verified WhatsApp chat can use and remove its files', async () => {
        const { target, from, proof } = await bound(`files-web-${flag}`);
        const files = await documents(target);
        const earlier = await fromThread(files, from);
        const spare = await fromThread(files, from);
        const found = await site(target);
        const source = await grantOf(target);
        const endpoint = { id: target.installationId, revision: await endpointRevision(target) };
        const issued = await transaction(client => issueLink(client, {
          organizationId: target.organizationId,
          purpose: 'join_web',
          conversationId: source.conversation as string,
          actorId: source.actor as string,
          bindingId: proof.bindingId,
          endpoint,
          web: { installationId: found.id, revision: found.revision },
        }));
        const signed = identity(proof.subject);
        const joinedWeb = await joinWeb(issued!.secret, signed);

        expect(joinedWeb).toMatchObject({ status: 'joined' });

        const visitor = { installation: found.id, origin: found.origin, token: (joinedWeb as { token: string }).token };
        const grant = (await customerGrant(signed, visitor))!;

        expect(grant.conversationId).toBe(source.conversation);
        expect(grant.actorId).not.toBe(source.actor);

        vi.stubEnv('WHATSAPP_DOCUMENTS', flag);

        expect(await uses(target.organizationId, { conversation: grant.conversationId, actor: grant.actorId }, earlier)).toEqual(all);
        await expect(removeAttachment(grant, spare)).resolves.toBe('removed');
        expect(await removedAt(spare)).not.toBeNull();
      });

      it('a WhatsApp guest who uploads and then verifies in the same thread keeps the file', async () => {
        const { target, from } = await start(`files-same-${flag}`);
        const files = await documents(target, true);
        const before = await grantOf(target);
        const earlier = await fromThread(files, from);
        const proof = await verified(target);
        await say(target, from, proof.message);

        expect((await flush()).at(-1)).toBe(LINKED_REPLY);

        const after = await grantOf(target) as unknown as Who;

        expect(after).toMatchObject({ conversation: before.conversation });

        vi.stubEnv('WHATSAPP_DOCUMENTS', flag);

        expect(await uses(target.organizationId, after, earlier)).toEqual(all);
      });
    });
  });
});
