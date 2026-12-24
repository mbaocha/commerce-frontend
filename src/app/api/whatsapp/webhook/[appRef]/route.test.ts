import { Buffer } from 'node:buffer';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { APP_SECRET, captureConsole, secretDirectory, signature, VERIFY_TOKEN } from '@/services/whatsapp.fixtures';

import { GET, POST } from './route';

const { ingest } = vi.hoisted(() => ({ ingest: vi.fn() }));
vi.mock('@/services/whatsappIngress', () => ({ ingest }));

describe('whatsApp webhook route', () => {
  let lines: string[];
  let secrets: Awaited<ReturnType<typeof secretDirectory>>;

  beforeAll(async () => {
    secrets = await secretDirectory();
    vi.stubEnv('DIALOGCART_WHATSAPP_SECRET_DIR', secrets.dir);
  });

  beforeEach(() => {
    ingest.mockReset();
    lines = captureConsole();
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  const body = '{"object":"whatsapp_business_account","entry":[]}';
  const send = async (raw: string | Buffer, header: string | null, appRef = 'main', headers: Record<string, string> = {}) => (await POST(new Request('http://localhost/x', {
    method: 'POST',
    headers: { ...headers, ...(header === null ? {} : { 'x-hub-signature-256': header }) },
    body: raw,
  }), { params: Promise.resolve({ appRef }) })).status;

  it('accepts only a signature over the exact bytes with this app\'s secret', async () => {
    expect(await send(body, signature(body))).toBe(200);
    expect(ingest.mock.calls).toEqual([['main', JSON.parse(body)]]);

    ingest.mockClear();
    const reencoded = JSON.stringify(JSON.parse(body), null, 1);
    for (const [raw, header] of [
      [body, null],
      [body, 'sha256=00'],
      [body, signature(body).replace('sha256=', 'sha1=')],
      [body, signature(body, 'forged')],
      [body, signature(body, 'app-secret-other')],
      [`${body} `, signature(body)],
      [reencoded, signature(body)],
    ] as const) {
      expect(await send(raw, header)).toBe(401);
    }

    expect(await send(body, signature(body, APP_SECRET), 'other')).toBe(401);
    expect(ingest).not.toHaveBeenCalled();
  });

  it('accepts the previous app secret only while it is configured', async () => {
    const app = { appSecret: APP_SECRET, verifyToken: VERIFY_TOKEN };
    const previous = 'app-secret-previous-0123456789';
    const statusWith = (secret: string) => send(body, signature(body, secret));

    await secrets.write('app-main.json', { ...app, previousAppSecret: previous });

    expect([await statusWith(APP_SECRET), await statusWith(previous), await statusWith('app-secret-other')]).toEqual([200, 200, 401]);
    expect(ingest).toHaveBeenCalledTimes(2);

    await secrets.write('app-main.json', app);

    expect([await statusWith(previous), await statusWith(APP_SECRET)]).toEqual([401, 200]);
  });

  it('knows only configured apps, whatever the path says', async () => {
    for (const appRef of ['absent', '../main', '..%2Fmain', 'app-main.json']) {
      expect(await send(body, signature(body), appRef)).toBe(404);
    }

    expect(ingest).not.toHaveBeenCalled();
  });

  it('refuses oversized and non-WhatsApp bodies', async () => {
    const large = Buffer.alloc(3 * 1024 * 1024 + 1, 32);

    expect(await send(large, signature(large))).toBe(413);
    expect(await send(body, signature(body), 'main', { 'content-length': '4000000' })).toBe(413);

    for (const raw of ['{', '{"object":"page"}', 'null']) {
      expect(await send(raw, signature(raw))).toBe(400);
    }

    expect(ingest).not.toHaveBeenCalled();
  });

  it('answers 500 and logs only a code when nothing was committed', async () => {
    ingest.mockRejectedValue(Object.assign(new Error('duplicate key (447700900000)'), { code: '23505' }));

    expect(await send(body, signature(body))).toBe(500);
    expect(lines).toEqual(['{"event":"whatsapp_webhook_failed","code":"23505"}']);
  });

  it('answers the subscription challenge only for the right token', async () => {
    const get = (query: string, appRef = 'main') => GET(new Request(`http://localhost/x?${query}`), { params: Promise.resolve({ appRef }) });
    const good = await get(`hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=42`);

    expect([good.status, await good.text()]).toEqual([200, '42']);
    expect((await get('hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=42')).status).toBe(403);
    expect((await get(`hub.verify_token=${VERIFY_TOKEN}&hub.challenge=42`)).status).toBe(403);
    expect((await get(`hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=42`, 'absent')).status).toBe(404);
  });
});
