import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { connection } from '@/libs/DB';
import { authorizeVisitor, changeVisitorBinding, controlVisitor, issueVisitor, readVisitorOptions, replaceLostDevice, replaceVisitorCredential, sendVisitor, upgradeVisitor, verifiedHistory, verifiedVisitorView, visitorHistory, widgetHistory } from '@/services/chatAdmission';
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

async function setup(alerts = true, recovery = true) {
  vi.stubEnv('DIALOGCART_LOCAL_DEVELOPMENT', '1');
  vi.stubEnv('DIALOGCART_LOCAL_CHAT_ORG', '1');
  vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
  vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
  vi.stubGlobal('fetch', vi.fn());
  const visitor = await participant();
  const { installation, origin, token } = visitor;
  const scope = await authorizeVisitor(visitor, 'read');
  if (!scope) {
    throw new Error('No visitor');
  }
  const state = async () => (await connection.query('SELECT * FROM chat_visitor_grants WHERE installation_id=$1', [installation])).rows[0];
  const { binding_revision: generation, token_digest: digest } = await state();
  const mailbox = randomUUID();
  const enroll = { action: 'enroll', token, generation, mailbox, alerts, recovery };
  const disable = { action: 'disable', token };
  const proof = { ...scope, installation, origin, generation, digest, mailbox, alerts, recovery, verified: Date.now() - 100, until: Date.now() + 7200000, purpose: 'enroll', consent: true, ordinary: true, protected: false, erased: false };
  const expires = Date.now() + 30000;
  const history = () => ({ ...scope, installation, origin, purpose: 'ordinary-history', audience: 'dialogcart-web', bindingId: '00000000-0000-4000-8000-000000000000', expires, account: { issuer: 'fixture', subject: 'subject' }, providerSessions: sessionDigests(1, 'fixture', 'subject', 'session') });
  const bind = async () => {
    const result = await changeVisitorBinding(visitor, enroll, () => proof);

    expect(result?.generation).not.toBe(generation);

    if (!result) {
      throw new Error('Enrollment failed');
    }
    const recover = { action: 'recover', generation: result.generation, mailbox };
    const fresh = { ...proof, verified: Date.now() - 50, generation: result.generation, purpose: 'recover' };
    return { recover, fresh, run: () => changeVisitorBinding({ installation, origin }, recover, () => fresh) };
  };
  return { visitor, scope, state, enroll, proof, bind, disable, history };
}

