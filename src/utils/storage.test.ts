import { Buffer } from 'node:buffer';
import { randomInt } from 'node:crypto';
import { rmdir } from 'node:fs/promises';
import { createServer } from 'node:http';

import sharp from 'sharp';
import { afterEach, expect, it, vi } from 'vitest';

import { purge } from '@/services/attachmentStorage';

import { attachmentObject, attachmentStorageConfig, deleteFile, deleteImage, prepareImage, readFile, signImage, storeFile } from './storage';

// The storage match reads this record; the delete gate and the child run unchanged.
const { record } = vi.hoisted(() => ({ record: { rows: [{ bucket: 'files', environment: 'test' }], rowCount: 1 } }));
vi.mock('@/libs/DB', () => ({ connection: { query: async () => record } }));

afterEach(() => vi.unstubAllEnvs());

it('keeps local files scoped to their tenant across a backend change', async () => {
  vi.stubEnv('KNOWLEDGE_STORAGE', 'local');
  const org = randomInt(100000000, 2000000000);
  const body = Buffer.from('private');
  const ref = await storeFile(org, '../guide.txt', body);
  try {
    vi.stubEnv('KNOWLEDGE_STORAGE', 's3');

    await expect(readFile(org, ref)).resolves.toEqual(body);
    await expect(readFile(org + 1, ref)).rejects.toThrow();
    await expect(deleteFile(org + 1, ref)).rejects.toThrow();
    await expect(deleteFile(org, `${ref}/../other`)).rejects.toThrow();
  } finally {
    await deleteFile(org, ref);
    await rmdir(`uploads/knowledge/${org}`);
  }
});

it('fails closed when S3 is selected without credentials', async () => {
  vi.stubEnv('KNOWLEDGE_STORAGE', 's3');
  vi.stubEnv('KNOWLEDGE_S3_SECRET_ACCESS_KEY', '');

  await expect(storeFile(1, 'note.txt', Buffer.from('private'))).rejects.toThrow('Missing');
});

it.runIf(process.env.RUN_STORAGE_S3_TEST === '1')('sends tenant-scoped signed requests to a local S3 stub', async () => {
  const calls: string[] = [];
  const body = Buffer.from([0, 1, 255]);
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    if (!req.headers.authorization?.startsWith('AWS4-HMAC-SHA256 ')
      || (req.method === 'PUT' && !Buffer.concat(chunks).equals(body))) {
      res.writeHead(403).end();
      return;
    }
    calls.push(`${req.method} ${req.url}`);
    res.end(req.method === 'GET' ? body : undefined);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Missing local port');
    }
    vi.stubEnv('KNOWLEDGE_STORAGE', 's3');
    vi.stubEnv('KNOWLEDGE_S3_ENDPOINT', `http://127.0.0.1:${address.port}`);
    vi.stubEnv('KNOWLEDGE_S3_BUCKET', 'private-test');
    vi.stubEnv('KNOWLEDGE_S3_REGION', 'us-east-1');
    vi.stubEnv('KNOWLEDGE_S3_ACCESS_KEY_ID', 'fake');
    vi.stubEnv('KNOWLEDGE_S3_SECRET_ACCESS_KEY', 'fake');
    vi.stubEnv('KNOWLEDGE_S3_SESSION_TOKEN', '');
    const ref = await storeFile(42, 'private.txt', body);

    expect(ref).toMatch(/^s3:knowledge\/42\/[a-f0-9-]{36}$/);
    await expect(readFile(43, ref)).rejects.toThrow();
    await expect(deleteFile(43, ref)).rejects.toThrow();
    await expect(readFile(42, ref)).resolves.toEqual(body);

    await deleteFile(42, ref);

    expect(calls).toEqual(['PUT', 'GET', 'DELETE'].map(m => `${m} /private-test/${ref.slice(3)}`));
  } finally {
    server.close();
  }
}, 15000);

