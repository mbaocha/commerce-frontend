import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';

import sharp from 'sharp';
import { expect, it, vi } from 'vitest';

import { connection } from '@/libs/DB';

import { memory } from '../../tests/support/attachmentStore';
import { captureConsole, database, entry, fakeMeta, payload, secretDirectory, text, user } from './whatsapp.fixtures';
import { ingest } from './whatsappIngress';
import { createMetaClient } from './whatsappMeta';
import { WITHHELD_REPLY } from './whatsappOutgoing';
import { claimDelivery, claimEvent, sendDelivery } from './whatsappQueue';
import { runTurn } from './whatsappTurn';

// ADR-012 6F-2 paired: one WhatsApp file turn (as the runtime role) against a real Core with scripted NLU.
// Core calls the internal file routes back over HTTP. Meta and object storage are stood in for.
// The paired Core configures `referral` as a non-sensitive category. The file is read with no restricted
// value, so Core delivers the reply. With the default (sensitive) category Commerce sends WITHHELD_REPLY.
// Run it through tests/support/coreRenderStandIn.py, which answers Core's wording call with `render`;
// without it that call fails and Core sends its fallback. The reply is scripted: this proves that Core's
// generated wording reaches the user, not what the real models would say about the file.
vi.mock('@clerk/nextjs/server', () => ({ auth: vi.fn(), clerkClient: vi.fn() }));
vi.mock('@/utils/storage', async original => ({
  ...await original<typeof import('@/utils/storage')>(),
  attachmentObject: (await import('../../tests/support/attachmentStore')).memory.object,
}));

const paired = process.env.RUN_EXACT_CREATE_DB_TESTS === '1' && process.env.DB_NAME === 'dialogcart_test_chat'
  && !!process.env.VOICE_TRANSCRIPT && !!process.env.P4_SCRIPT;

