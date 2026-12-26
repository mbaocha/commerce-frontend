import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { connection } from '@/libs/DB';
import { associateCustomer, authorizeVisitor, ChatLimit, findAssociation, issueVisitor, manageInstallation, replaceVisitorCredential, upgradeVisitor, verifiedHistory, withdrawAssociation } from '@/services/chatAdmission';
import { eraseCustomerIdentity, establishBinding, lockAccount, purgeCustomerIdentity, sessionDigests, unlinkCustomer } from '@/services/customerBinding';

const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1' && process.env.DB_NAME === 'dialogcart_test_chat'
  && process.env.DB_HOST?.startsWith('/') && process.env.CHAT_FIXTURE_USER
  && /^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.CORE_BASE_URL ?? '');
process.env.CUSTOMER_IDENTITY_KEY_ID = 'k1';
process.env.CUSTOMER_IDENTITY_DIGEST_KEY = Buffer.alloc(32, 7).toString('base64url');
const cursor = { revision: 3, after: 0, read: null };
const fixture = {
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT),
  user: process.env.CHAT_FIXTURE_USER,
};
const core = new Client({ ...fixture, database: 'dialogcart_core' });
const observer = new Client({ ...fixture, database: 'dialogcart_test_chat' });

const auth = vi.hoisted(() => vi.fn());
vi.mock('@clerk/nextjs/server', () => ({ auth }));

// Fixture bindings: two in tenant 1, one in tenant 2 (ADR-011 D05-A.1: no Commerce customer).
let bindings: string[] = [];

type Site = { installation: string; origin: string };

async function setup(tenant = 1, bindCustomer = associateCustomer, seeded = true, shared?: Site) {
  const site = shared ?? { installation: randomUUID(), origin: `https://${randomUUID()}.example.org` };
  if (!shared) {
    await connection.query(`
    INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at)
    VALUES ($3,$1,$2,true,now())`, [site.installation, site.origin, tenant]);
  }
  const visitor = (await issueVisitor(site, true))!;
  const { token, ...grant } = visitor;
  const ids = [grant.conversationId, grant.actorId];
  async function seed(revision = 3) {
    await core.query('INSERT INTO core_state.conversations(organization_id,conversation_id,last_ordinal,ownership_revision) VALUES($2,$1,1,$3)', [ids[0], tenant, revision]);
    await core.query(`INSERT INTO core_state.conversation_actors(organization_id,conversation_id,actor_id,kind,expires_at)
      VALUES ($3,$1,$2,'visitor',now()+interval '1 hour')`, [...ids, tenant]);
    await core.query(`INSERT INTO core_state.conversation_messages
      (organization_id,conversation_id,actor_id,retry_id,ordinal,body,request_digest,expires_at)
      VALUES ($3,$1,$2,$2,1,'ordinary',decode(repeat('00',32),'hex'),now()+interval '1 day')`, [...ids, tenant]);
  }
  if (seeded) {
    await seed();
  }
  const identity = { issuer: 'development', subject: randomUUID(), session: randomUUID(), organizationId: tenant };
  const session = { ...identity, active: true, staff: false, freshUntil: Date.now() + 30000 };
  // The proof fields the host derives from the verified token.
  const proofs = () => ({
    providerSessions: sessionDigests(tenant, identity.issuer, identity.subject, identity.session),
    account: { issuer: identity.issuer, subject: identity.subject },
  });
  const scope = { ...grant, ...site, purpose: 'ordinary-history', audience: 'dialogcart-web', expires: session.freshUntil, bindingId: tenant === 1 ? bindings[0]! : bindings[2]!, ...proofs() };
  const bind = (via = bindCustomer) => via({ identity, scope: { ...scope, ...proofs() } }, () => session)!;
  async function state() {
    const row = (await connection.query(`SELECT to_jsonb(g)-'token_digest'-'revoked_at'-'customer_upgraded_at'-'customer_binding_id'-'provider_session_digest' AS fixed,
      customer_binding_id,provider_session_digest,token_digest,revoked_at IS NOT NULL AS revoked,customer_upgraded_at IS NOT NULL AS marked FROM chat_visitor_grants g WHERE actor_id=$1`, [grant.actorId])).rows[0];
    const actions = (await observer.query('SELECT action FROM audit_logs WHERE metadata->>\'actor\'=$1 ORDER BY id', [grant.actorId])).rows.map(r => r.action);
    const usage = (await connection.query('SELECT sum(consumed)::int AS total FROM chat_usage WHERE installation_id=$1', [site.installation])).rows[0].total;
    return { ...row, actions, usage };
  }
  const before = await state();
  async function changeExpiry(sql: string) {
    await connection.query(sql, [grant.actorId]);
    before.fixed.expires_at = (await state()).fixed.expires_at;
  }
  async function check(upgraded: boolean, reads = 0, seen = 0) {
    const after = await state();

    expect(after.fixed).toEqual(before.fixed);
    expect(after.actions).toEqual(upgraded ? ['chat_issued', 'chat_upgraded', 'chat_revoked'] : ['chat_issued']);
    expect(after.token_digest !== before.token_digest).toBe(upgraded);
    expect(after.revoked).toBe(upgraded);
    // D2 marker: set exactly when the grant was upgraded (never by ordinary issue or rotation).
    expect(after.marked).toBe(upgraded);
    // The association: stored by the verified upgrade only, naming this binding and provider session.
    expect([after.customer_binding_id, after.provider_session_digest]).toEqual(upgraded ? [scope.bindingId, proofs().providerSessions[0]] : [null, null]);
    expect(after.usage).toBe(1 + Number(upgraded) + reads);
    expect((await core.query('SELECT read_ordinal::int FROM core_state.conversation_actors WHERE actor_id=$1', [grant.actorId])).rows).toEqual([{ read_ordinal: seen }]);
  }
  return { changeExpiry, bind, token, scope, identity, session, check, site, seed };
}