describe.skipIf(!isolated)('isolated mailbox consent', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each([[false, true], [true, false], [true, true]])('reads only current choices %s %s', async (alerts, recovery) => {
    const { visitor, scope, state, enroll, proof, disable } = await setup(alerts, recovery);
    const { installation, origin } = visitor;
    const access = { ...scope, installation, origin, purpose: 'read-settings', ordinary: true, protected: false, erased: false, expires: Date.now() + 10000 };
    const read = () => readVisitorOptions(visitor, () => access);

    expect(await read()).toEqual({ generation: enroll.generation, alerts: false, recovery: false });

    const saved = await changeVisitorBinding(visitor, enroll, () => proof);

    expect(saved).toBeTruthy();
    expect(await read()).toEqual({ generation: saved!.generation, alerts, recovery });
    expect(await changeVisitorBinding(visitor, enroll, () => proof)).toBeNull();

    const original = await state();
    for (const delta of [{ erased: true }, { protected: true }, { ordinary: false }, { expires: Date.now() }, { organizationId: 2 }, { actorId: randomUUID() }, { conversationId: randomUUID() }, { revision: randomUUID() }, { installation: randomUUID() }, { origin: 'https://other.invalid' }, { purpose: 'enroll' }, { mailbox: proof.mailbox }]) {
      expect(await readVisitorOptions(visitor, () => ({ ...access, ...delta }))).toBeNull();
    }
    let checks = 0;

    expect(await readVisitorOptions(visitor, () => ++checks === 4 ? null : access)).toBeNull();
    expect(checks).toBe(4);
    expect(await state()).toEqual(original);

    await connection.query('UPDATE chat_visitor_grants SET binding_revision=gen_random_uuid() WHERE installation_id=$1', [installation]);
    const changed = await state();

    expect(await read()).toEqual(alerts ? null : { generation: changed.binding_revision, alerts, recovery });

    await connection.query(`UPDATE chat_visitor_grants SET binding_verified_at=now()-interval '2 hours',
      binding_until=now()-interval '1 hour' WHERE installation_id=$1`, [installation]);

    expect(await read()).toEqual({ generation: changed.binding_revision, alerts: false, recovery: false });

    const disabled = await changeVisitorBinding(visitor, disable);

    expect(disabled).toBeTruthy();
    expect(await read()).toEqual({ generation: disabled!.generation, alerts: false, recovery: false });
    expect(await authorizeVisitor(visitor, 'revoke')).toBeTruthy();
    expect(await read()).toBeNull();
  });

  it('withholds settings on exhausted quota or expiry behind a lock', async () => {
    const { visitor, scope } = await setup();
    const { installation, origin } = visitor;
    const access = vi.fn(() => ({ ...scope, installation, origin, purpose: 'read-settings', ordinary: true, protected: false, erased: false, expires: Date.now() + 10000 }));
    const hold = await connection.connect();
    try {
      await hold.query('BEGIN');
      await hold.query(`UPDATE chat_visitor_grants SET issued_at=now()-interval '1 minute', expires_at=now()+interval '100 milliseconds' WHERE installation_id=$1`, [installation]);
      const waiting = readVisitorOptions(visitor, access);
      await hold.query('SELECT pg_sleep(0.2)');
      await hold.query('COMMIT');

      expect(await waiting).toBeNull();
      expect(access).not.toHaveBeenCalled();
    } finally {
      await hold.query('ROLLBACK');
      hold.release();
    }
    const fresh = await participant();
    await connection.query(`INSERT INTO chat_usage (organization_id,installation_id,capability,window_start,consumed)
      SELECT 1,$1,'input',date_trunc('minute',clock_timestamp())+i*interval '1 minute',120 FROM generate_series(0,1) i
      ON CONFLICT (organization_id,installation_id,capability,window_start) DO UPDATE SET consumed=120`, [fresh.installation]);

    expect(await readVisitorOptions(fresh, access)).toBeNull();
    expect(access).not.toHaveBeenCalled();
  });

  it.each([true, false])('reserves once after device loss, expired=%s', async (expired) => {
    const { visitor, scope, state, bind, enroll, proof, history } = await setup(false);
    const { run } = await bind();
    if (expired) {
      await connection.query('UPDATE chat_visitor_grants SET issued_at=now()-interval \'2 hours\',expires_at=now()-interval \'1 hour\' WHERE installation_id=$1', [visitor.installation]);
    }
    const winners = (await Promise.all([run(), run()])).filter(Boolean);

    expect(winners).toHaveLength(1);
    expect(await run()).toBeNull();

    const row = await state();

    expect(row.mailbox_id).toBeNull();
    expect(row.expires_at.getTime()).toBeLessThanOrEqual(Date.now() + 3600000);

    const pending = winners[0]?.pending;
    if (!pending) {
      throw new Error('Missing pending material');
    }
    for (const token of [visitor.token, pending]) {
      const lost = { ...visitor, token };
      const cursor = { revision: null, after: 0, read: null };

      expect(await authorizeVisitor(lost, 'read')).toBeNull();
      expect(await visitorHistory(lost, cursor)).toBeNull();
      expect(await widgetHistory(lost, cursor)).toBeNull();
      expect(await sendVisitor(lost, { text: 'hello', retry: randomUUID(), revision: null })).toBeNull();
      expect(await controlVisitor(lost, { action: 'takeover', revision: 1, seen: 1, retry: randomUUID() })).toBeNull();
      expect(await verifiedHistory(lost, cursor, history)).toBeNull();
      expect(await replaceVisitorCredential(lost, scope)).toBeNull();
      expect(await upgradeVisitor(lost, history)).toBeNull();

      const verify = vi.fn(() => proof);

      expect(await changeVisitorBinding(lost, { ...enroll, token, generation: row.binding_revision }, verify)).toBeNull();
      expect(verify).not.toHaveBeenCalled();
    }

    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['disable', 'race', 'reenroll'])('fences old consent on %s', async (mode) => {
    const { visitor, proof, enroll, disable, state } = await setup();
    const withdraw = () => changeVisitorBinding(visitor, disable);
    const old = () => changeVisitorBinding(visitor, enroll, () => proof);
    if (mode === 'race') {
      await Promise.all([old(), withdraw()]);
    } else {
      expect(await withdraw()).toBeTruthy();
    }

    expect(await old()).toBeNull();

    const row = await state();

    expect(row.mailbox_id).toBeNull();

    if (mode === 'reenroll') {
      const generation = row.binding_revision;

      expect(await changeVisitorBinding(visitor, { ...enroll, generation }, () => ({ ...proof, generation }))).toBeTruthy();
      expect(await old()).toBeNull();
    }
  });

  it.each(['alerts', 'expired', 'revoke', 'rotate', 'upgrade', 'site', 'disable', 'foreign', 'tenant', 'missing'])('blocks recovery after %s', async (mode) => {
    const { visitor, scope, bind, disable, history } = await setup(true, mode !== 'alerts');
    const { run, recover, fresh } = await bind();
    if (mode === 'expired') {
      await connection.query('UPDATE chat_visitor_grants SET binding_verified_at=now()-interval \'1 hour\',binding_until=now() WHERE installation_id=$1', [visitor.installation]);
    } else if (mode === 'revoke') {
      await authorizeVisitor(visitor, 'revoke');
    } else if (mode === 'rotate') {
      expect(await replaceVisitorCredential(visitor, scope)).toBeTruthy();
    } else if (mode === 'upgrade') {
      const binding = await connection.query(`INSERT INTO customer_identity_bindings(organization_id,issuer,subject_digest,key_id)
        VALUES(1,'fixture',md5(random()::text),'k') RETURNING id`);

      expect(await upgradeVisitor(visitor, () => ({ ...history(), bindingId: binding.rows[0].id }))).toBeTruthy();
    } else if (mode === 'site') {
      await connection.query('UPDATE chat_installations SET revision=gen_random_uuid() WHERE id=$1', [visitor.installation]);
    } else if (mode === 'disable') {
      expect(await changeVisitorBinding(visitor, disable)).toBeTruthy();
    } else if (mode === 'foreign') {
      recover.mailbox = randomUUID();
    } else if (mode === 'tenant') {
      fresh.organizationId = 2;
    } else if (mode === 'missing') {
      expect(await changeVisitorBinding(visitor, recover)).toBeNull();

      return;
    }

    expect(await run()).toBeNull();
  });

  it.each([{ protected: true }, { ordinary: false }, { erased: true }, { consent: false }, { alerts: false }, { actorId: randomUUID() }, { digest: 'wrong' }, { verified: Date.now() - 70000 }, { until: Date.now() - 10000 }, { purpose: 'recover' }, { until: Date.now() + 700000000 }])('requires exact fresh proof %j', async (change) => {
    const { visitor, enroll, proof } = await setup();

    expect(await changeVisitorBinding(visitor, enroll, () => ({ ...proof, ...change }))).toBeNull();
  });

  it('rolls back when authority changes and charges failed proofs', async () => {
    const { visitor, enroll, proof, state } = await setup();
    for (let n = 0; n < 5; n++) {
      let count = 0;

      expect(await changeVisitorBinding(visitor, enroll, () => ++count === 3 ? null : proof)).toBeNull();
      expect(count).toBe(3);
    }
    const verify = vi.fn(() => proof);

    expect(await changeVisitorBinding(visitor, enroll, verify)).toBeNull();
    expect(verify).not.toHaveBeenCalled();
    expect((await state()).binding_revision).toBe(enroll.generation);
  });

  it.each(['ok', 'short', 'expired', 'wrong', 'stale', 'readonly', 'cutoff', 'lost', 'disabled', 'revoked', 'foreign', 'timeout', 'changed'])('ordinary replacement requires separate authority %s', async (mode) => {
    const { visitor, bind, state, scope } = await setup();
    const { recover, fresh } = await bind();
    const proof = {
      ...fresh,
      purpose: 'replace-device',
      replaceAccess: true,
      disableAlerts: true,
      until: mode === 'short' ? Date.now() + 30000 : fresh.until,
    };
    if (mode === 'expired') {
      await connection.query(`UPDATE chat_visitor_grants SET issued_at=now()-interval '2 hours',expires_at=now()-interval '1 hour' WHERE installation_id=$1`, [visitor.installation]);
    }
    if (mode === 'revoked') {
      await connection.query('UPDATE chat_visitor_grants SET revoked_at=now() WHERE installation_id=$1', [visitor.installation]);
    }
    if (mode === 'disabled') {
      await connection.query('UPDATE chat_installations SET enabled=false WHERE id=$1', [visitor.installation]);
    }
    const before = await state();
    let token = '';
    const receive = vi.fn((value: string) => {
      token = value;
      return true;
    });
    const host: Parameters<typeof replaceLostDevice>[3] = {
      receive,
      current: value => mode === 'changed' ? { ...value, purpose: 'confirm-view' } : value,
      open: async target => ({
        target,
        confirm: async () => {
          if (mode === 'lost') {
            throw new Error('Confirmation interrupted');
          }
          if (mode === 'timeout') {
            await new Promise(resolve => setTimeout(resolve, 2100));
          }
          return mode === 'readonly' ? true : mode === 'cutoff' ? { ...target, cutoff: target.cutoff + 1 } : target;
        },
        close: async () => {},
      }),
    };
    const verify = () => mode === 'wrong' ? fresh : mode === 'stale' ? { ...proof, verified: Date.now() - 61000 } : mode === 'foreign' ? { ...proof, actorId: randomUUID() } : proof;
    const run = () => replaceLostDevice(visitor, recover, verify, host);
    const success = mode === 'ok' || mode === 'short';

    expect((await Promise.all([run(), run()])).filter(Boolean)).toHaveLength(Number(success));
    expect(await run()).toBe(false);
    expect(receive).toHaveBeenCalledTimes(Number(success));
    expect(fetch).not.toHaveBeenCalled();

    const after = await state();
    if (['expired', 'wrong', 'stale', 'foreign', 'disabled', 'revoked'].includes(mode)) {
      expect(after).toEqual(before);

      return;
    }

    expect(after.email_alerts).toBe(false);
    expect(after.binding_digest).toBe(after.token_digest);
    expect(after.expires_at.getTime()).toBe(Math.min(before.expires_at.getTime(), proof.until));
    expect(await authorizeVisitor(visitor, 'read')).toBeNull();

    if (success) {
      const next = { ...visitor, token };

      expect(await authorizeVisitor(next, 'read')).toEqual(scope);
      expect(await changeVisitorBinding(next, { action: 'disable', token })).toBeTruthy();
      expect((await state()).allow_recovery).toBe(false);
    }
  });

  it.each(['live', 'expired', 'scope', 'stale', 'malformed', 'lost', 'denied', 'timeout', 'foreign', 'protected', 'disabled'])('fences fresh views under current proof %s', async (mode) => {
    const { visitor, bind, state } = await setup();
    const { recover, fresh } = await bind();
    if (mode === 'expired') {
      await connection.query('UPDATE chat_visitor_grants SET issued_at=now()-interval \'2 hours\',expires_at=now()-interval \'1 hour\' WHERE installation_id=$1', [visitor.installation]);
    }
    const before = await state();
    const receive = vi.fn(() => true);
    const close = vi.fn(async () => {});
    const open = vi.fn<Parameters<typeof verifiedVisitorView>[3]['open']>(async target => ({
      target: mode === 'scope' ? { ...target, actorId: randomUUID() } : target,
      history: { revision: 1, read: 0, unread: true, messages: [{ ordinal: 2, kind: 'staff', body: 'Reply' }], ...(mode === 'malformed' ? { pending: {} } : {}) },
      close,
      confirm: async () => {
        if (mode === 'timeout') {
          await new Promise(resolve => setTimeout(resolve, 2100));
        }
        if (mode === 'lost') {
          throw new Error('Interrupted');
        }
        return mode !== 'denied';
      },
    }));
    const host: Parameters<typeof verifiedVisitorView>[3] = {
      receive,
      open,
      current: proof => mode === 'stale' ? fresh : mode === 'protected' ? { ...proof, protected: true } : proof,
    };
    const run = () => verifiedVisitorView(visitor, recover, () => mode === 'foreign' ? { ...fresh, actorId: randomUUID() } : fresh, host);
    if (mode === 'disabled') {
      await connection.query('UPDATE chat_installations SET enabled=false WHERE id=$1', [visitor.installation]);
    }
    const success = mode === 'live' || mode === 'expired';

    expect((await Promise.all([run(), run()])).filter(Boolean)).toHaveLength(success ? 1 : 0);
    expect(await run()).toBe(false);
    expect(receive).toHaveBeenCalledTimes(success ? 1 : 0);
    expect(close).toHaveBeenCalledTimes(open.mock.calls.length);

    const after = await state();

    expect(after.expires_at).toEqual(before.expires_at);
    expect(after.binding_until.getTime()).toBeLessThanOrEqual(before.binding_until.getTime());
    expect(after.allow_recovery).toBe(true);

    if (!['foreign', 'disabled'].includes(mode)) {
      expect(after.token_digest).not.toBe(before.token_digest);
      expect(after.binding_digest).toBe(after.token_digest);
      expect(after.email_alerts).toBe(false);
      expect(await authorizeVisitor(visitor, 'read')).toBeNull();
    } else {
      expect(after).toEqual(before);
    }

    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([true, false])('requires fresh verification after handoff, lost=%s', async (lost) => {
    const { visitor, bind, state } = await setup();
    const { recover, fresh } = await bind();
    const before = await state();
    type Host = Parameters<typeof verifiedVisitorView>[3];
    let next: Parameters<Host['current']>[0] | undefined;
    let available = !lost;
    const receive = vi.fn(() => true);
    const open = vi.fn<Host['open']>(async target => ({
      target,
      history: { revision: 1, read: 0, unread: true, messages: [{ ordinal: 2, kind: 'staff', body: 'Reply' }] },
      close: async () => {},
      confirm: async () => available,
    }));
    const host: Host = { receive, open, current: (proof) => {
      next = proof;
      return proof;
    } };

    expect(await verifiedVisitorView(visitor, recover, () => fresh, host)).toBe(!lost);

    if (!next) {
      throw new Error('No continuation');
    }
    const command = { ...recover, generation: next.generation };
    const relabeled = { ...next, purpose: 'recover' };
    available = true;

    expect(await verifiedVisitorView(visitor, command, () => next, host)).toBe(false);
    expect(await verifiedVisitorView(visitor, command, () => relabeled, host)).toBe(false);
    expect(open).toHaveBeenCalledTimes(1);
    expect(receive).toHaveBeenCalledTimes(lost ? 0 : 1);

    const renewed = { ...relabeled, verified: Date.now() };

    expect(await verifiedVisitorView(visitor, command, () => renewed, host)).toBe(true);
    expect(receive).toHaveBeenCalledTimes(lost ? 1 : 2);

    const after = await state();

    expect(after.binding_verified_at.getTime()).toBe(renewed.verified);
    expect(after.binding_until.getTime()).toBeLessThanOrEqual(before.binding_until.getTime());
    expect(after.expires_at).toEqual(before.expires_at);
  });
});
