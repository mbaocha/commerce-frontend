// ADR-012 Phase 6 portion 6G, journeys J1 to J3: the real webhook route, worker, Commerce and Core.
// Only the model provider (scripted), Meta (loopback fake), Clerk and the voice decoder are stand-ins.
// Run through the paired runner; skipped without P4_SCRIPT.
import { Buffer } from 'node:buffer';
import { type ChildProcess, spawn } from 'node:child_process';
import { createHash, createSign, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { auth } from '@clerk/nextjs/server';
import { type NextFetchEvent, NextRequest } from 'next/server';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { POST as upload } from '@/app/api/chat/attachments/route';
import { POST } from '@/app/api/chat/route';
import { connection } from '@/libs/DB';
import middleware from '@/middleware';

import { memory } from '../../tests/support/attachmentStore';
import { frame } from './chatFrame';
import { decodeVoice } from './voiceDecode';
import { captureConsole, database, entry, fakeMeta, isolated, payload, post as webhook, secretDirectory, status, text, user, type User } from './whatsapp.fixtures';
import { createMetaClient } from './whatsappMeta';
import { STALE_TAP_REPLY, WITHHELD_REPLY } from './whatsappOutgoing';
import { claimDelivery, claimEvent, cleanup, reapLeases, runWorker, sendDelivery } from './whatsappQueue';
import { runTurn } from './whatsappTurn';

const { getSession, orgList, userList, updateUser } = vi.hoisted(() => ({ getSession: vi.fn(), orgList: vi.fn(), userList: vi.fn(), updateUser: vi.fn() }));
vi.mock('@clerk/nextjs/server', async original => ({
  ...await original<typeof import('@clerk/nextjs/server')>(),
  auth: vi.fn(),
  clerkClient: async () => ({ sessions: { getSession }, organizations: { getOrganizationMembershipList: orgList }, users: { getOrganizationMembershipList: userList, updateUser } }),
}));
vi.mock('./voiceDecode', async original => ({ ...await original<typeof import('./voiceDecode')>(), decodeVoice: vi.fn() }));
vi.mock('@/utils/storage', async original => ({
  ...await original<typeof import('@/utils/storage')>(),
  attachmentObject: (await import('../../tests/support/attachmentStore')).memory.object,
}));

// One page of embedded text per entry (as in chatAttachmentsInterpretCore.db.test.ts).
function pdf(texts: string[]) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Count ${texts.length} /Kids [${texts.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] >>`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  texts.forEach((value, i) => {
    const content = `BT /F1 6 Tf 1 0 0 1 10 700 Tm (${value}) Tj ET`;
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

type Route = Record<string, ((request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>) | undefined>;

const own = 'https://chat.example.org';
const siteOrigin = 'https://shop.example.net';
const sites = { 1: randomUUID(), 2: randomUUID() } as const;
type Org = keyof typeof sites;
const day = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
const POLICY = JSON.stringify({ version: 1, fields: ['card_number'] });
const RECORDING = Buffer.from('synthetic recording');
const NAME = 'My name is Liz Stone';
const consultationAt = (hour: string) => `Book a consultation on ${day} at ${hour}:00`;
const haircutAt = (hour: string) => `Book a haircut on ${day} at ${hour}:00`;
const combinedAt = (hour: string) => `Book a haircut and beard trim on ${day} at ${hour}:00`;
const phoneRedirect =/\bphone\b|call us|give us a call|ring us/i;

describe.skipIf(!isolated || !process.env.P4_SCRIPT || !process.env.P4_PROVIDER)('ADR-012 launch: web files and WhatsApp', { timeout: 400000 }, () => {
  const outbound: unknown[] = [];
  let db: ReturnType<typeof database>;
  let meta: Awaited<ReturnType<typeof fakeMeta>>;
  let bridge: ReturnType<typeof createServer>;
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const DIGEST = randomBytes(32).toString('base64url');
  const sessions = new Map<string, string>();
  const served: string[] = [];
  const core: string[] = [];
  let lastTurnCall: { url: string; init: any } | undefined;
  const log: unknown[] = [];
  const sentIds: { id: string; callback?: string; url: string }[] = [];
  const children = new Set<ChildProcess>();
  let journey = '';
  const note = (value: Record<string, unknown>) => {
    log.push({ journey, ...value });
    writeFileSync(process.env.P4_OUT!, JSON.stringify(log, null, 1));
  };

  // ---- Scripted interpretations ----
  const booking = (values: object) => ({ entities: {}, text_ownership: { customer_contact_name: null }, calendar_assertion: { weekday: 'none', day: 0 }, semantic_availability: 'direct', date: { start: '' }, availability_branches: [], excluded_dates: [], ...values });
  const decision = (intent: string) => ({ intent, response_act: null, secondary_intent: null, has_material_condition: false });
  const create = (values: object) => ({ stage1: decision('CREATE_APPOINTMENT'), stage2: booking(values) });
  const script = () => {
    const turns: Record<string, unknown> = {
      'yes': { stage1: decision('CONFIRM_ACTION'), stage2: booking({}) },
      'Yes': { stage1: decision('CONFIRM_ACTION'), stage2: booking({}) },
      [NAME]: create({ entities: { customer_contact_name: 'Liz Stone' }, text_ownership: { customer_contact_name: 'REQUESTED_ANSWER' } }),
      [`Book a haircut on ${day}`]: create({ entities: { service: 'Haircut' }, date: { start: day } }),
    };
    for (const hour of ['08', '09', '10', '11', '12', '13', '14', '15', '16', '17']) {
      for (const [message, service] of [[consultationAt(hour), 'Consultation'], [haircutAt(hour), 'Haircut'], [combinedAt(hour), 'Haircut and beard trim']] as const) {
        turns[message] = create({ entities: { service }, date: { start: day }, time: { start: `${hour}:00` } });
      }
    }
    turns['Here is my receipt'] = { stage1: decision('GENERAL_INQUIRY'), category: 'referral', subject: 'Quokka Dental receipt' };
    writeFileSync(process.env.P4_SCRIPT!, JSON.stringify(turns));
  };

  // ---- Seed ----
  const seed = async (org: Org, staffName: string, services: [string, object][]) => {
    const staff = (await db.rows('INSERT INTO staff(organization_id,name,role,is_available,work_start_time,work_end_time) VALUES ($1,$2,\'stylist\',true,\'08:00\',\'18:00\') RETURNING id', [org, staffName]))[0]!.id;
    const ids: Record<string, number> = {};
    for (const [name, config] of services) {
      ids[name] = (await db.rows('INSERT INTO catalog_items(organization_id,type,name,config) VALUES ($1,\'service\',$2,$3) RETURNING id', [org, name, config]))[0]!.id as number;
      await db.rows('INSERT INTO staff_services(staff_id,service_id) VALUES ($1,$2)', [staff, ids[name]]);
    }
    await db.rows('INSERT INTO availability_settings(id,organization_id,config) VALUES ($1,$2,$3)', [randomUUID(), org, {
      business_hours: Array.from({ length: 7 }, (_, dayOfWeek) => ({ dayOfWeek, isOpen: true, startTime: '08:00', endTime: '18:00' })),
      booking_rules: { earliestBookingHours: 0, latestBookingHours: 24 * 30 },
      cancellation_rules: { refundType: 'none', cancelBeforeHours: 0, refundPercent: 0 },
      rescheduling_policy: { type: 'always' },
    }]);
    const revision = randomUUID();
    await db.rows('INSERT INTO organization_entity_publications(organization_id,revision,entity_configuration) VALUES ($1,$2,$3)', [org, revision, { schema_version: 3, revision, entities: {}, service_overrides: {} }]);
    await db.rows('INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at) VALUES ($1,$2,$3,true,now()-interval \'1 hour\')', [org, sites[org], siteOrigin]);
    return ids;
  };
  let services: Record<string, number> = {};

  beforeAll(async () => {
    script();
    const secrets = await secretDirectory();
    meta = await fakeMeta();
    meta.state.reply = (request) => {
      const id = `wamid.out.${randomUUID()}`;
      sentIds.push({ id, callback: request.body.biz_opaque_callback_data, url: request.url });
      outbound.push(request.body);
      return { body: { messages: [{ id }] } };
    };
    db = database();
    vi.stubEnv('DIALOGCART_WHATSAPP_SECRET_DIR', secrets.dir);

    await db.rows('UPDATE organizations SET business_category_id=\'other_services\', timezone=\'UTC\', clerk_org_id=CASE WHEN id=1 THEN \'one\' ELSE \'two\' END');
    await db.rows('INSERT INTO organization_members (organization_id,clerk_user_id,role) VALUES (1,\'owner_6g\',\'owner\')');
    services = await seed(1, 'Ana', [
      ['Consultation', { durationMinutes: 30, price: 0, reservationFee: 0 }],
      ['Haircut', { durationMinutes: 60, price: 25, reservationFee: 0 }],
      // A combined service is ordinary catalogue configuration, not a multi-service booking.
      ['Haircut and beard trim', { durationMinutes: 90, price: 40, reservationFee: 0 }],
      ['Document formatting', { durationMinutes: 30, price: 0, reservationFee: 0 }],
    ]);
    await seed(2, 'Bo', [['Consultation', { durationMinutes: 45, price: 40, reservationFee: 0 }]]);
    await db.rows('INSERT INTO organization_speech_settings(organization_id,incoming,attachments) VALUES (1,true,true) ON CONFLICT (organization_id) DO UPDATE SET incoming=true, attachments=true');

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
      const data = Buffer.from(await response.arrayBuffer());
      served.push(`${req.method} ${url.pathname.replace('/api/internal/', '')} ${response.status}${response.status >= 400 ? ` ${data.toString().slice(0, 200)}` : ''}`);
      res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/json' });
      res.end(data);
    });
    await new Promise<void>(resolve => bridge.listen(Number(process.env.P4_BRIDGE_PORT), '127.0.0.1', resolve));

    // Serves voice media and records what Commerce asks of Core; Core calls pass through unchanged.
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: any, init?: any) => {
      const url = String(input);
      if (url.startsWith('https://graph.facebook.com/')) {
        return Response.json({ url: 'https://media.example.test/private', mime_type: 'audio/ogg', file_size: RECORDING.length });
      }
      if (url.startsWith('https://media.')) {
        return new Response(RECORDING);
      }
      const response = await real(input, init);
      if (url.startsWith(process.env.CORE_BASE_URL!)) {
        let sent: any = {};
        try {
          sent = JSON.parse(init.body);
        } catch {}
        if (sent.channel === 'whatsapp' && 'text' in sent) {
          lastTurnCall = { url, init };
        }
        const answer = (await response.clone().text()).slice(0, 400);
        core.push(`${url.split('/').pop()} channel=${sent.channel ?? '-'} bound=${!!sent.binding} -> ${response.status} ${answer}`);
      }
      return response;
    });
  });

  beforeEach(async (context) => {
    journey = context.task.name;
    captureConsole();
    for (const [name, value] of Object.entries({
      DIALOGCART_ASSISTANCE_TENANTS: '',
      DIALOGCART_ASSISTANCE_DRAIN_TENANTS: '',
      WHATSAPP_TEXT_TURNS: '1',
      WHATSAPP_VOICE: '',
      // Run once unset and once with 1, matching Core's WHATSAPP_DOCUMENTS.
      WHATSAPP_DOCUMENTS: process.env.P4_DOCUMENTS ?? '',
      WHATSAPP_MEDIA_HOSTS: 'media.example.test',
      WHATSAPP_RESTRICTED_POLICY: POLICY,
      WHATSAPP_NOTICE: JSON.stringify({ version: 'n1', text: 'the notice' }),
      WHATSAPP_NATIVE_INTERACTIONS: '',
      CHAT_CHANNEL_LINKING: '1',
      CHAT_COMMERCE_ORIGIN: own,
      CHAT_INSTALL_ORIGINS: siteOrigin,
      CLERK_JWT_KEY: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      CUSTOMER_IDENTITY_KEY_ID: 'k1',
      CUSTOMER_IDENTITY_DIGEST_KEY: DIGEST,
      DIALOGCART_CUSTOMER_ATTACHMENTS: '1',
      DIALOGCART_ATTACHMENT_POLICY: JSON.stringify({ unsent_seconds: 600, retention_seconds: 604800, anonymous: { enabled: true, files: 5, bytes: 15_000_000 } }),
      ...Object.fromEntries(Object.entries({ ENDPOINT: 'http://127.0.0.1:9', REGION: 'r', BUCKET: 'files', ENVIRONMENT: 'test', ACCESS_KEY_ID: 'run', SECRET_ACCESS_KEY: 's', CLEANUP_ACCESS_KEY_ID: 'clean', CLEANUP_SECRET_ACCESS_KEY: 's' }).map(([name, value]) => [`ATTACHMENT_S3_${name}`, value])),
    })) {
      vi.stubEnv(name, value);
    }
    memory.reset();
    outbound.splice(0);
    vi.mocked(decodeVoice).mockResolvedValue({ ok: true, wav: Buffer.from(JSON.parse(readFileSync('tests/contracts/multimodal/voice-send.json', 'utf8')).wav_hex, 'hex') } as Awaited<ReturnType<typeof decodeVoice>>);
    orgList.mockResolvedValue({ data: [], totalCount: 0 });
    userList.mockResolvedValue({ data: [], totalCount: 0 });
    updateUser.mockResolvedValue({});
    getSession.mockImplementation(async (id: string) => {
      const userId = sessions.get(id);
      if (!userId) {
        throw Object.assign(new Error('gone'), { status: 404 });
      }
      return { status: 'active', userId, createdAt: Date.now(), expireAt: Date.now() + 3_600_000, abandonAt: Date.now() + 3_600_000 };
    });
    await db.clear();
    await release();
    // Test-only: the per-minute chat limits are not under test and would otherwise carry across cases.
    await db.rows('DELETE FROM chat_usage');
    meta.requests.splice(0);
    sentIds.splice(0);
  });

  afterAll(async () => {
    for (const child of children) {
      child.kill('SIGKILL');
    }
    bridge?.close();
    await meta?.close();
    await db?.operator.end();
    await connection.end();
  });

  // ---- Bookings ----
  const outcomes = async (org: Org = 1) => (await db.rows(`SELECT c.name AS service, b.booking_type, b.status, b.starts_at, b.ends_at, b.total_amount
    FROM bookings b JOIN catalog_items c ON c.id=b.catalog_item_id WHERE b.organization_id=$1 AND b.status<>'cancelled' ORDER BY b.created_at`, [org]))
    .map(row => JSON.parse(JSON.stringify(row)));
  const count = async (org: Org = 1) => (await outcomes(org)).length;
  // Frees the slot, so that the other channel can book the same service at the same time.
  const release = async () => db.rows('UPDATE bookings SET status=\'cancelled\' WHERE status<>\'cancelled\'');

  // ---- WhatsApp side ----
  type Phone = Awaited<ReturnType<typeof phone>>;
  async function phone(name: string, org: Org = 1) {
    const target = await db.endpoint({ org });
    await db.rows('UPDATE whatsapp_endpoints SET web_installation_id=$2, display_phone_number=$3 WHERE installation_id=$1', [target.installationId, sites[org], org === 1 ? '+447700900123' : '+447700900456']);
    const from: User = user(name);
    const sent: any[] = [];
    const mine = (url: string) => url.includes(`/${target.phoneNumberId}/`);
    const flush = async () => {
      const client = createMetaClient({ baseUrl: meta.url, timeoutMs: 1000 });
      for (let claim = await claimDelivery(); claim; claim = await claimDelivery()) {
        await sendDelivery(claim, client);
      }
      const receipts = sentIds.filter(item => mine(item.url));
      sentIds.splice(0, sentIds.length, ...sentIds.filter(item => !mine(item.url)));
      if (receipts.length) {
        expect(await webhook(payload(entry(target, { statuses: receipts.map(item => status(item.id, 'delivered', item.callback)) })))).toBe(200);
      }
      const requests = meta.requests.filter(request => mine(request.url));
      meta.requests.splice(0, meta.requests.length, ...meta.requests.filter(request => !mine(request.url)));
      sent.push(...requests.map(request => request.body));
      return requests.map(request => (request.body.text?.body ?? request.body.interactive?.body?.text) as string).filter(body => body !== 'the notice');
    };
    const post = async (message: object) => {
      expect(await webhook(payload(entry(target, { messages: [message] })))).toBe(200);
    };
    const say = async (body: string): Promise<string[]> => (await step([[{ from, post, flush }, body]]))[0]!;
    const grant = async () => (await db.rows(`SELECT conversation_id AS conversation, actor_id AS actor, customer_binding_id AS binding
      FROM chat_visitor_grants WHERE thread_id IS NOT NULL AND installation_id=$1 AND revoked_at IS NULL ORDER BY issued_at DESC LIMIT 1`, [target.installationId]))[0]!;
    // The buttons of the newest native message this phone was sent.
    const buttons = () => {
      const interactive = sent.findLast(body => body.type === 'interactive')?.interactive;
      return (interactive?.action.buttons?.map((item: any) => item.reply) ?? interactive?.action.sections?.[0].rows ?? []) as { id: string; title: string }[];
    };
    const tapMessage = (button: { id: string; title: string }) => ({ ...text(from, 'x'), type: 'interactive', text: undefined, interactive: { type: 'button_reply', button_reply: button } });
    const voiceMessage = () => ({ ...text(from, ''), type: 'audio', text: undefined, audio: { id: '900100200300', mime_type: 'audio/ogg; codecs=opus', sha256: createHash('sha256').update(RECORDING).digest('base64'), voice: true } });
    return { target, from, post, flush, say, grant, buttons, tapMessage, voiceMessage };
  }

  // Posts one message per phone, then claims and runs the turns together.
  type Sender = { from: User; post: (message: object) => Promise<void>; flush: () => Promise<string[]> };
  async function step(messages: [Sender, string | Record<string, unknown>][]): Promise<string[][]> {
    // Meta timestamps are whole seconds; a person never confirms within the second of delivery.
    if (messages.some(([, message]) => message === 'yes' || typeof message !== 'string')) {
      await new Promise(resolve => setTimeout(resolve, 1100));
    }
    for (const [wa, message] of messages) {
      await wa.post(typeof message === 'string' ? text(wa.from, message) : message);
    }
    const before = core.length;
    const beforeServed = served.length;
    const results: string[] = [];
    let waiting = messages.length;
    for (let attempt = 0; attempt < 4 && waiting; attempt++) {
      await db.rows('UPDATE whatsapp_events SET available_at=clock_timestamp() - interval \'1 second\' WHERE state=\'pending\'');
      const claims = [];
      for (let i = 0; i < waiting; i++) {
        const claim = await claimEvent();
        if (claim) {
          claims.push(claim);
        }
      }
      const ran = await Promise.all(claims.map(claim => runTurn(claim)));
      results.push(...ran as string[]);
      waiting = ran.filter(result => result === 'released').length;
    }
    const replies: string[][] = [];
    for (const [wa] of messages) {
      replies.push(await wa.flush());
    }
    note({ channel: 'whatsapp', said: messages.map(([, message]) => typeof message !== 'string' ? message.type : message.startsWith('DCLINK1') ? 'DCLINK1 <secret>' : message), results, replies: replies.map(list => list.map(reply => reply?.replace(/#[\w-]+/, '#<secret>').replace(/DCLINK1%20[\w-]+/, 'DCLINK1%20<secret>'))), core: core.slice(before), served: served.slice(beforeServed) });
    for (const list of replies) {
      expect(new Set(list).size, 'duplicate reply').toBe(list.length);
    }
    return replies;
  }

  // ---- Web side ----
  const bearer = (who: { subject: string; session: string }) => {
    const now = Math.floor(Date.now() / 1000);
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const body = `${encode({ alg: 'RS256', typ: 'JWT', kid: 'ins_test' })}.${encode({ sub: who.subject, sid: who.session, azp: own, iss: 'https://clerk.example.org', iat: now - 1, nbf: now - 1, exp: now + 60, fva: [0, -1] })}`;
    return `${body}.${createSign('RSA-SHA256').update(body).sign(keys.privateKey).toString('base64url')}`;
  };
  const account = () => {
    const who = { subject: `user_${randomBytes(6).toString('hex')}`, session: `sess_${randomUUID()}` };
    sessions.set(who.session, who.subject);
    return who;
  };
  const request = async (body: object, headers: Record<string, string>) => {
    const response = await POST(new NextRequest(`${own}/api/chat`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'origin': own, ...headers } }));
    const raw = await response.text();
    return { status: response.status, body: raw ? JSON.parse(raw) : null, set: response.headers.get('set-cookie')?.split(';')[0] };
  };

  function browser(slot: string, initial = '', who?: { subject: string; session: string }) {
    let cookie = initial;
    const call = async (body: object) => {
      await db.rows('DELETE FROM chat_usage');
      const response = await request({ installation: sites[1], origin: siteOrigin, slot, ...body }, { cookie, ...(who ? { authorization: `Bearer ${bearer(who)}` } : {}) });
      cookie = response.set ?? cookie;
      return response;
    };
    const history = async () => call({ action: who ? 'customer-history' : 'history', revision: null, after: 0, read: null });
    const read = async () => {
      const page = await history();
      const last = page.body?.messages?.at(-1)?.ordinal;
      if (last) {
        await call({ action: who ? 'customer-history' : 'history', revision: page.body.revision, after: 0, read: last });
      }
      return page;
    };
    const say = async (body: string) => {
      const page = await read();
      const before = core.length;
      const beforeServed = served.length;
      const sent = await call({ action: who ? 'customer-send' : 'send', retry: randomUUID(), revision: page.body?.revision ?? null, text: body, displayed: page.body?.messages?.at(-1)?.ordinal });
      const reply = (sent.body?.reply ? (await history()).body?.messages.find((item: any) => item.ordinal === sent.body.reply)?.body : '') as string;
      note({ channel: 'web', said: body, status: sent.status, reply, core: core.slice(before), served: served.slice(beforeServed) });
      await read();
      expect(sent.status).toBe(200);

      return reply;
    };
    const conversation = async () => (await db.rows('SELECT conversation_id FROM chat_visitor_grants WHERE installation_id=$1 AND thread_id IS NULL AND revoked_at IS NULL ORDER BY issued_at DESC LIMIT 1', [sites[1]]))[0]!.conversation_id as string;
    return { call, say, conversation, cookie: () => cookie, slot };
  }

  const signedInWeb = async () => {
    const who = account();
    const slot = randomUUID();
    const visitor = browser(slot);
    const issued = await visitor.call({ action: 'issue', consent: true });
    const identified = await request({ action: 'customer-identify', installation: sites[1], origin: siteOrigin }, { cookie: issued.set!, authorization: `Bearer ${bearer(who)}` });
    const web = browser(slot, [issued.set, identified.set].filter(Boolean).join('; '), who);
    await web.call({ action: 'customer-start' });
    return web;
  };

  const secretIn = (replies: string[]) => replies.map(reply => /\/chat\/link#([\w-]+)/.exec(reply)?.[1]).find(Boolean);
  const waMessage = (url: string) => decodeURIComponent(url.split('text=')[1]!);
  const verify = async (wa: Phone, secret: string, who = account()) => {
    await request({ action: 'link-open', secret }, {});
    const verified = await request({ action: 'link-verify', secret }, { authorization: `Bearer ${bearer(who)}` });
    note({ step: 'link-verify', status: verified.status, result: verified.body?.status });

    expect(verified.body?.status).toBe('return');

    return wa.say(waMessage(verified.body.url));
  };

  // Brings a WhatsApp conversation to the recap for `message`, verifying the customer if asked.
  async function recapOnWhatsapp(wa: Phone, message: string) {
    const seen: string[] = [];
    const ask = async () => {
      let replies = await wa.say(message);
      // A newer-reply notice means the message was not read; send it again.
      if (replies.join().includes('newer reply')) {
        replies = await wa.say(message);
      }
      if (/What name|send the name for the booking/.test(replies.join())) {
        replies = await wa.say(NAME);
      }
      seen.push(...replies);
      return replies;
    };
    let replies = await ask();
    const secret = secretIn(replies);
    if (secret) {
      seen.push(...await verify(wa, secret));
      replies = await ask();
    }
    return { replies, seen };
  }

  // Types "yes" until the booking exists. On WhatsApp the first typed "yes" may show the recap again.
  async function confirmOnWhatsapp(wa: Phone) {
    const before = await count();
    const seen: string[] = [];
    for (let typed = 1; typed <= 2; typed++) {
      seen.push(...await wa.say('yes'));
      if (await count() > before) {
        return { typed, seen };
      }
    }
    return { typed: 0, seen };
  }

  async function bookOnWeb(web: Awaited<ReturnType<typeof signedInWeb>>, message: string) {
    const seen = [await web.say(message)];
    if (/what name/i.test(seen[0]!)) {
      seen.push(await web.say(NAME));
    }
    return { recap: seen.at(-1)!, seen };
  }

  const noRedirect = (replies: string[]) => expect(replies.filter(reply => phoneRedirect.test(reply ?? ''))).toEqual([]);

  // ---- Publication ----
  const flag = async (configuration: object) => {
    const revision = randomUUID();
    // Stored requirements are guarded: a writer must name the revision it replaces.
    const client = await db.operator.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT set_config(\'dialogcart.publication_revision\', revision::text, true) FROM organization_entity_publications WHERE organization_id=1');
      await client.query('UPDATE organization_entity_publications SET revision=$1, entity_configuration=$2 WHERE organization_id=1', [revision, { schema_version: 3, entities: {}, service_overrides: {}, ...configuration, revision }]);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
  };

  const publisher = async () => {
    vi.mocked(auth).mockResolvedValue({ userId: 'owner_6g', orgId: 'one' } as Awaited<ReturnType<typeof auth>>);
    return import('@/app/actions/booking-requirements');
  };

  // Core runs as its own process under the paired runner; this kills it and, unless told not to, starts it again.
  const coreControl = async (path: string) => {
    expect((await fetch(process.env.P4_CORE_CONTROL + path, { method: 'POST' })).status).toBe(200);
  };
  const restartCore = async (start: '/start' | '/start-images') => {
    await coreControl('/kill');
    await coreControl(start);
  };

  const coreDb = async (sql: string, params: unknown[] = []) => {
    const client = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.CHAT_FIXTURE_USER, database: 'dialogcart_core' });
    await client.connect();
    try {
      return (await client.query(sql, params)).rows as any[];
    } finally {
      await client.end();
    }
  };

  // ---- A web-uploaded file and WhatsApp ----
  // Core publishes HELD_GUIDANCE; in a marked chat Commerce replaces it with its own fixed
  // withheld text (design: 6h-held-wording-note.md).
  const HELD = WITHHELD_REPLY;
  const CARD = '4111111111111111';
  // Receipt text, an extracted value and the card number. None may appear in anything sent to WhatsApp.
  const SENTINELS = [CARD, 'ZEBRA-8841', 'Quokka', '77.00'];
  const RECEIPT = `Receipt ZEBRA-8841 total 77.00 paid with card ${CARD}`;
  const WITH_FILE = 'Here is my receipt';
  const QUESTION = 'What did my receipt say?';
  const found = (value: unknown) => SENTINELS.filter(sentinel => JSON.stringify(value).includes(sentinel));
  const nlu = () => {
    try {
      return readFileSync(process.env.P4_NLU_LOG!, 'utf8').split('\n').filter(Boolean).length;
    } catch {
      return 0;
    }
  };

  const signedIn = async () => {
    const who = account();
    const slot = randomUUID();
    const issued = await browser(slot).call({ action: 'issue', consent: true });
    const identified = await request({ action: 'customer-identify', installation: sites[1], origin: siteOrigin }, { cookie: issued.set!, authorization: `Bearer ${bearer(who)}` });
    const web = browser(slot, [issued.set, identified.set].filter(Boolean).join('; '), who);
    await web.call({ action: 'customer-start' });
    return { who, web };
  };
  type Web = Awaited<ReturnType<typeof signedIn>>['web'];
  type Who = ReturnType<typeof account>;

  // Uploads through the real route and sends the file with a message.
  async function sendReceipt(web: Web, who: Who) {
    const bytes = pdf([RECEIPT]);
    const response = await upload(new NextRequest(`${own}/api/chat/attachments`, {
      method: 'POST',
      body: frame({ installation: sites[1], origin: siteOrigin, slot: web.slot, mode: 'customer', upload: randomUUID(), declared_type: 'application/pdf' }, new Uint8Array(bytes)),
      headers: { 'content-type': 'application/octet-stream', 'sec-fetch-site': 'same-origin', 'origin': own, 'cookie': web.cookie(), 'authorization': `Bearer ${bearer(who)}` },
    }));
    const stored = await response.json();

    expect(stored?.id, `upload ${response.status} ${JSON.stringify(stored)}`).toBeTruthy();

    const page = await web.call({ action: 'customer-history', revision: null, after: 0, read: null });
    const last = page.body.messages.at(-1)?.ordinal;
    if (last) {
      await web.call({ action: 'customer-history', revision: page.body.revision, after: 0, read: last });
    }
    const calls = nlu();
    const sent = await web.call({ action: 'customer-send', retry: randomUUID(), revision: page.body.revision, text: WITH_FILE, attachments: [stored.id], displayed: last });
    note({ step: 'web file', status: sent.status, body: sent.body, nluCalls: nlu() - calls });

    expect(sent.status).toBe(200);
    expect(nlu(), 'the file was not interpreted').toBeGreaterThan(calls);
    expect([...memory.objects.values()].some(versions => versions[0]!.data.includes(CARD))).toBe(true);

    return stored.id as string;
  }

  const state = async (conversation: string) => (await coreDb('SELECT restricted_seen, unchecked_web FROM core_state.conversations WHERE organization_id=1 AND conversation_id=$1', [conversation]))[0]!;

  // Which Core tables hold each sentinel: shows that the values exist and that the check can see them.
  const stored = async () => {
    const holders: Record<string, string[]> = {};
    for (const { table_name: table } of await coreDb('SELECT table_name FROM information_schema.tables WHERE table_schema=\'core_state\' AND table_type=\'BASE TABLE\'')) {
      for (const sentinel of SENTINELS) {
        if ((await coreDb(`SELECT 1 FROM core_state."${table}" t WHERE t::text LIKE $1 LIMIT 1`, [`%${sentinel}%`])).length) {
          (holders[sentinel] ??= []).push(table);
        }
      }
    }
    return holders;
  };

  // The web customer asks to carry the chat on in WhatsApp and completes the verification.
  async function join(web: Web, who: Who, name: string) {
    const wa = await phone(name);
    const offer = await web.call({ action: 'link-whatsapp' });

    expect(offer.body?.status, JSON.stringify(offer.body)).toBe('return');

    const offered = await wa.say(waMessage(offer.body.url));
    const joined = await wa.say('join');
    const secret = secretIn([...offered, ...joined]);

    expect(secret, `no verification link: ${JSON.stringify([offered, joined])}`).toBeTruthy();

    const replies = await verify(wa, secret!, who);
    return { wa, replies: [...offered, ...joined, ...replies] };
  }

  // WhatsApp gets only the fixed guidance and the web link; then the web chat carries on and books.
  async function heldAndContinues(web: Web, who: Who, wa: Phone, fileId: string) {
    const conversation = await web.conversation();

    expect((await wa.grant()).conversation).toBe(conversation);
    expect(await state(conversation)).toEqual({ restricted_seen: true, unchecked_web: false });

    await bookOnWeb(web, haircutAt('11'));

    expect(await count()).toBe(0);

    const calls = nlu();
    let link: string | undefined;
    for (const message of ['yes', QUESTION, consultationAt('10')]) {
      const replies = await wa.say(message);
      const reply = replies.join('\n');
      link = secretIn(replies) ?? link;

      expect(reply).toContain(HELD);
      expect(reply).toMatch(/Continue on the web to finish: https:\/\/chat\.example\.org\/chat\/link#[\w-]+/);
      expect(reply.replaceAll(HELD, '').replace(/Continue on the web to finish: \S+/g, '').trim(), `more than the fixed guidance after "${message}"`).toBe('');
    }

    expect(nlu(), 'a held WhatsApp message was interpreted').toBe(calls);
    expect(await count()).toBe(0);
    // The leak sweep runs here so that it still counts if the continuation below fails.
    await noContentOnWhatsapp();

    // The web continuation: the link sent to WhatsApp, opened in another browser of the same account.
    await request({ action: 'link-open', secret: link! }, {});
    const joined = await request({ action: 'link-join', secret: link! }, { authorization: `Bearer ${bearer(who)}` });

    expect(joined.body?.status, `${joined.status} ${JSON.stringify(joined.body)}`).toBe('joined');

    const next = browser(joined.body.slot, joined.set!, who);
    const page = await next.call({ action: 'customer-history', revision: null, after: 0, read: null });

    expect(JSON.stringify(page.body.messages)).toContain(fileId);

    let typed = 0;
    for (let attempt = 1; attempt <= 2 && !typed; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 1100));
      await next.say('yes');
      typed = await count() ? attempt : 0;
    }
    note({ step: 'web continuation', typed, outcomes: await outcomes() });

    expect(typed, 'the web continuation did not book').toBeGreaterThan(0);
    expect(await count()).toBe(1);

    // Booking on the web does not reopen WhatsApp.
    expect((await wa.say(QUESTION)).join('\n')).toContain(HELD);
  }

  const noContentOnWhatsapp = async () => {
    const deliveries = await db.rows('SELECT row_to_json(d)::text AS row FROM whatsapp_deliveries d');

    expect(outbound.length).toBeGreaterThan(0);
    expect(deliveries.length).toBeGreaterThan(0);
    expect(found(outbound), 'sent to WhatsApp').toEqual([]);
    expect(found(deliveries), 'queued for WhatsApp').toEqual([]);

    note({ step: 'whatsapp sweep', outbound: outbound.length, deliveries: deliveries.length, leaked: found([outbound, deliveries]) });
  };

  it('LAUNCH-A: a file uploaded on a linked chat: WhatsApp gets fixed guidance only and the web continues', async () => {
    const { who, web } = await signedIn();
    await bookOnWeb(web, consultationAt('09'));
    const { wa } = await join(web, who, 'launcha');

    expect((await wa.grant()).binding).toBeTruthy();
    expect((await state(await web.conversation())).restricted_seen).toBe(false);

    const fileId = await sendReceipt(web, who);
    const holders = await stored();
    note({ step: 'stored', holders });

    expect(Object.keys(holders), 'the extracted value was never stored').toContain('Quokka');

    await heldAndContinues(web, who, wa, fileId);
    await noContentOnWhatsapp();
  });

  it('LAUNCH-A-EMPTY: an empty restricted list still sends no card number to WhatsApp', async () => {
    vi.stubEnv('WHATSAPP_RESTRICTED_POLICY', JSON.stringify({ version: 1, fields: [] }));
    const { who, web } = await signedIn();
    await bookOnWeb(web, consultationAt('09'));
    const { wa } = await join(web, who, 'launchempty');
    await sendReceipt(web, who);

    const replies: string[] = [];
    for (const message of [consultationAt('10'), consultationAt('10'), 'yes']) {
      replies.push(...await wa.say(message));
    }
    note({ step: 'empty policy', replies: replies.map(reply => reply.replace(/#[\w-]+/, '#<secret>')), outcomes: await outcomes() });

    expect(replies.length).toBeGreaterThan(0);

    // An empty list may show ordinary file values; the card number is masked whatever the list says.
    const deliveries = await db.rows('SELECT row_to_json(d)::text AS row FROM whatsapp_deliveries d');

    expect(JSON.stringify([outbound, deliveries])).not.toContain(CARD);
  });

  it('LAUNCH-B1: a file uploaded before the chat is linked (linking feature on)', async () => {
    const { who, web } = await signedIn();
    const fileId = await sendReceipt(web, who);

    expect(await state(await web.conversation())).toEqual({ restricted_seen: true, unchecked_web: false });

    const { wa, replies } = await join(web, who, 'launchb');
    note({ step: 'join replies', replies: replies.map(reply => reply.replace(/#[\w-]+/, '#<secret>').replace(/DCLINK1%20[\w-]+/, 'DCLINK1%20<secret>')) });

    expect(found(replies)).toEqual([]);

    await heldAndContinues(web, who, wa, fileId);
    await noContentOnWhatsapp();
  });

  it('LAUNCH-B2: a file uploaded before the linking feature was enabled', async () => {
    vi.stubEnv('CHAT_CHANNEL_LINKING', '');
    const { who, web } = await signedIn();
    await sendReceipt(web, who);
    const conversation = await web.conversation();

    expect(await state(conversation)).toEqual({ restricted_seen: false, unchecked_web: true });

    vi.stubEnv('CHAT_CHANNEL_LINKING', '1');
    await bookOnWeb(web, haircutAt('11'));

    // A later linked web turn does not clear the mark.
    expect((await state(conversation)).unchecked_web).toBe(true);

    const wa = await phone('launchc');
    const offer = await web.call({ action: 'link-whatsapp' });
    const seen: string[] = [];
    let verified: unknown;
    if (offer.body?.status === 'return') {
      seen.push(...await wa.say(waMessage(offer.body.url)), ...await wa.say('join'));
      const secret = secretIn(seen);
      if (secret) {
        await request({ action: 'link-open', secret }, {});
        const answer = await request({ action: 'link-verify', secret }, { authorization: `Bearer ${bearer(who)}` });
        verified = answer.body?.status;
        if (answer.body?.url) {
          seen.push(...await wa.say(waMessage(answer.body.url)));
        }
      }
    }
    for (const message of ['yes', QUESTION]) {
      seen.push(...await wa.say(message));
    }
    const grant = await wa.grant();
    note({ step: 'pre-feature', offer: offer.body?.status, verified, sameConversation: grant?.conversation === conversation, replies: seen.map(reply => reply?.replace(/#[\w-]+/, '#<secret>').replace(/DCLINK1%20[\w-]+/, 'DCLINK1%20<secret>')) });

    expect(grant?.conversation).not.toBe(conversation);
    expect(found(seen)).toEqual([]);
    expect(await count()).toBe(0);

    await noContentOnWhatsapp();
  });
});

