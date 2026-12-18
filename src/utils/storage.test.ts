import { Buffer } from 'node:buffer';
import { randomInt } from 'node:crypto';
import { rmdir } from 'node:fs/promises';
import { createServer } from 'node:http';

import sharp from 'sharp';
import { afterEach, expect, it, vi } from 'vitest';

import { deleteFile, deleteImage, prepareImage, readFile, signImage, storeFile } from './storage';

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
