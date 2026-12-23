import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';

import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { connection } from '@/libs/DB';
import { issueVisitor, manageInstallation } from '@/services/chatAdmission';

import type { WhatsappVerifier } from './whatsappEndpoints';
import { createEndpoint, disableEndpoint, enableEndpoint, getWhatsappEndpoint, qualifyEndpoint, resolveWhatsappEndpoint, rotateEndpoint, setWebInstallation, showEndpoint, verifyEndpoint, WhatsappRefusal } from './whatsappEndpoints';

const { auth } = vi.hoisted(() => ({ auth: vi.fn() }));
vi.mock('@clerk/nextjs/server', () => ({ auth, clerkClient: vi.fn() }));

const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && process.env.DB_NAME === 'dialogcart_test_p6_whatsapp' && process.env.DB_HOST?.startsWith('/');

process.env.CUSTOMER_IDENTITY_KEY_ID = 'k1';
process.env.CUSTOMER_IDENTITY_DIGEST_KEY = Buffer.alloc(32, 7).toString('base64url');

const contact = '+447700900123';
const gates = ['Q1', 'Q2', 'Q3', 'Q4', 'Q5', 'Q6', 'Q7', 'Q8'] as const;
const good: WhatsappVerifier = { verify: async () => ({ ok: true, displayName: 'Verified name', displayPhoneNumber: '+441234567890' }) };
const fails: WhatsappVerifier = { verify: async () => ({ ok: false, displayName: 'x', displayPhoneNumber: '+441234567890' }) };
let numbers = 1000;

