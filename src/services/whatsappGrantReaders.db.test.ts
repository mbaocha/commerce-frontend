// ADR-012 6C-2: one refusal per reader of chat_visitor_grants. A thread grant has no token,
// no origin and no binding, so no web reader may return it. 6F-2: the attachment readers
// accept it, and hold it to an open conversation.
import { randomBytes, randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { connection } from '@/libs/DB';

import { findAssociation, issueVisitor, withdrawAssociation } from './chatAdmission';
import { attachmentManifest, visitorGrant } from './chatAttachments';
import { startCustomer } from './chatCustomerHost';
import { projectRecipients } from './chatOperators';
import type { MetaReply, MetaRequest } from './whatsapp.fixtures';
import { captureConsole, database, entry, fakeMeta, isolated, payload, secretDirectory, text, user } from './whatsapp.fixtures';
import { ingest } from './whatsappIngress';
import { claimEvent } from './whatsappQueue';
import { runTurn } from './whatsappTurn';

const clerk = vi.hoisted(() => vi.fn());
vi.mock('@clerk/nextjs/server', () => ({ auth: clerk, clerkClient: clerk }));

describe.skipIf(!isolated)('thread grants and the web grant readers on PostgreSQL', () => {
  let origin = '';
  let db: ReturnType<typeof database>;
  let secrets: Awaited<ReturnType<typeof secretDirectory>>;
  let core: Awaited<ReturnType<typeof fakeMeta>>;
  let organization: number;
  let whatsapp: string;
  let web: string;
  let thread: { conversation: string; actor: string };

  const fakeCore = (request: MetaRequest): MetaReply => request.url.endsWith('/history')
    ? { body: { messages: [{ ordinal: request.body.after + 1, kind: 'ai', body: 'the answer' }] } }
    : { body: { revision: 2, input: 1, reply: 2, withhold: false } };

  beforeAll(async () => {
    secrets = await secretDirectory();
    core = await fakeMeta();
    core.state.reply = fakeCore;
    vi.stubEnv('DIALOGCART_WHATSAPP_SECRET_DIR', secrets.dir);
    db = database();

    expect((await connection.query('SELECT current_user AS name')).rows[0].name).toBe('dcart_app');
  });

  beforeEach(async () => {
    captureConsole();
    await db.clear();
    const target = await db.endpoint();
    organization = target.organizationId;
    whatsapp = target.installationId;
    web = randomUUID();
    // Web installations outlive clear(), and an origin is unique in its organization.
    origin = `https://readers-${web}.invalid`;
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');
    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '');
    vi.stubEnv('DIALOGCART_LOCAL_DEVELOPMENT', '1');
    vi.stubEnv('CORE_BASE_URL', core.url);
    vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'ab'.repeat(32));
    vi.stubEnv('WHATSAPP_RESTRICTED_POLICY', JSON.stringify({ version: 1, fields: ['card_number'] }));
    vi.stubEnv('WHATSAPP_NOTICE', JSON.stringify({ version: 'n1', text: 'the notice' }));

    await ingest(target.appRef, payload(entry(target, { messages: [text(user('reader'), 'hello')] })));
    const claim = await claimEvent();

    expect(await runTurn(claim!)).toBe('settled');

    const [grant] = await db.rows('SELECT conversation_id AS conversation, actor_id AS actor FROM chat_visitor_grants WHERE thread_id IS NOT NULL');
    thread = { conversation: grant!.conversation, actor: grant!.actor };

    // The same tenant's web site, for the controls.
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', String(organization));
    vi.stubEnv('DIALOGCART_LOCAL_CHAT_ORG', String(organization));
    await db.rows('UPDATE organizations SET clerk_org_id=$2 WHERE id=$1', [organization, `org_readers${organization}`]);
    await db.rows('INSERT INTO chat_installations(organization_id,id,origin,revision,enabled,verified_at) VALUES($1,$2,$3,gen_random_uuid(),true,now())', [organization, web, origin]);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await core?.close();
    await db?.operator.end();
  });

  const visitor = async () => {
    const issued = await issueVisitor({ installation: web, origin }, true);

    expect(issued).toBeTruthy();

    return issued!;
  };

  it('the token readers return nothing for the thread and still return a web grant', async () => {
    const issued = await visitor();
    const token = randomBytes(32).toString('hex');

    for (const installation of [whatsapp, web]) {
      const presented = { installation, origin, token };
      const found = await visitorGrant(presented);

      expect(found).toBeNull();
      expect(await findAssociation(presented, organization, randomUUID(), ['session'])).toBeNull();
      expect(await withdrawAssociation(presented)).toBe(false);
    }

    expect(await visitorGrant({ installation: web, origin, token: issued.token }))
      .toMatchObject({ conversationId: issued.conversationId, actorId: issued.actorId });
  });

  it('projectRecipients cannot obtain the thread grant from either installation', async () => {
    const issued = await visitor();
    const verify = vi.fn(() => null);
    const capture = vi.fn();
    const project = (installation: string, conversation: string) => projectRecipients({ organization, conversation, installation, origin, event: randomUUID(), customer: false, after: null }, verify, capture);

    // Control: the same call finds the web grant.
    expect(await project(web, issued.conversationId)).toEqual({ next: null });
    expect(await project(web, thread.conversation)).toBeNull();
    expect(await project(whatsapp, thread.conversation)).toBeNull();
    expect(capture).not.toHaveBeenCalled();
  });

  it('startCustomer refuses the WhatsApp installation before any provider call', async () => {
    const identity = { issuer: 'clerk' as const, subject: 'user_reader', session: 'sess_reader', expiresAt: Date.now() + 60_000, until: performance.now() + 60_000 };

    expect(await startCustomer(identity, { installation: whatsapp, origin, token: randomBytes(32).toString('hex') })).toBeNull();
    expect(clerk).not.toHaveBeenCalled();
  });

  // liveGrant does not filter thread_id: this reader accepts a live thread grant. 6F-2 stores files
  // against a thread's conversation; its own tests are in whatsappAttachments.db.test.ts.
  it('the attachment reader accepts a live thread grant and returns its conversation\'s files only', async () => {
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');
    vi.stubEnv('DIALOGCART_CUSTOMER_ATTACHMENTS', '1');
    vi.stubEnv('DIALOGCART_ATTACHMENT_POLICY', JSON.stringify({ unsent_seconds: 600, retention_seconds: 604800, anonymous: { enabled: true, files: 5, bytes: 15000000 }, classes: { short: { seconds: 2592000, label: '30 days' } } }));
    for (const [name, value] of Object.entries({ ENDPOINT: 'http://127.0.0.1:1', REGION: 'r', BUCKET: 'files', ENVIRONMENT: 'test', ACCESS_KEY_ID: 'ra', SECRET_ACCESS_KEY: 'rb', CLEANUP_ACCESS_KEY_ID: 'ca', CLEANUP_SECRET_ACCESS_KEY: 'cb' })) {
      vi.stubEnv(`ATTACHMENT_S3_${name}`, value);
    }
    await db.rows(`INSERT INTO organization_speech_settings (organization_id,attachments,revision) VALUES ($1,true,gen_random_uuid())
      ON CONFLICT (organization_id) DO UPDATE SET attachments=true`, [organization]);
    const file = randomUUID();
    const read = (over: Partial<Parameters<typeof attachmentManifest>[0]> = {}) =>
      attachmentManifest({ organization, conversation: thread.conversation, actor: thread.actor, attachments: [file], ...over });
    try {
      // The grant is read and no file is stored: nothing to return.
      expect(await read({ attachments: [] })).toEqual([]);
      expect(await read()).toBeNull();

      await db.rows(`INSERT INTO chat_attachments (organization_id,id,conversation_id,actor_id,type,bytes,sha256,pages,object_key,upload,input_sha256,expires_at,state)
        VALUES ($1,$2,$3,$4,'pdf',1,repeat('a',64),1,$5,gen_random_uuid(),repeat('b',64),now()+interval '1 day','stored')`, [organization, file, thread.conversation, thread.actor, `attachments/${organization}/${file}`]);

      expect(await read()).toMatchObject([{ id: file }]);
      expect(await read({ actor: randomUUID() })).toBeNull();
      expect(await read({ conversation: randomUUID() })).toBeNull();

      await db.rows('UPDATE chat_visitor_grants SET revoked_at=clock_timestamp() WHERE thread_id IS NOT NULL');

      expect(await read()).toBeNull();
    } finally {
      await db.rows('DELETE FROM chat_attachments WHERE organization_id=$1', [organization]);
      await db.rows('DELETE FROM organization_speech_settings WHERE organization_id=$1', [organization]);
    }
  });

  // These close the paths the web readers above filter on, including binding release on unlink and erasure.
  it('the schema keeps a thread grant off web installations and customer bindings', async () => {
    await expect(db.rows('UPDATE chat_visitor_grants SET installation_id=$1 WHERE thread_id IS NOT NULL', [web]))
      .rejects.toMatchObject({ code: '23503' });
    await expect(db.rows('UPDATE chat_visitor_grants SET customer_binding_id=gen_random_uuid() WHERE thread_id IS NOT NULL'))
      .rejects.toMatchObject({ code: expect.stringMatching(/^23/) });
  });
});
