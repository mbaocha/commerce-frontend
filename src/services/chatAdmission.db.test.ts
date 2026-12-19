import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { connection } from '@/libs/DB';
import { authorizeVisitor, issueVisitor, manageInstallation, replaceVisitorCredential, sendVisitor, visitorHistory } from '@/services/chatAdmission';

const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && process.env.DB_NAME === 'dialogcart_test_chat' && process.env.DB_HOST?.startsWith('/');

async function install() {
  const installation = randomUUID();
  const origin = `https://${installation}.example.org`;
  await connection.query(`
    INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at)
    VALUES (1,$1,$2,true,now())`, [installation, origin]);
  return { installation, origin };
}

async function participant() {
  const site = await install();
  const issued = await issueVisitor(site, true);
  if (!issued) {
    throw new Error('Expected scoped visitor');
  }
  return { ...site, token: issued.token };
}

describe.skipIf(!isolated)('visitor admission on isolated Commerce PostgreSQL', () => {
  it('requires one current verified installation and an exact origin', async () => {
    const site = await install();
    for (const origin of ['null', 'http://example.org', 'https://other.example.org', `${site.origin}/`, `${site.origin}:443`, `${site.origin},x`, 'https://user@example.org']) {
      expect(await issueVisitor({ ...site, origin }, true)).toBeNull();
    }

    expect(await issueVisitor({ ...site, installation: randomUUID() }, true)).toBeNull();

    await connection.query('UPDATE chat_installations SET enabled=false, verified_at=NULL WHERE id=$1', [site.installation]);

    expect(await issueVisitor(site, true)).toBeNull();

    await connection.query('UPDATE chat_installations SET enabled=true, verified_at=now() WHERE id=$1', [site.installation]);
    await connection.query('INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at) VALUES (2,$1,$2,true,now())', [site.installation, site.origin]);

    expect(await issueVisitor(site, true)).toBeNull();
    expect((await connection.query('SELECT 1 FROM chat_usage WHERE installation_id=$1', [site.installation])).rowCount).toBe(0);
  });

  it('binds a digest to an installation, actor and conversation without inheriting customer rights', async () => {
    const visitor = await participant();
    const scope = await authorizeVisitor(visitor, 'read');

    expect(scope?.organizationId).toBe(1);
    expect(scope).not.toHaveProperty('token');
    expect(scope).not.toHaveProperty('customerId');

    const result = await connection.query('SELECT token_digest <> $1 AS private FROM chat_visitor_grants WHERE actor_id=$2 AND conversation_id=$3', [visitor.token, scope?.actorId, scope?.conversationId]);

    expect(result.rows[0]?.private).toBe(true);

    for (const token of ['', '0'.repeat(64)]) {
      expect(await authorizeVisitor({ ...visitor, token }, 'read')).toBeNull();
    }

    expect(await authorizeVisitor({ ...await install(), token: visitor.token }, 'read')).toBeNull();

    await connection.query('UPDATE chat_installations SET revision=gen_random_uuid() WHERE id=$1', [visitor.installation]);

    expect(await authorizeVisitor(visitor, 'read')).toBeNull();
  });

  it('denies missing token bindings, unknown commands and previously revoked links', async () => {
    const visitor = await participant();

    expect(await authorizeVisitor(visitor, 'bad' as never)).toBeNull();
    expect(await authorizeVisitor(visitor, 'revoke')).toBeTruthy();
    expect(await authorizeVisitor(visitor, 'read')).toBeNull();
    expect(await authorizeVisitor(visitor, 'revoke')).toBeNull();

    const detached = await participant();

    expect(await authorizeVisitor(detached, 'read')).toBeTruthy();

    await connection.query('UPDATE chat_visitor_grants SET token_digest=repeat(\'b\',64) WHERE installation_id=$1', [detached.installation]);

    expect(await authorizeVisitor(detached, 'read')).toBeNull();
  });

  it('rejects a grant that expires during a lock wait', async () => {
    const visitor = await participant();
    const client = await connection.connect();
    try {
      await client.query('BEGIN');
      await client.query('UPDATE chat_visitor_grants SET expires_at=clock_timestamp()+interval \'100 ms\' WHERE installation_id=$1', [visitor.installation]);
      const pending = authorizeVisitor(visitor, 'read');
      await client.query('SELECT pg_sleep(0.2)');
      await client.query('COMMIT');

      expect(await pending).toBeNull();
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it.each([['read', 120], ['inference', 30], ['email', 5], ['referral', 10]] as const)(
    'reserves the last %s slot once and allows revocation after exhaustion',
    async (command, limit) => {
      // Both competing requests must belong to the same fixed window.
      await connection.query(`SELECT pg_sleep(61 - extract(second FROM statement_timestamp()))
        WHERE extract(second FROM statement_timestamp()) > 59`);
      const visitor = await participant();
      const capability = command === 'read' ? 'input' : command;
      await connection.query(`
        INSERT INTO chat_usage (organization_id,installation_id,capability,window_start,consumed)
        VALUES (1,$1,$2,date_trunc('minute',now()),$3)
        ON CONFLICT (organization_id,installation_id,capability,window_start)
        DO UPDATE SET consumed=excluded.consumed`, [visitor.installation, capability, limit - 1]);
      const race = await Promise.all([authorizeVisitor(visitor, command), authorizeVisitor(visitor, command)]);

      expect(race.filter(Boolean)).toHaveLength(1);

      const counts = await connection.query('SELECT sum(consumed)::int AS total FROM chat_usage WHERE installation_id=$1 AND capability=$2', [visitor.installation, 'input']);

      expect(counts.rows[0].total).toBe(command === 'read' ? 120 : 2);
      expect(await authorizeVisitor(visitor, 'revoke')).toBeTruthy();
      expect(await authorizeVisitor(visitor, 'read')).toBeNull();
      expect((await connection.query('SELECT 1 FROM chat_visitor_grants WHERE installation_id=$1 AND revoked_at IS NOT NULL', [visitor.installation])).rowCount).toBe(1);
    },
  );
});

describe.skipIf(!isolated)('private history sender', () => {
  const cursor = { revision: null, read: null, after: 0 };
  const page = { revision: 3, messages: [], read: 0, unread: false };

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('forwards only server-scoped claims and current ownership expectations', async () => {
    const visitor = await participant();
    const fetcher = vi.fn(async (_url: string, _config: RequestInit) => Response.json(page));
    vi.stubGlobal('fetch', fetcher);
    vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
    vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', '');

    expect(await visitorHistory(visitor, cursor)).toBeNull();

    vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
    vi.stubEnv('INTERNAL_API_SECRET', 'a'.repeat(64));

    expect(await visitorHistory(visitor, cursor)).toBeNull();

    vi.stubEnv('INTERNAL_API_SECRET', 'b'.repeat(64));
    vi.stubEnv('CORE_BASE_URL', 'https://other.example.org');

    expect(await visitorHistory(visitor, cursor)).toBeNull();

    vi.stubEnv('CORE_BASE_URL', 'https://core:8000');

    expect(await visitorHistory(visitor, { ...cursor, read: 1 })).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
    expect(await visitorHistory(visitor, cursor)).toEqual(page);

    const [url, config] = fetcher.mock.calls[0]!;

    expect(url).toBe('https://core:8000/api/conversations/history');
    expect(config.redirect).toBe('error');
    expect(config.cache).toBe('no-store');
    expect(config.signal).toBeInstanceOf(AbortSignal);

    const payload = JSON.parse(String(config.body));

    expect(Object.keys(payload).sort()).toEqual(['actor', 'after', 'conversation', 'deadline', 'issued', 'organization', 'read', 'revision']);
    expect(payload.organization).toBe(1);
    expect(payload.revision).toBeNull();
    expect(payload.deadline - payload.issued).toBe(2000);
    expect(JSON.stringify(config).includes(visitor.token)).toBe(false);
    expect(await visitorHistory(visitor, { ...cursor, revision: 2 })).toBeNull();

    await connection.query('UPDATE chat_installations SET revision=gen_random_uuid() WHERE id=$1', [visitor.installation]);

    expect(await visitorHistory(visitor, cursor)).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('holds authorization through a lost response and suppresses delayed disclosure', async () => {
    const visitor = await participant();
    vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
    vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.stubGlobal('fetch', vi.fn(async () => {
      started();
      throw new Error('lost');
    }));
    const pending = visitorHistory(visitor, cursor);
    await waiting;
    const revoke = authorizeVisitor(visitor, 'revoke');

    expect(await Promise.race([revoke, new Promise(resolve => setTimeout(resolve, 50, 'waiting'))])).toBe('waiting');
    expect(await pending).toBeNull();
    expect(await revoke).toBeTruthy();
    expect(await visitorHistory(visitor, cursor)).toBeNull();
  });

  it('withholds history when commit acknowledgement outlives authorization', async () => {
    const visitor = await participant();
    vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
    vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(page)));
    let delayed = false;
    connection.once('acquire', (client) => {
      const original = client.query;
      client.query = new Proxy(original, {
        apply(target, context, args) {
          const result = Reflect.apply(target, context, args);
          if (args[0] !== 'COMMIT') {
            return result;
          }
          client.query = original;
          return Promise.resolve(result).then(async (ack) => {
            delayed = true;
            await new Promise(resolve => setTimeout(resolve, 2100));
            return ack;
          });
        },
      });
    });

    expect(await visitorHistory(visitor, cursor)).toBeNull();
    expect(delayed).toBe(true);
    expect(await visitorHistory(visitor, cursor)).toEqual(page);
  });

  it('suppresses late or malformed pages', async () => {
    const visitor = await participant();
    await connection.query('UPDATE chat_visitor_grants SET expires_at=clock_timestamp()+interval \'200 ms\' WHERE installation_id=$1', [visitor.installation]);
    vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
    vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
    vi.stubGlobal('fetch', vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 300));
      return Response.json(page);
    }));

    expect(await visitorHistory(visitor, cursor)).toBeNull();

    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...page, private: true })));

    expect(await visitorHistory(await participant(), cursor)).toBeNull();
  });
});