it('rejects invalid images and unscoped keys before storage', async () => {
  const png = await sharp({ create: { width: 1, height: 1, channels: 3, background: 'red' } }).png().toBuffer();

  await expect(prepareImage(1, 'image/jpeg', png)).rejects.toThrow('Unexpected');
  await expect(prepareImage(1, 'image/svg+xml', png)).rejects.toThrow('Invalid');
  await expect(prepareImage(1, 'image/png', Buffer.alloc(5242881))).rejects.toThrow('Invalid');
  await expect(prepareImage(1, 'image/png', png.subarray(0, 9))).rejects.toThrow();

  const large = await sharp({ create: { width: 4001, height: 4000, channels: 3, background: 'black' } }).png().toBuffer();

  await expect(prepareImage(1, 'image/png', large)).rejects.toThrow(/pixel limit/i);
  await expect(signImage(1, '../2/key')).rejects.toThrow('Invalid');
  await expect(deleteImage(-1, 'x')).rejects.toThrow('Invalid');

  const pending = await prepareImage(1, 'image/png', png);

  await expect(prepareImage(1, 'image/png', Buffer.alloc(0))).rejects.toThrow('Invalid');
  await expect(signImage(1, '00000000-0000-0000-0000-000000000000')).rejects.toThrow('Invalid');
  await expect(signImage(1, `s3:knowledge/1/${pending.asset.id}`)).rejects.toThrow('Invalid');
  await expect(readFile(1, `s3:media/1/${pending.asset.id}`)).rejects.toThrow('Invalid knowledge');

  vi.stubEnv('MEDIA_S3_BUCKET', 'isolated');
  vi.stubEnv('MEDIA_S3_ACCESS_KEY_ID', 'media');
  vi.stubEnv('MEDIA_S3_SECRET_ACCESS_KEY', '');

  await expect(pending.upload()).rejects.toThrow('Missing');

  vi.stubEnv('KNOWLEDGE_S3_BUCKET', 'isolated');

  await expect(pending.upload()).rejects.toThrow('Separate');

  vi.stubEnv('KNOWLEDGE_S3_BUCKET', 'other');
  vi.stubEnv('KNOWLEDGE_S3_ACCESS_KEY_ID', 'media');

  await expect(pending.upload()).rejects.toThrow('Separate');
});

it.runIf(process.env.RUN_STORAGE_S3_TEST === '1')('normalizes and signs bounded tenant media with isolated credentials', async () => {
  const calls: string[] = [];
  let drop = false;
  let stored = Buffer.alloc(0);
  const server = createServer(async (req, res) => {
    const data = [];
    for await (const chunk of req) {
      data.push(chunk);
    }
    if (!req.headers.authorization?.includes('Credential=media/')
      || (req.method === 'PUT' && (req.headers['content-type'] !== 'image/png'
        || req.headers['cache-control'] !== 'private, no-store'))) {
      res.writeHead(403).end();
      return;
    }
    calls.push(`${req.method} ${req.url}`);
    if (req.method === 'PUT') {
      stored = Buffer.concat(data);
      if (drop) {
        res.destroy();
        return;
      }
    }
    res.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Missing local port');
    }
    vi.stubEnv('MEDIA_S3_ENDPOINT', `http://127.0.0.1:${address.port}`);
    vi.stubEnv('MEDIA_S3_REGION', 'us-east-1');
    vi.stubEnv('MEDIA_S3_BUCKET', 'images');
    vi.stubEnv('MEDIA_S3_ACCESS_KEY_ID', 'media');
    vi.stubEnv('MEDIA_S3_SECRET_ACCESS_KEY', 'fake');
    vi.stubEnv('MEDIA_S3_SESSION_TOKEN', '');
    vi.stubEnv('KNOWLEDGE_S3_ACCESS_KEY_ID', 'knowledge');
    const jpeg = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } })
      .withMetadata().jpeg().toBuffer();
    const { asset, upload } = await prepareImage(42, 'image/jpeg', jpeg);

    await upload();

    expect(asset.size).toBe(stored.length);

    const metadata = await sharp(stored).metadata();

    expect(metadata.format).toBe('png');
    expect(metadata.exif).toBeUndefined();

    const url = new URL(await signImage(42, asset.id));

    expect(url.pathname).toBe(`/images/media/42/${asset.id}`);
    expect(url.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[a-f0-9]{64}$/);
    expect(new URL(await signImage(43, asset.id)).pathname).toBe(`/images/media/43/${asset.id}`);

    await deleteImage(42, asset.id);
    vi.stubEnv('MEDIA_S3_ACCESS_KEY_ID', 'denied');

    await expect(upload()).rejects.toThrow('Storage object put failed');

    vi.stubEnv('MEDIA_S3_ENDPOINT', 'http://example.invalid');

    await expect(signImage(42, asset.id)).rejects.toThrow('requires HTTPS');
    expect(calls).toEqual([`PUT ${url.pathname}`, `DELETE ${url.pathname}`]);

    vi.stubEnv('MEDIA_S3_ENDPOINT', `http://127.0.0.1:${address.port}`);
    vi.stubEnv('MEDIA_S3_ACCESS_KEY_ID', 'media');
    const pending = await prepareImage(42, 'image/jpeg', jpeg);
    drop = true;
    calls.length = 0;

    await expect(pending.upload()).rejects.toThrow('Storage object put failed');

    const key = `/images/media/42/${pending.asset.id}`;

    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every(call => call === `PUT ${key}`)).toBe(true);

    await deleteImage(42, pending.asset.id);

    expect(calls.at(-1)).toBe(`DELETE ${key}`);
  } finally {
    server.close();
  }
}, 15000);

