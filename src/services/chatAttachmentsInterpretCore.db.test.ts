import { Buffer } from 'node:buffer';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { deflateSync } from 'node:zlib';

import { NextRequest } from 'next/server';
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';

import { POST as attachmentPost } from '@/app/api/chat/attachments/route';
import { POST } from '@/app/api/chat/route';
import { connection } from '@/libs/DB';

import { memory } from '../../tests/support/attachmentStore';
import { frame } from './chatFrame';

// ADR-012 5C.2 paired: Commerce routes (as the runtime role) against a real Core with interpretation on, the
// real NLU pipeline and a scripted provider. Only object storage and the provider are stand-ins.
vi.mock('@/utils/storage', async original => ({
  ...await original<typeof import('@/utils/storage')>(),
  attachmentObject: (await import('../../tests/support/attachmentStore')).memory.object,
}));

const paired = process.env.RUN_EXACT_CREATE_DB_TESTS === '1' && process.env.DB_NAME === 'dialogcart_test_chat'
  && !!process.env.P4_PROVIDER && !!process.env.P4_SCRIPT;

// One page of embedded text per entry.
function pdf(texts: string[]) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Count ${texts.length} /Kids [${texts.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] >>`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  texts.forEach((text, i) => {
    const content = `BT /F1 6 Tf 1 0 0 1 10 700 Tm (${text}) Tj ET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  });
  let body = '%PDF-1.7\n';
  const offsets = objects.map((value, i) => {
    const at = body.length;
    body += `${i + 1} 0 obj\n${value}\nendobj\n`;
    return at;
  });
  const start = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(at => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

// A scanned page: one grey image, black in its upper half, and a short line of text set in a font the file
// does not embed. `mode` 3 makes the line invisible, as in an OCR layer.
function scanPdf(font: string, mode = 0) {
  const image = deflateSync(Buffer.concat([Buffer.alloc(600 * 300), Buffer.alloc(600 * 300, 255)])).toString('latin1');
  const content = `q 612 0 0 792 0 0 cm /Im Do Q BT /F1 24 Tf ${mode} Tr 1 0 0 1 60 60 Tm (Clinic stamp) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> /XObject << /Im 5 0 R >> >> /Contents 6 0 R >>',
    `<< /Type /Font /Subtype /TrueType /BaseFont /${font} /Encoding /WinAnsiEncoding >>`,
    `<< /Type /XObject /Subtype /Image /Width 600 /Height 600 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${image.length} >>\nstream\n${image}\nendstream`,
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  let body = '%PDF-1.7\n';
  const offsets = objects.map((value, i) => {
    const at = body.length;
    body += `${i + 1} 0 obj\n${value}\nendobj\n`;
    return at;
  });
  const start = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(at => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

it.skipIf(!paired)('reads files through the content and state routes', { timeout: 200000 }, async () => {
  const own = 'https://chat.example.org';
  const site = { installation: randomUUID(), origin: 'https://shop.example.net' };
  vi.stubEnv('CHAT_COMMERCE_ORIGIN', own);
  vi.stubEnv('CHAT_INSTALL_ORIGINS', site.origin);
  vi.stubEnv('DIALOGCART_CUSTOMER_ATTACHMENTS', '1');
  vi.stubEnv('DIALOGCART_ATTACHMENT_POLICY', JSON.stringify({ unsent_seconds: 600, retention_seconds: 604800, anonymous: { enabled: true, files: 5, bytes: 15_000_000 } }));
  for (const [name, value] of Object.entries({ ENDPOINT: 'http://127.0.0.1:9', REGION: 'r', BUCKET: 'files', ENVIRONMENT: 'test', ACCESS_KEY_ID: 'run', SECRET_ACCESS_KEY: 's', CLEANUP_ACCESS_KEY_ID: 'clean', CLEANUP_SECRET_ACCESS_KEY: 's' })) {
    vi.stubEnv(`ATTACHMENT_S3_${name}`, value);
  }
  const decision = (intent: string) => ({ intent, response_act: null, secondary_intent: null, has_material_condition: false });
  const inquiry = { search_query: null, information: { topic: 'price', service_labels: [] } };
  const read = (category: string) => ({ stage1: decision('GENERAL_INQUIRY'), category });
  writeFileSync(process.env.P4_SCRIPT!, JSON.stringify({
    'Here is my referral': read('referral'),
    '': read('referral'),
    'And a scan': read('referral'),
    'What did my letter say': { stage1: decision('GENERAL_INQUIRY'), stage2: inquiry },
    'What exactly is in the picture': { stage1: decision('GENERAL_INQUIRY'), original: 'png', category: 'referral', subject: 'Re-read original' },
    'Nothing to see here': { stage1: decision('UNKNOWN'), stage2: {} },
    'This one breaks': { stage1: decision('GENERAL_INQUIRY'), stage2: null },
    'My medical note': read('medical'),
    'Thank you': { stage1: decision('GENERAL_INQUIRY'), stage2: inquiry },
    'Are you there': { stage1: decision('GENERAL_INQUIRY'), stage2: inquiry },
    'And now': { stage1: decision('GENERAL_INQUIRY'), stage2: inquiry },
    'Here is my stamped form': { stage1: decision('GENERAL_INQUIRY'), stage2: inquiry },
    'And this scanned copy': read('referral'),
    'What does the stamped form say': { stage1: decision('GENERAL_INQUIRY'), original: 'pdf', category: 'referral' },
  }));

  type Handler = (request: Request, context: { params: Promise<{ organizationId: string }> }) => Promise<Response>;
  const reads: Record<string, Handler> = {
    details: (await import('@/app/api/internal/organizations/[organizationId]/details/route')).GET,
    services: (await import('@/app/api/internal/organizations/[organizationId]/services/route')).GET,
  };
  const files = {
    manifest: (await import('@/app/api/internal/chat/attachments/manifest/route')).POST,
    bind: (await import('@/app/api/internal/chat/attachments/bind/route')).POST,
    content: (await import('@/app/api/internal/chat/attachments/content/route')).POST,
    state: (await import('@/app/api/internal/chat/attachments/state/route')).POST,
  };
  // While set, the manifest route's database fails, so the real route cannot answer.
  let down = false;
  const served: { name: string; status: number; request: any; type: string | null; data: Buffer }[] = [];
  const bridge = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const lookup = /^\/api\/internal\/organizations\/1\/(\w+)$/.exec(url.pathname)?.[1] ?? '';
    const name = /^\/api\/internal\/chat\/attachments\/(manifest|bind|content|state)$/.exec(url.pathname)?.[1] as keyof typeof files | undefined;
    const headers = req.headers as Record<string, string>;
    const body = Buffer.concat(chunks);
    let response = new Response(null, { status: 404 });
    if (req.method === 'GET' && reads[lookup]) {
      response = await reads[lookup](new Request(url, { headers }), { params: Promise.resolve({ organizationId: '1' }) });
    } else if (req.method === 'POST' && name) {
      const outage = down && name === 'manifest'
        ? vi.spyOn(connection, 'query').mockRejectedValue(new Error('database unavailable'))
        : null;
      response = await files[name](new Request(url, { method: 'POST', headers, body }));
      outage?.mockRestore();
    }
    const data = Buffer.from(await response.arrayBuffer());
    if (name) {
      served.push({ name, status: response.status, request: JSON.parse(body.toString()), type: response.headers.get('content-type'), data });
    }
    res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/json' });
    res.end(data);
  });
  await new Promise<void>(resolve => bridge.listen(Number(process.env.P4_BRIDGE_PORT), '127.0.0.1', resolve));
  await connection.query('UPDATE organizations SET business_category_id=\'other_services\' WHERE id=1');
  await connection.query(`INSERT INTO organization_speech_settings (organization_id,incoming,attachments) VALUES (1,true,true)
    ON CONFLICT (organization_id) DO UPDATE SET incoming=true, attachments=true`);
  await connection.query('INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at) VALUES (1,$1,$2,true,now()-interval \'1 hour\')', [site.installation, site.origin]);

  try {
    let slot = randomUUID();
    let cookie = '';
    let revision: number | null = null;
    const headers = (type: string) => ({ 'content-type': type, 'sec-fetch-site': 'same-origin', 'origin': own, cookie });
    const chat = async (body: object) => {
      const response = await POST(new NextRequest(`${own}/api/chat`, { method: 'POST', body: JSON.stringify({ ...site, slot, ...body }), headers: headers('application/json') }));
      return { status: response.status, body: await response.json(), cookie: response.headers.get('set-cookie') };
    };
    const framed = async (header: object, bytes: Uint8Array) => {
      const response = await attachmentPost(new NextRequest(`${own}/api/chat/attachments`, { method: 'POST', body: frame({ ...site, slot, mode: 'visitor', ...header }, new Uint8Array(bytes)), headers: headers('application/octet-stream') }));
      const data = await response.json();
      return data ?? { status: response.status };
    };
    const upload = async (bytes: Buffer, type = 'image/png') => {
      const body = await framed({ upload: randomUUID(), declared_type: type }, bytes);

      expect(body.id, JSON.stringify(body)).toBeTruthy();

      return body.id as string;
    };
    const row = async (id: string) => (await connection.query('SELECT * FROM chat_attachments WHERE id=$1', [id])).rows[0];
    const history = async () => (await chat({ action: 'history', revision: null, after: 0, read: null })).body;
    const report: Record<string, unknown> = {};
    let seen = 0;
    const say = async (label: string, text: string, attachments?: string[]) => {
      const retry = randomUUID();
      const sent = await chat({ action: 'send', retry, revision, text, ...(attachments ? { attachments } : {}) });
      revision = sent.body.revision ?? revision;
      const calls = served.slice(seen);
      seen = served.length;
      const messages = (await history()).messages;
      report[label] = {
        status: sent.status,
        reply: sent.body.reply ? messages.find((item: { ordinal: number }) => item.ordinal === sent.body.reply)?.body : null,
        calls: calls.map(item => [item.name, item.status, item.request.representation ?? item.request.state ?? item.request.discard, item.request.purpose].filter(Boolean).join(' ')),
      };
      return { retry, sent, calls, messages };
    };
    cookie = (await chat({ action: 'issue', consent: true })).cookie!.split(';')[0]!;

    // 1. A large image with words: derived copy out, processing then ready.
    const big = await sharp(randomBytes(2700 * 40 * 3), { raw: { width: 2700, height: 40, channels: 3 } }).png().toBuffer();
    const image = await upload(big);
    const first = await say('image', 'Here is my referral', [image]);
    const content = first.calls.find(item => item.name === 'content')!;

    expect(content).toMatchObject({ status: 200, type: 'image/png', request: { representation: 'image', purpose: 'send' } });
    expect((await sharp(content.data).metadata()).width).toBe(2576);
    expect(first.calls.filter(item => item.name === 'state').map(item => [item.request.state, item.status])).toEqual([['processing', 200], ['ready', 200]]);
    expect(await row(image)).toMatchObject({ state: 'ready', state_retry: first.retry });
    expect(first.messages[0].attachments).toEqual([{ id: image, type: 'png', state: 'available' }]);

    // 2. A text PDF alone: the text representation.
    const letter = await upload(pdf(['This referral letter asks for an appointment about a sore shoulder on any weekday morning next month please']), 'application/pdf');
    const second = await say('textPdf', '', [letter]);

    expect(second.calls.filter(item => item.name === 'content').map(item => [item.request.representation, item.status, item.type])).toEqual([['text', 200, 'application/json']]);
    expect((await row(letter)).state).toBe('ready');

    // 3. A PDF with scanned pages beside a text page: the text, then page images of the other pages only.
    const long = 'This referral letter asks for an appointment about a sore shoulder on any weekday morning next month please';
    const scan = await upload(pdf([long, 'x', 'y']), 'application/pdf');
    const third = await say('scanPdf', 'And a scan', [scan]);
    const fetched = third.calls.filter(item => item.name === 'content');

    expect(fetched.map(item => [item.request.representation, item.request.pages, item.status, item.type]))
      .toEqual([['text', undefined, 200, 'application/json'], ['image', [2, 3], 200, 'application/json']]);
    expect((await row(scan)).state).toBe('ready');

    const sent = readFileSync(process.env.P4_NLU_LOG!, 'utf8').split('\n').filter(Boolean)
      .map(line => JSON.parse(line)).filter(item => item.request?.text === 'And a scan')[0].request;

    expect(sent.attachments.find((item: { id: string }) => item.id === scan).content.map((item: { kind: string; page: number }) => [item.kind, item.page]))
      .toEqual([['text', 1], ['image', 2], ['image', 3]]);

    // 4. A later typed turn: evidence only, each id verified, nothing re-read.
    const versions = [(await row(image)).state_version, (await row(letter)).state_version];
    const later = await say('later', 'What did my letter say');

    expect(later.sent.status).toBe(200);
    expect(later.calls.filter(item => item.name !== 'manifest')).toEqual([]);
    expect([(await row(image)).state_version, (await row(letter)).state_version]).toEqual(versions);

    // 4b. A later turn whose first stage asks for the original: read again, no state change, outcome stored.
    const again = await say('continuation', 'What exactly is in the picture');

    expect(again.sent.status).toBe(200);
    expect(again.calls.filter(item => item.name !== 'manifest').map(item => [item.name, item.status, item.request.representation, item.request.purpose, item.request.attachment]))
      .toEqual([['content', 200, 'image', 'continue', image]]);
    expect([(await row(image)).state_version, (await row(letter)).state_version]).toEqual(versions);

    const asked = () => readFileSync(process.env.P4_NLU_LOG!, 'utf8').split('\n').filter(Boolean)
      .map(line => JSON.parse(line)).filter(item => item.request).map(item => item.request);
    const [before, repeat] = asked().filter(item => item.text === 'What exactly is in the picture');

    expect(before.stage1).toBeUndefined();
    expect(repeat.stage1).toMatchObject({ intent: 'GENERAL_INQUIRY', attachments: [{ id: image, needs_original: true }] });
    expect(repeat.attachments.find((item: { id: string }) => item.id === image).content.map((item: { kind: string }) => item.kind)).toEqual(['image']);

    // The re-read result is what a following turn carries.
    await say('afterContinuation', 'What did my letter say');

    expect(asked().at(-1).attachments.find((item: { id: string }) => item.id === image)).toMatchObject({ new: false, content: [], evidence: { subject: 'Re-read original' } });

    // 5. A turn that runs no second stage leaves the file stored.
    const plain = await sharp({ create: { width: 3, height: 3, channels: 3, background: 'blue' } }).png().toBuffer();
    const unread = await upload(plain);
    await say('unread', 'Nothing to see here', [unread]);

    expect((await row(unread)).state).toBe('stored');

    // 6. A file judged sensitive for an anonymous visitor is discarded and purged.
    const medical = await upload(plain);
    const sixth = await say('sensitive', 'My medical note', [medical]);

    expect(sixth.calls.filter(item => item.name === 'state').map(item => [item.request.state ?? item.request.discard, item.status])).toEqual([['processing', 200], ['sensitive', 200]]);

    await vi.waitFor(async () => expect((await row(medical)).purged_at).toBeTruthy(), { timeout: 10000 });

    expect(await row(medical)).toMatchObject({ delete_reason: 'sensitive', core_deleted_at: expect.any(Date) });
    expect((await history()).messages.flatMap((item: { attachments?: { id: string; state: string }[] }) => item.attachments ?? []))
      .toContainEqual({ id: medical, type: 'png', state: 'removed' });

    // 7. A removed file is no longer sent or verified as live.
    expect(await framed({ remove: image }, new Uint8Array())).toEqual({ removed: true });

    seen = served.length;
    const removed = await say('afterRemoval', 'Thank you');

    // A removed, purged file is refused with 404.
    expect((await row(image)).purged_at).toBeTruthy();
    expect(removed.calls.filter(item => item.request.attachments?.includes(image)).map(item => [item.name, item.status])).toEqual([['manifest', 404]]);

    // 7b. Commerce cannot answer: 503, which Core does not take as a refusal.
    const sentTo = (text: string) => asked().filter(item => item.text === text).flatMap(item => item.attachments ?? []).map((item: { id: string }) => item.id);
    down = true;
    const outage = await say('commerceDown', 'Are you there');
    down = false;

    expect(outage.sent.status).toBe(200);
    expect(outage.calls.length).toBeGreaterThan(0);
    expect(outage.calls.every(item => item.name === 'manifest' && item.status === 503)).toBe(true);
    expect(sentTo('Are you there')).toEqual([]);

    // Nothing lapsed: the evidence is carried again once Commerce answers.
    await say('commerceBack', 'And now');

    expect(sentTo('And now')).toContain(letter);

    // 8. The provider fails after dispatch. A second conversation, as the first is at its file quota.
    slot = randomUUID();
    revision = null;
    cookie = '';
    cookie = (await chat({ action: 'issue', consent: true })).cookie!.split(';')[0]!;
    const broken = await upload(plain);
    const eighth = await say('providerFailure', 'This one breaks', [broken]);

    expect(eighth.calls.filter(item => item.name === 'state').map(item => [item.request.state, item.status])).toEqual([['processing', 200], ['failed', 200]]);
    expect((await row(broken)).state).toBe('failed');

    // 9. A scanned page whose text the renderer cannot reproduce: no page image leaves and the file stays unread.
    const stamped = await upload(scanPdf('Calibri'), 'application/pdf');
    const ninth = await say('refusedFont', 'Here is my stamped form', [stamped]);
    const contents = (calls: typeof ninth.calls) => calls.filter(item => item.name === 'content').map(item => [item.request.representation, item.request.pages, item.status]);

    expect(contents(ninth.calls)).toEqual([['text', undefined, 200], ['image', [1], 415]]);
    expect(ninth.calls.filter(item => item.name === 'state')).toEqual([]);
    expect((await row(stamped)).state).toBe('failed');
    // The conversation holds another unread file, so the reply does not speak for all of them.
    expect((report.refusedFont as { reply: string }).reply).toContain('I couldn’t read one of your files. Please send a photo or image of it.');
    expect((report.refusedFont as { reply: string }).reply).not.toContain('yet');
    expect(asked().filter(item => item.text === 'Here is my stamped form').flatMap(item => item.attachments ?? []).find((item: { id: string }) => item.id === stamped)?.content ?? []).toEqual([]);

    // 10. A Flate scan with an invisible OCR layer in the same font is read from its page image.
    const layered = await upload(scanPdf('Calibri', 3), 'application/pdf');
    const tenth = await say('ocrScan', 'And this scanned copy', [layered]);

    expect(contents(tenth.calls)).toEqual([['text', undefined, 200], ['image', [1], 200]]);
    expect((await row(layered)).state).toBe('ready');

    // 11. A later turn asks for the original: the failed file is refused without another render.
    const eleventh = await say('askOriginal', 'What does the stamped form say');

    // Core asks for the text, then the page: both are refused before any render.
    expect(eleventh.calls.filter(item => item.name === 'content' && item.request.attachment === stamped)
      .map(item => [item.request.representation, item.request.purpose, item.status]))
      .toEqual([['text', 'continue', 404], ['image', 'continue', 404]]);
    expect((await row(stamped)).state).toBe('failed');

    report.ids = { image, letter, scan, unread, medical, broken, stamped, layered };
    report.states = (await connection.query('SELECT state,state_version,delete_reason FROM chat_attachments ORDER BY created_at')).rows;

    expect(memory.objects.size).toBeGreaterThan(0);
    expect(readFileSync(process.env.P4_NLU_LOG!, 'utf8')).toContain(letter);

    process.stdout.write(`PAIRED ${JSON.stringify(report)}\n`);
  } finally {
    bridge.close();
  }
});