describe.skipIf(!isolated)('ordinary visitor send', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  function configure() {
    vi.stubEnv('DIALOGCART_LOCAL_DEVELOPMENT', '1');
    vi.stubEnv('DIALOGCART_LOCAL_CHAT_ORG', '1');
    vi.stubEnv('CORE_BASE_URL', 'http://127.0.0.1:8312');
    vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
    return { text: 'What times are available?', revision: null, retry: randomUUID() };
  }

  async function usage(installation: string) {
    return (await connection.query(`
      SELECT coalesce(sum(consumed),0)::int AS total FROM chat_usage
      WHERE installation_id=$1 AND capability='inference'`, [installation])).rows[0].total;
  }

  it('requires consent and charges no inference on local denial', async () => {
    const site = await install();

    expect(await issueVisitor(site, false)).toBeNull();
    expect((await connection.query('SELECT 1 FROM chat_visitor_grants WHERE installation_id=$1', [site.installation])).rowCount).toBe(0);

    const visitor = await participant();
    const cmd = configure();
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);

    expect(await sendVisitor(visitor, { ...cmd, text: 'x'.repeat(4097) })).toBeNull();
    expect(await sendVisitor({ ...visitor, token: '0'.repeat(64) }, cmd)).toBeNull();

    vi.stubEnv('DIALOGCART_LOCAL_CHAT_ORG', '');

    expect(await sendVisitor(visitor, cmd)).toBeNull();

    vi.stubEnv('DIALOGCART_LOCAL_CHAT_ORG', '1');
    await authorizeVisitor(visitor, 'revoke');

    expect(await sendVisitor(visitor, cmd)).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
    expect(await usage(visitor.installation)).toBe(0);
  });

  it('releases the installation when a visitor grant is blocked', async () => {
    const visitor = await participant();
    const second = await issueVisitor(visitor, true);
    const target = await authorizeVisitor(visitor, 'read');
    if (!second || !target) {
      throw new Error('Missing test grants');
    }
    const cmd = configure();
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    const lock = await connection.connect();
    try {
      await lock.query('BEGIN');
      await lock.query('SELECT 1 FROM chat_visitor_grants WHERE actor_id=$1 FOR UPDATE', [target.actorId]);
      const blocked = expect(sendVisitor(visitor, cmd)).rejects.toThrow('Visitor admission unavailable');
      await lock.query('SELECT pg_sleep(0.15)');
      const revoked = authorizeVisitor({ ...visitor, token: second.token }, 'revoke');
      await blocked;

      expect(await revoked).toBeTruthy();
      expect(fetcher).not.toHaveBeenCalled();
      expect(await usage(visitor.installation)).toBe(0);
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }
  });

  it('rolls back reservations if authorization expires waiting on quota', async () => {
    const visitor = await participant();
    const cmd = configure();
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    const lock = await connection.connect();
    try {
      await lock.query('UPDATE chat_visitor_grants SET expires_at=clock_timestamp()+interval \'350 ms\' WHERE installation_id=$1', [visitor.installation]);
      await lock.query('BEGIN');
      await lock.query('LOCK TABLE chat_usage IN SHARE MODE');
      const pending = sendVisitor(visitor, cmd);
      await lock.query('SELECT pg_sleep(0.55)');
      await lock.query('COMMIT');

      expect(await pending).toBeNull();
      expect(fetcher).not.toHaveBeenCalled();
      expect(await usage(visitor.installation)).toBe(0);

      const inputs = await lock.query('SELECT sum(consumed)::int AS total FROM chat_usage WHERE installation_id=$1 AND capability=\'input\'', [visitor.installation]);

      expect(inputs.rows[0].total).toBe(1);
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }
  });

  it('retains the independent reservation after a dropped transport and rollback', async () => {
    const visitor = await participant();
    const cmd = configure();
    await connection.query('UPDATE chat_visitor_grants SET expires_at=clock_timestamp()+interval \'600 ms\' WHERE installation_id=$1', [visitor.installation]);
    const fetcher = vi.fn(async () => {
      throw new Error('connection lost');
    });
    vi.stubGlobal('fetch', fetcher);

    expect(await sendVisitor(visitor, cmd)).toBeNull();
    expect(fetcher).toHaveBeenCalledOnce();
    expect(await usage(visitor.installation)).toBe(1);
  });

  it('bounds valid requests before sending only authenticated ordinary scope', async () => {
    const visitor = await participant();
    const cmd = configure();
    const receipt = { revision: 1, input: 1, reply: 2 };
    const fetcher = vi.fn(async (_url: string, _config: RequestInit) => Response.json(receipt));
    vi.stubGlobal('fetch', fetcher);

    expect(await sendVisitor(visitor, cmd)).toEqual(receipt);

    const [url, config] = fetcher.mock.calls[0]!;

    expect(url).toBe('http://127.0.0.1:8312/api/conversations/send');

    const body = JSON.parse(String(config.body));

    expect(body).toMatchObject({ ...cmd, organization: 1, purpose: 'ordinary-v1' });
    expect(config.body).not.toContain(visitor.token);
    expect(await usage(visitor.installation)).toBe(1);

    await connection.query(`
      INSERT INTO chat_usage (organization_id,installation_id,capability,window_start,consumed)
      SELECT 1,$1,'inference',date_trunc('minute',now())+n*interval '1 minute',30
      FROM generate_series(0,1) n ON CONFLICT (organization_id,installation_id,capability,window_start)
      DO UPDATE SET consumed=excluded.consumed`, [visitor.installation]);

    expect(await sendVisitor(visitor, cmd)).toBeNull();
    expect(fetcher).toHaveBeenCalledOnce();
  });
});