// ADR-012 5C.1: a separate bucket and two key pairs, or nothing.
const attachmentSettings = { ENDPOINT: 'http://127.0.0.1:9', REGION: 'us-east-1', BUCKET: 'files', ENVIRONMENT: 'test', ACCESS_KEY_ID: 'runtime', SECRET_ACCESS_KEY: 'runtime-secret', CLEANUP_ACCESS_KEY_ID: 'cleanup', CLEANUP_SECRET_ACCESS_KEY: 'cleanup-secret', SESSION_TOKEN: '', CLEANUP_SESSION_TOKEN: '' };
const configure = (change: Record<string, string> = {}) => {
  for (const [name, value] of Object.entries({ ...attachmentSettings, ...change })) {
    vi.stubEnv(`ATTACHMENT_S3_${name}`, value);
  }
};

it('refuses shared, incomplete or insecure attachment storage and has no local fallback', async () => {
  vi.stubEnv('KNOWLEDGE_S3_BUCKET', 'knowledge');
  vi.stubEnv('KNOWLEDGE_S3_ACCESS_KEY_ID', 'knowledge-key');
  vi.stubEnv('MEDIA_S3_BUCKET', 'media');
  vi.stubEnv('MEDIA_S3_ACCESS_KEY_ID', 'media-key');
  configure();

  expect(attachmentStorageConfig().bucket).toBe('files');

  const refused: [Record<string, string>, string][] = [
    [{ BUCKET: 'knowledge' }, 'Separate'],
    [{ BUCKET: 'media' }, 'Separate'],
    [{ ACCESS_KEY_ID: 'knowledge-key' }, 'Separate'],
    [{ CLEANUP_ACCESS_KEY_ID: 'media-key' }, 'Separate'],
    [{ CLEANUP_ACCESS_KEY_ID: 'runtime' }, 'Separate'],
    [{ ENVIRONMENT: '' }, 'Missing'],
    [{ CLEANUP_SECRET_ACCESS_KEY: '' }, 'Missing'],
    [{ ENDPOINT: 'http://example.invalid' }, 'HTTPS'],
  ];
  for (const [change, message] of refused) {
    configure(change);

    expect(() => attachmentStorageConfig()).toThrow(message);
    await expect(attachmentObject('put', `attachments/1/${'a'.repeat(36)}`, Buffer.from('x'), ['image/png'])).rejects.toThrow(message);
  }
  configure();

  await expect(attachmentObject('put', 'knowledge/1/x', Buffer.from('x'))).rejects.toThrow('Invalid attachment key');
});

