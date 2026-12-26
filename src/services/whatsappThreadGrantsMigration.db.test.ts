// ADR-012 6C-2: upgrade from 0024 with rows in place, then the previous release's statements
// against the upgraded schema. Needs a new, empty database with the Commerce roles created, named
// dialogcart_test_p6_upgrade; CHAT_FIXTURE_USER migrates it.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1' && process.env.DB_NAME === 'dialogcart_test_p6_upgrade' && process.env.DB_HOST?.startsWith('/');
const BEFORE = 25; // 0000 to 0024

// The previous release's writes, column for column (commit 5e60fc86).
const thread = `INSERT INTO whatsapp_threads(organization_id,installation_id,id,user_digest,digest_key_id,address,address_key_id)
  VALUES($1,$2,$3,$4,'k1','address','k1') ON CONFLICT DO NOTHING`;
const event = `INSERT INTO whatsapp_events(organization_id,installation_id,id,thread_id,message_digest,digest_key_id,
    kind,content_type,content,content_key_id,sent_at,state,outcome,settled_at)
  VALUES($1,$2,$3,$4,$5,'k1','message','text','content','k1',now(),'pending',NULL,NULL)`;
const identityChange = `INSERT INTO whatsapp_events(organization_id,installation_id,id,thread_id,message_digest,digest_key_id,
    kind,content_type,sent_at,state,settled_at)
  VALUES($1,$2,$3,$4,$5,'k1','identity_change','unsupported',LEAST($6::timestamptz, clock_timestamp()),'done',clock_timestamp())`;
const delivery = `INSERT INTO whatsapp_deliveries(organization_id,installation_id,id,event_id,thread_id,part,content,content_key_id)
  VALUES($1,$2,$3,$4,$5,$6,'content','k1')`;
const webGrant = `INSERT INTO chat_visitor_grants
    (organization_id,installation_id,installation_revision,token_digest,conversation_id,actor_id,issued_at,expires_at)
  VALUES ($1,$2,$3,$4,$5,$6,statement_timestamp(),statement_timestamp()+interval '1 hour')`;

