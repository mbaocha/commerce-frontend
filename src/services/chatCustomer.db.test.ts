import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { connection } from '@/libs/DB';
import { authorizeVisitor, issueVisitor, manageInstallation, openCustomerAssociations, replaceVisitorCredential, upgradeVisitor, verifiedHistory } from '@/services/chatAdmission';

const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1' && process.env.DB_NAME === 'dialogcart_test_chat'
  && process.env.DB_HOST?.startsWith('/') && process.env.CHAT_FIXTURE_USER
  && /^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.CORE_BASE_URL ?? '');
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
let associateCustomer: NonNullable<Awaited<ReturnType<typeof openCustomerAssociations>>>;

async function setup(tenant = 1, bindCustomer = associateCustomer, seeded = true) {
  const site = { installation: randomUUID(), origin: `https://${randomUUID()}.example.org` };
  await connection.query(`
    INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at)
    VALUES ($3,$1,$2,true,now())`, [site.installation, site.origin, tenant]);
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
  const scope = { ...grant, ...site, purpose: 'ordinary-history', audience: 'dialogcart-web', expires: session.freshUntil, bindingId: tenant === 1 ? bindings[0]! : bindings[2]! };
  const bind = () => bindCustomer({ identity, scope }, () => session)!;
  async function state() {
    const row = (await connection.query(`SELECT to_jsonb(g)-'token_digest'-'revoked_at'-'customer_upgraded_at' AS fixed,
      token_digest,revoked_at IS NOT NULL AS revoked,customer_upgraded_at IS NOT NULL AS marked FROM chat_visitor_grants g WHERE actor_id=$1`, [grant.actorId])).rows[0];
    const actions = (await observer.query('SELECT action FROM audit_logs WHERE metadata->>\'actor\'=$1 ORDER BY id', [grant.actorId])).rows.map(r => r.action);
    const usage = (await connection.query('SELECT sum(consumed)::int AS total FROM chat_usage WHERE installation_id=$1', [site.installation])).rows[0].total;
    return { ...row, actions, usage };
  }
  const before = await state();
  async function changeExpiry(sql: string) {
    await connection.query(sql, [grant.actorId]);
    before.fixed.expires_at = (await state()).fixed.expires_at;
  }
  async function check(upgraded: boolean, reads = 0) {
    const after = await state();

    expect(after.fixed).toEqual(before.fixed);
    expect(after.actions).toEqual(upgraded ? ['chat_issued', 'chat_upgraded', 'chat_revoked'] : ['chat_issued']);
    expect(after.token_digest !== before.token_digest).toBe(upgraded);
    expect(after.revoked).toBe(upgraded);
    // D2 marker: set exactly when the grant was upgraded (never by ordinary issue or rotation).
    expect(after.marked).toBe(upgraded);
    expect(after.usage).toBe(1 + Number(upgraded) + reads);
    expect((await core.query('SELECT read_ordinal::int FROM core_state.conversation_actors WHERE actor_id=$1', [grant.actorId])).rows).toEqual([{ read_ordinal: 0 }]);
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
    // One open and one sweep transaction for concurrent first callers.
    const sweeps = vi.spyOn(connection, 'connect');
    const [first, second] = await Promise.all([openCustomerAssociations(1), openCustomerAssociations(1)]);

    expect(first).toBeTypeOf('function');
    expect(second).toBeNull();
    expect(sweeps).toHaveBeenCalledTimes(1);

    sweeps.mockRestore();

    associateCustomer = first!;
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

    expect(f.bind()).toBeNull();

    f.scope.bindingId = bindings[1]!;
    const results = await Promise.all([owner.upgrade(f.token), owner.upgrade(f.token)]);

    expect(results.filter(Boolean)).toHaveLength(1);

    const next = results.find(Boolean)!;

    expect(await authorizeVisitor({ ...f.site, token: f.token }, 'read')).toBeNull();
    expect(await owner.history(f.token, cursor)).toBeNull();
    expect(await owner.history(next.token, { ...cursor, read: 1 })).toBeNull();
    expect(await owner.history(next.token, cursor)).toEqual({
      revision: 3,
      read: 0,
      unread: false,
      messages: [{ ordinal: 1, kind: 'visitor', body: 'ordinary' }],
    });

    await owner.withdraw();
    const other = await setup();
    Object.assign(other.session, f.session);
    Object.assign(other.identity, f.identity);
    const replacement = other.bind();
    await owner.withdraw();

    expect(other.bind()).toBeNull();
    expect(await owner.history(next.token, cursor)).toBeNull();
    expect(await replacement.upgrade(other.token)).toBeTruthy();
    expect(await replacement.history(next.token, cursor)).toBeNull();

    await replacement.withdraw();
    await other.check(true);
    await f.check(true, 1);
  });

  it('reads an empty conversation as the exact empty page and fences it like any other (D1 R1, R2, R3)', async () => {
    const f = await setup(1, associateCustomer, false);
    const owner = f.bind();
    const next = (await owner.upgrade(f.token))!;
    const open = { revision: null, after: 0, read: null };

    expect(await owner.history(next.token, open)).toEqual({ revision: null, read: 0, unread: false, messages: [] });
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

      expect(f.bind()).toBeNull();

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

      expect(f.bind()).toBeNull();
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

  // ADR-011 Phase 2 D2 (owner decision 2): a restarted or reloaded host reopens. It revokes this tenant's
  // customer-upgraded grants left by an earlier instance, one 'customer-host' audit each; nothing else.
  const fresh = async () => {
    vi.resetModules();
    return import('./chatAdmission');
  };
  const revokers = async (actor: string) => (await observer.query(`SELECT metadata->>'principal' AS principal FROM audit_logs
    WHERE metadata->>'actor'=$1 AND action='chat_revoked' ORDER BY id`, [actor])).rows.map(r => r.principal);
  const lapse = `UPDATE chat_visitor_grants SET expires_at=issued_at+interval '1 millisecond' WHERE actor_id=$1`;

  it('reopens after restart, revoking only orphaned upgraded grants of this tenant', async () => {
    const other = await setup();
    // R11: a live upgraded grant of another tenant (tenant 1) is untouched by tenant 2 opens.
    const foreign = await setup();
    const foreignOwner = foreign.bind();
    const foreignNext = (await foreignOwner.upgrade(foreign.token))!;

    const old = await fresh();
    const bind = (await old.openCustomerAssociations(2))!;

    expect(bind({ identity: other.identity, scope: other.scope }, () => other.session)).toBeNull();

    // R10: an orphan whose binding is revoked while the host is down.
    const lapsing = (await connection.query(`INSERT INTO customer_identity_bindings(organization_id,issuer,subject_digest,key_id)
      VALUES(2,'fixture',md5(random()::text),'k') RETURNING id`)).rows[0].id;
    const f = await setup(2, bind);
    f.scope.bindingId = lapsing;
    const owner = f.bind();
    const next = (await owner.upgrade(f.token))!;

    expect(next).toBeTruthy();

    // R7: orphan left by a failed withdrawal.
    await failWithdrawal(f, owner);
    // R7: orphan that was a live, readable generation of the earlier instance.
    const live = await setup(2, bind);
    const liveOwner = live.bind();
    const liveNext = (await liveOwner.upgrade(live.token))!;

    expect(await liveOwner.history(liveNext.token, cursor)).toMatchObject({ revision: 3 });

    // Advisory 1: an upgraded grant that has already expired is revoked too.
    const lapsed = await setup(2, bind);

    expect(await lapsed.bind().upgrade(lapsed.token)).toBeTruthy();

    await lapsed.changeExpiry(lapse);
    // Ordinary and expired ordinary grants are untouched.
    const ordinary = await setup(2, bind);
    const expired = await setup(2, bind);
    await expired.changeExpiry(lapse);
    await connection.query(`UPDATE customer_identity_bindings SET state='revoked',revoked_at=clock_timestamp(),
      revoked_by='fixture',revoked_reason='operator' WHERE id=$1`, [lapsing]);

    const cold = await fresh();
    const reopened = (await cold.openCustomerAssociations(2))!;

    expect(reopened).toBeTypeOf('function');
    expect(await liveOwner.history(liveNext.token, cursor)).toBeNull();
    expect(await cold.authorizeVisitor({ ...ordinary.site, token: ordinary.token }, 'read')).toBeTruthy();
    expect(await foreignOwner.history(foreignNext.token, cursor)).toMatchObject({ revision: 3 });

    // R10: a new association needs an active binding; the revoked one cannot upgrade.
    const successor = await setup(2, reopened);
    Object.assign(successor.identity, f.identity);
    Object.assign(successor.session, f.session);
    successor.scope.bindingId = lapsing;

    expect(await successor.bind().upgrade(successor.token)).toBeNull();

    successor.scope.bindingId = bindings[2]!;
    const replacement = successor.bind();

    expect(await replacement.upgrade(successor.token)).toBeTruthy();
    expect(await replacement.history(next.token, cursor)).toBeNull();

    await replacement.withdraw();
    await foreignOwner.withdraw();
    for (const [grant, reads] of [[f, 0], [live, 1], [lapsed, 0]] as const) {
      await grant.check(true, reads);

      expect(await revokers(grant.scope.actorId)).toEqual(['customer-host']);
    }
    await ordinary.check(false, 1);
    await expired.check(false);
    await other.check(false);
    await successor.check(true);
    await foreign.check(true, 1);

    expect(await revokers(foreign.scope.actorId)).toEqual(['visitor']);
  }, 15000);

  it('reopens when only ordinary grants are unrevoked', async () => {
    const old = await fresh();
    const bind = (await old.openCustomerAssociations(2))!;
    const ordinary = await setup(2, bind);
    const cold = await fresh();

    expect(await cold.openCustomerAssociations(2)).toBeTypeOf('function');

    await ordinary.check(false);
  });

  it('marks a grant only on the verified upgrade, never on ordinary rotation', async () => {
    const f = await setup();
    const { organizationId, revision, actorId, conversationId } = f.scope;

    expect(await replaceVisitorCredential({ ...f.site, token: f.token }, { organizationId, revision, actorId, conversationId })).toBeTruthy();
    expect((await connection.query('SELECT customer_upgraded_at FROM chat_visitor_grants WHERE actor_id=$1', [actorId])).rows)
      .toEqual([{ customer_upgraded_at: null }]);
  });

  it('a second module instance ends the first instance live generation', async () => {
    const a = await fresh();
    const f = await setup(2, (await a.openCustomerAssociations(2))!);
    const owner = f.bind();
    const next = (await owner.upgrade(f.token))!;

    expect(await owner.history(next.token, cursor)).toMatchObject({ revision: 3 });

    const b = await fresh();

    expect(await b.openCustomerAssociations(2)).toBeTypeOf('function');
    expect(await owner.history(next.token, cursor)).toBeNull();

    await owner.withdraw();
    await f.check(true, 1);

    expect(await revokers(f.scope.actorId)).toEqual(['customer-host']);
  });

  it('rolling overlap: an upgrade by the retiring instance is unusable by the new one and revoked at the next open', async () => {
    const a = await fresh();
    const bindA = (await a.openCustomerAssociations(2))!;
    const f = await setup(2, bindA);
    const ownerA = f.bind();
    const ordinary = await setup(2, bindA);
    const b = await fresh();
    const bindB = (await b.openCustomerAssociations(2))!;
    const next = (await ownerA.upgrade(f.token))!;

    expect(next).toBeTruthy();

    const ownerB = bindB({ identity: f.identity, scope: f.scope }, () => f.session)!;

    expect(await ownerB.history(next.token, cursor)).toBeNull();
    expect(await ownerB.upgrade(f.token)).toBeNull();

    const c = await fresh();

    expect(await c.openCustomerAssociations(2)).toBeTypeOf('function');
    expect(await ownerA.history(next.token, cursor)).toBeNull();

    await f.check(true);

    expect(await revokers(f.scope.actorId)).toEqual(['customer-host']);

    await ordinary.check(false);
  });

  it('stays closed under lock contention without partial revocation, then retries', async () => {
    const a = await fresh();
    const bind = (await a.openCustomerAssociations(2))!;
    const grants = [await setup(2, bind), await setup(2, bind)];
    for (const grant of grants) {
      expect(await grant.bind().upgrade(grant.token)).toBeTruthy();
    }
    const b = await fresh();
    const db = await connection.connect();
    try {
      await db.query('BEGIN');
      await db.query('SELECT 1 FROM chat_visitor_grants WHERE actor_id=$1 FOR UPDATE', [grants[1]!.scope.actorId]);

      expect(await b.openCustomerAssociations(2)).toBeNull();
      expect((await connection.query('SELECT count(*)::int AS n FROM chat_visitor_grants WHERE actor_id = ANY($1) AND revoked_at IS NULL', [grants.map(g => g.scope.actorId)])).rows[0].n).toBe(2);
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }

    expect(await b.openCustomerAssociations(2)).toBeTypeOf('function');

    for (const grant of grants) {
      await grant.check(true);

      expect(await revokers(grant.scope.actorId)).toEqual(['customer-host']);
    }
  }, 15000);

  it.each(['sweep', 'disable'])('audits each grant once when the %s takes the row lock first', async (winner) => {
    const a = await fresh();
    const f = await setup(2, (await a.openCustomerAssociations(2))!);

    expect(await f.bind().upgrade(f.token)).toBeTruthy();

    const b = await fresh();
    const db = await connection.connect();
    const waiting = (pattern: string) => vi.waitFor(async () => {
      const waits = await connection.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
        AND wait_event_type='Lock' AND query LIKE $1`, [pattern]);

      expect(waits.rowCount).toBe(1);
    });
    const sweep = '%customer_upgraded_at IS NOT NULL AND revoked_at IS NULL%';
    const disabling = '%installation_id=$2 AND revoked_at IS NULL%';
    let opening: Promise<unknown> | undefined;
    let administering: Promise<void> | undefined;
    try {
      await db.query('BEGIN');
      await db.query('SELECT 1 FROM chat_visitor_grants WHERE actor_id=$1 FOR UPDATE', [f.scope.actorId]);
      if (winner === 'sweep') {
        opening = b.openCustomerAssociations(2);
        await waiting(sweep);
        administering = disable(f, b.manageInstallation);
        await waiting(disabling);
      } else {
        administering = disable(f, b.manageInstallation);
        await waiting(disabling);
        opening = b.openCustomerAssociations(2);
        await waiting(sweep);
      }
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }

    expect(await opening).toBeTypeOf('function');

    await administering;
    await f.check(true);

    expect(await revokers(f.scope.actorId)).toEqual([winner === 'sweep' ? 'customer-host' : 'administrator']);
  });
});
