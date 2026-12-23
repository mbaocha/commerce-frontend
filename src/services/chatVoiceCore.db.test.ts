import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';

import { NextRequest } from 'next/server';
import { expect, it, vi } from 'vitest';

import { POST as audioPost } from '@/app/api/chat/audio/route';
import { POST } from '@/app/api/chat/route';
import { connection } from '@/libs/DB';

import { frame } from './chatFrame';

// ADR-012 5B paired voice: both Commerce routes against a real Core started with its test stand-in
// transcriber and scripted NLU answers. No provider, browser or Clerk call. Needs that runner.
const paired = process.env.RUN_EXACT_CREATE_DB_TESTS === '1' && process.env.DB_NAME === 'dialogcart_test_chat'
  && !!process.env.VOICE_TRANSCRIPT && !!process.env.P4_SCRIPT;

it.skipIf(!paired)('submits a recording, shows it in history, resolves it and takes a typed follow-up', { timeout: 60000 }, async () => {
  const own = 'https://chat.example.org';
  const site = { installation: randomUUID(), origin: 'https://shop.example.net' };
  vi.stubEnv('CHAT_COMMERCE_ORIGIN', own);
  vi.stubEnv('CHAT_INSTALL_ORIGINS', site.origin);
  vi.stubEnv('DIALOGCART_CUSTOMER_VOICE', '1');
  const spoken = process.env.VOICE_TRANSCRIPT!;
  const typed = 'Thank you';
  const stage1 = { intent: 'UNKNOWN', response_act: null, secondary_intent: null, has_material_condition: false };
  writeFileSync(process.env.P4_SCRIPT!, JSON.stringify(Object.fromEntries([spoken, typed].map(text => [text, { stage1, stage2: {} }]))));
  const routes: Record<string, (request: Request, context: { params: Promise<{ organizationId: string }> }) => Promise<Response>> = {
    details: (await import('@/app/api/internal/organizations/[organizationId]/details/route')).GET,
    services: (await import('@/app/api/internal/organizations/[organizationId]/services/route')).GET,
    speech: (await import('@/app/api/internal/organizations/[organizationId]/speech/route')).GET,
  };
  const served: string[] = [];
  const bridge = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://127.0.0.1');
    const name = /^\/api\/internal\/organizations\/1\/(\w+)$/.exec(url.pathname)?.[1] ?? '';
    served.push(`${req.method} ${url.pathname}`);
    const response = req.method === 'GET' && routes[name]
      ? await routes[name](new Request(url, { headers: req.headers as Record<string, string> }), { params: Promise.resolve({ organizationId: '1' }) })
      : new Response(null, { status: 404 });
    res.writeHead(response.status, { 'content-type': 'application/json' });
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>(resolve => bridge.listen(Number(process.env.P4_BRIDGE_PORT), '127.0.0.1', resolve));
  await connection.query('UPDATE organizations SET business_category_id=\'other_services\' WHERE id=1');
  await connection.query('INSERT INTO organization_speech_settings (organization_id,incoming) VALUES (1,true) ON CONFLICT (organization_id) DO UPDATE SET incoming=true');
  await connection.query('INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at) VALUES (1,$1,$2,true,now()-interval \'1 hour\')', [site.installation, site.origin]);

  try {
    const slot = randomUUID();
    let cookie = '';
    const headers = (type: string) => ({ 'content-type': type, 'sec-fetch-site': 'same-origin', 'origin': own, cookie });
    const chat = async (body: object) => POST(new NextRequest(`${own}/api/chat`, { method: 'POST', body: JSON.stringify({ ...site, slot, ...body }), headers: headers('application/json') }));
    const wav = Buffer.from(JSON.parse(readFileSync('tests/contracts/multimodal/voice-send.json', 'utf8')).wav_hex, 'hex');
    const audio = async (header: object, bytes: Uint8Array = wav) => {
      const response = await audioPost(new NextRequest(`${own}/api/chat/audio`, {
        method: 'POST',
        body: frame({ ...site, slot, mode: 'visitor', ...header }, 'resolve' in header ? new Uint8Array() : new Uint8Array(bytes)),
        headers: headers('application/octet-stream'),
      }));
      return [response.status, await response.json()];
    };
    const history = async () => (await chat({ action: 'history', revision: null, after: 0, read: null })).json();
    const opened = await chat({ action: 'issue', consent: true });

    expect(opened.status).toBe(200);

    cookie = opened.headers.get('set-cookie')!.split(';')[0]!;

    expect(await history()).toMatchObject({ revision: null, messages: [], voice: true });

    const retry = randomUUID();
    const sent = await audio({ retry, revision: null });

    expect(sent).toEqual([200, { revision: 1, input: 1, reply: 2 }]);

    const first = await history();

    expect(first).toMatchObject({ revision: 1, voice: true, messages: [{ ordinal: 1, kind: 'visitor', body: spoken, modality: 'audio' }, { ordinal: 2, kind: 'ai' }] });
    expect(first).not.toHaveProperty('pending');

    // Resolving, and resending the same identity, return that turn without a second one.
    expect(await audio({ retry, revision: null, resolve: true })).toEqual(sent);
    expect(await audio({ retry, revision: 1 })).toEqual(sent);
    expect(await audio({ retry: randomUUID(), revision: null, resolve: true })).toEqual([200, { resolved: 'none' }]);

    const followUp = await chat({ action: 'send', retry: randomUUID(), revision: 1, text: typed });

    expect([followUp.status, await followUp.json()]).toEqual([200, { revision: 1, input: 3, reply: 4 }]);

    const after = await history();

    expect(after.messages.map((row: { ordinal: number; modality?: string }) => [row.ordinal, row.modality])).toEqual([[1, 'audio'], [2, undefined], [3, undefined], [4, undefined]]);

    // Switched off: new recordings are refused, `resolve` and history are not.
    vi.stubEnv('DIALOGCART_CUSTOMER_VOICE', '');

    expect((await audio({ retry: randomUUID(), revision: 1 }))[0]).toBe(409);
    expect(await audio({ retry, revision: null, resolve: true })).toEqual(sent);
    expect((await history()).messages).toHaveLength(4);
    expect(served).toContain('GET /api/internal/organizations/1/speech');

    process.stdout.write(`PAIRED ${JSON.stringify({ sent: sent[1], rows: after.messages, internalReads: [...new Set(served)] })}\n`);
  } finally {
    bridge.close();
  }
});
