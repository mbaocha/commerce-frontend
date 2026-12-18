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

function objectStore(action: 'put' | 'get' | 'delete' | 'sign', key: string, body?: Buffer) {
  const media = key.startsWith('media/');
  const prefix = media ? 'MEDIA_S3_' : 'KNOWLEDGE_S3_';
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, NODE_ENV: process.env.NODE_ENV };
  for (const name of ['ENDPOINT', 'REGION', 'BUCKET', 'ACCESS_KEY_ID', 'SECRET_ACCESS_KEY', 'SESSION_TOKEN']) {
    env[`KNOWLEDGE_S3_${name}`] = process.env[prefix + name];
  }
  if (media && env.KNOWLEDGE_S3_BUCKET && env.KNOWLEDGE_S3_ACCESS_KEY_ID && (env.KNOWLEDGE_S3_BUCKET === process.env.KNOWLEDGE_S3_BUCKET
    || env.KNOWLEDGE_S3_ACCESS_KEY_ID === process.env.KNOWLEDGE_S3_ACCESS_KEY_ID)) {
    throw new Error('Separate media storage required');
  }
  for (const name of ['ENDPOINT', 'REGION', 'BUCKET', 'ACCESS_KEY_ID', 'SECRET_ACCESS_KEY']) {
    if (!env[`KNOWLEDGE_S3_${name}`]?.trim()) {
      throw new Error(`Missing ${prefix}${name}`);
    }
  }
  if (!media) {
    // Preserve existing knowledge runtime settings without exposing media secrets.
    for (const [name, value] of Object.entries(process.env)) {
      if (!name.startsWith('MEDIA_S3_')) {
        env[name] = value;
      }
    }
  }
  const endpoint = new URL(env.KNOWLEDGE_S3_ENDPOINT!);
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('Invalid storage endpoint');
  }
  if (endpoint.protocol !== 'https:' && !(process.env.NODE_ENV !== 'production'
    && endpoint.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(endpoint.hostname))) {
    throw new Error('Object storage requires HTTPS');
  }
  return new Promise<Buffer>((resolve, reject) => {
    const limit = 10 * 1024 * 1024;
    const child = execFile(process.env[`${prefix}PYTHON`] || 'python3', ['-B', 'scripts/knowledge-s3.py', action, key], { env, encoding: 'buffer', maxBuffer: limit, timeout: 60000 }, (error, result) => {
      if (error) {
        reject(new Error(`Storage object ${action} failed`));
      } else {
        resolve(result);
      }
    });
    child.stdin?.on('error', () => reject(new Error('Storage upload stream failed')));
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

function mediaKey(orgId: number, id: string) {
  if (!Number.isSafeInteger(orgId) || orgId < 1 || typeof id !== 'string'
    || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) {
    throw new Error('Invalid media identity');
  }
  return `media/${orgId}/${id}`;
}

export async function prepareImage(orgId: number, type: string, body: Buffer) {
  const id = randomUUID();
  const key = mediaKey(orgId, id);
  const limit = 5 * 1024 * 1024;
  if (!body.length || body.length > limit || !['image/png', 'image/jpeg'].includes(type)) {
    throw new Error('Invalid image');
  }
  const { default: sharp } = await import('sharp');
  const image = sharp(body, { limitInputPixels: 16000000, failOn: 'warning' });
  const metadata = await image.metadata();
  if (type !== `image/${metadata.format}` || (metadata.pages ?? 1) !== 1) {
    throw new Error('Unexpected image format');
  }
  const normalized = await image.rotate().png().toBuffer();
  if (normalized.length > limit) {
    throw new Error('Image too large');
  }
  // The publisher can persist this identity before a potentially ambiguous PUT.
  return {
    asset: { id, size: normalized.length, contentType: 'image/png' as const },
    upload: async () => {
      await objectStore('put', key, normalized);
    },
  };
}

// Call only after verifying the current published association for this tenant.
export async function signImage(orgId: number, id: string) {
  return (await objectStore('sign', mediaKey(orgId, id))).toString('utf8');
}

export async function deleteImage(orgId: number, id: string) {
  await objectStore('delete', mediaKey(orgId, id));
}
