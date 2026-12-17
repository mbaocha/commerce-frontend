import type { Buffer } from 'node:buffer';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

function directory(orgId: number) {
  if (!Number.isSafeInteger(orgId) || orgId < 1) {
    throw new Error('Invalid organization');
  }
  return path.join(process.cwd(), 'uploads', 'knowledge', String(orgId));
}

function objectStore(action: 'put' | 'get' | 'delete', key: string, body?: Buffer) {
  for (const name of ['ENDPOINT', 'REGION', 'BUCKET', 'ACCESS_KEY_ID', 'SECRET_ACCESS_KEY']) {
    if (!process.env[`KNOWLEDGE_S3_${name}`]) {
      throw new Error(`Missing KNOWLEDGE_S3_${name}`);
    }
  }
  const endpoint = new URL(process.env.KNOWLEDGE_S3_ENDPOINT!);
  if (endpoint.protocol !== 'https:' && !(process.env.NODE_ENV !== 'production'
    && endpoint.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(endpoint.hostname))) {
    throw new Error('Knowledge storage requires HTTPS');
  }
  return new Promise<Buffer>((resolve, reject) => {
    const limit = 10 * 1024 * 1024;
    const child = execFile(process.env.KNOWLEDGE_S3_PYTHON || 'python3', ['-B', 'scripts/knowledge-s3.py', action, key], { encoding: 'buffer', maxBuffer: limit, timeout: 60000 }, (error, result) => {
      if (error) {
        reject(new Error(`Knowledge object ${action} failed`));
      } else {
        resolve(result);
      }
    });
    child.stdin?.on('error', () => reject(new Error('Knowledge upload stream failed')));
    child.stdin?.end(body);
  });
}

export async function storeFile(orgId: number, filename: string, buffer: Buffer): Promise<string> {
  const dir = directory(orgId);
  const id = randomUUID();
  const backend = process.env.KNOWLEDGE_STORAGE ?? 'local';
  if (backend === 's3') {
    const key = `knowledge/${orgId}/${id}`;
    await objectStore('put', key, buffer);
    return `s3:${key}`;
  }
  if (backend !== 'local') {
    throw new Error('Invalid knowledge storage backend');
  }
  await fs.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, `${id}-${filename.replace(/[^\w.-]/g, '_')}`);
  await fs.writeFile(filePath, buffer);
  return filePath;
}

// Resolve existing references independently of the selected write backend.
function objectKey(orgId: number, ref: string) {
  const dir = directory(orgId);
  if (ref.startsWith(`s3:knowledge/${orgId}/`) && /^[a-f0-9-]{36}$/.test(path.basename(ref))
    && ref === `s3:knowledge/${orgId}/${path.basename(ref)}`) {
    return ref.slice(3);
  }
  if (path.dirname(ref) === dir && /^[a-f0-9-]{36}-[\w.-]*$/.test(path.basename(ref))) {
    return null;
  }
  throw new Error('Invalid knowledge file reference');
}

export async function deleteFile(orgId: number, filePath: string): Promise<void> {
  const key = objectKey(orgId, filePath);
  if (key) {
    await objectStore('delete', key);
    return;
  }
  try {
    await fs.unlink(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
}

export async function readFile(orgId: number, filePath: string): Promise<Buffer> {
  const key = objectKey(orgId, filePath);
  return key ? objectStore('get', key) : fs.readFile(filePath);
}
