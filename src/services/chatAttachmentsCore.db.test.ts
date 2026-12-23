import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';

import { NextRequest } from 'next/server';
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';

import { POST as attachmentPost } from '@/app/api/chat/attachments/route';
import { POST as audioPost } from '@/app/api/chat/audio/route';
import { POST } from '@/app/api/chat/route';
import { connection } from '@/libs/DB';

import { memory } from '../../tests/support/attachmentStore';
import { frame } from './chatFrame';

// ADR-012 5C.1 paired: Commerce routes (as the runtime role) against a real Core with scripted NLU and a
// stand-in transcriber. Core calls manifest and bind back over HTTP. Only object storage is in memory.
vi.mock('@/utils/storage', async original => ({
  ...await original<typeof import('@/utils/storage')>(),
  attachmentObject: (await import('../../tests/support/attachmentStore')).memory.object,
}));

const paired = process.env.RUN_EXACT_CREATE_DB_TESTS === '1' && process.env.DB_NAME === 'dialogcart_test_chat'
  && !!process.env.VOICE_TRANSCRIPT && !!process.env.P4_SCRIPT;

it.skipIf(!paired)('uploads, sends, resolves and deletes files against Core', { timeout: 200000 }, async () => {
  const own = 'https://chat.example.org';
  const site = { installation: randomUUID(), origin: 'https://shop.example.net' };
  vi.stubEnv('CHAT_COMMERCE_ORIGIN', own);
  vi.stubEnv('CHAT_INSTALL_ORIGINS', site.origin);
  vi.stubEnv('DIALOGCART_CUSTOMER_VOICE', '1');
  vi.stubEnv('DIALOGCART_CUSTOMER_ATTACHMENTS', '1');
  vi.stubEnv('DIALOGCART_ATTACHMENT_POLICY', JSON.stringify({ unsent_seconds: 600, retention_seconds: 604800, anonymous: { enabled: true, files: 5, bytes: 15_000_000 } }));
  for (const [name, value] of Object.entries({ ENDPOINT: 'http://127.0.0.1:9', REGION: 'r', BUCKET: 'files', ENVIRONMENT: 'test', ACCESS_KEY_ID: 'run', SECRET_ACCESS_KEY: 's', CLEANUP_ACCESS_KEY_ID: 'clean', CLEANUP_SECRET_ACCESS_KEY: 's' })) {
    vi.stubEnv(`ATTACHMENT_S3_${name}`, value);
  }
  const spoken = process.env.VOICE_TRANSCRIPT!;
  const words = 'Here is my form';
  const stage1 = { intent: 'UNKNOWN', response_act: null, secondary_intent: null, has_material_condition: false };
  // `unscripted` has no NLU answer: its turn is accepted and then fails.
  writeFileSync(process.env.P4_SCRIPT!, JSON.stringify(Object.fromEntries([spoken, words].map(text => [text, { stage1, stage2: {} }]))));

  type Handler = (request: Request, context: { params: Promise<{ organizationId: string }> }) => Promise<Response>;
  const reads: Record<string, Handler> = {
    details: (await import('@/app/api/internal/organizations/[organizationId]/details/route')).GET,
    services: (await import('@/app/api/internal/organizations/[organizationId]/services/route')).GET,
    speech: (await import('@/app/api/internal/organizations/[organizationId]/speech/route')).GET,
  };
  const files = {
    manifest: (await import('@/app/api/internal/chat/attachments/manifest/route')).POST,
    bind: (await import('@/app/api/internal/chat/attachments/bind/route')).POST,
  };
  const served: { path: string; status: number }[] = [];
  const bridge = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const read = /^\/api\/internal\/organizations\/1\/(\w+)$/.exec(url.pathname)?.[1] ?? '';
    const file = /^\/api\/internal\/chat\/attachments\/(manifest|bind)$/.exec(url.pathname)?.[1] as keyof typeof files | undefined;
    const headers = req.headers as Record<string, string>;
    let response = new Response(null, { status: 404 });
    if (req.method === 'GET' && reads[read]) {
      response = await reads[read](new Request(url, { headers }), { params: Promise.resolve({ organizationId: '1' }) });
    } else if (req.method === 'POST' && file) {
      response = await files[file](new Request(url, { method: 'POST', headers, body: Buffer.concat(chunks) }));
    }
    served.push({ path: url.pathname, status: response.status });
    res.writeHead(response.status, { 'content-type': 'application/json' });
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>(resolve => bridge.listen(Number(process.env.P4_BRIDGE_PORT), '127.0.0.1', resolve));
  await connection.query('UPDATE organizations SET business_category_id=\'other_services\' WHERE id=1');
  await connection.query(`INSERT INTO organization_speech_settings (organization_id,incoming,attachments) VALUES (1,true,true)
    ON CONFLICT (organization_id) DO UPDATE SET incoming=true, attachments=true`);
  await connection.query('INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at) VALUES (1,$1,$2,true,now()-interval \'1 hour\')', [site.installation, site.origin]);

  try {
    const slot = randomUUID();
    let cookie = '';
    const headers = (type: string) => ({ 'content-type': type, 'sec-fetch-site': 'same-origin', 'origin': own, cookie });
    const chat = async (body: object) => {
      const response = await POST(new NextRequest(`${own}/api/chat`, { method: 'POST', body: JSON.stringify({ ...site, slot, ...body }), headers: headers('application/json') }));
      return { status: response.status, body: await response.json(), cookie: response.headers.get('set-cookie') };
    };
    const framed = async (route: typeof audioPost, path: string, header: object, bytes: Uint8Array) => {
      const response = await route(new NextRequest(`${own}${path}`, { method: 'POST', body: frame({ ...site, slot, mode: 'visitor', ...header }, new Uint8Array(bytes)), headers: headers('application/octet-stream') }));
      return { status: response.status, body: await response.json() };
    };
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).png().toBuffer();
    const upload = async () => (await framed(attachmentPost, '/api/chat/attachments', { upload: randomUUID(), declared_type: 'image/png' }, png)).body.id as string;
    const resolve = (retry: string) => framed(audioPost, '/api/chat/audio', { retry, revision: null, resolve: true }, new Uint8Array());
    const history = async () => (await chat({ action: 'history', revision: null, after: 0, read: null })).body;
    const row = async (id: string) => (await connection.query('SELECT * FROM chat_attachments WHERE id=$1', [id])).rows[0];
    cookie = (await chat({ action: 'issue', consent: true })).cookie!.split(';')[0]!;
    const report: Record<string, unknown> = {};

    // 1. Files alone, as the first message.
    const first = await upload();
    const alone = randomUUID();
    const sentAlone = await chat({ action: 'send', retry: alone, revision: null, text: '', attachments: [first] });

    expect(sentAlone).toMatchObject({ status: 200, body: { revision: 1, input: 1, reply: 2 } });

    const afterAlone = await history();

    expect(afterAlone).toMatchObject({ attachments: true, messages: [{ ordinal: 1, body: '', attachments: [{ id: first, type: 'png', state: 'available' }] }, { ordinal: 2, kind: 'ai' }] });

    report.filesOnlyReply = afterAlone.messages[1].body;

    // Bound past the unsent expiry.
    expect((await row(first)).expires_at.getTime() - Date.now()).toBeGreaterThan(3_600_000);

    // `resolve` of a typed (not recorded) message answers its turn.
    expect(await resolve(alone)).toEqual({ status: 200, body: sentAlone.body });
    expect(await resolve(randomUUID())).toEqual({ status: 200, body: { resolved: 'none' } });

    // 2. Words with a file, and its replay.
    const second = await upload();
    const spokenFor = randomUUID();
    const request = { action: 'send', retry: spokenFor, revision: 1, text: words, attachments: [second] };
    const sentWords = await chat(request);

    expect(sentWords).toMatchObject({ status: 200, body: { input: 3, reply: 4 } });
    expect((await chat(request)).body).toEqual(sentWords.body);
    expect(await resolve(spokenFor)).toEqual({ status: 200, body: sentWords.body });

    report.wordsReply = (await history()).messages[3].body;

    // 3. A recording with a file.
    const third = await upload();
    const wav = Buffer.from(JSON.parse(readFileSync('tests/contracts/multimodal/voice-send.json', 'utf8')).wav_hex, 'hex');
    const recording = await framed(audioPost, '/api/chat/audio', { retry: randomUUID(), revision: 1, attachments: [third] }, wav);

    expect(recording).toMatchObject({ status: 200, body: { input: 5, reply: 6 } });
    expect((await history()).messages[4]).toMatchObject({ modality: 'audio', attachments: [{ id: third, state: 'available' }] });

    // 4. Removal reaches Core; a new message cannot name the file. It was dispatched once, so Core refuses it.
    expect((await framed(attachmentPost, '/api/chat/attachments', { remove: second }, new Uint8Array())).body).toEqual({ removed: true });
    expect(await row(second)).toMatchObject({ core_deleted_at: expect.any(Date), purged_at: expect.any(Date) });
    expect((await history()).messages[2].attachments).toEqual([{ id: second, type: 'png', state: 'removed' }]);
    expect((await chat({ action: 'send', retry: randomUUID(), revision: 1, text: 'again', attachments: [second] })).body).toEqual({ failed: 'attachments' });
    // The dispatched message still replays.
    expect((await chat(request)).body).toEqual(sentWords.body);

    // 5. A typed message with a file that Core accepts but cannot answer, then asks about.
    const fourth = await upload();
    const stuck = randomUUID();
    const failed = await chat({ action: 'send', retry: stuck, revision: 1, text: 'unscripted', attachments: [fourth] });
    report.unansweredSend = failed;
    const held = await history();
    report.unansweredPending = held.pending ?? null;
    report.unansweredResolveNow = (await resolve(stuck)).body;
    // Past the turn's publication cutoff (the send deadline).
    await new Promise(done => setTimeout(done, 65000));
    report.unansweredResolveLater = (await resolve(stuck)).body;
    report.unansweredAfter = (await history()).messages.slice(6).map((item: { kind: string; body: string }) => [item.kind, item.body]);

    report.internal = served.filter(item => item.path.includes('attachments')).map(item => `${item.path.split('/').at(-1)} ${item.status}`);

    expect(memory.objects.size).toBe(3);

    process.stdout.write(`PAIRED ${JSON.stringify(report)}\n`);
  } finally {
    bridge.close();
  }
});