const auth = vi.hoisted(() => vi.fn());
vi.mock('@clerk/nextjs/server', () => ({ auth }));

async function administrator() {
  const userId = randomUUID();
  const orgId = randomUUID();
  await connection.query('UPDATE organizations SET clerk_org_id=$1 WHERE id=1', [orgId]);
  await connection.query('INSERT INTO organization_members(organization_id,clerk_user_id,role) VALUES(1,$1,\'owner\')', [userId]);
  const actor = { userId, orgId, orgRole: 'org:admin' };
  auth.mockResolvedValue(actor);
  return actor;
}

describe.skipIf(!isolated)('installation administration', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    auth.mockReset();
  });

  it('requires active Clerk and local administrator membership even for preview', async () => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    const actor = await administrator();
    const member = randomUUID();
    await connection.query('INSERT INTO organization_members(organization_id,clerk_user_id,role) VALUES(1,$1,\'member\')', [member]);
    const preview = { action: 'preview' as const, origin: `https://${randomUUID()}.example.org` };
    for (const claims of [{ userId: null }, { orgId: null }, { orgRole: 'org:member' }, { userId: member }, { userId: randomUUID() }, { orgId: randomUUID() }]) {
      auth.mockResolvedValueOnce({ ...actor, ...claims });

      expect(await manageInstallation(preview)).toBeNull();
    }

    expect((await connection.query('SELECT 1 FROM chat_installations WHERE origin=$1', [preview.origin])).rowCount).toBe(0);
    expect(await manageInstallation({ ...preview, origin: `${preview.origin}/` })).toBeNull();

    const forged = { ...preview, enabled: true, organizationId: 2 };

    expect(await manageInstallation(forged)).toBeNull();

    const [first, second] = await Promise.all([manageInstallation(preview), manageInstallation(preview)]);

    expect(first).toEqual(second);
    expect(first).toMatchObject({ enabled: false, verified: false });
    expect(await issueVisitor(first!, true)).toBeNull();
    expect((await connection.query('SELECT 1 FROM chat_usage WHERE installation_id=$1', [first!.installation])).rowCount).toBe(0);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rolls back blocked revocation and disables exactly one generation across racing grants', async () => {
    const actor = await administrator();
    const visitor = await participant();
    const { origin, installation } = visitor;
    const existing = await manageInstallation({ action: 'preview', origin });

    expect(existing).toMatchObject({ enabled: true, verified: true, installation });

    const command = { action: 'disable' as const, origin, installation, revision: existing!.revision };
    const other = randomUUID();
    await connection.query('UPDATE organizations SET clerk_org_id=$1 WHERE id=2', [other]);
    await connection.query('INSERT INTO organization_members(organization_id,clerk_user_id,role) VALUES(2,$1,\'admin\')', [actor.userId]);
    auth.mockResolvedValueOnce({ ...actor, orgId: other });
    const foreign = await manageInstallation({ action: 'preview', origin });

    expect(foreign?.installation).not.toEqual(installation);

    auth.mockResolvedValueOnce({ ...actor, orgId: other });

    expect(await manageInstallation(command)).toBeNull();

    const snapshot = async () => (await connection.query(`
      SELECT i.revision,i.enabled,i.verified_at,g.revoked_at,u.consumed
      FROM chat_installations i JOIN chat_visitor_grants g ON i.id=g.installation_id AND i.organization_id=g.organization_id
      JOIN chat_usage u ON i.id=u.installation_id AND i.organization_id=u.organization_id WHERE i.organization_id=1 AND i.id=$1`, [installation])).rows;
    const original = await snapshot();

    expect(original).toHaveLength(1);

    const blocker = await connection.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM chat_visitor_grants WHERE installation_id=$1 FOR UPDATE', [installation]);

      await expect(manageInstallation(command)).rejects.toThrow('Installation unavailable');
      expect(await snapshot()).toEqual(original);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    const [disabled] = await Promise.all([manageInstallation(command), issueVisitor(visitor, true)]);

    expect(disabled).toMatchObject({ enabled: false, verified: false });
    expect(disabled!.revision).not.toEqual(command.revision);
    expect(await manageInstallation(command)).toBeNull();
    expect(await authorizeVisitor(visitor, 'read')).toBeNull();
    expect(await issueVisitor(visitor, true)).toBeNull();
    expect(await manageInstallation({ action: 'preview', origin })).toEqual(disabled);

    auth.mockResolvedValueOnce({ ...actor, orgId: other });

    expect(await manageInstallation({ action: 'preview', origin })).toEqual(foreign);

    const records = await snapshot();

    expect(records.length).toBeGreaterThan(0);
    expect(records.every(row => row.revoked_at && row.consumed >= 1)).toBe(true);
  });
});