describe.skipIf(!isolated)('migration 0025 on a database at 0024', () => {
  let pool: Pool;
  const organization = 1;
  const installation = randomUUID();
  const web = randomUUID();
  const revision = randomUUID();
  const ids = { thread: randomUUID(), event: randomUUID(), delivery: randomUUID(), conversation: randomUUID() };
  const digest = () => createHash('sha256').update(randomUUID()).digest('hex');

  const migrate = (script: string) => execFileSync(process.execPath, [script, 'migrate'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PGHOST: process.env.DB_HOST,
      PGPORT: process.env.DB_PORT,
      PGDATABASE: process.env.DB_NAME,
      PGUSER: process.env.CHAT_FIXTURE_USER,
    },
  });

  // A copy of the migrator beside a journal cut before 0025.
  function previousRelease() {
    const root = mkdtempSync(join(tmpdir(), 'wa-upgrade-'));
    mkdirSync(join(root, 'scripts'));
    cpSync(resolve('scripts/commerce-migrate.mjs'), join(root, 'scripts/commerce-migrate.mjs'));
    cpSync(resolve('migrations/release'), join(root, 'migrations/release'), { recursive: true });
    symlinkSync(resolve('node_modules'), join(root, 'node_modules'));
    const path = join(root, 'migrations/release/meta/_journal.json');
    const journal = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(path, JSON.stringify({ ...journal, entries: journal.entries.slice(0, BEFORE) }));
    // That release's migrator knew no table added after it.
    const script = join(root, 'scripts/commerce-migrate.mjs');
    writeFileSync(script, readFileSync(script, 'utf8')
      .replace('(\'chat_channel_links\', \'arwd\'), ', '')
      .replace('(\'chat_conversation_bindings\', \'arw\'), ', '')
      .replace('(\'chat_web_messages\', \'arwd\'), ', '')
      .replace('await backfillConversationBindings(client, target.db);', ''));
    return script;
  }

  const snapshot = async () => {
    const rows = async (table: string) => (await pool.query(`SELECT * FROM ${table} ORDER BY 1,2,3`)).rows;
    return {
      grants: await rows('chat_visitor_grants'),
      threads: await rows('whatsapp_threads'),
      events: await rows('whatsapp_events'),
      deliveries: await rows('whatsapp_deliveries'),
    };
  };
  let before: Awaited<ReturnType<typeof snapshot>>;

  beforeAll(async () => {
    pool = new Pool({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.CHAT_FIXTURE_USER, database: process.env.DB_NAME });

    expect(migrate(previousRelease())).toContain(`matches ${BEFORE} migration(s)`);

    await pool.query('INSERT INTO organizations(id,user_id,business_name) VALUES($1,\'upgrade\',\'upgrade\')', [organization]);
    await pool.query('INSERT INTO chat_installations(organization_id,id,channel,enabled,verified_at) VALUES($1,$2,\'whatsapp\',true,now())', [organization, installation]);
    await pool.query('INSERT INTO chat_installations(organization_id,id,origin,revision,enabled,verified_at) VALUES($1,$2,\'https://upgrade.invalid\',$3,true,now())', [organization, web, revision]);
    await pool.query(`INSERT INTO whatsapp_endpoints(organization_id,installation_id,phone_number_id,waba_id,app_ref,
      credential_ref,display_name,consent_mode,active,revision) VALUES($1,$2,'5550001','900','main','wa-first','Shop','notice',true,gen_random_uuid())`, [organization, installation]);
    await pool.query(thread, [organization, installation, ids.thread, 'user-digest']);
    await pool.query(event, [organization, installation, ids.event, ids.thread, 'message-1']);
    await pool.query(delivery, [organization, installation, ids.delivery, ids.event, ids.thread, 0]);
    await pool.query(webGrant, [organization, web, revision, digest(), ids.conversation, randomUUID()]);
    before = await snapshot();

    expect(migrate(resolve('scripts/commerce-migrate.mjs'))).toContain('matches 32 migration(s)');
  }, 300_000);

  afterAll(async () => {
    await pool?.end();
  });

  it('keeps every row and gives the new columns their defaults', async () => {
    const after = await snapshot();
    const added = {
      grants: { thread_id: null, core_revision: null, link_id: null, session_ciphertext: null },
      threads: { address_sent_at: null, notice_version: null },
      events: { dispatch_conversation_id: null, dispatch_actor_id: null, dispatch_revision: null, dispatch_retry_id: null, dispatch_count: 0, dispatch_restarted: false, dispatch_others: null },
      deliveries: { reply_ordinal: null, unaltered: false },
    };

    for (const table of ['grants', 'threads', 'events', 'deliveries'] as const) {
      expect(after[table]).toEqual(before[table].map(row => ({ ...row, ...added[table] })));
    }
  });

  it('runs again without change', async () => {
    expect(migrate(resolve('scripts/commerce-migrate.mjs'))).toContain('matches 32 migration(s)');
  }, 120_000);

  // As the application role, which is how previous code runs against the new schema.
  it('accepts the previous release\'s writes', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE dcart_app');
      const [threadId, eventId] = [randomUUID(), randomUUID()];
      await client.query(thread, [organization, installation, threadId, 'user-digest-2']);
      await client.query(event, [organization, installation, eventId, threadId, 'message-2']);
      await client.query(identityChange, [organization, installation, randomUUID(), threadId, 'message-3', new Date()]);
      await client.query(delivery, [organization, installation, randomUUID(), eventId, threadId, 0]);
      await client.query(webGrant, [organization, web, revision, digest(), randomUUID(), randomUUID()]);

      expect((await client.query('UPDATE chat_visitor_grants SET revoked_at=clock_timestamp() WHERE conversation_id=$1', [ids.conversation])).rowCount).toBe(1);

      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });
});
