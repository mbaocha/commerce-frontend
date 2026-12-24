import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { APP_SECRET, keyOf, secretDirectory, VERIFY_TOKEN } from './whatsapp.fixtures';
import { accessToken, addressAad, appSecrets, contentAad, dataKeys, decrypt, digest, encrypt, SecretUnavailable } from './whatsappSecrets';

vi.mock('@/libs/DB', () => ({ connection: {} }));

describe('whatsApp secrets', () => {
  let secrets: Awaited<ReturnType<typeof secretDirectory>>;
  const scope = { organizationId: 1, installationId: randomUUID() };

  beforeAll(async () => {
    secrets = await secretDirectory();
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  it('fails closed with no or an unusable directory', async () => {
    vi.stubEnv('DIALOGCART_WHATSAPP_SECRET_DIR', '');

    await expect(appSecrets('main')).rejects.toThrow(SecretUnavailable);
    await expect(dataKeys()).rejects.toThrow(SecretUnavailable);

    vi.stubEnv('DIALOGCART_WHATSAPP_SECRET_DIR', `${secrets.dir}/missing`);

    await expect(appSecrets('main')).rejects.toThrow();
  });

  it('reads app secrets at each use and refuses path-like references', async () => {
    vi.stubEnv('DIALOGCART_WHATSAPP_SECRET_DIR', secrets.dir);

    expect(await appSecrets('main')).toEqual({ appSecrets: [APP_SECRET], verifyToken: VERIFY_TOKEN });

    await secrets.write('app-main.json', { appSecret: 'new', previousAppSecret: APP_SECRET, verifyToken: VERIFY_TOKEN });

    expect((await appSecrets('main'))?.appSecrets).toEqual(['new', APP_SECRET]);
    expect(await appSecrets('absent')).toBeNull();

    for (const appRef of ['../main', 'main/..', 'MAIN', '', '%2e%2e', 'a'.repeat(33)]) {
      expect(await appSecrets(appRef)).toBeNull();
    }
    for (const reference of ['../wa-first', 'wa-../x', 'app-main.json', 'data-keys.json']) {
      await expect(accessToken(reference)).rejects.toThrow('Invalid WhatsApp credential reference');
    }
  });

  it('never quotes a malformed file', async () => {
    vi.stubEnv('DIALOGCART_WHATSAPP_SECRET_DIR', secrets.dir);
    await secrets.write('app-bad.json', '{"appSecret":"leak-me"');
    await secrets.write('wa-bad', 'two words');

    await expect(appSecrets('bad')).rejects.toThrow(/^WhatsApp secret file is malformed: app-bad\.json$/u);
    await expect(accessToken('wa-bad')).rejects.toThrow(/^WhatsApp credential is malformed$/u);
  });

  it('requires 32-byte keys with distinct ids, current first', async () => {
    vi.stubEnv('DIALOGCART_WHATSAPP_SECRET_DIR', secrets.dir);
    await secrets.keys(['k2', 2], ['k1', 1]);

    expect((await dataKeys()).content.map(key => key.id)).toEqual(['k2', 'k1']);

    const good = { current: keyOf('k1', 1) };
    for (const content of [{ current: { id: 'k1', key: 'c2hvcnQ=' } }, { current: keyOf('k1', 1), previous: keyOf('k1', 2) }]) {
      await secrets.write('data-keys.json', { digest: good, content });

      await expect(dataKeys()).rejects.toThrow(SecretUnavailable);
    }
    await secrets.keys(['k1', 1]);
  });

  it('binds digests to the endpoint and domain, and ciphertext to its row and column', async () => {
    vi.stubEnv('DIALOGCART_WHATSAPP_SECRET_DIR', secrets.dir);
    const { digest: [key], content } = await dataKeys();
    const other = { ...scope, installationId: randomUUID() };

    expect(new Set([
      digest(key, scope, 'user', 'x'),
      digest(key, scope, 'message', 'x'),
      digest(key, other, 'user', 'x'),
      digest(key, { ...scope, organizationId: 2 }, 'user', 'x'),
    ]).size).toBe(4);

    const row = randomUUID();
    const stored = encrypt(content[0], contentAad('events', scope, row), 'hello');

    expect(stored.includes(Buffer.from('hello'))).toBe(false);
    expect(decrypt(content, content[0].id, contentAad('events', scope, row), stored)).toBe('hello');

    for (const aad of [contentAad('deliveries', scope, row), contentAad('events', other, row), addressAad(scope, row)]) {
      expect(() => decrypt(content, content[0].id, aad, stored)).toThrow();
    }

    expect(() => decrypt(content, 'gone', contentAad('events', scope, row), stored)).toThrow(SecretUnavailable);
  });
});
