import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import type { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { assistanceConfigured } from './chatAssistance';
import type { WhatsappVerifier } from './whatsappEndpoints';
import { createEndpoint, enableEndpoint, rotateEndpoint, verifyEndpoint } from './whatsappEndpoints';

const change = { organizationId: 7, installationId: randomUUID(), actor: 'ops', revision: randomUUID() };
const enable = { ...change, contactVerified: '+447700900123' };

// Stands for the operator database: it holds only the endpoint row the commands read first.
function database() {
  const query = vi.fn(async () => ({ rows: [{ revision: change.revision, appRef: 'main', wabaId: '1', phoneNumberId: '2', credentialRef: 'wa-first' }] }));
  const connect = vi.fn(async () => {
    throw new Error('no transaction expected');
  });
  return { pool: { query, connect } as unknown as Pool, query, connect };
}

const verifier = (verify: WhatsappVerifier['verify']) => ({ verify: vi.fn(verify) });
const lists = (tenants?: string, drain?: string) => {
  vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', tenants);
  vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', drain);
};

describe('whatsApp operator commands', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ['organization on', '7', ''],
    ['organization draining', '', '7'],
    ['malformed tenant list', 'seven', ''],
    ['malformed drain list', '', '7;8'],
    ['tenant list undefined', undefined, ''],
    ['drain list undefined', '', undefined],
    ['both undefined', undefined, undefined],
  ])('refuses enable with %s, before any verification or query', async (_, tenants, drain) => {
    lists(tenants, drain);
    const db = database();
    const meta = verifier(async () => ({ ok: true, displayName: 'n', displayPhoneNumber: '+441234567890' }));

    await expect(enableEndpoint(db.pool, enable, meta)).rejects.toThrow('Assistance tenant lists');
    expect(meta.verify).not.toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalled();
    expect(db.connect).not.toHaveBeenCalled();
  });

  it('accepts defined, well-formed lists that omit the organization', async () => {
    lists('8,9', '');

    expect(assistanceConfigured()).toBe(true);

    await expect(enableEndpoint(database().pool, enable, verifier(async () => ({ ok: false, displayName: '', displayPhoneNumber: '' }))))
      .rejects.toThrow('Meta verification failed');
  });

  it('refuses verify, enable and rotate without a verifier', async () => {
    lists('', '');
    const db = database();

    await expect(verifyEndpoint(db.pool, change)).rejects.toThrow('no Meta verifier');
    await expect(enableEndpoint(db.pool, enable)).rejects.toThrow('no Meta verifier');
    await expect(rotateEndpoint(db.pool, { ...change, credentialRef: 'wa-second' })).rejects.toThrow('no Meta verifier');
    expect(db.query).not.toHaveBeenCalled();
    expect(db.connect).not.toHaveBeenCalled();
  });

  it('does not repeat verifier errors or unusable details, and writes nothing', async () => {
    for (const [verify, message] of [
      [async () => {
        throw new Error('token EAAGsecret rejected');
      }, 'Meta verification failed'],
      [async () => ({ ok: true, displayName: 'EAAGsecret'.repeat(20), displayPhoneNumber: 'EAAGsecret' }), 'Meta verification returned an unusable display name or phone number'],
    ] as const) {
      const db = database();

      await expect(verifyEndpoint(db.pool, change, verifier(verify))).rejects.toMatchObject({ message });
      await expect(rotateEndpoint(db.pool, { ...change, credentialRef: 'wa-second' }, verifier(verify))).rejects.toMatchObject({ message });
      expect(db.connect).not.toHaveBeenCalled();
    }
  });

  it('names only the field of a rejected value', async () => {
    const db = database();

    await expect(createEndpoint(db.pool, { organizationId: 7, actor: 'ops', phoneNumberId: '1', wabaId: '2', appRef: 'main', credentialRef: 'EAAGsecret', displayName: 'Shop', production: true }))
      .rejects.toMatchObject({ message: 'Invalid credentialRef' });
    expect(db.connect).not.toHaveBeenCalled();
  });

  // The CLI as shipped, pointed at no database: these are refused before any connection.
  function cli(...args: string[]) {
    const result = spawnSync('node_modules/.bin/tsx', ['scripts/whatsapp-endpoint.ts', ...args], {
      encoding: 'utf8',
      timeout: 60000,
      env: { ...process.env, DB_HOST: '/nonexistent', DB_PORT: '1', DIALOGCART_ASSISTANCE_TENANTS: '7', DIALOGCART_ASSISTANCE_DRAIN_TENANTS: '' },
    });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  }
  const target = ['--organization', '7', '--actor', 'ops', '--installation', randomUUID(), '--revision', randomUUID()];

  it.each([
    ['verify', [], 'command failed'],
    ['enable', ['--contact-verified', '+447700900123'], 'Assistance tenant lists'],
    ['rotate', ['--credential-ref', 'wa-second'], 'command failed'],
    ['rotate', ['--credential-ref', 'EAAGsecret'], 'Invalid credentialRef'],
    ['qualify', ['--gate', 'EAAGsecret', '--evidence', 'x'], 'Invalid gate'],
    ['set-web', [], 'exactly one of'],
    ['EAAGsecret', [], 'Unknown verb'],
    ['show', ['--token', 'EAAGsecret'], 'command failed'],
  ])('command line %s %j is refused without echoing values', (verb, extra, message) => {
    const result = cli(verb, ...target, ...extra);

    expect(result.status).toBe(1);
    expect(result.output).toContain(message);
    expect(result.output).not.toContain('EAAG');
  }, 90000);
});
