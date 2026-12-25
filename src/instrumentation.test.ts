import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile } from 'node:fs/promises';
import type { IncomingHttpHeaders } from 'node:http';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

const TOKEN = 'verify-token-sentry-0123456789';
const SIGNATURE = `sha256=${'5e'.repeat(32)}`;
const ACCESS = 'EAAaccess-sentry-0123456789';
const TEXT = 'customer words for the sentry check';
const PHONE = '447700900123';
const query = `hub.mode=subscribe&hub.verify_token=${TOKEN}&hub.challenge=42`;

async function listen(seen: { headers: IncomingHttpHeaders; body: string }[]) {
  const server = createServer((incoming, outgoing) => {
    const chunks: Buffer[] = [];
    incoming.on('data', chunk => chunks.push(chunk));
    incoming.on('end', () => {
      const raw = Buffer.concat(chunks);
      seen.push({ headers: incoming.headers, body: (incoming.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw).toString('utf8') });
      outgoing.end('{"messages":[{"id":"wamid.sentry"}]}');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, port: (server.address() as AddressInfo).port };
}

const send = (port: number, path: string, headers: Record<string, string>, body?: string) => new Promise<void>((resolve, reject) => {
  const outgoing = request({ host: '127.0.0.1', port, path, method: body ? 'POST' : 'GET', headers }, (response) => {
    response.resume();
    response.on('end', resolve);
  });
  outgoing.on('error', reject);
  outgoing.end(body);
});

// Everything the installed SDK sends, as it sends it.
async function captured(runtime: 'nodejs' | 'edge') {
  const sentry: { headers: IncomingHttpHeaders; body: string }[] = [];
  const meta: { headers: IncomingHttpHeaders; body: string }[] = [];
  const collector = await listen(sentry);
  const provider = await listen(meta);
  const secrets = await mkdtemp(join(tmpdir(), 'wa-sentry-'));
  await writeFile(join(secrets, 'wa-first'), `${ACCESS}\n`, { mode: 0o600 });
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/instrumentation.fixtures.ts'], {
    env: {
      ...process.env,
      NODE_ENV: 'production',
      NEXT_RUNTIME: runtime,
      NEXT_PUBLIC_SENTRY_DSN: `http://public@127.0.0.1:${collector.port}/1`,
      DC_OTLP_ENDPOINT: '',
      DIALOGCART_WHATSAPP_SECRET_DIR: secrets,
      FIXTURE_META_URL: `http://127.0.0.1:${provider.port}`,
      FIXTURE_REQUESTS: '3',
      FIXTURE_QUERY: query,
      FIXTURE_SIGNATURE: SIGNATURE,
    },
  });
  let errors = '';
  child.stderr.on('data', chunk => errors += chunk);
  const exited = once(child, 'exit');
  if (runtime === 'nodejs') {
    const [line] = await Promise.race([once(child.stdout, 'data'), exited.then(() => Promise.reject(new Error(errors)))]);
    const port = Number(/port (\d+)/u.exec(String(line))![1]);
    await send(port, `/api/whatsapp/webhook/main?${query}`, {});
    await send(port, '/api/whatsapp/webhook/main', { 'x-hub-signature-256': SIGNATURE, 'content-type': 'application/json' }, JSON.stringify({ from: PHONE, text: TEXT }));
    await send(port, '/api/other?page=kept-value', { 'x-other-header': 'kept-header' });
  }
  const [code] = await exited;

  expect(code, errors).toBe(0);

  collector.server.close();
  provider.server.close();
  return { envelopes: sentry.map(item => item.body).join('\n'), meta };
}

const count = (text: string, type: string) => text.split(`{"type":"${type}"`).length - 1;

describe('what Sentry sends about WhatsApp traffic', () => {
  it('has no verify token, signature, access token, customer text or phone number', async () => {
    const { envelopes, meta } = await captured('nodejs');

    // Not vacuous: errors, transactions, the webhook request and the outbound call were all sent.
    expect(count(envelopes, 'event')).toBeGreaterThanOrEqual(3);
    expect(count(envelopes, 'transaction')).toBeGreaterThanOrEqual(3);
    expect(envelopes).toContain('/api/whatsapp/webhook/main');
    expect(envelopes).toContain('x-hub-signature-256');
    expect(envelopes).toContain('/v27.0/1/messages');
    expect(meta).toHaveLength(1);

    const occurrences = [TOKEN, SIGNATURE.slice(7), ACCESS, TEXT, PHONE].map(secret => [secret, envelopes.split(secret).length - 1]);

    expect(occurrences).toEqual(occurrences.map(([secret]) => [secret, 0]));

    for (const secret of [TOKEN, SIGNATURE.slice(7)]) {
      expect(JSON.stringify(meta[0]!.headers)).not.toContain(secret);
    }

    // Other requests keep what they carried.
    expect(envelopes).toContain('page=kept-value');
    expect(envelopes).toContain('kept-header');
  }, 60_000);

  it('has no verify token or signature from the edge runtime', async () => {
    const { envelopes } = await captured('edge');

    expect(count(envelopes, 'event')).toBeGreaterThanOrEqual(1);
    expect(count(envelopes, 'transaction')).toBeGreaterThanOrEqual(1);
    expect(envelopes).toContain('/api/whatsapp/webhook/main');
    expect(envelopes).toContain('x_hub_signature_256');
    expect(envelopes).not.toContain(TOKEN);
    expect(envelopes).not.toContain(SIGNATURE.slice(7));
  }, 60_000);
});