describe.skipIf(!isolated)('installation revocation scope', () => {
  it('retires prior and current grants without affecting another tenant sharing the site UUID or resetting quotas', async () => {
    await administrator();
    const old = await participant();
    const { installation, origin } = old;
    await connection.query('UPDATE chat_installations SET revision=gen_random_uuid() WHERE organization_id=1 AND id=$1', [installation]);
    const current = await issueVisitor(old, true);
    const foreign = { installation, origin: `https://${randomUUID()}.example.org` };
    await connection.query(`
      INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at)
      VALUES (2,$1,$2,true,now())`, [installation, foreign.origin]);
    const active = await issueVisitor(foreign, true);

    expect(current?.organizationId).toBe(1);
    expect(active?.organizationId).toBe(2);

    const usage = async () => (await connection.query('SELECT * FROM chat_usage WHERE installation_id=$1 ORDER BY organization_id,window_start', [installation])).rows;
    const before = await usage();
    const site = await manageInstallation({ action: 'preview', origin });

    expect(await manageInstallation({ action: 'disable', installation, origin, revision: site!.revision })).toMatchObject({ enabled: false });
    expect(await usage()).toEqual(before);
    expect((await connection.query(`
      SELECT organization_id, revoked_at IS NOT NULL AS revoked FROM chat_visitor_grants
      WHERE installation_id=$1 ORDER BY organization_id`, [installation])).rows).toEqual([
      { organization_id: 1, revoked: true },
      { organization_id: 1, revoked: true },
      { organization_id: 2, revoked: false },
    ]);
    expect(await authorizeVisitor({ ...foreign, token: active!.token }, 'read')).toMatchObject({ organizationId: 2 });
  });
});