function onCommit(callback: () => void, lost = false) {
  connection.once('acquire', (client) => {
    const original = client.query;
    client.query = new Proxy(original, {
      apply(target, context, args) {
        const result = Reflect.apply(target, context, args);
        if (args[0] !== 'COMMIT') {
          return result;
        }
        client.query = original;
        return Promise.resolve(result).then((ack) => {
          callback();
          if (lost) {
            throw new Error('Lost acknowledgement');
          }
          return ack;
        });
      },
    });
  });
}

describe.skipIf(!isolated)('sole customer association owner with isolated Core history', () => {
  beforeAll(async () => {
    await core.connect();
    await observer.connect();
    bindings = (await connection.query(`INSERT INTO customer_identity_bindings(organization_id,issuer,subject_digest,key_id)
        VALUES(1,'fixture',md5(random()::text),'k'),(1,'fixture',md5(random()::text),'k'),(2,'fixture',md5(random()::text),'k')
        RETURNING id`)).rows.map(row => row.id);
  });

  afterAll(async () => {
    await core.end();
    await observer.end();
  });

  it('pins the assignment, rotates once, and fences replacement', async () => {
    const f = await setup();
    const owner = f.bind();

    expect(f.bind()).toBeTruthy();

    f.scope.bindingId = bindings[1]!;
    const results = await Promise.all([owner.upgrade(f.token), owner.upgrade(f.token)]);

    expect(results.filter(Boolean)).toHaveLength(1);

    const next = results.find(Boolean)!;

    expect(await authorizeVisitor({ ...f.site, token: f.token }, 'read')).toBeNull();
    expect(await owner.history(f.token, cursor)).toBeNull();
    expect(await owner.history(next.token, cursor)).toEqual({
      revision: 3,
      read: 0,
      unread: false,
      messages: [{ ordinal: 1, kind: 'visitor', body: 'ordinary' }],
      // ADR-012 3A: no capability row, so both offers are hinted off. 5A: unlisted tenant, so no Return either.
      enquiry: false,
      takeover: false,
      return: false,
      others: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    // ADR-012 B2: the verified customer advances their own read cursor; no other credential does.
    expect(await owner.history(f.token, { ...cursor, read: 1 })).toBeNull();
    expect(await owner.history(next.token, { ...cursor, read: 1 })).toMatchObject({ revision: 3, read: 1 });

    await owner.withdraw();
    const other = await setup();
    Object.assign(other.session, f.session);
    Object.assign(other.identity, f.identity);
    const replacement = other.bind();
    await owner.withdraw();

    expect(other.bind()).toBeTruthy();
    expect(await owner.history(next.token, cursor)).toBeNull();
    expect(await replacement.upgrade(other.token)).toBeTruthy();
    expect(await replacement.history(next.token, cursor)).toBeNull();

    await replacement.withdraw();
    await other.check(true);
    f.scope.bindingId = bindings[0]!;
    await f.check(true, 2, 1);
  });

  it('reads an empty conversation as the exact empty page and fences it like any other (D1 R1, R2, R3)', async () => {
    const f = await setup(1, associateCustomer, false);
    const owner = f.bind();
    const next = (await owner.upgrade(f.token))!;
    const open = { revision: null, after: 0, read: null };

    expect(await owner.history(next.token, open)).toEqual({ revision: null, read: 0, unread: false, messages: [], enquiry: false, takeover: false, return: false, others: expect.stringMatching(/^[0-9a-f]{64}$/) });
    // A cursor cannot match an empty conversation; the anonymous token is not a verified credential.
    expect(await owner.history(next.token, cursor)).toBeNull();
    expect(await owner.history(f.token, open)).toBeNull();

    await f.seed(1);

    expect(await owner.history(next.token, open)).toMatchObject({ revision: 1, messages: [{ ordinal: 1, kind: 'visitor', body: 'ordinary' }] });
    expect(await owner.history(next.token, cursor)).toBeNull();
    expect(await owner.history(next.token, { ...open, revision: 1 })).toMatchObject({ revision: 1 });

    // A replaced session fences the generation, as for a non-empty chat.
    f.session.session = randomUUID();

    expect(await owner.history(next.token, open)).toBeNull();

    await owner.withdraw();

    expect(await owner.history(next.token, open)).toBeNull();
  });

  it('rejects wrong purpose, tenant, scope and invalid session inputs', async () => {
    const f = await setup();
    const input = { identity: f.identity, scope: f.scope };
    for (const change of [{ staff: true }, { issuer: 'other' }, { active: false }, { subject: 'other' }, { session: 'other' }, { freshUntil: Date.now() }, { organizationId: 2 }]) {
      expect(associateCustomer(input, () => ({ ...f.session, ...change }))).toBeNull();
    }

    expect(associateCustomer(input, async () => f.session)).toBeNull();
    expect(associateCustomer(input, () => {
      throw new Error('Unavailable');
    })).toBeNull();

    for (const change of [{ purpose: 'protected' }, { audience: 'staff' }, { organizationId: 2 }, { expires: Date.now() }]) {
      expect(associateCustomer({ ...input, scope: { ...f.scope, ...change } }, () => f.session)).toBeNull();
    }
    for (const change of [{ bindingId: bindings[2] }, { actorId: randomUUID() }, { installation: randomUUID() }, { revision: randomUUID() }, { conversationId: randomUUID() }, { origin: 'https://other.invalid' }]) {
      const owner = associateCustomer({ ...input, scope: { ...f.scope, ...change } }, () => f.session)!;

      expect(await owner.upgrade(f.token)).toBeNull();
    }
    await f.check(false);
  });

  it.each(['stale', 'replaced', 'revoked'])('fences a %s session after rotation', async (reason) => {
    const f = await setup();
    const owner = f.bind();
    const next = (await owner.upgrade(f.token))!;
    const previous = { ...f.session };
    if (reason === 'stale') {
      f.session.freshUntil = Date.now();
    } else if (reason === 'replaced') {
      f.session.session = randomUUID();
    } else {
      f.session.active = false;
    }

    expect(await owner.history(next.token, cursor)).toBeNull();

    Object.assign(f.session, previous);

    expect(await owner.history(next.token, cursor)).toBeNull();

    await owner.withdraw();
    await f.check(true);
  });

  it.each(['upgrade', 'history', 'expiry'])('denies withdrawal or expiry during %s lock wait', async (mode) => {
    const f = await setup();
    if (mode === 'expiry') {
      f.scope.expires = Date.now() + 750;
    }
    const owner = f.bind();
    const next = mode === 'history' ? await owner.upgrade(f.token) : null;
    const db = await connection.connect();
    try {
      await db.query('BEGIN');
      await db.query('SELECT id FROM customer_identity_bindings WHERE id=$1 FOR UPDATE', [bindings[0]]);
      const pending = next ? owner.history(next.token, cursor) : owner.upgrade(f.token);
      await vi.waitFor(async () => {
        const waits = await connection.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
          AND wait_event_type='Lock' AND query LIKE 'SELECT 1 FROM customer_identity_bindings%FOR SHARE'`);

        expect(waits.rowCount).toBe(1);
      });
      if (mode === 'expiry') {
        expect(Date.now()).toBeLessThan(f.scope.expires);

        await new Promise(resolve => setTimeout(resolve, f.scope.expires - Date.now() + 5));
      }
      const retiring = mode === 'expiry' ? null : owner.withdraw();

      await db.query('COMMIT');

      expect(await pending).toBeNull();

      await retiring;
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }
    await f.check(!!next);
  });

  it.each(['upgrade', 'history'])('suppresses %s at commit acknowledgement', async (mode) => {
    const f = await setup();
    const owner = f.bind();
    const next = mode === 'history' ? await owner.upgrade(f.token) : null;
    let retirement: Promise<void> | undefined;
    onCommit(() => {
      retirement = owner.withdraw();
    });

    expect(await (next ? owner.history(next.token, cursor) : owner.upgrade(f.token))).toBeNull();
    expect(retirement).toBeDefined();

    await retirement;
    await f.check(true, Number(!!next));
  });

  it('reconciles a lost rotation acknowledgement without redispatch', async () => {
    const f = await setup();
    const owner = f.bind();
    onCommit(() => {}, true);

    await expect(owner.upgrade(f.token)).rejects.toThrow('Visitor admission unavailable');
    expect(await owner.upgrade(f.token)).toBeNull();

    await f.check(true);
  });

  it('keeps failed withdrawal fenced until durable retirement', async () => {
    const f = await setup();
    const owner = f.bind();
    const next = (await owner.upgrade(f.token))!;
    f.session.staff = true;

    expect(await owner.history(next.token, cursor)).toBeNull();

    f.session.staff = false;

    expect(await owner.history(next.token, cursor)).toBeNull();

    await failWithdrawal(f, owner);
    await owner.withdraw();
    await f.check(true);
  }, 10000);

  async function failWithdrawal(f: Awaited<ReturnType<typeof setup>>, owner: ReturnType<typeof f.bind>) {
    const db = await connection.connect();
    try {
      await db.query('BEGIN');
      const locked = await db.query('SELECT 1 FROM chat_visitor_grants WHERE actor_id=$1 AND revoked_at IS NULL FOR UPDATE', [f.scope.actorId]);

      expect(locked.rowCount).toBe(1);
      await expect(owner.withdraw()).rejects.toThrow('Customer withdrawal pending');

      // The failed handle stays dead; a new request gets its own handle.
      expect(f.bind()).toBeTruthy();
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }
  }

  it.each(['upgrade', 'history'])('preserves the %s deadline through the last session check', async (mode) => {
    const f = await setup();
    let committed = false;
    let calls = 0;
    const owner = associateCustomer({ identity: f.identity, scope: f.scope }, () => {
      if (committed && ++calls === 3) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900);
      }
      return f.session;
    })!;
    await f.changeExpiry(`UPDATE chat_visitor_grants SET expires_at=clock_timestamp()+interval '750 ms' WHERE actor_id=$1`);
    const next = mode === 'history' ? await owner.upgrade(f.token) : null;
    onCommit(() => {
      committed = true;
    });

    expect(await (next ? owner.history(next.token, cursor) : owner.upgrade(f.token))).toBeNull();
    expect(calls).toBe(3);

    await owner.withdraw();
    await f.check(true, Number(!!next));
  });

  it.each(['dispatch', 'commit', 'output', 'session'])('bounds %s when the wall clock lags', async (mode) => {
    const f = await setup();
    let armed = false;
    let delayed = false;
    const owner = associateCustomer({ identity: f.identity, scope: f.scope }, () => {
      if (armed && !delayed) {
        delayed = true;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 850);
      }
      return f.session;
    })!;
    const next = mode === 'dispatch' ? await owner.upgrade(f.token) : null;
    if (mode === 'session') {
      f.session.freshUntil = Date.now() + 650;
    } else {
      await f.changeExpiry(`UPDATE chat_visitor_grants SET expires_at=clock_timestamp()+interval '650 ms' WHERE actor_id=$1`);
    }
    if (mode === 'output' || mode === 'session') {
      onCommit(() => {
        armed = true;
      });
    } else {
      connection.once('acquire', (client) => {
        const original = client.query;
        client.query = new Proxy(original, {
          apply(target, context, args) {
            const result = Reflect.apply(target, context, args);
            if (!String(args[0]).includes(mode === 'dispatch' ? 'AS issued' : 'AS expiry')) {
              return result;
            }
            client.query = original;
            return Promise.resolve(result).then((ack) => {
              armed = true;
              return ack;
            });
          },
        });
      });
    }
    const fetcher = vi.spyOn(globalThis, 'fetch');
    const wall = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      const result = next ? await owner.history(next.token, cursor) : await owner.upgrade(f.token);

      expect(delayed).toBe(true);
      expect(fetcher).not.toHaveBeenCalled();
      expect(result === null).toBe(true);
    } finally {
      wall.mockRestore();
      fetcher.mockRestore();
      await owner.withdraw();
    }
    await f.check(mode !== 'commit');
  });

  // Adjacent exported admission contract, independent of the dormant host.
  it.each(['upgrade', 'history'])('rejects withdrawal queued before the exported %s returns', async (mode) => {
    const f = await setup();
    const visitor = { ...f.site, token: f.token };
    let current = true;
    let committed = false;
    let checks = 0;
    const proof = () => {
      if (committed && ++checks === 2) {
        queueMicrotask(() => {
          current = false;
        });
      }
      return current ? f.scope : null;
    };
    const next = mode === 'history' ? await upgradeVisitor(visitor, proof) : null;
    onCommit(() => {
      committed = true;
    });
    const output = next ? await verifiedHistory({ ...f.site, ...next }, cursor, proof) : await upgradeVisitor(visitor, proof);

    expect(current).toBe(false);
    expect(output === null).toBe(true);

    await disable(f, manageInstallation);
    await f.check(true, Number(!!next));
  });

  async function disable(f: Awaited<ReturnType<typeof setup>>, administer: typeof manageInstallation) {
    const tenant = f.scope.organizationId;
    const userId = randomUUID();
    const orgId = randomUUID();
    await connection.query('UPDATE organizations SET clerk_org_id=$1 WHERE id=$2', [orgId, tenant]);
    await connection.query(`INSERT INTO organization_members(organization_id,clerk_user_id,role) VALUES($1,$2,'owner')`, [tenant, userId]);
    auth.mockResolvedValue({ userId, orgId, orgRole: 'org:admin' });

    expect(await administer({ action: 'disable', ...f.site, revision: f.scope.revision })).toMatchObject({ enabled: false });
  }

  // ADR-012 continuity: the association is stored on the grant, so a reloaded or second instance serves it.
  const fresh = async () => {
    vi.resetModules();
    return import('./chatAdmission');
  };
  const revokers = async (actor: string) => (await observer.query(`SELECT metadata->>'principal' AS principal FROM audit_logs
    WHERE metadata->>'actor'=$1 AND action='chat_revoked' ORDER BY id`, [actor])).rows.map(r => r.principal);
  const lapse = `UPDATE chat_visitor_grants SET expires_at=issued_at+interval '1 millisecond' WHERE actor_id=$1`;
  const unrevoked = async (grants: { scope: { actorId: string } }[]) => (await connection.query(`SELECT count(*)::int AS n FROM chat_visitor_grants
    WHERE actor_id = ANY($1) AND revoked_at IS NULL`, [grants.map(g => g.scope.actorId)])).rows[0].n;
  const newBinding = async (tenant: number): Promise<string> => (await connection.query(`INSERT INTO customer_identity_bindings(organization_id,issuer,subject_digest,key_id)
    VALUES($1,'fixture',md5(random()::text),'k') RETURNING id`, [tenant])).rows[0].id;
  const waiting = (pattern: string, count = 1) => vi.waitFor(async () => {
    const waits = await connection.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
      AND wait_event_type='Lock' AND query LIKE $1`, [pattern]);

    expect(waits.rowCount).toBe(count);
  });

  it('keeps associations across a module reload and revokes nothing', async () => {
    const foreign = await setup();
    const foreignNext = (await foreign.bind().upgrade(foreign.token))!;
    const live = await setup(2);
    const liveNext = (await live.bind().upgrade(live.token))!;
    const lapsing = await newBinding(2);
    const revokedBinding = await setup(2);
    revokedBinding.scope.bindingId = lapsing;
    const revokedNext = (await revokedBinding.bind().upgrade(revokedBinding.token))!;
    const lapsed = await setup(2);
    const lapsedNext = (await lapsed.bind().upgrade(lapsed.token))!;
    await lapsed.changeExpiry(lapse);
    const ordinary = await setup(2);
    const expired = await setup(2);
    await expired.changeExpiry(lapse);
    await connection.query(`UPDATE customer_identity_bindings SET state='revoked',revoked_at=clock_timestamp(),
      revoked_by='fixture',revoked_reason='operator' WHERE id=$1`, [lapsing]);

    const cold = await fresh();

    expect(await live.bind(cold.associateCustomer).history(liveNext.token, cursor)).toMatchObject({ revision: 3 });
    expect(await foreign.bind(cold.associateCustomer).history(foreignNext.token, cursor)).toMatchObject({ revision: 3 });
    expect(await revokedBinding.bind(cold.associateCustomer).history(revokedNext.token, cursor)).toBeNull();
    expect(await lapsed.bind(cold.associateCustomer).history(lapsedNext.token, cursor)).toBeNull();
    expect(await foreign.bind(cold.associateCustomer).history(liveNext.token, cursor)).toBeNull();
    expect(await cold.authorizeVisitor({ ...ordinary.site, token: ordinary.token }, 'read')).toBeTruthy();
    expect(await unrevoked([foreign, live, revokedBinding, lapsed, ordinary, expired])).toBe(6);

    // A new association needs an active binding; the revoked one cannot upgrade.
    const successor = await setup(2, cold.associateCustomer);
    successor.scope.bindingId = lapsing;

    expect(await successor.bind().upgrade(successor.token)).toBeNull();

    await successor.check(false);
    await ordinary.check(false, 1);
    await expired.check(false);
  }, 15000);

  it('marks a grant only on the verified upgrade, never on ordinary rotation', async () => {
    const f = await setup();
    const { organizationId, revision, actorId, conversationId } = f.scope;

    expect(await replaceVisitorCredential({ ...f.site, token: f.token }, { organizationId, revision, actorId, conversationId })).toBeTruthy();
    expect((await connection.query('SELECT customer_upgraded_at,customer_binding_id,provider_session_digest FROM chat_visitor_grants WHERE actor_id=$1', [actorId])).rows)
      .toEqual([{ customer_upgraded_at: null, customer_binding_id: null, provider_session_digest: null }]);
  });

  it('continues one association on a second module instance', async () => {
    const f = await setup(2);
    const owner = f.bind();
    const next = (await owner.upgrade(f.token))!;

    expect(await owner.history(next.token, cursor)).toMatchObject({ revision: 3 });

    const b = await fresh();

    expect(await f.bind(b.associateCustomer).history(next.token, cursor)).toMatchObject({ revision: 3 });
    expect(await owner.history(next.token, cursor)).toMatchObject({ revision: 3 });

    expect(await revokers(f.scope.actorId)).toEqual([]);
    expect(await unrevoked([f])).toBe(1);
  });

  it('rolling overlap: both instances serve and a spent token is never upgraded twice', async () => {
    const a = await fresh();
    const b = await fresh();
    const f = await setup(2, a.associateCustomer);
    const ownerA = f.bind();
    const next = (await ownerA.upgrade(f.token))!;

    expect(next).toBeTruthy();
    expect(await f.bind(b.associateCustomer).history(next.token, cursor)).toMatchObject({ revision: 3 });
    expect(await f.bind(b.associateCustomer).upgrade(f.token)).toBeNull();
    expect(await ownerA.history(next.token, cursor)).toMatchObject({ revision: 3 });
    expect(await revokers(f.scope.actorId)).toEqual([]);
    expect(await unrevoked([f])).toBe(1);
  });

  async function shared(tenant: number) {
    const binding = await newBinding(tenant);
    const first = await setup(tenant);
    const second = await setup(tenant, associateCustomer, true, first.site);
    for (const grant of [first, second]) {
      grant.scope.bindingId = binding;

      expect(await grant.bind().upgrade(grant.token)).toBeTruthy();
    }
    return { binding, grants: [first, second] as const };
  }

  it('disable under a held grant lock fails without partial revocation, then succeeds', async () => {
    const { grants } = await shared(2);
    const db = await connection.connect();
    try {
      await db.query('BEGIN');
      await db.query('SELECT 1 FROM chat_visitor_grants WHERE actor_id=$1 FOR UPDATE', [grants[1].scope.actorId]);

      await expect(disable(grants[0], manageInstallation)).rejects.toThrow('Installation unavailable');
      expect(await unrevoked([...grants])).toBe(2);
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }
    await disable(grants[0], manageInstallation);
    for (const grant of grants) {
      expect(await revokers(grant.scope.actorId)).toEqual(['administrator']);
    }
  }, 15000);

  it.each(['erasure', 'disable'])('audits each shared grant once when %s takes the row lock first', async (winner) => {
    const { binding, grants } = await shared(2);
    const db = await connection.connect();
    const erasing = '%customer_binding_id=$2 ORDER BY%FOR UPDATE';
    const disabling = '%installation_id=$2 AND revoked_at IS NULL%';
    let erased: Promise<boolean> | undefined;
    let administering: Promise<void> | undefined;
    const erase = () => eraseCustomerIdentity(2, binding, 'fixture');
    try {
      await db.query('BEGIN');
      await db.query('SELECT 1 FROM chat_visitor_grants WHERE actor_id = ANY($1) FOR UPDATE', [grants.map(g => g.scope.actorId)]);
      if (winner === 'erasure') {
        erased = erase();
        await waiting(erasing);
        administering = disable(grants[0], manageInstallation);
        await waiting(disabling);
      } else {
        administering = disable(grants[0], manageInstallation);
        await waiting(disabling);
        erased = erase();
        await waiting(erasing);
      }
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }

    expect(await erased).toBe(true);

    await administering;
    for (const grant of grants) {
      expect(await revokers(grant.scope.actorId)).toEqual([winner === 'erasure' ? 'erasure' : 'administrator']);
    }
  }, 15000);

  // An upgraded grant, its stored association and the credential that names it.
  async function associated(bindingId?: string, tenant = 2) {
    const f = await setup(tenant);
    f.scope.bindingId = bindingId ?? await newBinding(tenant);
    const owner = f.bind();
    const next = (await owner.upgrade(f.token))!;
    const digests = () => sessionDigests(tenant, f.identity.issuer, f.identity.subject, f.identity.session);
    const find = (visitor = next.token, binding = f.scope.bindingId, sessions = digests(), site = f.site) =>
      findAssociation({ ...site, token: visitor }, tenant, binding, sessions);
    return { ...f, owner, next, digests, find };
  }

  const established = async (f: Awaited<ReturnType<typeof setup>>) => {
    const db = await connection.connect();
    try {
      return (await establishBinding(db, 2, f.identity.issuer, f.identity.subject))!;
    } finally {
      db.release();
    }
  };

  const columns = async (actor: string) => (await connection.query(`SELECT customer_binding_id AS binding, provider_session_digest AS session,
    customer_upgraded_at IS NOT NULL AS marked, revoked_at IS NOT NULL AS revoked FROM chat_visitor_grants WHERE actor_id=$1`, [actor])).rows[0];
  const forgotten = { binding: null, session: null, marked: true, revoked: true };

  it('names a grant only by its own token, binding, provider session and site', async () => {
    const f = await associated();

    expect(await f.find()).toMatchObject({ scope: { actorId: f.scope.actorId } });

    const other = await associated();

    expect(await f.find(f.token)).toBeNull();
    expect(await f.find(other.next.token)).toBeNull();
    expect(await f.find(f.next.token, other.scope.bindingId)).toBeNull();
    expect(await f.find(f.next.token, f.scope.bindingId, other.digests())).toBeNull();
    expect(await f.find(f.next.token, f.scope.bindingId, f.digests(), other.site)).toBeNull();
    expect(await findAssociation({ ...f.site, token: f.next.token }, 1, f.scope.bindingId, f.digests())).toBeNull();

    f.identity.session = randomUUID();
    f.session.session = f.identity.session;

    expect(await f.bind().history(f.next.token, cursor)).toBeNull();
  });

  it.each(['customer_binding_id', 'provider_session_digest', 'state'])('rechecks %s under lock at admission', async (column) => {
    const f = await associated();

    expect(await f.owner.history(f.next.token, cursor)).toMatchObject({ revision: 3 });

    if (column === 'state') {
      await connection.query(`UPDATE customer_identity_bindings SET state='revoked',revoked_at=clock_timestamp(),
        revoked_by='fixture',revoked_reason='operator' WHERE id=$1`, [f.scope.bindingId]);
    } else {
      await connection.query(`UPDATE chat_visitor_grants SET ${column}=$2 WHERE actor_id=$1`, [f.scope.actorId, column === 'customer_binding_id' ? await newBinding(2) : '0'.repeat(64)]);
    }

    expect(await f.owner.history(f.next.token, cursor)).toBeNull();
    expect(await unrevoked([f])).toBe(1);
  });

  it('verifies a session under the previous digest key, and not once that key is retired', async () => {
    const f = await associated();
    const { CUSTOMER_IDENTITY_KEY_ID: id, CUSTOMER_IDENTITY_DIGEST_KEY: key } = process.env;
    try {
      process.env.CUSTOMER_IDENTITY_KEY_ID = 'k2';
      process.env.CUSTOMER_IDENTITY_DIGEST_KEY = Buffer.alloc(32, 9).toString('base64url');
      process.env.CUSTOMER_IDENTITY_PREVIOUS_KEY_ID = id;
      process.env.CUSTOMER_IDENTITY_PREVIOUS_DIGEST_KEY = key;

      expect(await f.find()).toBeTruthy();
      expect(await f.bind().history(f.next.token, cursor)).toMatchObject({ revision: 3 });

      delete process.env.CUSTOMER_IDENTITY_PREVIOUS_KEY_ID;
      delete process.env.CUSTOMER_IDENTITY_PREVIOUS_DIGEST_KEY;

      expect(await f.find()).toBeNull();
      expect(await f.bind().history(f.next.token, cursor)).toBeNull();
    } finally {
      process.env.CUSTOMER_IDENTITY_KEY_ID = id;
      process.env.CUSTOMER_IDENTITY_DIGEST_KEY = key;
      delete process.env.CUSTOMER_IDENTITY_PREVIOUS_KEY_ID;
      delete process.env.CUSTOMER_IDENTITY_PREVIOUS_DIGEST_KEY;
    }
  });

  it.each(['unlink', 'erasure'])('admits a read that holds the binding before %s, and none after it', async (mode) => {
    const g = await setup(2);
    g.scope.bindingId = await established(g);
    const owner = g.bind();
    const next = (await owner.upgrade(g.token))!;
    const db = await connection.connect();
    let read: ReturnType<typeof owner.history> | undefined;
    let ended: Promise<boolean> | undefined;
    try {
      await db.query('BEGIN');
      await db.query('SELECT 1 FROM chat_visitor_grants WHERE actor_id=$1 FOR UPDATE', [g.scope.actorId]);
      read = owner.history(next.token, cursor);
      await waiting('%FROM chat_visitor_grants%AND customer_binding_id=$5%FOR UPDATE');
      ended = mode === 'unlink'
        ? unlinkCustomer(2, g.identity.issuer, g.identity.subject)
        : eraseCustomerIdentity(2, g.scope.bindingId, 'fixture');
      await waiting(mode === 'unlink' ? 'UPDATE customer_identity_bindings SET state=%' : 'SELECT 1 FROM customer_identity_bindings%FOR UPDATE');
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }

    expect(await read).toMatchObject({ revision: 3 });
    expect(await ended).toBe(true);
    expect(await owner.history(next.token, cursor)).toBeNull();
  }, 15000);

  it('orders erasure behind an establishment that found the binding', async () => {
    const f = await setup(2);
    const binding = await established(f);
    const db = await connection.connect();
    let erased: Promise<boolean> | undefined;
    try {
      await db.query('BEGIN');

      expect(await establishBinding(db, 2, f.identity.issuer, f.identity.subject)).toBe(binding);

      erased = eraseCustomerIdentity(2, binding, 'fixture');
      await waiting('SELECT 1 FROM customer_identity_bindings%FOR UPDATE');
      await db.query('COMMIT');
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }

    expect(await erased).toBe(true);
    expect(await established(f)).not.toBe(binding);
  });

  it('rechecks for a business account under the account lock before upgrading', async () => {
    const f = await setup(2);
    const owner = f.bind();
    const db = await connection.connect();
    let upgraded: ReturnType<typeof owner.upgrade> | undefined;
    try {
      await db.query('BEGIN');
      await lockAccount(db, f.identity.issuer, f.identity.subject);
      upgraded = owner.upgrade(f.token);
      await waiting('SELECT pg_advisory_xact_lock%');
      await db.query(`INSERT INTO organization_members(organization_id,clerk_user_id,role) VALUES(1,$1,'owner')`, [f.identity.subject]);
      await db.query('COMMIT');
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }

    expect(await upgraded).toBeNull();

    await f.check(false);
  });

  it('erasure forgets the association and keeps the upgrade marker', async () => {
    const f = await associated();

    expect(await eraseCustomerIdentity(2, f.scope.bindingId, 'fixture')).toBe(true);
    expect(await columns(f.scope.actorId)).toEqual(forgotten);
  });

  it.each(['retention', 'erasure'])('keeps one revocation when purge and erasure meet and %s runs first', async (first) => {
    const f = await associated();
    await connection.query(`UPDATE customer_identity_bindings SET state='revoked',revoked_at=clock_timestamp()-interval '31 days',
      revoked_by='fixture',revoked_reason='operator' WHERE id=$1`, [f.scope.bindingId]);
    const db = await connection.connect();
    const started: Promise<unknown>[] = [];
    const run = {
      retention: () => purgeCustomerIdentity(),
      erasure: () => eraseCustomerIdentity(2, f.scope.bindingId, 'fixture'),
    } as const;
    try {
      await db.query('BEGIN');
      await db.query('SELECT 1 FROM customer_identity_bindings WHERE id=$1 FOR UPDATE', [f.scope.bindingId]);
      for (const name of first === 'retention' ? ['retention', 'erasure'] as const : ['erasure', 'retention'] as const) {
        started.push(run[name]());
        await waiting('SELECT 1 FROM customer_identity_bindings%FOR UPDATE', started.length);
      }
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }
    await Promise.all(started);

    expect(await columns(f.scope.actorId)).toEqual(forgotten);
    expect(await revokers(f.scope.actorId)).toEqual([first]);
  }, 15000);

  it('ends an association once against a concurrent read, and ordinary rotation never moves it', async () => {
    const f = await associated();
    const { organizationId, revision, actorId, conversationId } = f.scope;

    expect(await replaceVisitorCredential({ ...f.site, token: f.next.token }, { organizationId, revision, actorId, conversationId })).toBeNull();

    const db = await connection.connect();
    let ended: Promise<boolean> | undefined;
    let read: ReturnType<typeof f.owner.history> | undefined;
    try {
      await db.query('BEGIN');
      await db.query('SELECT 1 FROM chat_installations WHERE id=$1 FOR UPDATE', [f.site.installation]);
      ended = withdrawAssociation({ ...f.site, token: f.next.token });
      await waiting('%FROM chat_installations%FOR NO KEY UPDATE');
      read = f.owner.history(f.next.token, cursor);
      await waiting('%FROM chat_installations%FOR NO KEY UPDATE', 2);
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }

    expect(await ended).toBe(true);
    expect(await read).toBeNull();
    expect(await revokers(actorId)).toEqual(['visitor']);
  }, 15000);

  it('rejects every half-written association', async () => {
    const f = await associated();
    const refused = async (set: string, constraint: string) => {
      await expect(connection.query(`UPDATE chat_visitor_grants SET ${set} WHERE actor_id=$1`, [f.scope.actorId])).rejects.toMatchObject({ constraint });
    };

    await refused('provider_session_digest=NULL, revoked_at=clock_timestamp()', 'chat_grant_association_pair');
    await refused('provider_session_digest=\'short\', revoked_at=clock_timestamp()', 'chat_grant_session_digest_format');
    await refused('customer_upgraded_at=NULL, revoked_at=clock_timestamp()', 'chat_grant_association_requires_upgrade');
    await refused('customer_binding_id=NULL, provider_session_digest=NULL', 'chat_grant_active_upgrade_complete');
  });

  it('revokes a live grant upgraded before associations were stored, and no other', async () => {
    const legacy = await setup(2);
    const ordinary = await setup(2);
    // Schema changes need the table owner; the transaction is rolled back.
    const db = observer;
    try {
      await db.query('BEGIN');
      await db.query('ALTER TABLE chat_visitor_grants DROP COLUMN customer_binding_id CASCADE, DROP COLUMN provider_session_digest CASCADE');
      await db.query('UPDATE chat_visitor_grants SET customer_upgraded_at=clock_timestamp() WHERE actor_id=$1', [legacy.scope.actorId]);
      const sql = readFileSync('migrations/release/0019_customer_association.sql', 'utf8');
      for (const statement of sql.split('--> statement-breakpoint')) {
        await db.query(statement);
      }
      const revoked = async (actor: string) => (await db.query('SELECT revoked_at IS NOT NULL AS revoked FROM chat_visitor_grants WHERE actor_id=$1', [actor])).rows[0].revoked;

      expect(await revoked(legacy.scope.actorId)).toBe(true);
      expect(await revoked(ordinary.scope.actorId)).toBe(false);
    } finally {
      await db.query('ROLLBACK');
    }
  });

  // ADR-012 B2: signed-in history separates a refusal (null, 403) from an unknown outcome (throw, 503).
  async function reading(lifetime?: number) {
    const f = await setup();
    const owner = f.bind();
    const next = (await owner.upgrade(f.token))!;
    // Associations are durable: a second handle of the same session may hold a shorter-lived token.
    if (lifetime) {
      f.scope.expires = Date.now() + lifetime;
    }
    const handle = lifetime ? f.bind() : owner;
    const cursorAt = async () => (await core.query('SELECT read_ordinal::int FROM core_state.conversation_actors WHERE actor_id=$1', [f.scope.actorId])).rows[0].read_ordinal;
    return { f, cursorAt, history: (input: Parameters<typeof owner.history>[1] = cursor) => handle.history(next.token, input) };
  }

  // Core answers only after `delay`; `status` replaces its answer.
  async function slowCore<T>(delay: number, status: number | undefined, action: () => Promise<T>) {
    const real = globalThis.fetch;
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (...args) => {
      const response = status ? new Response(null, { status }) : await real(...args);
      await new Promise(resolve => setTimeout(resolve, delay));
      return response;
    });
    try {
      return await action();
    } finally {
      fetcher.mockRestore();
    }
  }

  it.each([403, undefined])('reports a history answer past the request window as unknown (Core %s)', async (status) => {
    const r = await reading();

    await expect(slowCore(2200, status, () => r.history())).rejects.toThrow('Visitor admission unavailable');
  });

  it('denies a timely Core refusal and a lapsed proof, and reports a Core failure as unknown', async () => {
    const r = await reading();

    expect(await slowCore(0, 403, () => r.history())).toBeNull();
    await expect(slowCore(0, 500, () => r.history())).rejects.toThrow('Visitor admission unavailable');

    const short = await reading(700);

    expect(await slowCore(900, 403, () => short.history())).toBeNull();

    const late = await reading(700);

    expect(await slowCore(900, undefined, () => late.history())).toBeNull();
  });

  it('refuses a stale revision without moving the read cursor, and reports the read limit', async () => {
    const r = await reading();

    expect(await r.history({ revision: 4, after: 0, read: 1 })).toBeNull();
    // A Core answer for another revision is refused even when Core accepts the request.
    expect(await slowCore(0, undefined, () => r.history({ revision: 4, after: 0, read: null }))).toBeNull();
    expect(await r.cursorAt()).toBe(0);

    await connection.query(`INSERT INTO chat_usage (organization_id,installation_id,capability,window_start,consumed)
      SELECT 1,$1,'input',date_trunc('minute',clock_timestamp())+n*interval '1 minute',120 FROM generate_series(0,1) n
      ON CONFLICT (organization_id,installation_id,capability,window_start) DO UPDATE SET consumed=120`, [r.f.site.installation]);

    await expect(r.history()).rejects.toThrow(ChatLimit);
  });
});
