// ADR-012 6C-1 test support: temporary secret files, seeded endpoints, signed webhook requests and
// a loopback fake of Meta. Imported by tests only.
import { Buffer } from 'node:buffer';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtemp, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client, Pool } from 'pg';
import { vi } from 'vitest';

import { POST } from '@/app/api/whatsapp/webhook/[appRef]/route';

export const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && process.env.DB_NAME === 'dialogcart_test_p6_whatsapp' && process.env.DB_HOST?.startsWith('/');

export const APP_SECRET = 'app-secret-main-0123456789';
export const VERIFY_TOKEN = 'verify-token-main-0123456789';
export const ACCESS_TOKEN = 'EAAaccess0123456789token';

export const keyOf = (id: string, byte: number) => ({ id, key: Buffer.alloc(32, byte).toString('base64') });

export async function secretDirectory() {
  const dir = await mkdtemp(join(tmpdir(), 'wa-secrets-'));
  const write = (name: string, value: unknown) =>
    writeFile(join(dir, name), typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
  const keys = (current: [string, number], previous?: [string, number]) => {
    const ring = { current: keyOf(...current), ...(previous ? { previous: keyOf(...previous) } : {}) };
    return write('data-keys.json', { digest: ring, content: ring });
  };
  await write('app-main.json', { appSecret: APP_SECRET, verifyToken: VERIFY_TOKEN });
  await write('app-other.json', { appSecret: 'app-secret-other', verifyToken: 'verify-token-other' });
  await write('wa-first', `${ACCESS_TOKEN}\n`);
  await keys(['k1', 1]);
  return { dir, write, keys, remove: (name: string) => unlink(join(dir, name)) };
}

export type Endpoint = {
  organizationId: number;
  installationId: string;
  appRef: string;
  wabaId: string;
  phoneNumberId: string;
};

const settings = () => ({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT),
  user: process.env.CHAT_FIXTURE_USER,
  database: process.env.DB_NAME,
});

let numbers = 5_000_000 + Math.floor(Math.random() * 1_000_000);

export function database() {
  const operator = new Pool(settings());
  const rows = async (sql: string, values: unknown[] = []) => (await operator.query(sql, values)).rows;

  async function endpoint(options: { org?: number; app?: string; waba?: string; active?: boolean } = {}): Promise<Endpoint> {
    const made = {
      organizationId: options.org ?? 1,
      installationId: randomUUID(),
      appRef: options.app ?? 'main',
      wabaId: options.waba ?? '900',
      phoneNumberId: String(++numbers),
    };
    await rows('INSERT INTO chat_installations(organization_id,id,channel,enabled,verified_at) VALUES($1,$2,\'whatsapp\',true,now())', [made.organizationId, made.installationId]);
    await rows(`INSERT INTO whatsapp_endpoints(organization_id,installation_id,phone_number_id,waba_id,app_ref,
      credential_ref,display_name,consent_mode,active,revision) VALUES($1,$2,$3,$4,$5,'wa-first','Shop','notice',$6,gen_random_uuid())`, [made.organizationId, made.installationId, made.phoneNumberId, made.wabaId, made.appRef, options.active ?? true]);
    return made;
  }

  async function holder() {
    const client = new Client(settings());
    await client.connect();
    await client.query('BEGIN');
    return client;
  }

  const waiting = () => vi.waitFor(async () => {
    const blocked = await rows('SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type=\'Lock\'');
    if (!blocked.length) {
      throw new Error('Nothing is waiting yet');
    }
  });

  const clear = async () => {
    await rows('DELETE FROM whatsapp_deliveries');
    await rows('DELETE FROM whatsapp_events');
    // A thread grant references its thread, revoked or not.
    await rows('DELETE FROM chat_visitor_grants WHERE thread_id IS NOT NULL');
    await rows('DELETE FROM whatsapp_threads');
    await rows('UPDATE whatsapp_endpoints SET active=false');
  };

  return { operator, rows, endpoint, holder, waiting, clear };
}

export const seconds = (hoursAgo = 0) => String(Math.floor(Date.now() / 1000 - hoursAgo * 3600));

export type User = { userId: string; waId?: string };

export const user = (name: string): User => ({ userId: `US.${name}`, waId: `4477009${String(Math.abs([...name].reduce((n, c) => n * 31 + c.charCodeAt(0), 7)) % 100000).padStart(5, '0')}` });

export const text = (from: User, body: string, id = `wamid.${randomUUID()}`, hoursAgo = 0) => ({
  id,
  from: from.waId,
  from_user_id: from.userId,
  timestamp: seconds(hoursAgo),
  type: 'text',
  text: { body },
});

export const change = (from: User, to: User, id = `wamid.${randomUUID()}`, hoursAgo = 0) => ({
  id,
  from: from.waId,
  from_user_id: from.userId,
  timestamp: seconds(hoursAgo),
  type: 'system',
  system: { type: from.userId === to.userId ? 'user_changed_number' : 'user_changed_user_id', user_id: to.userId, wa_id: to.waId },
});

export const status = (id: string, state: string, callback?: string, hoursAgo = 0, code?: number) => ({
  id,
  status: state,
  timestamp: seconds(hoursAgo),
  ...(callback ? { biz_opaque_callback_data: callback } : {}),
  ...(code ? { errors: [{ code }] } : {}),
});

export const entry = (endpoint: Endpoint, value: { messages?: unknown[]; statuses?: unknown[]; contacts?: unknown[] }) => ({
  id: endpoint.wabaId,
  changes: [{ field: 'messages', value: { metadata: { phone_number_id: endpoint.phoneNumberId }, ...value } }],
});

export const payload = (...entries: unknown[]) => ({ object: 'whatsapp_business_account', entry: entries });

export const signature = (body: string | Buffer, secret = APP_SECRET) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

export async function post(body: unknown, options: { app?: string; secret?: string } = {}) {
  const raw = JSON.stringify(body);
  const app = options.app ?? 'main';
  const response = await POST(new Request(`http://localhost/api/whatsapp/webhook/${app}`, {
    method: 'POST',
    headers: { 'x-hub-signature-256': signature(raw, options.secret) },
    body: raw,
  }), { params: Promise.resolve({ appRef: app }) });
  return response.status;
}

// Collects every console line, so tests can scan signals and vitest does not fail on them.
export function captureConsole() {
  const lines: string[] = [];
  for (const level of ['debug', 'log', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...parts: unknown[]) => {
      lines.push(parts.map(part => part instanceof Error ? `${part.message}\n${part.stack}` : String(part)).join(' '));
    });
  }
  return lines;
}

export type MetaRequest = { method: string; url: string; authorization: string; body: any };
export type MetaReply = { status?: number; body?: unknown; headers?: Record<string, string>; hang?: boolean };

export async function fakeMeta() {
  const requests: MetaRequest[] = [];
  let next = 0;
  const state: { reply: (request: MetaRequest) => MetaReply | Promise<MetaReply> } = {
    reply: () => ({ body: { messages: [{ id: `wamid.out.${++next}` }] } }),
  };
  const server = createServer((incoming, outgoing) => {
    const chunks: Buffer[] = [];
    incoming.on('data', chunk => chunks.push(chunk));
    incoming.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const request = {
        method: incoming.method ?? '',
        url: incoming.url ?? '',
        authorization: incoming.headers.authorization ?? '',
        body: raw ? JSON.parse(raw) : null,
      };
      requests.push(request);
      const reply = await state.reply(request);
      if (reply.hang) {
        return;
      }
      outgoing.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json', ...reply.headers });
      outgoing.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {}));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = () => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  };
  return { url, requests, state, close };
}
