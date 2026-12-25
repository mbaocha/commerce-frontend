// ADR-012 6E-a: the conversation binding record, its access predicate and backfill. Same isolated
// chat database as the other chat suites; no Core.
import { Buffer } from 'node:buffer';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import process from 'node:process';
import { promisify } from 'node:util';

import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { associateCustomer, authorizeVisitor, controlVisitor, issueVisitor, replaceVisitorCredential, sendVisitor, visitorHistory } from '@/services/chatAdmission';
import { removeAttachment, visitorGrant } from '@/services/chatAttachments';
import { eraseCustomerIdentity, purgeCustomerIdentity, sessionDigests } from '@/services/customerBinding';

const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && process.env.DB_NAME === 'dialogcart_test_chat' && process.env.DB_HOST?.startsWith('/');

process.env.CUSTOMER_IDENTITY_KEY_ID = 'k1';
process.env.CUSTOMER_IDENTITY_DIGEST_KEY = Buffer.alloc(32, 7).toString('base64url');

describe.skipIf(!isolated)('conversation binding', () => {
  const core = vi.fn(async () => Response.json({ revision: 1, input: 1, reply: 2 }));
  const settings = () => ({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.CHAT_FIXTURE_USER, database: process.env.DB_NAME });
  const operator = new Client(settings());
  const rows = async (sql: string, values: unknown[] = []) => (await operator.query(sql, values)).rows;

  beforeAll(async () => {
    await operator.connect();
  });

  beforeEach(() => {
    vi.stubEnv('DIALOGCART_LOCAL_DEVELOPMENT', '1');
    vi.stubEnv('DIALOGCART_LOCAL_CHAT_ORG', '1');
    vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
    vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
    vi.stubGlobal('fetch', core);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await operator.end();
  });

  const newBinding = async () => (await rows(`INSERT INTO customer_identity_bindings(organization_id,issuer,subject_digest,key_id)
    VALUES(1,'fixture',md5(random()::text),'k') RETURNING id`))[0].id as string;

  async function participant() {
    const site = { installation: randomUUID(), origin: `https://${randomUUID()}.example.org` };
    await rows('INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at) VALUES (1,$1,$2,true,now())', [site.installation, site.origin]);
    const { token, ...grant } = (await issueVisitor(site, true))!;
    return { site, grant, token, visitor: { ...site, token }, conversation: grant.conversationId };
  }
  type Participant = Awaited<ReturnType<typeof participant>>;

  async function signIn(who: Participant, bindingId: string) {
    const identity = { issuer: 'development', subject: randomUUID(), session: randomUUID(), organizationId: 1 };
    const session = { ...identity, active: true, staff: false, freshUntil: Date.now() + 30000 };
    const scope = {
      ...who.grant,
      ...who.site,
      purpose: 'ordinary-history',
      audience: 'dialogcart-web',
      expires: session.freshUntil,
      bindingId,
      providerSessions: sessionDigests(1, identity.issuer, identity.subject, identity.session),
      account: { issuer: identity.issuer, subject: identity.subject },
    };
    return associateCustomer({ identity, scope }, () => session)!.upgrade(who.token);
  }

  const record = async (conversation: string, org = 1) => (await rows('SELECT binding_id FROM chat_conversation_bindings WHERE organization_id=$1 AND conversation_id=$2', [org, conversation]))[0];
  const refuse = (conversation: string, binding: string | null = null, org = 1) => rows(`INSERT INTO chat_conversation_bindings(organization_id,conversation_id,binding_id)
    VALUES($1,$2,$3)`, [org, conversation, binding]);
  const grantRow = async (conversation: string) => (await rows(`SELECT token_digest, customer_binding_id, revoked_at IS NOT NULL AS revoked
    FROM chat_visitor_grants WHERE conversation_id=$1`, [conversation]))[0];
  const audits = async (who: Participant) => (await rows('SELECT action FROM audit_logs WHERE metadata->>\'actor\'=$1 ORDER BY id', [who.grant.actorId])).map(row => row.action);
  const cmd = () => ({ text: 'Hello', revision: null, retry: randomUUID() });
  const migrate = () => promisify(execFile)(process.execPath, ['scripts/commerce-migrate.mjs', 'migrate'], {
    env: { ...process.env, PGHOST: process.env.DB_HOST, PGPORT: process.env.DB_PORT, PGDATABASE: process.env.DB_NAME, PGUSER: process.env.CHAT_FIXTURE_USER, DATABASE_URL: '' },
  });
  const waiting = () => vi.waitFor(async () => {
    expect(await rows('SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type=\'Lock\'')).not.toEqual([]);
  }, { timeout: 15000, interval: 20 });
  async function holder() {
    const client = new Client(settings());
    await client.connect();
    await client.query('BEGIN');
    return client;
  }

  it('records the binding at sign-in, and accepts a record already naming it', async () => {
    const [first, repeat] = [await participant(), await participant()];
    const binding = await newBinding();
    await refuse(repeat.conversation, binding);

    for (const who of [first, repeat]) {
      expect(await signIn(who, binding)).toBeTruthy();
      expect(await record(who.conversation)).toEqual({ binding_id: binding });
    }
  });

  it.each(['different', 'closed'] as const)('rolls the whole sign-in back on a %s record', async (kind) => {
    const who = await participant();
    await refuse(who.conversation, kind === 'closed' ? null : await newBinding());
    const before = await grantRow(who.conversation);

    expect(await signIn(who, await newBinding())).toBeNull();
    expect(await grantRow(who.conversation)).toEqual(before);
    expect(await audits(who)).toEqual(['chat_issued']);
  });

  it('refuses an unbound actor on a turn, a read, control, rotation and attachments', async () => {
    const who = await participant();
    const held = (await visitorGrant(who.visitor))!;

    expect(await sendVisitor(who.visitor, cmd())).toBeTruthy();

    await refuse(who.conversation, await newBinding());

    expect(await sendVisitor(who.visitor, cmd())).toBeNull();
    expect(await authorizeVisitor(who.visitor, 'read')).toBeNull();
    expect(await visitorHistory(who.visitor, { revision: 1, after: 0, read: null })).toBeNull();
    expect(await controlVisitor(who.visitor, { action: 'request_human', revision: 1, seen: 0 } as never)).toBeNull();
    expect(await replaceVisitorCredential(who.visitor, who.grant)).toBeNull();
    expect(await visitorGrant(who.visitor)).toBeNull();
    expect(await removeAttachment(held, randomUUID())).toBeNull();
    // Refusal never revokes the grant.
    expect((await grantRow(who.conversation)).revoked).toBe(false);
  });

  it('leaves a conversation with no record, or a record in another tenant, as it was', async () => {
    const who = await participant();
    await refuse(who.conversation, null, 2);

    expect(await sendVisitor(who.visitor, cmd())).toBeTruthy();
    expect(await record(who.conversation)).toBeUndefined();
  });

  it('refuses a waiting admission after the refusing record commits', async () => {
    const who = await participant();
    const other = await holder();
    await other.query('SELECT 1 FROM chat_visitor_grants WHERE conversation_id=$1 FOR UPDATE', [who.conversation]);
    await other.query('INSERT INTO chat_conversation_bindings(organization_id,conversation_id,binding_id) VALUES(1,$1,NULL)', [who.conversation]);
    const pending = sendVisitor(who.visitor, cmd()).catch(() => null);
    await waiting();
    await other.query('COMMIT');
    await other.end();

    expect(await pending).toBeNull();
  });

  it('closes on erasure and on purge, and a closed record never reopens', async () => {
    for (const how of ['erasure', 'purge'] as const) {
      const who = await participant();
      const binding = await newBinding();

      expect(await signIn(who, binding)).toBeTruthy();

      if (how === 'erasure') {
        expect(await eraseCustomerIdentity(1, binding, 'actor')).toBe(true);
      } else {
        await rows('UPDATE customer_identity_bindings SET state=\'revoked\', revoked_at=clock_timestamp()-interval \'31 days\', revoked_reason=\'unlink\', revoked_by=\'actor\' WHERE id=$1', [binding]);
        await purgeCustomerIdentity();
      }

      expect(await record(who.conversation)).toEqual({ binding_id: null });

      await migrate();

      expect(await record(who.conversation)).toEqual({ binding_id: null });
    }
  });

  // A grant as a release that writes no record would leave it.
  async function upgraded(who: Participant, binding: string | null) {
    await rows(`UPDATE chat_visitor_grants SET customer_upgraded_at=clock_timestamp(), customer_binding_id=$2,
      provider_session_digest=$3, revoked_at=CASE WHEN $2::uuid IS NULL THEN clock_timestamp() END WHERE conversation_id=$1`, [who.conversation, binding, binding && 'ab'.repeat(32)]);
  }

  it('backfills released, conflicting and single-binding conversations, repeatably', async () => {
    const [single, released, conflicting] = [await participant(), await participant(), await participant()];
    const binding = await newBinding();
    await upgraded(single, binding);
    await upgraded(released, null);
    await upgraded(conflicting, binding);
    // A second grant of the same conversation under another binding.
    await rows(`INSERT INTO chat_visitor_grants SELECT (jsonb_populate_record(g, jsonb_build_object('actor_id', gen_random_uuid(),
      'token_digest', md5(random()::text)||md5(random()::text), 'customer_binding_id', $2::uuid))).*
      FROM chat_visitor_grants g WHERE conversation_id=$1`, [conflicting.conversation, await newBinding()]);

    for (let run = 0; run < 2; run++) {
      const { stdout } = await migrate();

      expect(stdout).toContain('conflicting bindings are closed');
      expect(await record(single.conversation)).toEqual({ binding_id: binding });
      expect(await record(released.conversation)).toEqual({ binding_id: null });
      expect(await record(conflicting.conversation)).toEqual({ binding_id: null });
    }
    await rows('DELETE FROM chat_visitor_grants WHERE conversation_id=$1', [conflicting.conversation]);
  });

  it('stays closed when an erasure commits while the backfill waits on it', async () => {
    const who = await participant();
    const binding = await newBinding();
    await upgraded(who, binding);
    // Erasure's uncommitted writes: the backfill still sees the bound grant, then waits on the record.
    const other = await holder();
    await other.query('UPDATE chat_visitor_grants SET revoked_at=clock_timestamp(), customer_binding_id=NULL, provider_session_digest=NULL WHERE conversation_id=$1', [who.conversation]);
    await other.query('INSERT INTO chat_conversation_bindings(organization_id,conversation_id,binding_id) VALUES(1,$1,NULL)', [who.conversation]);
    const running = migrate();
    await waiting();
    await other.query('COMMIT');
    await other.end();
    await running;

    expect(await record(who.conversation)).toEqual({ binding_id: null });
  });

  it('closes after an erasure that overlaps an uncommitted backfill, without deadlock', async () => {
    const [who, last] = [await participant(), await participant()].sort((a, b) => a.conversation.localeCompare(b.conversation));
    const binding = await newBinding();
    await upgraded(who!, binding);
    await upgraded(last!, await newBinding());
    // Holds the backfill after it has written the first record and before it can commit.
    const other = await holder();
    await other.query('INSERT INTO chat_conversation_bindings(organization_id,conversation_id,binding_id) VALUES(1,$1,NULL)', [last!.conversation]);
    const running = migrate();
    await waiting();
    const erasing = eraseCustomerIdentity(1, binding, 'actor');
    await vi.waitFor(async () => {
      expect((await rows('SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type=\'Lock\'')).length).toBeGreaterThan(1);
    }, { timeout: 3000, interval: 20 });
    await other.query('ROLLBACK');
    await other.end();
    await running;

    expect(await erasing).toBe(true);
    expect(await record(who!.conversation)).toEqual({ binding_id: null });
  });
});