it.runIf(process.env.RUN_STORAGE_S3_TEST === '1')('puts, lists by page and purges every version with separate child environments', async () => {
  // A versioned stub: two keys share a prefix; listing returns two entries a page.
  const versions = new Map<string, string[]>();
  const calls: { method: string; key: string; signer: string; type?: string; body?: Buffer }[] = [];
  let sequence = 0;
  let keep = false;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const url = new URL(req.url!, 'http://stub');
    const key = url.pathname.replace('/files/', '');
    const signer = /Credential=([^/]+)\//.exec(req.headers.authorization ?? '')?.[1] ?? '';
    calls.push({ method: req.method!, key, signer, type: req.headers['content-type'], body: Buffer.concat(chunks) });
    if (req.method === 'PUT') {
      versions.set(key, [`v${++sequence}`, ...versions.get(key) ?? []]);
      res.end();
    } else if (req.method === 'DELETE') {
      const id = url.searchParams.get('versionId');
      if (!keep) {
        versions.set(key, (versions.get(key) ?? []).filter(version => version !== id));
      }
      res.writeHead(204).end();
    } else {
      const prefix = url.searchParams.get('prefix')!;
      const all = [...versions].filter(([name]) => name.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b)).flatMap(([name, ids]) => ids.map(id => [name, id]));
      const marker = url.searchParams.get('version-id-marker');
      const rest = all.slice(marker ? all.findIndex(([, id]) => id === marker) + 1 : 0);
      const page = rest.slice(0, 2);
      const more = rest.length > page.length;
      // The newest entry of the first key is reported as a delete marker.
      const entry = ([name, id]: string[], index: number) => `<${index ? 'Version' : 'DeleteMarker'}><Key>${name}</Key><VersionId>${id}</VersionId><LastModified>2026-01-01T00:00:00.000Z</LastModified></${index ? 'Version' : 'DeleteMarker'}>`;
      res.writeHead(200, { 'Content-Type': 'application/xml' }).end(`<?xml version="1.0"?><ListVersionsResult><IsTruncated>${more}</IsTruncated>${more ? `<NextKeyMarker>${page.at(-1)![0]}</NextKeyMarker><NextVersionIdMarker>${page.at(-1)![1]}</NextVersionIdMarker>` : ''}${page.map(entry).join('')}</ListVersionsResult>`);
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Missing local port');
    }
    configure({ ENDPOINT: `http://127.0.0.1:${address.port}` });
    const key = `attachments/1/${'a'.repeat(36)}`;
    const other = `attachments/1/${'b'.repeat(36)}`;
    const body = Buffer.from([0, 1, 255]);
    await attachmentObject('put', key, body, ['application/pdf']);

    expect(calls[0]).toMatchObject({ method: 'PUT', key, signer: 'runtime', type: 'application/pdf', body });

    for (const name of [key, key, key, other]) {
      await attachmentObject('put', name, body, ['image/png']);
    }
    calls.length = 0;
    keep = true;

    expect(await purge(key)).toBe('uncertain');

    keep = false;
    calls.length = 0;

    expect(await purge(key)).toBe('purged');
    expect(versions.get(key)).toEqual([]);
    expect(versions.get(other)).toHaveLength(1);
    expect(calls.filter(call => call.method === 'DELETE')).toHaveLength(4);
    expect(calls.filter(call => call.method === 'GET').length).toBeGreaterThan(2);
    expect(calls.every(call => call.signer === 'cleanup')).toBe(true);

    record.rows[0]!.environment = 'other';
    calls.length = 0;

    expect(await purge(other)).toBe('uncertain');
    expect(calls).toEqual([]);
  } finally {
    record.rows[0]!.environment = 'test';
    server.close();
  }
}, 60000);

// The storage child is replaced by a script that reports the names of its environment.
it('gives each storage child only what its action needs', async () => {
  const { mkdtemp, writeFile, chmod, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'dc-child-'));
  const probe = join(dir, 'probe');
  await writeFile(probe, `#!${process.execPath}\nprocess.stdin.resume().on('end', () => process.stdout.write(JSON.stringify(process.env)));\n`);
  await chmod(probe, 0o700);
  try {
    configure();
    vi.stubEnv('ATTACHMENT_S3_PYTHON', probe);
    vi.stubEnv('PRIVATE_SETTING', 'x');
    const environment = async (action: 'put' | 'get' | 'remove' | 'list') => JSON.parse(String(await attachmentObject(action, `attachments/1/${'a'.repeat(36)}`, Buffer.from('[]'), ['image/png'])));
    for (const [action, pair] of [['put', 'runtime'], ['get', 'runtime'], ['list', 'cleanup'], ['remove', 'cleanup']] as const) {
      const env = await environment(action);

      expect(env.KNOWLEDGE_S3_ACCESS_KEY_ID).toBe(pair);
      expect(env.KNOWLEDGE_S3_SECRET_ACCESS_KEY).toBe(`${pair}-secret`);
      expect(Object.keys(env).filter(name => !/^(?:PATH|NODE_ENV|KNOWLEDGE_S3_\w+)$/.test(name))).toEqual([]);
    }
    vi.stubEnv('KNOWLEDGE_STORAGE', 's3');
    for (const [name, value] of Object.entries({ ENDPOINT: 'http://127.0.0.1:9', REGION: 'r', BUCKET: 'knowledge', ACCESS_KEY_ID: 'k', SECRET_ACCESS_KEY: 's' })) {
      vi.stubEnv(`KNOWLEDGE_S3_${name}`, value);
    }
    vi.stubEnv('KNOWLEDGE_S3_PYTHON', probe);
    vi.stubEnv('KNOWLEDGE_S3_SESSION_TOKEN', '');
    const env = JSON.parse(String(await readFile(1, `s3:knowledge/1/${'c'.repeat(36)}`)));

    expect(Object.keys(env).filter(name => name.startsWith('ATTACHMENT_S3_') || name.startsWith('MEDIA_S3_'))).toEqual([]);
  } finally {
    await rm(dir, { recursive: true });
  }
});
