import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { NextRequest } from 'next/server';
import { Client } from 'pg';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { POST as audioPost } from '@/app/api/chat/audio/route';
import { connection } from '@/libs/DB';
import { associateCustomer, audioVisitor, authorizeVisitor, ChatLimit, claimAudio, controlVisitor, issueVisitor, listInstallations, manageInstallation, replaceVisitorCredential, sendVisitor, upgradeVisitor, verifiedHistory, visitorHistory, widgetHistory, withdrawAssociation } from '@/services/chatAdmission';
import { frame, frameReader } from '@/services/chatFrame';
import { sessionDigests } from '@/services/customerBinding';

const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && process.env.DB_NAME === 'dialogcart_test_chat' && process.env.DB_HOST?.startsWith('/');

process.env.CUSTOMER_IDENTITY_KEY_ID = 'k1';
process.env.CUSTOMER_IDENTITY_DIGEST_KEY = Buffer.alloc(32, 7).toString('base64url');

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
    expect(scope).not.toHaveProperty('bindingId');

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
  // ADR-012: an organization with no capability row has both disabled, and history says so.
  // ADR-012 5A: an unlisted tenant also has no Return.
  const shown = { ...page, takeover: false, enquiry: false, return: false };

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each([['off', '', '', true], ['malformed', '1,x', '', true], ['draining', '', '1', true], ['on', '1', '', false]] as const)(
    'ADR-012 5A: with the tenant %s, a chat Core reports as staff-held offers Return only when on',
    async (_, on, drain, hidden) => {
      const visitor = await participant();
      vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
      vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
      vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', on);
      vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', drain);
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...page, control: 'joined' })));
      const result = await widgetHistory(visitor, cursor);

      expect(result).toMatchObject({ control: 'joined' });
      expect('return' in result!).toBe(hidden);
    },
  );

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
    expect(await visitorHistory(visitor, cursor)).toEqual({ ...shown, others: expect.stringMatching(/^[\da-f]{64}$/) });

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
    expect(await visitorHistory(visitor, cursor)).toEqual({ ...shown, others: expect.stringMatching(/^[\da-f]{64}$/) });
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

  async function allowTakeover() {
    await connection.query('INSERT INTO chat_categories(organization_id,categories,takeover_enabled) VALUES(1,\'[]\',true)');
    // The application role may not delete the row; the fixture owner restores the absent state.
    onTestFinished(async () => {
      const owner = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.CHAT_FIXTURE_USER, database: 'dialogcart_test_chat' });
      await owner.connect();
      await owner.query('DELETE FROM chat_categories WHERE organization_id=1');
      await owner.end();
    });
  }

  it('locks authority until uncertain control settlement and never charges inference', async () => {
    await allowTakeover();
    const visitor = await participant();
    configure();
    const control = { action: 'takeover' as const, revision: 1, seen: 2, retry: randomUUID() };
    const send = vi.fn(async (_url: string, _request: RequestInit) => Response.json({ revision: 2, ordinal: 3 }));
    vi.stubGlobal('fetch', send);
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '2');

    expect(await controlVisitor(visitor, control)).toBeNull();

    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1');

    expect(await controlVisitor(visitor, { ...control, seen: 0 })).toBeNull();
    expect(send).not.toHaveBeenCalled();
    expect(await controlVisitor(visitor, control)).toEqual({ revision: 2, ordinal: 3 });

    const [url, options] = send.mock.calls[0]!;

    expect(url).toBe('http://127.0.0.1:8312/api/conversations/history');

    const payload = JSON.parse(String(options.body));

    expect(payload.control.retry).toBe(control.retry);
    expect(payload.deadline - payload.issued).toBe(2000);
    expect(payload.control.expires).toBeGreaterThan(payload.deadline);

    let denied = false;
    send.mockImplementationOnce(async () => {
      const other = await connection.connect();
      try {
        await other.query('BEGIN');
        await other.query('SELECT 1 FROM chat_visitor_grants WHERE installation_id=$1 FOR UPDATE NOWAIT', [visitor.installation]);
      } catch (error) {
        denied = (error as { code: string }).code === '55P03';
      } finally {
        await other.query('ROLLBACK');
        other.release();
      }
      throw new Error('lost');
    });
    const before = Date.now();

    await expect(controlVisitor(visitor, control)).rejects.toThrow('Visitor admission unavailable');
    expect(denied).toBe(true);
    expect(Date.now() - before).toBeGreaterThanOrEqual(1900);
    expect(await usage(visitor.installation)).toBe(0);
    expect((await connection.query('SELECT sum(consumed)::int AS n FROM chat_usage WHERE installation_id=$1 AND capability=\'referral\'', [visitor.installation])).rows[0].n).toBe(2);
  });

  it('refuses a new customer takeover while the business has it disabled, without dispatch or referral', async () => {
    const visitor = await participant();
    configure();
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1');
    let during: (() => Promise<void>) | undefined;
    const send = vi.fn(async (_url: string, config: RequestInit) => {
      await during?.();
      return Response.json({ revision: JSON.parse(String(config.body)).control.action === 'message' ? 1 : 2, ordinal: 3 });
    });
    vi.stubGlobal('fetch', send);
    const referrals = async () => (await connection.query('SELECT coalesce(sum(consumed),0)::int AS n FROM chat_usage WHERE installation_id=$1 AND capability=\'referral\'', [visitor.installation])).rows[0].n;
    const current = { revision: 1, seen: 2 };
    const takeover = { ...current, action: 'takeover' as const, retry: randomUUID() };

    // No capability row: disabled by default.
    expect(await controlVisitor(visitor, takeover)).toBeNull();
    expect(send).not.toHaveBeenCalled();
    expect(await referrals()).toBe(0);

    // Work already with a person still finishes.
    expect(await controlVisitor(visitor, { ...current, action: 'message', text: 'Hello', retry: randomUUID() })).toEqual({ revision: 1, ordinal: 3 });
    expect(await controlVisitor(visitor, { ...current, action: 'return', retry: randomUUID() })).toEqual({ revision: 2, ordinal: 3 });

    await allowTakeover();
    let free: boolean | undefined;
    during = async () => {
      // An admin disable takes this lock exclusively, so it waits for the takeover in flight.
      free = (await connection.query('SELECT pg_try_advisory_xact_lock(11007, 1) AS free')).rows[0].free;
    };

    expect(await controlVisitor(visitor, takeover)).toEqual({ revision: 2, ordinal: 3 });
    expect(free).toBe(false);

    during = undefined;
    const admin = await connection.connect();
    try {
      // Disable first: the takeover waits for it to commit, then is refused.
      await admin.query('BEGIN');
      await admin.query('SELECT pg_advisory_xact_lock(11007, 1)');
      await admin.query('UPDATE chat_categories SET takeover_enabled=false WHERE organization_id=1');
      const before = [send.mock.calls.length, await referrals()];
      const pending = controlVisitor(visitor, { ...takeover, retry: randomUUID() });
      await admin.query('SELECT pg_sleep(0.15)');
      await admin.query('COMMIT');

      expect(await pending).toBeNull();
      // A retry of the committed takeover is refused too.
      expect(await controlVisitor(visitor, takeover)).toBeNull();
      expect([send.mock.calls.length, await referrals()]).toEqual(before);
    } finally {
      await admin.query('ROLLBACK');
      admin.release();
    }
  });

  const local = { LOCAL_DEVELOPMENT: '1', LOCAL_CHAT_ORG: '1' };
  const none = { send: false, takeover: false, message: false, back: false };
  const all = { send: true, takeover: true, message: true, back: true };
  const ordinary = { ...none, send: true };
  const draining = { ...ordinary, message: true };

  it.each<[string, Record<string, string>, typeof all, boolean]>([
    ['listed', { ASSISTANCE_TENANTS: '1' }, all, true],
    ['listed in production', { ASSISTANCE_TENANTS: '1', NODE_ENV: 'production' }, all, true],
    ['draining', { ASSISTANCE_DRAIN_TENANTS: '1' }, draining, false],
    ['in both lists with local settings', { ASSISTANCE_TENANTS: '1', ASSISTANCE_DRAIN_TENANTS: '1', ...local }, draining, false],
    ['unlisted', { ASSISTANCE_TENANTS: '2' }, ordinary, false],
    ['unlisted with local settings', { ASSISTANCE_TENANTS: '2', ...local }, ordinary, false],
    ['malformed list', { ASSISTANCE_TENANTS: '1,x', ...local }, ordinary, false],
    ['malformed drain list', { ASSISTANCE_TENANTS: '1', ASSISTANCE_DRAIN_TENANTS: '0', ...local }, ordinary, false],
    ['local organization without the local flag', { LOCAL_CHAT_ORG: '1' }, ordinary, false],
    ['local settings for another organization', { ...local, LOCAL_CHAT_ORG: '2' }, ordinary, false],
    ['local settings in production', { ...local, NODE_ENV: 'production' }, ordinary, false],
  ])('admits by tenant policy: %s', async (_name, env, expected, assisted) => {
    await allowTakeover();
    for (const key of ['ASSISTANCE_TENANTS', 'ASSISTANCE_DRAIN_TENANTS', 'LOCAL_DEVELOPMENT', 'LOCAL_CHAT_ORG', 'NODE_ENV']) {
      const name = key === 'NODE_ENV' ? key : `DIALOGCART_${key}`;
      vi.stubEnv(name, env[key] ?? (key === 'NODE_ENV' ? 'test' : ''));
    }
    vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
    vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
    let categorised: boolean | undefined;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, config: RequestInit) => {
      const payload = JSON.parse(String(config.body));
      if (!payload.control) {
        categorised = 'assistance_categories' in payload;
        return Response.json({ revision: 1, input: 1, reply: 2 });
      }
      return Response.json({ revision: payload.control.action === 'message' ? 1 : 2, ordinal: 3 });
    }));
    const attempt = async (run: (visitor: Awaited<ReturnType<typeof participant>>) => Promise<unknown>) => !!await run(await participant());
    const control = { revision: 1, seen: 2 };

    expect({
      send: await attempt(visitor => sendVisitor(visitor, { text: 'Hello', revision: null, retry: randomUUID() })),
      takeover: await attempt(visitor => controlVisitor(visitor, { ...control, action: 'takeover', retry: randomUUID() })),
      message: await attempt(visitor => controlVisitor(visitor, { ...control, action: 'message', text: 'Hello', retry: randomUUID() })),
      back: await attempt(visitor => controlVisitor(visitor, { ...control, action: 'return', retry: randomUUID() })),
    }).toEqual(expected);
    expect(categorised).toBe(expected.send ? assisted : undefined);
  });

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

  it('locks the category projection and debits both referral positions atomically', async () => {
    const visitor = await participant();
    const cmd = configure();
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1');
    const category = { id: randomUUID(), name: 'Access', description: 'Entry questions' };
    await connection.query('INSERT INTO chat_categories(organization_id,categories) VALUES(1,$1)', [JSON.stringify([{ ...category, members: ['private-member'] }])]);
    const receipt = { revision: 1, input: 1, reply: 2 };
    const fetcher = vi.fn(async (_url: string, config: RequestInit) => {
      const probe = await connection.query('SELECT pg_try_advisory_xact_lock(11007, 1) AS acquired');

      expect(probe.rows[0].acquired).toBe(false);
      expect(JSON.parse(String(config.body)).assistance_categories).toEqual([category]);
      // ADR-012 1E: an existing row without explicit flags sends both disabled.
      expect(JSON.parse(String(config.body)).human_interaction).toEqual({ enquiry_enabled: false, takeover_enabled: false });
      expect(config.body).not.toContain('private-member');

      return Response.json(receipt);
    });
    vi.stubGlobal('fetch', fetcher);
    const fill = (n: number) => connection.query(`
      INSERT INTO chat_usage (organization_id,installation_id,capability,window_start,consumed)
      SELECT 1,$1,'referral',date_trunc('minute',now())+i*interval '1 minute',$2::int
      FROM generate_series(0,1) i ON CONFLICT (organization_id,installation_id,capability,window_start)
      DO UPDATE SET consumed=excluded.consumed`, [visitor.installation, n]);
    await fill(9);

    expect(await sendVisitor(visitor, cmd)).toBeNull();
    expect(await usage(visitor.installation)).toBe(0);
    expect(fetcher).not.toHaveBeenCalled();

    await fill(8);

    expect(await sendVisitor(visitor, cmd)).toEqual(receipt);
    expect(await usage(visitor.installation)).toBe(1);
    expect((await connection.query('SELECT sum(consumed)::int AS total FROM chat_usage WHERE installation_id=$1 AND capability=\'referral\'', [visitor.installation])).rows[0].total).toBe(18);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it.each([['beauty_and_wellness', 'service'], ['hospitality', 'reservation']])('sends capability flags with categories for a %s (%s domain) business', async (businessCategory) => {
    const visitor = await participant();
    const cmd = configure();
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1');
    await connection.query('UPDATE organizations SET business_category_id=$1 WHERE id=1', [businessCategory]);
    const sent: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, config: RequestInit) => {
      const body = JSON.parse(String(config.body));

      expect(Object.keys(body).sort()).toEqual(['actor', 'assistance_categories', 'conversation', 'deadline', 'expires', 'human_interaction', 'issued', 'organization', 'purpose', 'retry', 'revision', 'text']);

      sent.push(body.human_interaction);
      return Response.json({ revision: 1, input: 1, reply: 2 });
    }));
    // Each stored combination is sent as stored (absent row => disabled: chatCapabilities.db.test.ts).
    for (const [enquiry, takeover] of [[false, false], [true, false], [false, true], [true, true]]) {
      await connection.query('INSERT INTO chat_categories(organization_id,categories,enquiry_enabled,takeover_enabled) VALUES(1,\'[]\',$1,$2) ON CONFLICT (organization_id) DO UPDATE SET enquiry_enabled=$1,takeover_enabled=$2', [enquiry, takeover]);

      expect(await sendVisitor(visitor, { ...cmd, retry: randomUUID(), contact_phone: '+447700900003' })).toBeTruthy();
    }
    await connection.query('UPDATE chat_categories SET enquiry_enabled=false,takeover_enabled=false WHERE organization_id=1');
    await connection.query('UPDATE organizations SET business_category_id=NULL WHERE id=1');

    expect(sent).toEqual([
      { enquiry_enabled: false, takeover_enabled: false },
      { enquiry_enabled: true, takeover_enabled: false },
      { enquiry_enabled: false, takeover_enabled: true },
      { enquiry_enabled: true, takeover_enabled: true },
    ]);
  });

  it('withholds oversized catalog hints while preserving both referral debits', async () => {
    const visitor = await participant();
    const cmd = { ...configure(), text: 'a'.repeat(4096) };
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1');
    const items = Array.from({ length: 16 }, (_, i) => ({ id: randomUUID(), name: '界'.repeat(58) + i, description: '界'.repeat(240), members: [] }));
    await connection.query('INSERT INTO chat_categories(organization_id,categories,enquiry_enabled) VALUES(1,$1,true) ON CONFLICT (organization_id) DO UPDATE SET categories=$1,enquiry_enabled=true', [JSON.stringify(items)]);
    const receipt = { revision: 1, input: 1, reply: 2 };
    const fetcher = vi.fn(async (_url: string, config: RequestInit) => {
      expect(JSON.parse(String(config.body)).assistance_categories).toEqual([]);
      // The oversize fallback withholds only the catalog hints, never the capability flags.
      expect(JSON.parse(String(config.body)).human_interaction).toEqual({ enquiry_enabled: true, takeover_enabled: false });
      expect(String(config.body).length).toBeLessThanOrEqual(16384);

      return Response.json(receipt);
    });
    vi.stubGlobal('fetch', fetcher);

    expect(await sendVisitor(visitor, cmd)).toEqual(receipt);
    expect(await usage(visitor.installation)).toBe(1);
    expect((await connection.query('SELECT sum(consumed)::int AS total FROM chat_usage WHERE installation_id=$1 AND capability=\'referral\'', [visitor.installation])).rows[0].total).toBe(2);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('bounds valid requests before sending only authenticated ordinary scope', async () => {
    const visitor = await participant();
    const cmd = configure();
    const receipt = { revision: 1, input: 1, reply: 2 };
    const fetcher = vi.fn(async (_url: string, _config: RequestInit) => Response.json(receipt));
    vi.stubGlobal('fetch', fetcher);

    expect(await sendVisitor(visitor, { ...cmd, contact_phone: '+447700900003' })).toEqual(receipt);

    const [url, config] = fetcher.mock.calls[0]!;

    expect(url).toBe('http://127.0.0.1:8312/api/conversations/send');

    const body = JSON.parse(String(config.body));

    expect(body).toMatchObject({ ...cmd, organization: 1, purpose: 'ordinary-v1', sign_in_available: false });
    expect(Object.keys(body).sort()).toEqual(['actor', 'contact_phone', 'conversation', 'deadline', 'expires', 'issued', 'organization', 'purpose', 'retry', 'revision', 'sign_in_available', 'text']);
    expect(body).not.toHaveProperty('assistance_categories');
    expect(body).not.toHaveProperty('human_interaction');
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

  it('lists only the administrator\'s own websites, active first, and writes nothing', async () => {
    const actor = await administrator();
    const member = randomUUID();
    await connection.query('INSERT INTO organization_members(organization_id,clerk_user_id,role) VALUES(1,$1,\'member\')', [member]);
    const site = async (organization: number, prefix: string, enabled: boolean) => {
      const installation = randomUUID();
      const origin = `https://${prefix}-${installation}.example.org`;
      await connection.query(`
        INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at)
        VALUES ($1,$2,$3,$4,CASE WHEN $4 THEN now() END)`, [organization, installation, origin, enabled]);
      return { installation, origin };
    };
    const later = await site(1, 'b', false);
    const active = await site(1, 'z', true);
    const earlier = await site(1, 'a', false);
    const foreign = await site(2, 'a', true);
    const snapshot = async () => (await connection.query('SELECT * FROM chat_installations ORDER BY organization_id,id')).rows;
    const before = await snapshot();
    for (const claims of [{ userId: null }, { orgId: null }, { orgRole: 'org:member' }, { userId: member }, { userId: randomUUID() }, { orgId: randomUUID() }]) {
      auth.mockResolvedValueOnce({ ...actor, ...claims });

      expect(await listInstallations()).toBeNull();
    }

    const listed = (await listInstallations())!;
    const origins = listed.map(row => row.origin);

    expect(origins).not.toContain(foreign.origin);
    expect(listed.map(row => row.installation)).not.toContain(foreign.installation);
    expect(listed).toHaveLength(before.filter(row => row.organization_id === 1).length);
    expect(origins.filter(origin => [later, active, earlier].some(row => row.origin === origin)))
      .toEqual([active.origin, earlier.origin, later.origin]);
    expect(listed).toEqual([...listed].sort((a, b) => Number(b.enabled) - Number(a.enabled) || (a.origin < b.origin ? -1 : 1)));
    expect(listed.find(row => row.installation === active.installation)).toEqual({ ...active, revision: expect.any(String), enabled: true, verified: true });
    expect(await snapshot()).toEqual(before);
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
    for (const change of [{ organizationId: 2 }, { conversationId: randomUUID() }, { actorId: randomUUID() }, { revision: randomUUID() }, { bindingId: randomUUID() }]) {
      expect(await replaceVisitorCredential(visitor, { ...grant, ...change })).toBeNull();
    }

    expect(await replaceVisitorCredential(other, grant)).toBeNull();
    expect(await authorizeVisitor(visitor, 'rotate' as never)).toBeNull();

    const rotate = () => replaceVisitorCredential(visitor, grant);
    const results = (await Promise.all([rotate(), rotate()])).filter(value => !!value);

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject(grant);
    expect(results[0]).not.toHaveProperty('bindingId');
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
    expect(await visitorHistory(current, cursor)).toEqual({ ...page, takeover: false, enquiry: false, return: false, others: expect.stringMatching(/^[\da-f]{64}$/) });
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

describe.skipIf(!isolated)('verified ordinary history', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const cursor = { revision: 3, read: null, after: 0 };
  const history = { revision: 3, read: 1, unread: false, messages: [{ ordinal: 1, kind: 'visitor', body: 'text' }] };

  async function setup() {
    const visitor = await participant();
    const grant = await authorizeVisitor(visitor, 'read');
    if (!grant) {
      throw new Error('Expected scoped grant');
    }
    const ids = (await connection.query(`
      INSERT INTO customer_identity_bindings(organization_id,issuer,subject_digest,key_id)
      VALUES(1,'fixture',md5(random()::text),'k'),(1,'fixture',md5(random()::text),'k'),(2,'fixture',md5(random()::text),'k')
      RETURNING id`)).rows.map(row => row.id);
    const { installation, origin } = visitor;
    const proof = { ...grant, installation, origin, audience: 'dialogcart-web', purpose: 'ordinary-history', bindingId: ids[0], expires: Date.now() + 30000, account: { issuer: 'fixture', subject: 'subject' }, providerSessions: sessionDigests(1, 'fixture', 'subject', 'session') };
    vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
    vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
    const fetcher = vi.fn(async (_url: string, _config: RequestInit) => Response.json(history));
    vi.stubGlobal('fetch', fetcher);
    return { visitor, grant, proof, ids, fetcher };
  }

  it('keeps recovery metadata out of verified history', async () => {
    const { visitor, proof, fetcher } = await setup();
    const upgraded = await upgradeVisitor(visitor, () => proof);

    expect(Boolean(upgraded)).toBe(true);

    const successor = { ...visitor, ...upgraded };
    fetcher.mockImplementationOnce(async () => Response.json({
      ...history,
      pending: { retry: randomUUID(), input: 1 },
    }));

    // ADR-012 B2: an unreadable Core answer is an unknown outcome, not a refusal; nothing of it is returned.
    await expect(verifiedHistory(successor, cursor, () => proof)).rejects.toThrow('Visitor admission unavailable');
    expect(JSON.parse(String(fetcher.mock.calls[0]![1].body))).not.toHaveProperty('recover');
    expect(await verifiedHistory(successor, cursor, () => proof)).toEqual({ ...history, takeover: false, enquiry: false, return: false, others: expect.stringMatching(/^[\da-f]{64}$/) });
  });

  it('binds exactly one successor to fresh canonical evidence and the original ordinary cursor', async () => {
    const { visitor, grant, proof, ids, fetcher } = await setup();
    const verify = () => proof;
    const invalid = [{ purpose: 'protected' }, { bindingId: ids[2] }, { bindingId: randomUUID() }, { actorId: randomUUID() }, { conversationId: randomUUID() }, { revision: randomUUID() }, { expires: Date.now() - 1 }, { organizationId: 2 }, { installation: randomUUID() }, { origin: 'https://other.invalid' }, { audience: 'staff' }, { verified: true }];

    expect(await upgradeVisitor(visitor, proof as never)).toBeNull();
    expect(await upgradeVisitor(visitor, () => null)).toBeNull();
    expect(await upgradeVisitor(visitor, async () => proof)).toBeNull();

    for (const change of invalid) {
      expect(await upgradeVisitor(visitor, () => ({ ...proof, ...change }))).toBeNull();
    }
    const outcomes = await Promise.all([upgradeVisitor(visitor, verify), upgradeVisitor(visitor, verify)]);

    expect(outcomes.filter(Boolean)).toHaveLength(1);

    const upgrade = outcomes.find(Boolean)!;

    expect(Object.keys(upgrade)).toEqual(['token']);

    const successor = { ...visitor, ...upgrade };
    for (const credential of [visitor, successor]) {
      expect(await authorizeVisitor(credential, 'read')).toBeNull();
      expect(await replaceVisitorCredential(credential, grant)).toBeNull();
      expect(await visitorHistory(credential, cursor)).toBeNull();
    }

    expect(await verifiedHistory(visitor, cursor, verify)).toBeNull();
    // A read cursor is valid only together with the revision it was taken from.
    expect(await verifiedHistory(successor, { ...cursor, revision: null, read: 1 }, verify)).toBeNull();

    for (const change of [...invalid, { bindingId: ids[1] }]) {
      expect(await verifiedHistory(successor, cursor, () => ({ ...proof, ...change }))).toBeNull();
    }

    expect(fetcher).not.toHaveBeenCalled();
    expect(await verifiedHistory(successor, cursor, verify)).toEqual({ ...history, takeover: false, enquiry: false, return: false, others: expect.stringMatching(/^[\da-f]{64}$/) });

    const [, config] = fetcher.mock.calls[0]!;
    const payload = JSON.parse(String(config.body));

    expect(payload).toEqual({ organization: 1, actor: grant.actorId, conversation: grant.conversationId, issued: expect.any(Number), deadline: expect.any(Number), ...cursor });
    expect(payload.deadline).toBeLessThanOrEqual(proof.expires);

    let active = true;
    fetcher.mockImplementationOnce(async () => {
      active = false;
      return Response.json(history);
    });

    expect(await verifiedHistory(successor, cursor, () => active ? proof : null)).toBeNull();

    const short = { ...proof, expires: Date.now() + 300 };
    fetcher.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 400));
      return Response.json(history);
    });

    expect(await verifiedHistory(successor, cursor, () => short)).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(3);

    await administrator();

    expect(await manageInstallation({ action: 'disable', origin: visitor.origin, installation: visitor.installation, revision: grant.revision })).toMatchObject({ enabled: false });
    expect(await verifiedHistory(successor, cursor, verify)).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('rolls back a withdrawn proof while awaiting the binding row', async () => {
    const { visitor, grant, proof, fetcher } = await setup();
    const client = await connection.connect();
    let active = true;
    const usage = async () => (await connection.query('SELECT * FROM chat_usage WHERE installation_id=$1 ORDER BY window_start', [visitor.installation])).rows;
    const before = await usage();
    try {
      await client.query('BEGIN');
      await client.query('SELECT 1 FROM customer_identity_bindings WHERE id=$1 FOR UPDATE', [proof.bindingId]);
      const pending = upgradeVisitor(visitor, () => active ? proof : null);
      for (let i = 0; i < 50; i++) {
        const waiting = await connection.query(`SELECT 1 FROM pg_stat_activity
          WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'SELECT 1 FROM customer_identity_bindings%FOR SHARE'`);
        if (waiting.rowCount) {
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 10));
      }

      expect((await connection.query('SELECT 1 FROM chat_visitor_grants WHERE actor_id=$1 FOR UPDATE NOWAIT', [grant.actorId])).rowCount).toBe(1);

      active = false;
      await client.query('COMMIT');

      expect(await pending).toBeNull();
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }

    expect(await usage()).toEqual(before);
    expect(fetcher).not.toHaveBeenCalled();
    expect(await authorizeVisitor(visitor, 'read')).toEqual(grant);
  });

  it.each(['upgrade', 'history'])('checks the final deadline after a slow postcommit proof for %s', async (mode) => {
    const { visitor, proof, grant } = await setup();
    const successor = mode === 'history' ? await upgradeVisitor(visitor, () => proof) : null;
    await connection.query('UPDATE chat_visitor_grants SET expires_at=clock_timestamp()+interval \'450 ms\' WHERE actor_id=$1', [grant.actorId]);
    let committed = false;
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
          return Promise.resolve(result).then((ack) => {
            committed = true;
            return ack;
          });
        },
      });
    });
    function verify() {
      if (committed && !delayed) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 550);
        delayed = true;
      }
      return proof;
    }
    const result = mode === 'upgrade'
      ? await upgradeVisitor(visitor, verify)
      : await verifiedHistory({ ...visitor, ...successor }, cursor, verify);

    expect(delayed).toBe(true);
    expect(result === null).toBe(true);
  });

  it.each(['upgrade', 'dispatch', 'history'])('checks expiry after a slow proof before %s', async (mode) => {
    const { visitor, proof, grant, fetcher } = await setup();
    const successor = mode === 'upgrade' ? null : await upgradeVisitor(visitor, () => proof);
    await connection.query('UPDATE chat_visitor_grants SET expires_at=clock_timestamp()+interval \'450 ms\' WHERE actor_id=$1', [grant.actorId]);
    const snapshot = async () => (await connection.query(`
      SELECT g.token_digest,u.consumed,u.window_start FROM chat_visitor_grants g
      JOIN chat_usage u USING (organization_id,installation_id) WHERE actor_id=$1 ORDER BY window_start`, [grant.actorId])).rows;
    const before = await snapshot();
    let checked = false;
    let delayed = false;
    const marker = { upgrade: 'AS expiry', dispatch: 'AS issued', history: 'SELECT 1 WHERE clock_timestamp()' }[mode]!;
    connection.once('acquire', (client) => {
      const original = client.query;
      client.query = new Proxy(original, {
        apply(target, context, args) {
          const result = Reflect.apply(target, context, args);
          if (!String(args[0]).includes(marker)) {
            return result;
          }
          client.query = original;
          return Promise.resolve(result).then((ack) => {
            checked = true;
            return ack;
          });
        },
      });
    });
    function verify() {
      if (checked && !delayed) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 550);
        delayed = true;
      }
      return proof;
    }
    const result = mode === 'upgrade' ? await upgradeVisitor(visitor, verify) : await verifiedHistory({ ...visitor, ...successor }, cursor, verify);

    expect(delayed).toBe(true);
    expect(result === null).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(mode === 'history' ? 1 : 0);

    const after = await snapshot();

    expect(JSON.stringify(after) === JSON.stringify(before)).toBe(true);
  });

  it('does not disclose a successor after loss of the upgrade commit acknowledgement', async () => {
    const { visitor, proof } = await setup();
    connection.once('acquire', (client) => {
      const original = client.query;
      client.query = new Proxy(original, {
        apply(target, context, args) {
          const result = Reflect.apply(target, context, args);
          if (args[0] !== 'COMMIT') {
            return result;
          }
          client.query = original;
          return Promise.resolve(result).then(() => {
            throw new Error('synthetic loss');
          });
        },
      });
    });

    await expect(upgradeVisitor(visitor, () => proof)).rejects.toThrow('Visitor admission unavailable');
    expect(await upgradeVisitor(visitor, () => proof)).toBeNull();
    expect(await authorizeVisitor(visitor, 'read')).toBeNull();
  });
});

