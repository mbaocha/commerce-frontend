import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';

import { type NextFetchEvent, NextRequest } from 'next/server';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import middleware from '@/middleware';

import { decodeVoice } from './voiceDecode';
import type { User } from './whatsapp.fixtures';
import { captureConsole, database, entry, fakeMeta, isolated, payload, secretDirectory, text, user } from './whatsapp.fixtures';
import { ingest } from './whatsappIngress';
import { createMetaClient } from './whatsappMeta';
import { claimDelivery, claimEvent, sendDelivery } from './whatsappQueue';
import { runTurn } from './whatsappTurn';

// ADR-012 Phase 6 paired: the Commerce WhatsApp worker against a real Core and the real NLU pipeline. Only the
// decoder, Meta's media hosts, the transcriber and the model answers are stand-ins.
vi.mock('./voiceDecode', async original => ({ ...await original<typeof import('./voiceDecode')>(), decodeVoice: vi.fn() }));

const paired = isolated && !!process.env.P4_SCRIPT && !!process.env.VOICE_TRANSCRIPT;
const RECORDING = Buffer.from('synthetic recording');
type Route = Record<string, ((request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>) | undefined>;

describe.skipIf(!paired)('whatsApp voice against a real Core', { timeout: 120000 }, () => {
  let db: ReturnType<typeof database>;
  let meta: Awaited<ReturnType<typeof fakeMeta>>;
  let core: Client;
  let bridge: ReturnType<typeof createServer>;
  let logs: string[];
  const served: string[] = [];
  const network = globalThis.fetch;
  const spoken = process.env.VOICE_TRANSCRIPT!;
  const day = spoken?.match(/\d{4}-\d{2}-\d{2}/)?.[0];

  // Meta's two media hosts only; Core and the internal bridge are real loopback calls.
  async function mediaFetch(input: any, init?: RequestInit): Promise<Response> {
    const url = String(input);
    if (url.startsWith('https://graph.facebook.com/')) {
      return new Response(JSON.stringify({ url: 'https://media.example.test/private', mime_type: 'audio/ogg', file_size: RECORDING.length }));
    }
    return url.startsWith('https://media.') ? new Response(RECORDING) : network(input, init);
  }

  beforeAll(async () => {
    const secrets = await secretDirectory();
    meta = await fakeMeta();
    vi.stubEnv('DIALOGCART_WHATSAPP_SECRET_DIR', secrets.dir);
    db = database();
    core = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.CHAT_FIXTURE_USER, database: 'dialogcart_core' });
    await core.connect();

    // One appointment service and one staff member, open all week.
    await db.rows('UPDATE organizations SET business_category_id=\'other_services\', timezone=\'UTC\', clerk_org_id=CASE WHEN id=1 THEN \'one\' ELSE \'two\' END');
    const service = (await db.rows('INSERT INTO catalog_items(organization_id,type,name,config) VALUES (1,\'service\',\'Consultation\',\'{"durationMinutes":30,"price":0,"reservationFee":0}\') RETURNING id'))[0].id;
    const staff = (await db.rows('INSERT INTO staff(organization_id,name,role,is_available,work_start_time,work_end_time) VALUES (1,\'Ana\',\'stylist\',true,\'08:00\',\'18:00\') RETURNING id'))[0].id;
    await db.rows('INSERT INTO staff_services(staff_id,service_id) VALUES ($1,$2)', [staff, service]);
    await db.rows('INSERT INTO availability_settings(id,organization_id,config) VALUES ($1,1,$2)', [randomUUID(), {
      business_hours: Array.from({ length: 7 }, (_, dayOfWeek) => ({ dayOfWeek, isOpen: true, startTime: '08:00', endTime: '18:00' })),
      booking_rules: { earliestBookingHours: 0, latestBookingHours: 24 * 30 },
      cancellation_rules: { refundType: 'none', cancelBeforeHours: 0, refundPercent: 0 },
      rescheduling_policy: { type: 'always' },
    }]);
    await db.rows('INSERT INTO organization_speech_settings(organization_id,incoming) VALUES (1,true) ON CONFLICT (organization_id) DO UPDATE SET incoming=true');

    const booking = (values: object) => ({ entities: {}, text_ownership: { customer_contact_name: null }, calendar_assertion: { weekday: 'none', day: 0 }, semantic_availability: 'direct', date: { start: '' }, availability_branches: [], excluded_dates: [], ...values });
    const decision = (intent: string) => ({ intent, response_act: null, secondary_intent: null, has_material_condition: false });
    writeFileSync(process.env.P4_SCRIPT!, JSON.stringify({
      [spoken]: { stage1: decision('CREATE_APPOINTMENT'), stage2: booking({ entities: { service: 'Consultation' }, date: { start: day }, time: { start: '11:00' } }) },
      'My name is Liz Stone': { stage1: decision('CREATE_APPOINTMENT'), stage2: booking({ entities: { customer_contact_name: 'Liz Stone' }, text_ownership: { customer_contact_name: 'REQUESTED_ANSWER' } }) },
    }));

    // Every internal route Core calls, served by the real route module, middleware first.
    const modules = import.meta.glob<Route>('../app/api/internal/**/route.ts');
    bridge = createServer(async (req, res) => {
      const url = new URL(req.url!, 'http://127.0.0.1');
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      const segments = url.pathname.replace(/^\/api\/internal\/|\/$/g, '').split('/');
      let response = new Response(null, { status: 404 });
      // A literal segment wins over a parameter.
      const found = Object.keys(modules).map((file) => {
        const pattern = file.replace('../app/api/internal/', '').replace('/route.ts', '').split('/');
        const matches = pattern.length === segments.length && pattern.every((part, i) => part.startsWith('[') || part === segments[i]);
        return matches ? { file, pattern, literal: pattern.filter(part => !part.startsWith('[')).length } : null;
      }).filter(item => !!item).sort((a, b) => b.literal - a.literal)[0];
      const handler = found ? (await modules[found.file]!())[req.method!] : undefined;
      const gate = await middleware(new NextRequest(url, { method: req.method, headers: req.headers as Record<string, string> }), {} as NextFetchEvent);
      if (gate?.headers.get('x-middleware-next') !== '1') {
        response = new Response(null, { status: gate?.status ?? 500 });
      } else if (found && handler) {
        const params = Object.fromEntries(found.pattern.flatMap((part, i) => part.startsWith('[') ? [[part.slice(1, -1), segments[i]!]] : []));
        response = await handler(new NextRequest(url, { method: req.method, headers: req.headers as Record<string, string>, ...(body.length ? { body } : {}) }), { params: Promise.resolve(params) });
      }
      served.push(`${req.method} ${url.pathname.replace('/api/internal/', '')} ${response.status}`);
      res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/json' });
      res.end(Buffer.from(await response.arrayBuffer()));
    });
    await new Promise<void>(resolve => bridge.listen(Number(process.env.P4_BRIDGE_PORT), '127.0.0.1', resolve));
  });

  beforeEach(async () => {
    logs = captureConsole();
    vi.stubGlobal('fetch', mediaFetch);
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');
    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '');
    vi.stubEnv('WHATSAPP_RESTRICTED_POLICY', JSON.stringify({ version: 1, fields: ['card_number'] }));
    vi.stubEnv('WHATSAPP_NOTICE', JSON.stringify({ version: 'n1', text: 'the notice' }));
    vi.stubEnv('WHATSAPP_VOICE', '1');
    vi.stubEnv('WHATSAPP_MEDIA_HOSTS', 'media.example.test');
    await db.clear();
    meta.requests.splice(0);
    vi.mocked(decodeVoice).mockReset().mockImplementation(async () => ({
      ok: true,
      // The bytes the runner scripted into Core's stand-in transcriber.
      wav: Buffer.from(JSON.parse(readFileSync('tests/contracts/multimodal/voice-send.json', 'utf8')).wav_hex, 'hex'),
    }));
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    bridge?.closeAllConnections();
    bridge?.close();
    await meta?.close();
    await core?.end();
    await db?.operator.end();
  });

  type Target = Awaited<ReturnType<ReturnType<typeof database>['endpoint']>>;

  const turn = async (target: Target, message: unknown) => {
    await ingest(target.appRef, payload(entry(target, { messages: [message] })));
    await db.rows('UPDATE whatsapp_events SET available_at=clock_timestamp() - interval \'1 second\'');
    const claim = await claimEvent();

    expect(claim).not.toBeNull();

    const outcome = await runTurn(claim!);
    const client = createMetaClient({ baseUrl: meta.url, timeoutMs: 1000 });
    for (let delivery = await claimDelivery(); delivery; delivery = await claimDelivery()) {
      await sendDelivery(delivery, client);
    }
    const replies = meta.requests.splice(0).map(request => request.body.text.body as string).filter(body => body !== 'the notice');
    return { outcome, replies };
  };
  const note = (from: User) => ({
    ...text(from, ''),
    type: 'audio',
    text: undefined,
    audio: { id: '900100200300', mime_type: 'audio/ogg; codecs=opus', sha256: createHash('sha256').update(RECORDING).digest('base64'), voice: true },
  });
  const explain = (value: unknown) => JSON.stringify({ value, served, logs }, null, 1);
  const bookings = async () => (await db.rows('SELECT 1 FROM bookings')).length;

  it('takes a voice note through Core\'s audio ingress and sends the reply Core wrote', async () => {
    const heard = await turn(await db.endpoint(), note(user('paired-voice')));

    expect(heard.outcome, explain(heard)).toBe('settled');
    expect(heard.replies, explain(heard)).toHaveLength(1);
    expect(heard.replies[0], explain(heard)).toContain('booking contact');
    expect(await db.rows('SELECT state, outcome, content, content_type AS type FROM whatsapp_events ORDER BY seq DESC LIMIT 1'))
      .toEqual([{ state: 'done', outcome: 'replied', content: null, type: 'audio' }]);

    // Core kept the scripted transcript as the customer's spoken turn, and sent exactly its own reply.
    const stored = (await core.query('SELECT body, modality FROM core_state.conversation_messages WHERE body = ANY($1) ORDER BY body', [[spoken, heard.replies[0]]])).rows;

    expect(stored, explain(stored)).toHaveLength(2);
    expect(stored, explain(stored)).toContainEqual({ body: spoken, modality: 'audio' });
    expect(served.filter(item => item.startsWith('GET organizations/1/speech')), explain(served)).toContain('GET organizations/1/speech 200');
    expect(await bookings()).toBe(0);
  });
});
