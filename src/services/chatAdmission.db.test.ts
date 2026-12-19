import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { connection } from '@/libs/DB';
import { authorizeVisitor, issueVisitor } from '@/services/chatAdmission';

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
  const issued = await issueVisitor(site);
  if (!issued) {
    throw new Error('Expected scoped visitor');
  }
  return { ...site, token: issued.token };
}

describe.skipIf(!isolated)('visitor admission on isolated Commerce PostgreSQL', () => {
  it('requires one current verified installation and an exact origin', async () => {
    const site = await install();
    for (const origin of ['null', 'http://example.org', 'https://other.example.org', `${site.origin}/`, `${site.origin}:443`, `${site.origin},x`, 'https://user@example.org']) {
      expect(await issueVisitor({ ...site, origin })).toBeNull();
    }

    expect(await issueVisitor({ ...site, installation: randomUUID() })).toBeNull();

    await connection.query('UPDATE chat_installations SET enabled=false, verified_at=NULL WHERE id=$1', [site.installation]);

    expect(await issueVisitor(site)).toBeNull();

    await connection.query('UPDATE chat_installations SET enabled=true, verified_at=now() WHERE id=$1', [site.installation]);
    await connection.query('INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at) VALUES (2,$1,$2,true,now())', [site.installation, site.origin]);

    expect(await issueVisitor(site)).toBeNull();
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
