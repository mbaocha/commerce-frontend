import { Buffer } from 'node:buffer';
import { randomInt } from 'node:crypto';
import { rmdir } from 'node:fs/promises';
import { createServer } from 'node:http';

import { afterEach, expect, it, vi } from 'vitest';

import { deleteFile, readFile, storeFile } from './storage';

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