it.skipIf(!paired)('sends a WhatsApp file and its caption to Core and delivers the reply', { timeout: 100_000 }, async () => {
  captureConsole();
  const secrets = await secretDirectory();
  const meta = await fakeMeta();
  const db = database();
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).png().toBuffer();
  const network = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: any, init?: RequestInit) => {
    if (String(input).startsWith('https://graph.facebook.com/')) {
      return new Response(JSON.stringify({ url: 'https://media.example.test/private-media-path', mime_type: 'image/png', file_size: png.length }));
    }
    return String(input).startsWith('https://media.') ? new Response(png) : network(input, init);
  });
  for (const [name, value] of Object.entries({
    DIALOGCART_WHATSAPP_SECRET_DIR: secrets.dir,
    DIALOGCART_ASSISTANCE_TENANTS: '',
    DIALOGCART_ASSISTANCE_DRAIN_TENANTS: '',
    WHATSAPP_DOCUMENTS: '1',
    WHATSAPP_MEDIA_HOSTS: 'media.example.test',
    WHATSAPP_RESTRICTED_POLICY: JSON.stringify({ version: 1, fields: ['card_number'] }),
    WHATSAPP_NOTICE: JSON.stringify({ version: 'n1', text: 'the notice' }),
    DIALOGCART_CUSTOMER_ATTACHMENTS: '1',
    DIALOGCART_ATTACHMENT_POLICY: JSON.stringify({ unsent_seconds: 600, retention_seconds: 604800, anonymous: { enabled: true, files: 5, bytes: 15_000_000 } }),
  })) {
    vi.stubEnv(name, value);
  }
  for (const [name, value] of Object.entries({ ENDPOINT: 'http://127.0.0.1:9', REGION: 'r', BUCKET: 'files', ENVIRONMENT: 'test', ACCESS_KEY_ID: 'run', SECRET_ACCESS_KEY: 's', CLEANUP_ACCESS_KEY_ID: 'clean', CLEANUP_SECRET_ACCESS_KEY: 's' })) {
    vi.stubEnv(`ATTACHMENT_S3_${name}`, value);
  }
  const caption = 'Here is my form';
  const stage1 = { intent: 'GENERAL_INQUIRY', response_act: null, secondary_intent: null, has_material_condition: false };
  const answer = 'Which service is your form for?';
  writeFileSync(process.env.P4_SCRIPT!, JSON.stringify({ [caption]: { stage1, category: 'referral', render: answer } }));

  type Handler = (request: Request, context: { params: Promise<{ organizationId: string }> }) => Promise<Response>;
  const reads: Record<string, Handler> = {
    details: (await import('@/app/api/internal/organizations/[organizationId]/details/route')).GET,
    services: (await import('@/app/api/internal/organizations/[organizationId]/services/route')).GET,
    speech: (await import('@/app/api/internal/organizations/[organizationId]/speech/route')).GET,
  };
  const files = {
    manifest: (await import('@/app/api/internal/chat/attachments/manifest/route')).POST,
    bind: (await import('@/app/api/internal/chat/attachments/bind/route')).POST,
    content: (await import('@/app/api/internal/chat/attachments/content/route')).POST,
    state: (await import('@/app/api/internal/chat/attachments/state/route')).POST,
  };
  const served: string[] = [];
  const bridge = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const read = /^\/api\/internal\/organizations\/1\/(\w+)$/.exec(url.pathname)?.[1] ?? '';
    const file = /^\/api\/internal\/chat\/attachments\/(manifest|bind|content|state)$/.exec(url.pathname)?.[1] as keyof typeof files | undefined;
    const headers = req.headers as Record<string, string>;
    let response = new Response(null, { status: 404 });
    if (req.method === 'GET' && reads[read]) {
      response = await reads[read](new Request(url, { headers }), { params: Promise.resolve({ organizationId: '1' }) });
    } else if (req.method === 'POST' && file) {
      response = await files[file](new Request(url, { method: 'POST', headers, body: Buffer.concat(chunks) }));
    }
    served.push(`${url.pathname.split('/').at(-1)} ${response.status}`);
    res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/json' });
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>(resolve => bridge.listen(Number(process.env.P4_BRIDGE_PORT), '127.0.0.1', resolve));

  try {
    await connection.query('UPDATE organizations SET business_category_id=\'other_services\' WHERE id=1');
    await connection.query(`INSERT INTO organization_speech_settings (organization_id,incoming,attachments) VALUES (1,true,true)
      ON CONFLICT (organization_id) DO UPDATE SET incoming=true, attachments=true`);
    const target = await db.endpoint();
    const from = user('file-core');
    const message = { ...text(from, ''), type: 'document', text: undefined, document: { id: '900100200300', sha256: createHash('sha256').update(png).digest('base64'), mime_type: 'image/png', caption } };
    await ingest(target.appRef, payload(entry(target, { messages: [message] })));

    expect(await runTurn((await claimEvent())!)).toBe('settled');

    const client = createMetaClient({ baseUrl: meta.url, timeoutMs: 1000 });
    for (let found = await claimDelivery(); found; found = await claimDelivery()) {
      await sendDelivery(found, client);
    }
    const replies = meta.requests.map(request => request.body.text?.body as string).filter(body => body !== 'the notice');
    const [row, ...rest] = await db.rows('SELECT id, channel, state, expires_at AS expires FROM chat_attachments');
    const [event] = await db.rows('SELECT state, outcome, content FROM whatsapp_events');

    process.stdout.write(`PAIRED ${JSON.stringify({ replies, row, event, served })}\n`);

    expect(replies).not.toContain(WITHHELD_REPLY);
    expect(replies).toEqual([answer]);
    expect(event).toMatchObject({ state: 'done', outcome: 'replied', content: null });
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ channel: 'whatsapp' });
    // Bound past the unsent expiry.
    expect(row!.expires.getTime() - Date.now()).toBeGreaterThan(3_600_000);
    expect(served).toEqual(expect.arrayContaining(['manifest 200', 'bind 200']));
    expect(memory.objects.size).toBe(1);
  } finally {
    bridge.close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await meta.close();
    await db.operator.end();
  }
});