describe.skipIf(!isolated)('restricted chat audit', () => {
  it('keeps audit history inaccessible to the runtime', async () => {
    await expect(connection.query('SELECT metadata FROM audit_logs')).rejects.toMatchObject({ code: '42501' });
    await expect(connection.query('DELETE FROM audit_logs WHERE false')).rejects.toMatchObject({ code: '42501' });
    await expect(connection.query('UPDATE audit_logs SET metadata=metadata WHERE false')).rejects.toMatchObject({ code: '42501' });
  });
});

describe.skipIf(!isolated)('ordinary visitor credential replacement', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  async function scoped() {
    const visitor = await participant();
    const grant = await authorizeVisitor(visitor, 'read');
    if (!grant) {
      throw new Error('Missing fixture grant');
    }
    return { visitor, grant };
  }

  it('retains one scope and deadline across tabs and denies stale work', async () => {
    const { visitor, grant } = await scoped();
    const foreign = { installation: visitor.installation, origin: 'https://other.example.org' };
    await connection.query(`INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at)
      VALUES (2,$1,$2,true,now())`, [foreign.installation, foreign.origin]);
    const second = await issueVisitor(foreign, true);
    const other = { ...foreign, token: second!.token };
    const snapshot = async () => (await connection.query(`
      SELECT organization_id,installation_id,installation_revision,actor_id,conversation_id,issued_at,expires_at,revoked_at
      FROM chat_visitor_grants WHERE installation_id=$1 ORDER BY organization_id`, [visitor.installation])).rows;
    const before = await snapshot();
    for (const change of [{ organizationId: 2 }, { conversationId: randomUUID() }, { actorId: randomUUID() }, { revision: randomUUID() }, { customerId: 1 }]) {
      expect(await replaceVisitorCredential(visitor, { ...grant, ...change })).toBeNull();
    }

    expect(await replaceVisitorCredential(other, grant)).toBeNull();
    expect(await authorizeVisitor(visitor, 'rotate' as never)).toBeNull();

    const rotate = () => replaceVisitorCredential(visitor, grant);
    const results = (await Promise.all([rotate(), rotate()])).filter(value => !!value);

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject(grant);
    expect(results[0]).not.toHaveProperty('customerId');
    expect(results[0]!.token).not.toEqual(visitor.token);
    expect(await snapshot()).toEqual(before);
    expect(await rotate()).toBeNull();
    expect(await authorizeVisitor(other, 'read')).toMatchObject({ organizationId: 2 });

    const current = { ...visitor, token: results[0]!.token };

    expect(await authorizeVisitor(current, 'read')).toEqual(grant);

    const page = { revision: 1, messages: [], read: 0, unread: false };
    const fetcher = vi.fn(async (_url: string, _config: RequestInit) => Response.json(page));
    vi.stubGlobal('fetch', fetcher);
    vi.stubEnv('DIALOGCART_LOCAL_DEVELOPMENT', '1');
    vi.stubEnv('DIALOGCART_LOCAL_CHAT_ORG', '1');
    vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
    vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
    const cursor = { revision: 1, read: null, after: 0 };

    expect(await visitorHistory(visitor, cursor)).toBeNull();
    expect(await sendVisitor(visitor, { revision: 1, text: 'hello', retry: randomUUID() })).toBeNull();

    for (const action of ['inference', 'email', 'referral', 'read', 'revoke'] as const) {
      expect(await authorizeVisitor(visitor, action)).toBeNull();
    }

    expect(fetcher).not.toHaveBeenCalled();
    expect(await visitorHistory(current, cursor)).toEqual(page);
    expect(JSON.parse(String(fetcher.mock.calls[0]![1].body))).toMatchObject({
      organization: 1,
      actor: grant.actorId,
      conversation: grant.conversationId,
    });
  });

  it.each(['disabled', 'revoked', 'expired'])('rejects %s grants', async (condition) => {
    const { visitor, grant } = await scoped();
    if (condition === 'disabled') {
      await administrator();

      expect(await manageInstallation({ action: 'disable', installation: visitor.installation, origin: visitor.origin, revision: grant.revision })).toMatchObject({ enabled: false });
    } else if (condition === 'revoked') {
      await authorizeVisitor(visitor, 'revoke');
    } else {
      await connection.query('UPDATE chat_visitor_grants SET issued_at=now()-interval \'2 hours\',expires_at=now()-interval \'1 hour\' WHERE actor_id=$1', [grant.actorId]);
    }

    expect(await replaceVisitorCredential(visitor, grant)).toBeNull();
  });

  it.each(['delayed', 'lost'])('withholds the successor on %s commit acknowledgement', async (mode) => {
    const { visitor, grant } = await scoped();
    if (mode === 'delayed') {
      await connection.query('UPDATE chat_visitor_grants SET expires_at=clock_timestamp()+interval \'500 ms\' WHERE actor_id=$1', [grant.actorId]);
    }
    let committed = false;
    connection.once('acquire', (client) => {
      const original = client.query;
      client.query = new Proxy(original, {
        apply(target, context, args) {
          const result = Reflect.apply(target, context, args);
          if (args[0] !== 'COMMIT') {
            return result;
          }
          client.query = original;
          return Promise.resolve(result).then(async (ack) => {
            committed = true;
            if (mode === 'lost') {
              throw new Error('ack lost');
            }
            await new Promise(resolve => setTimeout(resolve, 600));
            return ack;
          });
        },
      });
    });
    const attempt = replaceVisitorCredential(visitor, grant);
    if (mode === 'lost') {
      await expect(attempt).rejects.toThrow('Visitor admission unavailable');
    } else {
      expect(await attempt).toBeNull();
    }

    expect(committed).toBe(true);
    expect(await authorizeVisitor(visitor, 'read')).toBeNull();
  });
});