describe.skipIf(!isolated)('ADR-012 5B customer voice', () => {
  const load = (name: string) => JSON.parse(readFileSync(`tests/contracts/multimodal/${name}.json`, 'utf8'));
  const results = load('voice-result');
  const contract = load('voice-send');
  const own = 'https://chat.example.org';
  const sound = () => new Uint8Array([1, 2, 3, 4]);
  const zeroed = (bytes: Uint8Array) => bytes.every(byte => byte === 0);
  const submission = (change: object = {}) => ({ retry: randomUUID(), revision: null, audio: sound(), ...change });
  const asking = (retry = randomUUID()) => ({ retry, revision: null, audio: null });

  async function enable(incoming = true) {
    await connection.query(`INSERT INTO organization_speech_settings (organization_id,incoming) VALUES (1,$1)
      ON CONFLICT (organization_id) DO UPDATE SET incoming=excluded.incoming`, [incoming]);
  }

  // The frame as Core would read it, copied before Commerce zeroes its own.
  async function read(body: unknown) {
    const reader = frameReader(new Response((body as Uint8Array).slice()).body);
    return { header: await reader.header(1000) as Record<string, any>, bytes: [...await reader.bytes(1_920_044, 1000)] };
  }

  function core(answer: () => Response | Promise<Response> = () => Response.json(results.accepted)) {
    const calls: { url: string; type: string | null; header: Record<string, any>; bytes: number[]; body: Uint8Array | string; at: number }[] = [];
    const fetcher = vi.fn(async (url: string, init: RequestInit) => {
      const body = init.body as Uint8Array | string;
      const decoded = typeof body === 'string' ? { header: JSON.parse(body), bytes: [] } : await read(body);
      calls.push({ url, type: new Headers(init.headers).get('content-type'), body, at: Date.now(), ...decoded });
      return answer();
    });
    vi.stubGlobal('fetch', fetcher);
    return { calls, fetcher };
  }

  async function usage(installation: string) {
    const rows = (await connection.query('SELECT capability,sum(consumed)::int AS n FROM chat_usage WHERE installation_id=$1 GROUP BY 1', [installation])).rows;
    return Object.fromEntries(rows.map(row => [row.capability, row.n]));
  }

  beforeEach(async () => {
    vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
    vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
    vi.stubEnv('DIALOGCART_CUSTOMER_VOICE', '1');
    await enable();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await enable(false);
  });

  it('refuses recorded bytes unless both switches are on, before any debit or call, and zeroes them', async () => {
    const visitor = await participant();
    const { fetcher } = core();
    for (const [platform, tenant] of [['', true], ['0', true], ['1', false]] as const) {
      vi.stubEnv('DIALOGCART_CUSTOMER_VOICE', platform);
      await enable(tenant);
      const input = submission();

      expect(await audioVisitor(visitor, input)).toBeNull();
      expect(zeroed(input.audio)).toBe(true);
    }

    expect(fetcher).not.toHaveBeenCalled();
    expect((await usage(visitor.installation)).inference).toBeUndefined();
  });

  it('sends the shared frame to send-audio with one inference debit, no referral, and zeroed buffers', async () => {
    // Assistance on: a recording is still never a referral.
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1');
    const visitor = await participant();
    const { calls } = core();
    const input = submission();

    expect(createHash('sha256').update(readFileSync('tests/contracts/multimodal/voice-send.json')).digest('hex')).toBe('83341ab23f6cb8961e588d750fbb90fff465d549e2f30887727b68f2c25a0e98');
    expect(createHash('sha256').update(readFileSync('tests/contracts/multimodal/voice-result.json')).digest('hex')).toBe('faa3e2b2e697bdec1462255a8f15e44c076b90229d3e93593e3607af1cd793c6');
    expect(await audioVisitor(visitor, input)).toEqual(results.accepted);

    const [call] = calls;

    expect(call!.url).toBe('https://core:8000/api/conversations/send-audio');
    expect(call!.type).toBe('application/octet-stream');
    expect(call!.bytes).toEqual([1, 2, 3, 4]);
    expect(Object.keys(call!.header).sort()).toEqual(Object.keys(contract.core).sort());
    expect(call!.header).toMatchObject({ retry: input.retry, revision: null, contract: 'voice-v1', purpose: 'ordinary-v1' });
    expect(call!.header.deadline - call!.header.issued).toBe(60000);
    expect(zeroed(input.audio)).toBe(true);
    expect(zeroed(call!.body as Uint8Array)).toBe(true);
    // The `input` rows are the chat's issue and this submission's charge; no `referral`.
    expect(await usage(visitor.installation)).toEqual({ input: 2, inference: 1 });

    // The same identity and a replacement are forwarded as given; Core owns their meaning.
    const old = randomUUID();
    await audioVisitor(visitor, submission({ retry: input.retry, supersedes: old, contact_phone: '+447700900123' }));

    expect(calls[1]!.header).toMatchObject({ retry: input.retry, supersedes: old, contact_phone: '+447700900123' });

    expect(await audioVisitor(visitor, submission({ retry: old, supersedes: old }))).toBeNull();
    expect(await audioVisitor(visitor, submission({ audio: new Uint8Array() }))).toBeNull();
    expect(calls).toHaveLength(2);
  });

  // An unreadable answer holds the locks to the deadline, so those cases use a chat that expires soon.
  async function brief() {
    const visitor = await participant();
    await connection.query('UPDATE chat_visitor_grants SET expires_at=clock_timestamp()+interval \'1 s\' WHERE installation_id=$1', [visitor.installation]);
    return visitor;
  }

  it('returns each receipt or failure, and nothing for a shape the request cannot have', { timeout: 30000 }, async () => {
    const visitor = await participant();
    let body: unknown;
    core(() => Response.json(body));
    for (const [name, value] of Object.entries(results)) {
      body = value;
      const refused = name === 'resolved_none';

      expect(await audioVisitor(refused ? await brief() : visitor, submission({ revision: name.startsWith('failed') ? 7 : null }))).toEqual(refused ? null : value);
      expect(await audioVisitor(name.startsWith('failed') ? await brief() : visitor, asking())).toEqual(name.startsWith('failed') ? null : value);
    }
    for (const value of [{ failed: 'later' }, { resolved: 'all' }, { ...results.accepted, extra: 1 }]) {
      body = value;

      expect(await audioVisitor(await brief(), submission())).toBeNull();
    }
    body = results.accepted;

    expect(await audioVisitor(visitor, submission({ revision: 9 }))).toBeNull();
  });

  it.each([['switched off', '', false, ''], ['assistance on', '1', true, '1'], ['draining', '1', true, '']] as const)(
    'resolves with voice %s: a read, no inference debit, a 2 s authority',
    async (_, platform, tenant, assistance) => {
      vi.stubEnv('DIALOGCART_CUSTOMER_VOICE', platform);
      vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', assistance);
      await enable(tenant);
      const visitor = await participant();
      const { calls } = core(() => Response.json(results.resolved_none));
      const retry = randomUUID();

      expect(await audioVisitor(visitor, asking(retry))).toEqual(results.resolved_none);
      expect(calls[0]!.url).toBe('https://core:8000/api/conversations/send-audio');
      expect(calls[0]!.bytes).toEqual([]);
      expect(Object.keys(calls[0]!.header).sort()).toEqual(Object.keys(contract.core_resolve).sort());
      expect(calls[0]!.header).toMatchObject({ retry, resolve: true });
      expect(calls[0]!.header.deadline - calls[0]!.header.issued).toBe(2000);
      // The chat's issue and this read.
      expect(await usage(visitor.installation)).toEqual({ input: 2 });
      expect(await audioVisitor(visitor, { ...asking(), supersedes: randomUUID() })).toBeNull();
      expect(calls).toHaveLength(1);
    },
  );

  it('holds the installation about 3 s at most when Core does not answer a resolve', async () => {
    const visitor = await participant();
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise((_, reject) => {
      init.signal!.addEventListener('abort', () => reject(new Error('aborted')));
    })));
    const start = Date.now();

    expect(await audioVisitor(visitor, asking())).toBeNull();
    expect(Date.now() - start).toBeGreaterThanOrEqual(2000);
    expect(Date.now() - start).toBeLessThan(4000);
  });

  it('marks voice rows and offers voice only when both switches are on and assistance is not', async () => {
    const visitor = await participant();
    const page = load('history-page');
    core(() => Response.json(page));
    const history = () => widgetHistory(visitor, { revision: null, read: null, after: 0 });

    expect(await history()).toMatchObject({ voice: true, messages: page.messages });

    for (const [platform, tenant, on, drain] of [['', true, '', ''], ['1', false, '', ''], ['1', true, '1', ''], ['1', true, '', '']] as const) {
      vi.stubEnv('DIALOGCART_CUSTOMER_VOICE', platform);
      vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', on);
      vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', drain);
      await enable(tenant);
      const result = await history();

      expect(result && 'voice' in result).toBe(platform === '1' && tenant && !on);
      expect(result!.messages).toEqual(page.messages);
    }
  });

  it('gives a signed-in recording the send proof and resolve the read proof', async () => {
    const visitor = await participant();
    const grant = (await authorizeVisitor(visitor, 'read'))!;
    const bindingId = (await connection.query(`INSERT INTO customer_identity_bindings(organization_id,issuer,subject_digest,key_id)
      VALUES(1,'fixture',md5(random()::text),'k') RETURNING id`)).rows[0].id;
    const identity = { issuer: 'fixture', subject: 'voice', session: 'voice-session', organizationId: 1 };
    const scope = { ...grant, installation: visitor.installation, origin: visitor.origin, audience: 'dialogcart-web', purpose: 'ordinary-history', bindingId, expires: Date.now() + 30000, account: { issuer: 'fixture', subject: 'voice' }, providerSessions: sessionDigests(1, 'fixture', 'voice', 'voice-session') };
    let live = true;
    const handle = associateCustomer({ identity, scope }, () => live ? { ...identity, active: true, staff: false, freshUntil: Date.now() + 30000 } : null)!;
    const { token } = (await handle.upgrade(visitor.token))!;
    let lapse = false;
    const { calls } = core(() => {
      live = !lapse;
      return Response.json(results.accepted);
    });

    expect(await handle.audio(token, submission())).toEqual(results.accepted);
    expect(calls[0]!.header.authenticated).toBe(true);
    expect(Object.keys(calls[0]!.header).sort()).toEqual(Object.keys(contract.core_signed_in).sort());
    expect(await handle.audio(token, asking())).toEqual(results.accepted);
    expect(await usage(visitor.installation)).toMatchObject({ inference: 1 });

    // Core committed, but the sign-in lapsed meanwhile: an unknown outcome, never a receipt.
    lapse = true;
    const input = submission();

    expect(await handle.audio(token, input).then(value => value, () => 'unknown')).toBe('changed');
    expect(zeroed(input.audio)).toBe(true);
  });

  it('bounds recordings to one per installation and two per process inside the four send slots', async () => {
    const first = claimAudio('a', true);
    const second = claimAudio('b', true);

    expect(() => claimAudio('a', true)).toThrow(ChatLimit);
    expect(() => claimAudio('c', true)).toThrow(ChatLimit);

    const reads = [claimAudio('a', false), claimAudio('b', false)];

    expect(() => claimAudio('d', false)).toThrow(ChatLimit);

    const visitor = await participant();
    const { fetcher } = core();

    expect(await sendVisitor(visitor, { text: 'hello', revision: null, retry: randomUUID() })).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();

    [first, second, ...reads].forEach(release => release());
    claimAudio('c', true)();
  });

  function route(site: { installation: string; origin: string; token: string }, header: object = {}, options: { cookie?: boolean | string; bytes?: Uint8Array; body?: BodyInit; origin?: string; type?: string } = {}) {
    vi.stubEnv('CHAT_COMMERCE_ORIGIN', own);
    vi.stubEnv('CHAT_INSTALL_ORIGINS', site.origin);
    const slot = typeof options.cookie === 'string' ? options.cookie : '7d0c8f2a-5b1e-4a9c-9d3f-2c6b8e4a1f50';
    const resolve = 'resolve' in header;
    return audioPost(new NextRequest(`${own}/api/chat/audio`, {
      method: 'POST',
      body: options.body ?? frame({ installation: site.installation, origin: site.origin, slot, retry: randomUUID(), revision: null, mode: 'visitor', ...header }, options.bytes ?? (resolve ? new Uint8Array() : sound())),
      duplex: 'half',
      headers: {
        'content-type': options.type ?? 'application/octet-stream',
        'sec-fetch-site': 'same-origin',
        'origin': options.origin ?? own,
        'cookie': options.cookie === false ? '' : `__Host-dc-${site.installation}-${slot}=${site.token}`,
      },
    } as ConstructorParameters<typeof NextRequest>[1]));
  }

  it('checks the request before reading audio or taking a slot', async () => {
    const visitor = await participant();
    const { fetcher } = core();
    const held = [claimAudio('a', true), claimAudio('b', true)];
    try {
      // Refused without a slot: with both audio slots taken these are not 429.
      for (const refused of [
        route(visitor, {}, { cookie: false }),
        route(visitor, {}, { origin: 'https://evil.example.org' }),
        route(visitor, {}, { type: 'application/json' }),
        route(visitor, { mode: 'customer' }),
        route(visitor, { extra: 1 }),
        route(visitor, { slot: randomUUID() }),
      ]) {
        expect((await refused).status).toBe(403);
      }

      expect((await route(visitor)).status).toBe(429);
    } finally {
      held.forEach(release => release());
    }

    expect(fetcher).not.toHaveBeenCalled();

    const accepted = await route(visitor);

    expect([accepted.status, await accepted.json()]).toEqual([200, results.accepted]);
    expect((await route(visitor, { resolve: true }, { bytes: sound() })).status).toBe(503);
    expect((await route(visitor, {}, { bytes: new Uint8Array(1_920_045) })).status).toBe(503);
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Every refusal released its slots.
    claimAudio(visitor.installation, true)();
  });

  it('accepts the shared browser headers, slot included', async () => {
    const visitor = await participant();
    // `browser_resolve` names revision 1, so the receipt-free answer skips the revision check.
    const answers = [results.accepted, results.resolved_none];
    const { calls } = core(() => Response.json(answers.shift()));
    for (const header of [contract.browser, contract.browser_resolve]) {
      const sent = await route(visitor, { ...header, installation: visitor.installation, origin: visitor.origin }, { cookie: header.slot, bytes: header.resolve ? new Uint8Array() : sound() });

      expect(sent.status).toBe(200);
    }

    expect(calls.map(call => call.header.retry)).toEqual([contract.browser.retry, contract.browser_resolve.retry]);
  });

  it('releases every slot when a header or a body stalls', { timeout: 40000 }, async () => {
    const visitor = await participant();
    core();
    const open = (bytes: Uint8Array) => new ReadableStream<Uint8Array>({ start: controller => controller.enqueue(bytes) });
    const head = frame({ installation: visitor.installation, origin: visitor.origin, slot: '7d0c8f2a-5b1e-4a9c-9d3f-2c6b8e4a1f50', retry: randomUUID(), revision: null, mode: 'visitor' }, new Uint8Array(3));
    let start = performance.now();

    expect((await route(visitor, {}, { body: open(head.slice(0, 6)) })).status).toBe(503);
    expect(performance.now() - start).toBeGreaterThanOrEqual(4900);

    start = performance.now();
    const stalled = route(visitor, {}, { body: open(head) });
    await new Promise(resolve => setTimeout(resolve, 500));

    expect(() => claimAudio(visitor.installation, true)).toThrow(ChatLimit);
    expect((await stalled).status).toBe(503);
    expect(performance.now() - start).toBeGreaterThanOrEqual(19900);

    claimAudio(visitor.installation, true)();
  });

  // F5 (production blocker, unchanged by this batch): a voice turn keeps the installation row locked.
  it.each([5000, 20000])('F5: measures other traffic while Core holds send-audio for %i ms', { timeout: 60000 }, async (hold) => {
    const visitor = await participant();
    const other = await participant();
    const second = { ...visitor, token: (await issueVisitor(visitor, true))!.token };
    const bindingId = (await connection.query(`INSERT INTO customer_identity_bindings(organization_id,issuer,subject_digest,key_id)
      VALUES(1,'fixture',md5(random()::text),'k') RETURNING id`)).rows[0].id;
    const proof = { ...(await authorizeVisitor(second, 'read'))!, installation: second.installation, origin: second.origin, audience: 'dialogcart-web', purpose: 'ordinary-history', bindingId, expires: Date.now() + 120000, account: { issuer: 'fixture', subject: 'f5' }, providerSessions: sessionDigests(1, 'fixture', 'f5', 'f5') };
    const signedIn = { ...second, token: (await upgradeVisitor(second, () => proof))!.token };
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/send-audio')) {
        await new Promise(resolve => setTimeout(resolve, hold));
        return Response.json(results.accepted);
      }
      return Response.json(url.endsWith('/history') ? { revision: null, messages: [], read: 0, unread: false } : results.accepted, { status: init.body ? 200 : 500 });
    }));
    const timed = async (work: () => Promise<unknown>) => {
      const start = Date.now();
      const outcome = await work().then(value => value === null ? 'refused' : 'served', (error: Error) => error.constructor.name);
      return { outcome, ms: Date.now() - start };
    };
    const text = () => ({ text: 'hello', revision: null, retry: randomUUID() });
    const release = claimAudio(visitor.installation, true);
    const voice = timed(() => audioVisitor(visitor, submission()));
    await new Promise(resolve => setTimeout(resolve, 300));
    const [send, history, signOut, elsewhere] = await Promise.all([
      timed(() => sendVisitor(visitor, text())),
      timed(() => visitorHistory(visitor, { revision: null, read: null, after: 0 })),
      timed(() => withdrawAssociation(signedIn)),
      timed(() => sendVisitor(other, text())),
    ]);
    const slots = [claimAudio('x', false), claimAudio('y', false), claimAudio('z', false)];
    const fifth = await timed(() => sendVisitor(other, text()));
    slots.forEach(done => done());
    const held = await voice;
    release();
    process.stdout.write(`F5 ${JSON.stringify({ hold, voice: held, sameInstallationSend: send, sameInstallationHistory: history, sameInstallationSignOut: signOut, otherInstallationSend: elsewhere, fifthSend: fifth })}\n`);

    expect(held.outcome).toBe('served');
    expect(send.outcome).not.toBe('served');
    expect(elsewhere.outcome).toBe('served');
    expect(fifth.outcome).toBe('refused');
    // A read and sign-out wait up to 4 s for the lock: near 5 s they race it, at 20 s both fail.
    expect(history.ms).toBeGreaterThan(3000);

    if (hold === 20000) {
      expect([history.outcome === 'served', signOut.outcome === 'served']).toEqual([false, false]);
    }
  });

  it('F5: measures the unknown path that holds the locks until the deadline', { timeout: 30000 }, async () => {
    const visitor = await participant();
    // The deadline is 60 s, capped by the grant: shortened here to 8 s.
    await connection.query('UPDATE chat_visitor_grants SET expires_at=clock_timestamp()+interval \'8 s\' WHERE installation_id=$1', [visitor.installation]);
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('connection lost');
    }));
    const start = Date.now();

    expect(await audioVisitor(visitor, submission())).toBeNull();

    const ms = Date.now() - start;
    process.stdout.write(`F5 ${JSON.stringify({ unknownPathHeldMs: ms, grantCapMs: 8000 })}\n`);

    expect(ms).toBeGreaterThan(6000);
  });
});
