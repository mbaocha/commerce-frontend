// ADR-012 Phase 6 (6C-1): file secrets, keyed digests and ciphertext for WhatsApp transport.
// Every file is read at each use: never cached, never logged.
import { Buffer } from 'node:buffer';
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { z } from 'zod';

export class SecretUnavailable extends Error {}

// Content-free by contract: callers pass counts, codes and reasons only.
/* eslint-disable no-console -- the signals are the worker's and ingress's operational output */
export function signal(event: string, fields: Record<string, number | string> = {}, level: 'info' | 'warn' | 'error' = 'warn') {
  console[level](JSON.stringify({ event, ...fields }));
}
/* eslint-enable no-console */

export const appRefPattern = /^[a-z0-9][a-z0-9_-]{0,31}$/u;
const credentialPattern = /^wa-[a-z0-9][a-z0-9_-]{0,60}$/u;

function directory() {
  const value = process.env.DIALOGCART_WHATSAPP_SECRET_DIR;
  if (!value) {
    throw new SecretUnavailable('WhatsApp secret directory is not set');
  }
  return value;
}

// Parse and read errors are replaced: they can quote the file.
async function secretFile(name: string) {
  const value = await readFile(join(directory(), name), 'utf8').catch(() => '');
  if (!value.trim()) {
    throw new SecretUnavailable(`WhatsApp secret file is unreadable: ${name}`);
  }
  return value;
}

async function jsonFile<T>(name: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>) {
  const value = await secretFile(name);
  try {
    return schema.parse(JSON.parse(value));
  } catch {
    throw new SecretUnavailable(`WhatsApp secret file is malformed: ${name}`);
  }
}

const appSchema = z.object({
  appSecret: z.string().min(1),
  previousAppSecret: z.string().min(1).optional(),
  verifyToken: z.string().min(1),
});

// Null means this app is not configured here (404); a broken directory or file throws (500).
export async function appSecrets(appRef: string) {
  if (!appRefPattern.test(appRef)) {
    return null;
  }
  const dir = directory();
  if (!(await stat(dir)).isDirectory()) {
    throw new SecretUnavailable('WhatsApp secret directory is not a directory');
  }
  const name = `app-${appRef}.json`;
  const missing = await stat(join(dir, name)).then(() => false, (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
  if (missing) {
    return null;
  }
  const file = await jsonFile(name, appSchema);
  return {
    appSecrets: file.previousAppSecret ? [file.appSecret, file.previousAppSecret] : [file.appSecret],
    verifyToken: file.verifyToken,
  };
}

export async function accessToken(credentialRef: string) {
  if (!credentialPattern.test(credentialRef)) {
    throw new SecretUnavailable('Invalid WhatsApp credential reference');
  }
  const token = (await secretFile(credentialRef)).trim();
  if (!/^[\x21-\x7E]+$/u.test(token)) {
    throw new SecretUnavailable('WhatsApp credential is malformed');
  }
  return token;
}

const keySchema = z.object({
  id: z.string().regex(/^[\w-]{1,32}$/u),
  key: z.string().transform(value => Buffer.from(value, 'base64')).refine(value => value.length === 32),
});
const ringSchema = z.object({ current: keySchema, previous: keySchema.optional() })
  .refine(ring => ring.previous?.id !== ring.current.id);
const dataKeySchema = z.object({ digest: ringSchema, content: ringSchema });

export type Key = z.infer<typeof keySchema>;
// Current key first.
export type DataKeys = { digest: [Key, ...Key[]]; content: [Key, ...Key[]] };

export async function dataKeys(): Promise<DataKeys> {
  const file = await jsonFile('data-keys.json', dataKeySchema);
  const ring = (value: z.infer<typeof ringSchema>): [Key, ...Key[]] => value.previous ? [value.current, value.previous] : [value.current];
  return { digest: ring(file.digest), content: ring(file.content) };
}

export type Scope = { organizationId: number; installationId: string };

export function digest(key: Key, scope: Scope, domain: 'user' | 'message', value: string) {
  return createHmac('sha256', key.key)
    .update(JSON.stringify(['dialogcart.whatsapp', domain, scope.organizationId, scope.installationId.toLowerCase(), value]))
    .digest('hex');
}

export const digests = (keys: DataKeys, scope: Scope, domain: 'user' | 'message', value: string) =>
  keys.digest.map(key => digest(key, scope, domain, value));

// iv(12) || tag(16) || ciphertext. The AAD ties the value to its row and column.
export function encrypt(key: Key, aad: (string | number)[], plaintext: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key.key, iv);
  cipher.setAAD(Buffer.from(JSON.stringify(aad)));
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

export function decrypt(ring: Key[], keyId: string, aad: (string | number)[], value: Buffer) {
  const key = ring.find(candidate => candidate.id === keyId);
  if (!key) {
    throw new SecretUnavailable('WhatsApp content key is not configured');
  }
  const decipher = createDecipheriv('aes-256-gcm', key.key, value.subarray(0, 12), { authTagLength: 16 });
  decipher.setAAD(Buffer.from(JSON.stringify(aad)));
  decipher.setAuthTag(value.subarray(12, 28));
  return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString('utf8');
}

export const addressAad = (scope: Scope, userDigest: string) =>
  ['address', scope.organizationId, scope.installationId.toLowerCase(), userDigest];

export const contentAad = (table: 'events' | 'deliveries', scope: Scope, rowId: string) =>
  [table, scope.organizationId, scope.installationId.toLowerCase(), rowId, 'content'];
