// ADR-012 6F-2: the thread principal (T1), and the one rule for Core's manifest, content and state (T2).
import type { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';

import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { connection } from '@/libs/DB';

import { memory } from '../../tests/support/attachmentStore';
import { issueVisitor } from './chatAdmission';
import { attachmentContent, attachmentManifest, attachmentState, type Grant, removeAttachment, storeUpload, threadUploadGrant, type TokenHolder, visitorGrant } from './chatAttachments';
import type { MetaReply, MetaRequest } from './whatsapp.fixtures';
import { captureConsole, database, entry, fakeMeta, isolated, payload, secretDirectory, text, user } from './whatsapp.fixtures';
import { ingest } from './whatsappIngress';
import { claimEvent } from './whatsappQueue';
import { runTurn } from './whatsappTurn';

vi.mock('@clerk/nextjs/server', () => ({ auth: vi.fn(), clerkClient: vi.fn() }));
vi.mock('@/utils/storage', async importOriginal => ({
  ...await importOriginal<typeof import('@/utils/storage')>(),
  attachmentObject: (await import('../../tests/support/attachmentStore')).memory.object,
}));

describe.skipIf(!isolated)('WhatsApp files and the attachment readers on PostgreSQL', { timeout: 30_000 }, () => {
  let db: ReturnType<typeof database>;
  let secrets: Awaited<ReturnType<typeof secretDirectory>>;
  let core: Awaited<ReturnType<typeof fakeMeta>>;
  let target: Awaited<ReturnType<ReturnType<typeof database>['endpoint']>>;
  let organization: number;
  let image: Buffer;

  const fakeCore = (request: MetaRequest): MetaReply => request.url.endsWith('/history')
    ? { body: { messages: [{ ordinal: request.body.after + 1, kind: 'ai', body: 'the answer' }] } }
    : { body: { revision: 2, input: 1, reply: 2, withhold: false } };

  beforeAll(async () => {
    secrets = await secretDirectory();
    core = await fakeMeta();
    core.state.reply = fakeCore;
    vi.stubEnv('DIALOGCART_WHATSAPP_SECRET_DIR', secrets.dir);
    db = database();
    image = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).png().toBuffer();

    expect((await connection.query('SELECT current_user AS name')).rows[0].name).toBe('dcart_app');
  });

  beforeEach(async () => {
    captureConsole();
    memory.reset();
    await db.clear();
    await db.rows('DELETE FROM chat_attachments');
    target = await db.endpoint();
    organization = target.organizationId;
    vi.stubEnv('WHATSAPP_DOCUMENTS', '1');
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');
    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '');
    vi.stubEnv('DIALOGCART_LOCAL_DEVELOPMENT', '1');
    vi.stubEnv('CORE_BASE_URL', core.url);
    vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'ab'.repeat(32));
    vi.stubEnv('WHATSAPP_RESTRICTED_POLICY', JSON.stringify({ version: 1, fields: ['card_number'] }));
    vi.stubEnv('WHATSAPP_NOTICE', JSON.stringify({ version: 'n1', text: 'the notice' }));
    vi.stubEnv('DIALOGCART_CUSTOMER_ATTACHMENTS', '1');
    vi.stubEnv('DIALOGCART_ATTACHMENT_POLICY', JSON.stringify({ unsent_seconds: 600, retention_seconds: 604800, anonymous: { enabled: true, files: 5, bytes: 15000000 }, classes: { short: { seconds: 2592000, label: '30 days' } } }));
    for (const [name, value] of Object.entries({ ENDPOINT: 'http://127.0.0.1:1', REGION: 'r', BUCKET: 'files', ENVIRONMENT: 'test', ACCESS_KEY_ID: 'ra', SECRET_ACCESS_KEY: 'rb', CLEANUP_ACCESS_KEY_ID: 'ca', CLEANUP_SECRET_ACCESS_KEY: 'cb' })) {
      vi.stubEnv(`ATTACHMENT_S3_${name}`, value);
    }
    await db.rows(`INSERT INTO chat_attachment_storage (bucket, environment) VALUES ('files','test') ON CONFLICT (singleton) DO NOTHING`);
    await db.rows(`INSERT INTO organization_speech_settings (organization_id,attachments,incoming,revision) VALUES ($1,true,true,gen_random_uuid())
      ON CONFLICT (organization_id) DO UPDATE SET attachments=true, incoming=true`, [organization]);
  });

  afterAll(async () => {
    await db?.rows('DELETE FROM chat_attachments');
    vi.unstubAllEnvs();
    await core?.close();
    await db?.operator.end();
  });

  // One answered message gives the sender's thread a grant.
  async function say(name: string, body = 'hello') {
    await ingest(target.appRef, payload(entry(target, { messages: [text(user(name), body)] })));

    expect(await runTurn((await claimEvent())!)).toBe('settled');
  }

  const grants = () => db.rows(`SELECT thread_id AS "threadId", conversation_id AS conversation, actor_id AS actor, revoked_at IS NOT NULL AS revoked
    FROM chat_visitor_grants WHERE thread_id IS NOT NULL AND organization_id=$1 ORDER BY issued_at`, [organization]);
  const principal = (threadId: string, live = false) => threadUploadGrant({ organizationId: organization, installationId: target.installationId, threadId }, live);
  const upload = (grant: Grant, current: () => Promise<Grant | null>, id = randomUUID()) => storeUpload(grant, current, id, 'image/png', image);
  const rowsFor = (conversation: string) => db.rows('SELECT id, channel, state, actor_id AS actor FROM chat_attachments WHERE conversation_id=$1', [conversation]);
  const close = (conversation: string, binding: string | null) => db.rows('INSERT INTO chat_conversation_bindings(organization_id,conversation_id,binding_id) VALUES($1,$2,$3)', [organization, conversation, binding]);

  async function talking(name: string) {
    await say(name);
    const [grant] = await grants();
    const who = (await principal(grant!.threadId))!;
    return { grant: grant!, who };
  }

  async function held(who: Grant) {
    const outcome = await upload(who, () => principal((who.holder as { threadId: string }).threadId));
    return (outcome as { body: { id: string } }).body.id;
  }

  async function webChat() {
    const installation = randomUUID();
    const origin = `https://files-${installation}.invalid`;
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', String(organization));
    vi.stubEnv('DIALOGCART_LOCAL_CHAT_ORG', String(organization));
    await db.rows('UPDATE organizations SET clerk_org_id=$2 WHERE id=$1', [organization, `org_files${organization}`]);
    await db.rows('INSERT INTO chat_installations(organization_id,id,origin,revision,enabled,verified_at) VALUES($1,$2,$3,gen_random_uuid(),true,now())', [organization, installation, origin]);
    const issued = (await issueVisitor({ installation, origin }, true))!;
    // The tenants list only admits a web visitor here; assistance on would switch files off.
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');
    const current = () => visitorGrant({ installation, origin, token: issued.token });
    const who: Grant<TokenHolder> = (await current())!;
    return { installation, origin, who, current };
  }

  // What the three readers answer for one stored file. State goes last: it moves the file to `processing`.
  async function readers(who: Grant, attachment: string) {
    const scope = { organization, conversation: who.conversationId, actor: who.actorId };
    const content = await attachmentContent({ ...scope, attachment, revision: 1, representation: 'image', purpose: 'send' });
    const manifest = await attachmentManifest({ ...scope, attachments: [attachment] });
    const [row] = await db.rows('SELECT state_version AS version FROM chat_attachments WHERE id=$1', [attachment]);
    const state = await attachmentState({ ...scope, attachment, revision: 1, state_version: row!.version, state: 'processing', retry: randomUUID() });
    if (state !== null) {
      await db.rows('UPDATE chat_attachments SET state=\'stored\' WHERE id=$1', [attachment]);
    }
    return { manifest: manifest !== null, content: content !== null, state: state !== null };
  }
  const all = { manifest: true, content: true, state: true };
  const none = { manifest: false, content: false, state: false };

  it('a thread grant stores a file as a WhatsApp one and the readers accept it', async () => {
    const { grant, who } = await talking('owner');

    expect(who).toMatchObject({ conversationId: grant.conversation, actorId: grant.actor, holder: { kind: 'thread', threadId: grant.threadId }, signedIn: false });
    // Liveness alone does not sign in a grant that carries no binding.
    expect(await principal(grant.threadId, true)).toMatchObject({ signedIn: false });

    const id = await held(who);

    expect(await rowsFor(grant.conversation)).toEqual([{ id, channel: 'whatsapp', state: 'stored', actor: grant.actor }]);
    expect(await readers(who, id)).toEqual(all);
  });

  it('a web upload stays a web row', async () => {
    const web = await webChat();

    expect(await upload(web.who, web.current)).toMatchObject({ status: 200 });
    expect(await rowsFor(web.who.conversationId)).toMatchObject([{ channel: 'web', state: 'stored' }]);
  });

  it('a revoked grant and its replacement on one thread cannot upload to each other\'s conversation', async () => {
    const { grant, who: old } = await talking('replaced');
    await db.rows('UPDATE chat_visitor_grants SET revoked_at=clock_timestamp() WHERE thread_id=$1', [grant.threadId]);

    expect(await principal(grant.threadId)).toBeNull();

    await say('replaced', 'again');
    const next = (await principal(grant.threadId))!;

    expect(next.conversationId).not.toBe(old.conversationId);

    const current = () => principal(grant.threadId);
    const crossed: Grant[] = [
      old,
      { ...old, conversationId: next.conversationId },
      { ...next, conversationId: old.conversationId },
      { ...next, actorId: old.actorId },
    ];
    for (const who of crossed) {
      // The live check inside the insert, with a current() that would let it through.
      expect(await upload(who, async () => who)).toMatchObject({ status: 403 });
    }

    expect(await rowsFor(old.conversationId)).toEqual([]);
    expect(await rowsFor(next.conversationId)).toEqual([]);
    expect(await upload(next, current)).toMatchObject({ status: 200 });
  });

  it('token lookups and token removal refuse a thread holder', async () => {
    const { who } = await talking('tokenless');
    const id = await held(who);
    const web = await webChat();
    for (const installation of [target.installationId, web.installation]) {
      expect(await visitorGrant({ installation, origin: web.origin, token: 'a'.repeat(64) })).toBeNull();
    }

    // The type refuses it too; forced through, there is no token to match.
    expect(await removeAttachment(who as unknown as Grant<TokenHolder>, id).catch(() => null)).toBeNull();
    // A web grant cannot be turned into a thread one by naming a thread.
    expect(await upload({ ...web.who, holder: who.holder }, async () => web.who)).toMatchObject({ status: 403 });
    expect(await rowsFor(who.conversationId)).toMatchObject([{ state: 'stored' }]);
  });

  describe.each([['closed', null], ['bound to another sign-in', randomUUID()]])('on a conversation %s', (_, binding) => {
    it('the manifest, content and state each refuse a thread file, and nothing new is stored', async () => {
      const { grant, who } = await talking('shut');
      const id = await held(who);
      await close(grant.conversation, binding);

      expect(await readers(who, id)).toEqual(none);
      expect(await principal(grant.threadId)).toBeNull();
      expect(await upload(who, async () => who)).toMatchObject({ status: 403 });
    });

    it('the manifest, content and state each refuse a web file', async () => {
      const web = await webChat();
      const outcome = await upload(web.who, web.current);
      const id = (outcome as { body: { id: string } }).body.id;

      expect(await readers(web.who, id)).toEqual(all);

      await close(web.who.conversationId, binding);

      expect(await readers(web.who, id)).toEqual(none);
    });

    it('with documents off, a web file is read as before and a thread file is still refused', async () => {
      const { grant, who } = await talking('off');
      const mine = await held(who);
      const web = await webChat();
      const theirs = (await upload(web.who, web.current) as { body: { id: string } }).body.id;
      await close(grant.conversation, binding);
      await close(web.who.conversationId, binding);
      vi.stubEnv('WHATSAPP_DOCUMENTS', '0');

      expect(await readers(web.who, theirs)).toEqual(all);
      expect(await readers(who, mine)).toEqual(none);
    });
  });
});