describe.skipIf(!isolated)('whatsApp endpoints on isolated Commerce PostgreSQL', () => {
  // The operator owns writes; `connection` is the runtime role.
  let operator: Pool;

  const rows = async (sql: string, values: unknown[] = []) => (await operator.query(sql, values)).rows;
  const endpointRow = async (id: string) => (await rows('SELECT * FROM whatsapp_endpoints WHERE installation_id=$1', [id]))[0];
  const installationRow = async (id: string) => (await rows('SELECT * FROM chat_installations WHERE id=$1', [id]))[0];
  const audits = async (id: string) => rows(`SELECT * FROM audit_logs WHERE metadata->>'installationId'=$1 ORDER BY id`, [id]);

  async function make(options: { org?: number; production?: boolean; phone?: string; waba?: string; app?: string; consent?: 'notice' | 'explicit' } = {}) {
    const organizationId = options.org ?? 1;
    const key = { appRef: options.app ?? 'main', wabaId: options.waba ?? '900', phoneNumberId: options.phone ?? String(++numbers) };
    const created = await createEndpoint(operator, {
      ...key,
      organizationId,
      actor: 'ops',
      credentialRef: 'wa-first',
      displayName: 'Shop',
      production: options.production ?? false,
      consentMode: 'consent' in options ? options.consent : 'notice',
    });
    return { key, id: { organizationId, installationId: created.installationId }, change: { organizationId, installationId: created.installationId, actor: 'ops', revision: created.revision } };
  }

  async function live(options: Parameters<typeof make>[0] = {}) {
    const made = await make(options);
    const enabled = await enableEndpoint(operator, { ...made.change, contactVerified: contact }, good);
    return { ...made, change: { ...made.change, revision: enabled.revision }, installationRevision: enabled.installationRevision };
  }

  async function webInstall(org: number) {
    const id = randomUUID();
    const origin = `https://${id}.example.org`;
    await operator.query('INSERT INTO chat_installations(organization_id,id,origin,enabled,verified_at) VALUES($1,$2,$3,true,now())', [org, id, origin]);
    return { id, origin };
  }

  async function holder() {
    const client = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.CHAT_FIXTURE_USER, database: process.env.DB_NAME });
    await client.connect();
    await client.query('BEGIN');
    return client;
  }

  const waiting = () => vi.waitFor(async () => {
    expect((await rows('SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type=\'Lock\'')).length).toBeGreaterThan(0);
  });

  beforeAll(async () => {
    operator = new Pool({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.CHAT_FIXTURE_USER, database: process.env.DB_NAME });
    await operator.query('UPDATE organizations SET business_phone=$1', [contact]);
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');
    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '');

    expect((await connection.query('SELECT current_user AS u')).rows[0].u).toBe('dcart_app');
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await operator.end();
  });

  it('lets only one of two organizations enable a number', async () => {
    const phone = String(++numbers);
    const one = await make({ phone });
    const two = await make({ org: 2, phone });
    let arrived = 0;
    let open!: () => void;
    const barrier = new Promise<void>((resolve) => {
      open = resolve;
    });
    const together: WhatsappVerifier = {
      verify: async (input) => {
        if (++arrived === 2) {
          open();
        }
        await barrier;
        return good.verify(input);
      },
    };
    const results = await Promise.allSettled([one, two].map(e => enableEndpoint(operator, { ...e.change, contactVerified: contact }, together)));

    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(r => r.status === 'rejected')).toMatchObject({ reason: { message: 'Another active endpoint already holds this phone number' } });
    expect(await rows('SELECT 1 FROM whatsapp_endpoints WHERE phone_number_id=$1 AND active', [phone])).toHaveLength(1);
    expect(await rows('SELECT 1 FROM chat_installations i JOIN whatsapp_endpoints e ON e.installation_id=i.id WHERE e.phone_number_id=$1 AND i.enabled', [phone])).toHaveLength(1);
  });

  it('refuses a number that another open transaction is activating', async () => {
    const phone = String(++numbers);
    const one = await make({ phone });
    const two = await make({ org: 2, phone });
    const other = await holder();
    await other.query('UPDATE whatsapp_endpoints SET active=true WHERE installation_id=$1', [one.id.installationId]);
    const pending = expect(enableEndpoint(operator, { ...two.change, contactVerified: contact }, good)).rejects.toThrow('Another active endpoint');
    await waiting();
    await other.query('COMMIT');
    await other.end();
    await pending;

    expect(await installationRow(two.id.installationId)).toMatchObject({ enabled: false, verified_at: null });
  });

  it('resolves several numbers and accounts, and nothing for a wrong or unusable identity', async () => {
    const first = await live({ waba: '901' });
    const second = await live({ waba: '902', app: 'other_app' });
    const resolved = await resolveWhatsappEndpoint(first.key);

    expect(resolved).toEqual({
      organizationId: 1,
      installationId: first.id.installationId,
      installationRevision: first.installationRevision,
      ...first.key,
      credentialRef: 'wa-first',
      displayName: 'Verified name',
      consentMode: 'notice',
      webInstallationId: null,
    });
    expect(await getWhatsappEndpoint(first.id)).toEqual(resolved);
    expect(await resolveWhatsappEndpoint(second.key)).toMatchObject(second.id);
    expect(await resolveWhatsappEndpoint({ ...first.key, wabaId: second.key.wabaId })).toBeNull();
    expect(await resolveWhatsappEndpoint({ ...first.key, appRef: second.key.appRef })).toBeNull();
    expect(await resolveWhatsappEndpoint({ ...first.key, phoneNumberId: '1' })).toBeNull();
    expect(await getWhatsappEndpoint({ ...first.id, organizationId: 2 })).toBeNull();

    for (const [off, on] of [
      ['UPDATE whatsapp_endpoints SET active=false WHERE installation_id=$1', 'UPDATE whatsapp_endpoints SET active=true WHERE installation_id=$1'],
      ['UPDATE chat_installations SET enabled=false WHERE id=$1', 'UPDATE chat_installations SET enabled=true WHERE id=$1'],
      ['UPDATE chat_installations SET enabled=false,verified_at=NULL WHERE id=$1', 'UPDATE chat_installations SET enabled=true,verified_at=clock_timestamp() WHERE id=$1'],
      ['UPDATE chat_installations SET verified_at=clock_timestamp()+interval \'1 hour\' WHERE id=$1', 'UPDATE chat_installations SET verified_at=clock_timestamp() WHERE id=$1'],
    ] as const) {
      await operator.query(off, [first.id.installationId]);

      expect(await resolveWhatsappEndpoint(first.key)).toBeNull();
      expect(await getWhatsappEndpoint(first.id)).toBeNull();

      await operator.query(on, [first.id.installationId]);

      expect(await getWhatsappEndpoint(first.id)).not.toBeNull();
    }

    await operator.query('REVOKE SELECT ON whatsapp_endpoints FROM dcart_app');
    try {
      await expect(resolveWhatsappEndpoint(first.key)).rejects.toMatchObject({ code: '42501' });
      await expect(getWhatsappEndpoint(first.id)).rejects.toMatchObject({ code: '42501' });
    } finally {
      await operator.query('GRANT SELECT ON whatsapp_endpoints TO dcart_app');
    }
  });

  it('never resolves a stored identity to another tenant after a move', async () => {
    const old = await live();
    await disableEndpoint(operator, old.change);

    expect(await getWhatsappEndpoint(old.id)).toBeNull();
    expect(await resolveWhatsappEndpoint(old.key)).toBeNull();

    const moved = await live({ org: 2, phone: old.key.phoneNumberId });

    expect(await getWhatsappEndpoint(old.id)).toBeNull();
    expect(await resolveWhatsappEndpoint(old.key)).toMatchObject(moved.id);
  });

  it('gives the runtime role no write and no route through the installation alone', async () => {
    const made = await make();
    for (const sql of [
      'INSERT INTO whatsapp_endpoints SELECT * FROM whatsapp_endpoints',
      'UPDATE whatsapp_endpoints SET active=true',
      'DELETE FROM whatsapp_endpoints',
    ]) {
      await expect(connection.query(sql)).rejects.toMatchObject({ code: '42501' });
    }
    await connection.query('UPDATE chat_installations SET enabled=true,verified_at=clock_timestamp() WHERE id=$1', [made.id.installationId]);

    expect(await resolveWhatsappEndpoint(made.key)).toBeNull();
    expect(await getWhatsappEndpoint(made.id)).toBeNull();
  });

  it('accepts only a web installation of the same organization as web continuation', async () => {
    const made = await make();
    const own = await webInstall(1);
    const foreign = await webInstall(2);
    const whatsapp = await make();
    for (const id of [foreign.id, whatsapp.id.installationId, randomUUID()]) {
      await expect(setWebInstallation(operator, { ...made.change, webInstallationId: id })).rejects.toThrow('same organization');
      await expect(operator.query('UPDATE whatsapp_endpoints SET web_installation_id=$2 WHERE installation_id=$1', [made.id.installationId, id]))
        .rejects.toMatchObject({ code: '23503' });
    }

    expect(await endpointRow(made.id.installationId)).toMatchObject({ web_installation_id: null, revision: made.change.revision });
    expect(await showEndpoint(operator, made.id)).toMatchObject({ secureWebContinuation: 'secure web continuation unavailable' });

    const set = await setWebInstallation(operator, { ...made.change, webInstallationId: own.id });

    expect(set.secureWebContinuation).toBe('available');

    await expect(operator.query('UPDATE chat_installations SET channel=\'whatsapp\',origin=NULL WHERE id=$1', [own.id])).rejects.toMatchObject({ code: '23503' });

    await operator.query('UPDATE chat_installations SET enabled=false,verified_at=NULL WHERE id=$1', [own.id]);

    expect(await showEndpoint(operator, made.id)).toMatchObject({ secureWebContinuation: 'secure web continuation unavailable' });

    const enabled = await enableEndpoint(operator, { ...made.change, revision: set.revision, contactVerified: contact }, good);

    expect(enabled.secureWebContinuation).toBe('secure web continuation unavailable');
    expect(await setWebInstallation(operator, { ...made.change, revision: enabled.revision, webInstallationId: null }))
      .toMatchObject({ secureWebContinuation: 'secure web continuation unavailable' });
  });

  it('keeps origin exactly for web installations', async () => {
    for (const [channel, origin] of [['web', null], ['whatsapp', 'https://wrong.example.org'], ['sms', null]] as const) {
      await expect(operator.query('INSERT INTO chat_installations(organization_id,id,channel,origin) VALUES(1,$1,$2,$3)', [randomUUID(), channel, origin]))
        .rejects.toMatchObject({ code: '23514' });
    }
  });

  it('stores only a secret reference within the grammar', async () => {
    const made = await make();
    for (const value of ['../wa-a', 'wa-a/b', 'wa-..', 'wa-A', 'wa-', 'EAAGpastedtoken', `wa-${'a'.repeat(62)}`]) {
      await expect(rotateEndpoint(operator, { ...made.change, credentialRef: value }, good)).rejects.toThrow(/^Invalid credentialRef$/u);
      await expect(operator.query('UPDATE whatsapp_endpoints SET credential_ref=$2 WHERE installation_id=$1', [made.id.installationId, value]))
        .rejects.toMatchObject({ code: '23514' });
    }

    expect((await endpointRow(made.id.installationId)).credential_ref).toBe('wa-first');
  });

  it('refuses an unknown organization', async () => {
    await expect(make({ org: 999 })).rejects.toThrow(new WhatsappRefusal('Unknown organization'));
  });

  it('audits every verb under compare-and-set, and keeps the old reference on a failed rotation', async () => {
    const made = await make({ production: true, consent: undefined });
    const web = await webInstall(1);
    let change: Omit<typeof made.change, 'revision'> & { revision: string } = made.change;
    const used: Parameters<WhatsappVerifier['verify']>[0][] = [];
    const recording: WhatsappVerifier = {
      verify: async (input) => {
        used.push(input);
        return good.verify(input);
      },
    };
    const stale = [change.revision];
    const next = (revision: string) => {
      change = { ...change, revision };
      stale.push(revision);
    };

    next((await verifyEndpoint(operator, change, recording)).revision);
    next((await setWebInstallation(operator, { ...change, webInstallationId: web.id })).revision);
    for (const gate of gates) {
      next((await qualifyEndpoint(operator, { ...change, gate, evidence: `ticket ${gate}` })).revision);
    }
    const enabled = await enableEndpoint(operator, { ...change, contactVerified: contact, consentMode: 'explicit' }, recording);
    next(enabled.revision);

    await expect(rotateEndpoint(operator, { ...change, credentialRef: 'wa-second' }, fails)).rejects.toThrow('Meta verification failed');

    expect(used).toHaveLength(2);
    expect(await endpointRow(made.id.installationId)).toMatchObject({ credential_ref: 'wa-first', revision: change.revision });

    next((await rotateEndpoint(operator, { ...change, credentialRef: 'wa-second' }, recording)).revision);

    expect(used.at(-1)).toEqual({ ...made.key, credentialRef: 'wa-second' });
    expect(await getWhatsappEndpoint(made.id)).toMatchObject({ credentialRef: 'wa-second', installationRevision: enabled.installationRevision, consentMode: 'explicit' });
    expect((await installationRow(made.id.installationId)).revision).toBe(enabled.installationRevision);

    const before = [await endpointRow(made.id.installationId), await installationRow(made.id.installationId), await audits(made.id.installationId)];
    for (const revision of stale.slice(0, -1)) {
      const old = { ...change, revision };
      for (const attempt of [
        () => verifyEndpoint(operator, old, good),
        () => enableEndpoint(operator, { ...old, contactVerified: contact }, good),
        () => disableEndpoint(operator, old),
        () => rotateEndpoint(operator, { ...old, credentialRef: 'wa-third' }, good),
        () => setWebInstallation(operator, { ...old, webInstallationId: null }),
        () => qualifyEndpoint(operator, { ...old, gate: 'Q1', evidence: 'again' }),
      ]) {
        await expect(attempt()).rejects.toThrow('stale');
      }
    }

    expect([await endpointRow(made.id.installationId), await installationRow(made.id.installationId), await audits(made.id.installationId)]).toEqual(before);

    const disabled = await disableEndpoint(operator, change);
    const log = await audits(made.id.installationId);
    const verbs = ['create', 'verify', 'set_web', ...gates.map(() => 'qualify'), 'enable', 'rotate', 'disable', 'disable'];

    expect(log.map(row => row.action)).toEqual(verbs.map(verb => `whatsapp_endpoint_${verb}`));
    expect(log.every(row => row.user_id === 'ops' && row.entity_type === 'organization' && row.entity_id === 1 && row.organization_id === 1)).toBe(true);
    expect(log.map(row => row.metadata.revision)).toEqual([...stale, disabled.revision, disabled.revision]);
    expect(log.every(row => row.metadata.phoneNumberId === made.key.phoneNumberId && row.metadata.wabaId === made.key.wabaId && row.metadata.changed.length > 0)).toBe(true);
    expect(log[0].metadata).toMatchObject({ production: true, consentMode: null });
    expect(log.find(row => row.action.endsWith('enable')).metadata).toMatchObject({ contactMatched: true, consentMode: 'explicit', installationRevision: enabled.installationRevision });

    // Neither a secret reference nor the contact number, nor a digest of it, is recorded.
    const text = JSON.stringify(log.map(row => row.metadata));

    expect(text).not.toContain('wa-');
    expect(text).not.toContain(contact.slice(1));
    expect(text).not.toMatch(/digest|hash|[0-9a-f]{40}/iu);
    expect((await endpointRow(made.id.installationId)).qualification.Q3).toEqual({ actor: 'ops', time: expect.any(String), evidence: 'ticket Q3' });
  });

  it('commits nothing when the audit row cannot be written', async () => {
    const made = await live();
    const before = await endpointRow(made.id.installationId);
    await operator.query('ALTER TABLE audit_logs ADD CONSTRAINT test_reject CHECK (user_id <> \'rejected\') NOT VALID');
    try {
      const change = { ...made.change, actor: 'rejected' };
      for (const attempt of [
        () => createEndpoint(operator, { ...made.key, organizationId: 1, actor: 'rejected', credentialRef: 'wa-first', displayName: 'Shop', production: false }),
        () => verifyEndpoint(operator, change, good),
        () => enableEndpoint(operator, { ...change, contactVerified: contact }, good),
        () => rotateEndpoint(operator, { ...change, credentialRef: 'wa-second' }, good),
        () => setWebInstallation(operator, { ...change, webInstallationId: null }),
        () => qualifyEndpoint(operator, { ...change, gate: 'Q1', evidence: 'x' }),
        () => disableEndpoint(operator, change),
      ]) {
        await expect(attempt()).rejects.toMatchObject({ code: '23514' });
      }
    } finally {
      await operator.query('ALTER TABLE audit_logs DROP CONSTRAINT test_reject');
    }

    expect(await endpointRow(made.id.installationId)).toEqual(before);
    expect(await rows('SELECT 1 FROM whatsapp_endpoints WHERE phone_number_id=$1', [made.key.phoneNumberId])).toHaveLength(1);
  });

  it('refuses enable for each unmet precondition and changes nothing', async () => {
    const made = await make({ production: true, consent: undefined });
    let change = made.change;
    const attempt = (contactVerified = contact, verifier = good, consentMode: 'notice' | undefined = 'notice') =>
      enableEndpoint(operator, { ...change, contactVerified, consentMode }, verifier);

    for (const gate of gates.slice(0, 7)) {
      change = { ...change, revision: (await qualifyEndpoint(operator, { ...change, gate, evidence: 'e' })).revision };
    }

    await expect(attempt()).rejects.toThrow('lacks qualification gates Q8');

    change = { ...change, revision: (await qualifyEndpoint(operator, { ...change, gate: 'Q8', evidence: 'e' })).revision };

    await expect(attempt(contact, fails)).rejects.toThrow('Meta verification failed');
    await expect(enableEndpoint(operator, { ...change, contactVerified: contact }, good)).rejects.toThrow('consent mode is required');

    for (const wrong of ['+447700900124', ` ${contact}`, contact.slice(1), '+44 7700 900123', '']) {
      await expect(attempt(wrong)).rejects.toThrow('does not match');
    }
    for (const stored of ['', null]) {
      await operator.query('UPDATE organizations SET business_phone=$1 WHERE id=1', [stored]);

      await expect(attempt('')).rejects.toThrow('does not match');
    }
    await operator.query('UPDATE organizations SET business_phone=$1 WHERE id=1', [contact]);

    const current = change;
    const concurrent: WhatsappVerifier = {
      verify: async (input) => {
        change = { ...current, revision: (await qualifyEndpoint(operator, { ...current, gate: 'Q1', evidence: 'changed' })).revision };
        return good.verify(input);
      },
    };

    await expect(attempt(contact, concurrent)).rejects.toThrow('stale');

    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '1');

    await expect(attempt()).rejects.toThrow('Assistance tenant lists');

    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '');

    expect(await endpointRow(made.id.installationId)).toMatchObject({ active: false, consent_mode: null });
    expect(await installationRow(made.id.installationId)).toMatchObject({ enabled: false, verified_at: null });
    expect((await audits(made.id.installationId)).map(row => row.action)).not.toContain('whatsapp_endpoint_enable');

    await attempt();

    expect(await resolveWhatsappEndpoint(made.key)).toMatchObject(made.id);
  });

  it('enables a non-production endpoint without qualification gates', async () => {
    const made = await live({ production: false });

    expect((await endpointRow(made.id.installationId)).qualification).toEqual({});
    expect(await resolveWhatsappEndpoint(made.key)).toMatchObject(made.id);
  });

  it('commits the stop flag while the installation is locked', async () => {
    const made = await live();
    const turn = await holder();
    await turn.query('SELECT 1 FROM chat_installations WHERE id=$1 FOR SHARE', [made.id.installationId]);
    const result = await disableEndpoint(operator, made.change, { lockTimeoutMs: 200 });

    expect(result).toMatchObject({ installationDisabled: false, reason: expect.stringContaining('stop flag is set') });
    expect(await endpointRow(made.id.installationId)).toMatchObject({ active: false, revision: result.revision });
    expect(await installationRow(made.id.installationId)).toMatchObject({ enabled: true, revision: made.installationRevision });
    expect(await resolveWhatsappEndpoint(made.key)).toBeNull();

    await turn.query('COMMIT');
    await turn.end();

    expect(await disableEndpoint(operator, { ...made.change, revision: result.revision })).toMatchObject({ installationDisabled: true });
    expect(await installationRow(made.id.installationId)).toMatchObject({ enabled: false, verified_at: null });
  });

  it('does not overwrite a re-enable that wins before the second transaction', async () => {
    const made = await live();
    const enabling = await holder();
    await enabling.query('SELECT 1 FROM chat_installations WHERE id=$1 FOR NO KEY UPDATE', [made.id.installationId]);
    const pending = disableEndpoint(operator, made.change);
    await waiting();
    await enabling.query('UPDATE whatsapp_endpoints SET active=true,revision=gen_random_uuid() WHERE installation_id=$1', [made.id.installationId]);
    await enabling.query('COMMIT');
    await enabling.end();

    expect(await pending).toMatchObject({ installationDisabled: false, reason: expect.stringContaining('endpoint changed') });
    expect(await installationRow(made.id.installationId)).toMatchObject({ enabled: true, revision: made.installationRevision });
    expect(await resolveWhatsappEndpoint(made.key)).toMatchObject(made.id);
  });

  it('keeps WhatsApp installations invisible to web administration and admission', async () => {
    const made = await live();
    const orgId = 'org_one';
    await operator.query('UPDATE organizations SET clerk_org_id=$1 WHERE id=1', [orgId]);
    await operator.query('INSERT INTO organization_members(organization_id,clerk_user_id,role) VALUES(1,\'owner\',\'owner\')');
    auth.mockResolvedValue({ userId: 'owner', orgId, orgRole: 'org:admin' });
    const origin = `https://${randomUUID()}.example.org`;
    const before = await installationRow(made.id.installationId);

    expect(await issueVisitor({ installation: made.id.installationId, origin }, true)).toBeNull();
    expect(await manageInstallation({ action: 'disable', origin, installation: made.id.installationId, revision: made.installationRevision })).toBeNull();

    const draft = await manageInstallation({ action: 'preview', origin });

    expect(draft).toMatchObject({ origin, enabled: false });
    expect(draft!.installation).not.toBe(made.id.installationId);
    expect(await installationRow(made.id.installationId)).toEqual(before);
  });
});
