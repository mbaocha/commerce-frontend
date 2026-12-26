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
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { POST } from '@/app/api/chat/route';
import { connection } from '@/libs/DB';
import middleware from '@/middleware';

import { decodeVoice } from './voiceDecode';
import { captureConsole, database, entry, fakeMeta, isolated, payload, post as webhook, secretDirectory, status, text, user, type User } from './whatsapp.fixtures';
import { createMetaClient } from './whatsappMeta';
import { STALE_TAP_REPLY } from './whatsappOutgoing';
import { claimDelivery, claimEvent, cleanup, reapLeases, runWorker, sendDelivery } from './whatsappQueue';
import { runTurn } from './whatsappTurn';

const { getSession, orgList, userList, updateUser } = vi.hoisted(() => ({ getSession: vi.fn(), orgList: vi.fn(), userList: vi.fn(), updateUser: vi.fn() }));
vi.mock('@clerk/nextjs/server', async original => ({
  ...await original<typeof import('@clerk/nextjs/server')>(),
  auth: vi.fn(),
  clerkClient: async () => ({ sessions: { getSession }, organizations: { getOrganizationMembershipList: orgList }, users: { getOrganizationMembershipList: userList, updateUser } }),
}));
vi.mock('./voiceDecode', async original => ({ ...await original<typeof import('./voiceDecode')>(), decodeVoice: vi.fn() }));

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

describe.skipIf(!isolated || !process.env.P4_SCRIPT)('ADR-012 6G journeys', { timeout: 400000 }, () => {
  let db: ReturnType<typeof database>;
  let meta: Awaited<ReturnType<typeof fakeMeta>>;
  let bridge: ReturnType<typeof createServer>;
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const DIGEST = randomBytes(32).toString('base64url');
  const sessions = new Map<string, string>();
  const served: string[] = [];
  const core: string[] = [];
  // What Commerce told Core about assistance on each input it sent.
  const assisted: { channel: string; categories?: unknown; capabilities?: unknown }[] = [];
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
    await db.rows('INSERT INTO organization_speech_settings(organization_id,incoming) VALUES (1,true) ON CONFLICT (organization_id) DO UPDATE SET incoming=true');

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
        if (url.endsWith('/send')) {
          assisted.push({ channel: sent.channel, categories: sent.assistance_categories, capabilities: sent.human_interaction });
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
    })) {
      vi.stubEnv(name, value);
    }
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
  const restartCore = async (start: '/start' | '/start-images' | '/start-assistance') => {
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

  // ---- J1(i): consultation, assistance capability off, on and drain ----
  const expectAssisted = (channels: string[], on: boolean) => {
    expect([...new Set(assisted.map(sent => sent.channel))].sort(), 'channels whose inputs reached Core').toEqual(channels);

    for (const sent of assisted) {
      expect(sent.categories, `${sent.channel}: assistance categories sent to Core`).toEqual(on ? [] : undefined);
      expect(sent.capabilities, `${sent.channel}: assistance capability sent to Core`)
        .toEqual(on ? { enquiry_enabled: true, takeover_enabled: true } : undefined);
    }
  };

  it('J1(i): consultation books alike on both channels with the assistance capability off', async () => {
    assisted.splice(0);
    const web = await signedInWeb();
    const webRecap = await bookOnWeb(web, consultationAt('09'));
    const webYes = await web.say('yes');
    const onWeb = await outcomes();
    await web.say('yes');

    expect(await outcomes(), 'web: a second yes changed the bookings').toEqual(onWeb);

    await release();

    const wa = await phone('j1i-off');
    const recap = await recapOnWhatsapp(wa, consultationAt('09'));
    const confirmed = await confirmOnWhatsapp(wa);
    const onWhatsapp = await outcomes();
    const again = await wa.say('yes');
    note({ step: 'J1(i) off outcomes', web: onWeb, whatsapp: onWhatsapp, typedYesOnWhatsapp: confirmed.typed, assisted });

    expectAssisted(['web', 'whatsapp'], false);

    expect(onWeb).toHaveLength(1);
    expect(onWhatsapp).toEqual(onWeb);
    expect(await outcomes(), 'WhatsApp: a further yes changed the bookings').toEqual(onWhatsapp);

    noRedirect([...webRecap.seen, webYes, ...recap.seen, ...confirmed.seen, ...again]);
  });

  // KNOWN FAILURE, kept failing so that it is reported as not passed. With assistance on, a new web
  // conversation of a listed tenant is in referral mode and no create can be confirmed (ADR-012
  // implementation plan line 37). It predates Phase 6 and blocks enabling assistance; see TODO.md.
  it('J1(i) KNOWN FAILURE (web referral mode, blocks assistance on): consultation books on web with the assistance capability on', async () => {
    await db.rows('DELETE FROM chat_categories WHERE organization_id=1');
    await db.rows('INSERT INTO chat_categories(organization_id,categories,enquiry_enabled,takeover_enabled) VALUES (1,\'[]\',true,true)');
    onTestFinished(async () => {
      await db.rows('DELETE FROM chat_categories WHERE organization_id=1');
    });
    // Both services must list the organisation; Core reads its list when it starts.
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1');
    await restartCore('/start-assistance');
    onTestFinished(() => restartCore('/start'));
    // With assistance on, the classification must also say whether there were excess goals.
    const turns = JSON.parse(readFileSync(process.env.P4_SCRIPT!, 'utf8'));
    for (const turn of Object.values<any>(turns)) {
      turn.stage1 = { ...turn.stage1, has_excess_goals: false };
    }
    writeFileSync(process.env.P4_SCRIPT!, JSON.stringify(turns));
    onTestFinished(() => script());
    assisted.splice(0);

    const web = await signedInWeb();
    const webRecap = await bookOnWeb(web, consultationAt('09'));
    const webYes = await web.say('yes');
    const onWeb = await outcomes();
    note({ step: 'J1(i) on web outcomes', web: onWeb, assisted });

    expectAssisted(['web'], true);

    expect(onWeb, 'known failure: referral mode books nothing on web with assistance on').toHaveLength(1);

    await web.say('yes');

    expect(await outcomes(), 'web: a second yes changed the bookings').toEqual(onWeb);

    noRedirect([...webRecap.seen, webYes]);
  });

  // W-19: WhatsApp fails closed; the admitted event waits, then expires with a recorded reason.
  for (const state of ['on', 'drain'] as const) {
    it(`J1(i) W-19: with assistance ${state}, WhatsApp calls nothing and books nothing, and the event waits and then expires`, async () => {
      const wa = await phone(`j1i-${state}`);
      vi.stubEnv(state === 'on' ? 'DIALOGCART_ASSISTANCE_TENANTS' : 'DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '1');
      const before = core.length;
      await wa.post(text(wa.from, consultationAt('09')));
      const stop = new AbortController();
      const running = runWorker({ signal: stop.signal, meta: createMetaClient({ baseUrl: meta.url, timeoutMs: 1000 }), turn: runTurn, idleMs: 200 });
      await new Promise(resolve => setTimeout(resolve, 3000));
      stop.abort();
      await running;
      const stored = () => db.rows(`SELECT state, attempts, outcome, content IS NOT NULL AS kept, dispatch_count AS dispatched,
        available_at > received_at + interval '1 second' AS deferred FROM whatsapp_events WHERE installation_id=$1`, [wa.target.installationId]);
      const waiting = await stored();
      note({ step: 'J1(i) W-19 waiting', state, events: waiting });

      // Deferred shows that the worker did take the event up and put it back.
      expect(waiting).toEqual([{ state: 'pending', attempts: 0, outcome: null, kept: true, dispatched: 0, deferred: true }]);

      // Test-only: age the event past the retention limit.
      await db.rows('UPDATE whatsapp_events SET received_at=clock_timestamp() - interval \'24 hours\' WHERE installation_id=$1', [wa.target.installationId]);
      await cleanup();
      const expired = await stored();
      note({ step: 'J1(i) W-19 expired', state, events: expired });

      expect(expired).toEqual([expect.objectContaining({ state: 'expired', outcome: 'retention', kept: false, dispatched: 0 })]);
      expect(core.length, 'Core was called').toBe(before);
      expect(meta.requests).toEqual([]);
      expect(await count()).toBe(0);
    });
  }

  // ---- J1(ii): sequential bookings of two services ----
  it('J1(ii): a second service needs its own recap and approval on both channels', async () => {
    const results: Record<string, unknown> = {};
    for (const channel of ['web', 'whatsapp'] as const) {
      let say: (message: string) => Promise<string>;
      if (channel === 'web') {
        const web = await signedInWeb();
        await bookOnWeb(web, consultationAt('09'));
        await web.say('yes');
        say = web.say;
      } else {
        const wa = await phone('j1ii');
        await recapOnWhatsapp(wa, consultationAt('09'));
        await confirmOnWhatsapp(wa);
        say = async message => (await wa.say(message)).join('\n');
      }
      const first = await outcomes();

      expect(first, `${channel}: booking A`).toHaveLength(1);

      // Neither A's consent nor A's time may carry to B.
      await say('yes');

      expect(await outcomes(), `${channel}: a bare yes after A`).toEqual(first);

      const asked = await say(`Book a haircut on ${day}`);
      const early = await say('yes');

      expect(await outcomes(), `${channel}: B without a time was booked`).toEqual(first);

      const recap = await say(haircutAt('14'));
      note({ step: 'J1(ii) B recap', channel, asked, early, recap });

      expect(await outcomes(), `${channel}: B booked without its own approval`).toEqual(first);

      expect.soft(recap, `${channel}: B's recap`).toMatch(/haircut/i);
      // A's service, staff, time and price; then B's own time and price.
      expect.soft(recap, `${channel}: B's recap shows A's terms`).not.toMatch(/consultation|\bAna\b|\b0?9:00|\b9:30|\b9 ?am\b|£0\.00/i);
      expect.soft(recap, `${channel}: B's time`).toContain('2:00–3:00 PM');
      expect.soft(recap, `${channel}: B's price`).toContain('£25.00');

      for (let typed = 0; typed < 2 && (await count()) < 2; typed++) {
        await say('yes');
      }
      const both = await outcomes();
      await say('yes');

      expect(both.map(row => row.service), channel).toEqual(['Consultation', 'Haircut']);
      expect(await outcomes(), `${channel}: duplicated`).toEqual(both);

      noRedirect([asked, early, recap]);
      results[channel] = both;
      await release();
    }
    note({ step: 'J1(ii) outcomes', ...results });

    expect(results.whatsapp).toEqual(results.web);
  });

  // ---- J1(ii) combined: one ordinary catalogue service that combines two ----
  it('J1(ii) combined: one recap, one approval and one booking with that service\'s terms on both channels', async () => {
    const results: Record<string, unknown> = {};
    for (const channel of ['web', 'whatsapp'] as const) {
      let recap: string;
      let typed = 0;
      let say: (message: string) => Promise<string>;
      if (channel === 'web') {
        const web = await signedInWeb();
        recap = (await bookOnWeb(web, combinedAt('11'))).recap;
        say = web.say;
      } else {
        const wa = await phone('j1combined');
        recap = (await recapOnWhatsapp(wa, combinedAt('11'))).replies.join('\n');
        say = async message => (await wa.say(message)).join('\n');
      }

      expect(await count(), `${channel}: booked before approval`).toBe(0);

      expect.soft(recap, `${channel}: recap`).toMatch(/haircut and beard trim/i);

      // On WhatsApp the first typed "yes" may show the recap again; web books on the first.
      while (typed < (channel === 'web' ? 1 : 2) && !await count()) {
        await say('yes');
        typed++;
      }
      const booked = await outcomes();
      await say('yes');
      note({ step: 'J1(ii) combined', channel, recap, typed, booked });

      expect(booked, channel).toHaveLength(1);
      expect(booked[0].service, channel).toBe('Haircut and beard trim');
      expect(Date.parse(booked[0].ends_at) - Date.parse(booked[0].starts_at), channel).toBe(90 * 60_000);
      expect(Number(booked[0].total_amount), channel).toBe(40);
      expect(await outcomes(), `${channel}: duplicated`).toEqual(booked);

      noRedirect([recap]);
      results[channel] = booked;
      await release();
    }

    expect(results.whatsapp).toEqual(results.web);
  });

  // ---- J1(iii): ordinary booking, native tap and voice ----
  it('J1(iii): a native confirm tap books what a typed web confirmation books, once', async () => {
    vi.stubEnv('WHATSAPP_NATIVE_INTERACTIONS', '1');
    const web = await signedInWeb();
    await bookOnWeb(web, haircutAt('10'));
    await web.say('yes');
    const onWeb = await outcomes();
    await release();

    const wa = await phone('j1iii');
    const recap = await recapOnWhatsapp(wa, haircutAt('10'));
    const button = wa.buttons().find(item => item.title === 'Confirm appointment');
    note({ step: 'J1(iii) recap', replies: recap.replies, buttons: wa.buttons().map(item => item.title), booked: await count() });

    expect(button, 'no native confirm button').toBeTruthy();
    expect(await count()).toBe(0);

    const tapped = (await step([[wa, wa.tapMessage(button!)]]))[0]!;
    const onWhatsapp = await outcomes();
    const again = (await step([[wa, wa.tapMessage(button!)]]))[0]!;
    note({ step: 'J1(iii) outcomes', web: onWeb, whatsapp: onWhatsapp, again });

    expect(onWeb).toHaveLength(1);
    expect(onWhatsapp).toEqual(onWeb);
    expect(await outcomes(), 'second tap').toEqual(onWhatsapp);

    noRedirect([...recap.seen, ...tapped, ...again]);
  });

  it('J1(iii) voice: a spoken request books what the typed web request books', async () => {
    const web = await signedInWeb();
    await bookOnWeb(web, consultationAt('11'));
    await web.say('yes');
    const onWeb = await outcomes();
    await release();

    const wa = await phone('j1voice');
    await recapOnWhatsapp(wa, consultationAt('09'));
    // The paired transcriber hears "Book a consultation on <day> at 11:00".
    vi.stubEnv('WHATSAPP_VOICE', '1');
    const heard = (await step([[wa, wa.voiceMessage()]]))[0]!;

    expect(await count(), 'booked from voice without approval').toBe(0);

    const confirmed = await confirmOnWhatsapp(wa);
    const onWhatsapp = await outcomes();
    note({ step: 'J1(iii) voice outcomes', heard, web: onWeb, whatsapp: onWhatsapp, typed: confirmed.typed });

    expect(onWeb).toHaveLength(1);
    expect(onWhatsapp).toEqual(onWeb);

    noRedirect([...heard, ...confirmed.seen]);
  });

  it('J1: with WhatsApp flags off nothing is interpreted or sent', async () => {
    const wa = await phone('j1off');
    vi.stubEnv('WHATSAPP_TEXT_TURNS', '');
    vi.stubEnv('CHAT_CHANNEL_LINKING', '');
    const before = core.length;
    await wa.post(text(wa.from, consultationAt('09')));
    const stop = new AbortController();
    const running = runWorker({ signal: stop.signal, meta: createMetaClient({ baseUrl: meta.url, timeoutMs: 1000 }), turn: runTurn, idleMs: 200 });
    await new Promise(resolve => setTimeout(resolve, 3000));
    stop.abort();
    await running;
    const events = await db.rows('SELECT state, attempts FROM whatsapp_events WHERE installation_id=$1', [wa.target.installationId]);
    note({ step: 'turns off', events });

    expect(events).toEqual([{ state: 'pending', attempts: 0 }]);
    expect(core.length).toBe(before);
    expect(meta.requests).toEqual([]);
    expect(await count()).toBe(0);

    // A disabled endpoint admits nothing at all.
    await db.rows('UPDATE whatsapp_endpoints SET active=false WHERE installation_id=$1', [wa.target.installationId]);
    await db.rows('DELETE FROM whatsapp_events WHERE installation_id=$1', [wa.target.installationId]);
    const answered = await webhook(payload(entry(wa.target, { messages: [text(wa.from, consultationAt('09'))] })));
    const stored = await db.rows('SELECT state FROM whatsapp_events WHERE installation_id=$1', [wa.target.installationId]);
    note({ step: 'endpoint off', answered, stored });

    expect(answered).toBe(200);
    expect(stored).toEqual([]);
    expect(meta.requests).toEqual([]);
  });

  // ---- J2: isolation ----
  // Partial: crossing of voice media, saved requests and history between the tenants is not exercised.
  it('J2: two tenants, two numbers and one sender never cross', async () => {
    vi.stubEnv('WHATSAPP_NATIVE_INTERACTIONS', '1');
    const a = await phone('j2shared', 1);
    const b = await phone('j2shared', 2);
    // 14:00 is on both tenants' slot grids (30 and 45 minutes).
    const book = consultationAt('14');
    let [ra, rb] = await step([[a, book], [b, book]]);
    if (`${ra}${rb}`.includes('What name')) {
      [ra, rb] = await step([[a, NAME], [b, NAME]]);
    }
    const linkA = secretIn(ra!);
    const linkB = secretIn(rb!);

    expect(linkA && linkB).toBeTruthy();
    expect(linkA).not.toBe(linkB);

    const who = account();
    await verify(a, linkA!, who);
    await verify(b, linkB!, who);
    [ra, rb] = await step([[a, book], [b, book]]);
    // After verification the first message is not used; the name is asked for again.
    if (/What name|send the name/.test(`${ra}${rb}`)) {
      await step([[a, NAME], [b, NAME]]);
    }
    await step([[a, 'yes'], [b, 'yes']]);
    for (let typed = 0; typed < 2 && (!await count(1) || !await count(2)); typed++) {
      const pending: [Phone, string][] = [];
      if (!await count(1)) {
        pending.push([a, 'yes']);
      }
      if (!await count(2)) {
        pending.push([b, 'yes']);
      }
      await step(pending);
    }
    const one = await outcomes(1);
    const two = await outcomes(2);
    note({ step: 'J2 bookings', one, two });

    expect(one).toHaveLength(1);
    expect(two).toHaveLength(1);
    expect(Date.parse(two[0].ends_at) - Date.parse(two[0].starts_at), 'tenant 2 configuration').toBe(45 * 60_000);
    expect(Date.parse(one[0].ends_at) - Date.parse(one[0].starts_at), 'tenant 1 configuration').toBe(30 * 60_000);

    // A foreign link: tenant 1's return message sent to tenant 2's number.
    const asker = await phone('j2asker', 1);
    let asked = await asker.say(consultationAt('17'));
    if (asked.join().includes('What name')) {
      asked = await asker.say(NAME);
    }
    const secret = secretIn(asked)!;
    await request({ action: 'link-open', secret }, {});
    const verified = await request({ action: 'link-verify', secret }, { authorization: `Bearer ${bearer(account())}` });
    const stranger = await phone('j2stranger', 2);
    const foreignLink = await stranger.say(waMessage(verified.body.url));
    const strangerGrant = await stranger.grant();
    note({ step: 'J2 foreign link', foreignLink, strangerGrant });

    expect(foreignLink).toEqual(['That link can\'t be used. Please start again.']);
    expect(strangerGrant?.binding ?? null).toBeNull();

    // Stored rows: every row's tenant is its installation's tenant.
    for (const table of ['chat_visitor_grants', 'whatsapp_events', 'whatsapp_deliveries', 'whatsapp_threads']) {
      const crossed = await db.rows(`SELECT 1 FROM ${table} r JOIN chat_installations i ON i.id=r.installation_id WHERE r.organization_id<>i.organization_id`);

      expect(crossed, table).toEqual([]);
    }
    const grantA = await a.grant();
    const grantB = await b.grant();

    expect(grantA.conversation).not.toBe(grantB.conversation);
    expect(grantA.binding).not.toBe(grantB.binding);

    for (const [grant, org] of [[grantA, 1], [grantB, 2]] as const) {
      const actors = await coreDb('SELECT DISTINCT organization_id FROM core_state.conversation_actors WHERE conversation_id=$1', [grant.conversation]);

      expect(actors.map(row => Number(row.organization_id))).toEqual([org]);
    }

    // A wrong-tenant Core call: the same accepted request, naming the other tenant.
    const call = lastTurnCall!;
    const body = JSON.parse(call.init.body);
    const same = await fetch(call.url, call.init);
    const wrong = await fetch(call.url, { ...call.init, body: JSON.stringify({ ...body, organization: body.organization === 1 ? 2 : 1 }) });
    const refusal = (await wrong.text()).slice(0, 300);
    note({ step: 'J2 wrong tenant', keys: Object.keys(body), same: same.status, wrong: wrong.status, answer: refusal });

    expect(body.organization).toBeTruthy();
    expect(same.status).toBe(200);
    expect(wrong.status).toBe(410);
    expect(JSON.parse(refusal)).toEqual({ detail: 'Chat is gone' });
    expect(await count(1) + await count(2)).toBe(2);

    // Stale and foreign taps. This Core's recap carries no button, so the taps come from a real
    // short-options question: a required choice on tenant 1's haircut.
    const actions = await publisher();
    const revision = (await db.rows('SELECT revision FROM organization_entity_publications WHERE organization_id=1'))[0]!.revision as string;
    const published = await actions.publishBookingRequirements({
      schema_version: 3,
      entities: { length: { type: 'enum', role: 'booking_subject', required: true, applicable: false, values: [{ value: 'Short' }, { value: 'Long' }], clarification_question: 'Which length would you like: Short or Long?' } },
      service_overrides: { [String(services.Haircut)]: { length: { applicable: true } } },
    }, revision, [], 3);

    expect(published.ok, JSON.stringify(published)).toBe(true);

    try {
      const turns = JSON.parse(readFileSync(process.env.P4_SCRIPT!, 'utf8'));
      for (const hour of ['10', '12', '15']) {
        turns[haircutAt(hour)] = { fill: true, ...turns[haircutAt(hour)] };
      }
      writeFileSync(process.env.P4_SCRIPT!, JSON.stringify(turns));
      await restartCore('/start-images');

      // Core sends the options as buttons from the question's first repeat, so the first ask is only the set-up.
      await a.say(haircutAt('10'));
      await a.say(haircutAt('12'));
      const oldButtonA = a.buttons()[0];
      await a.say(haircutAt('15'));
      const newButtonA = a.buttons()[0];
      note({ step: 'J2 buttons', oldButtonA, newButtonA });

      expect(oldButtonA && newButtonA, 'no option buttons to tap').toBeTruthy();
      expect(newButtonA!.id).not.toBe(oldButtonA!.id);

      // Order matters: any reply, including a refusal, becomes the latest message and retires the buttons before it.
      // Commerce refuses another recipient's button itself; Core refuses an older one of the same recipient.
      const foreignTap = (await step([[b, b.tapMessage(newButtonA!)]]))[0]!;
      // Control: the current button does work for its own recipient.
      const ownTap = (await step([[a, a.tapMessage(newButtonA!)]]))[0]!;
      const stale = (await step([[a, a.tapMessage(oldButtonA!)]]))[0]!;
      note({ step: 'J2 taps', foreignTap, ownTap, stale });
      const coreStale = 'That button belongs to an earlier message, so I didn’t use it. Please reply to my latest message.';

      expect.soft(foreignTap).toEqual([STALE_TAP_REPLY]);
      expect.soft(ownTap).not.toEqual([STALE_TAP_REPLY]);
      expect.soft(ownTap).not.toEqual([coreStale]);
      expect.soft(stale).toEqual([coreStale]);
      expect(await count(1), 'a tap booked').toBe(1);
      expect(await count(2), 'a tap booked').toBe(1);
    } finally {
      await flag({});
      script();
      await restartCore('/start');
    }
  });

  // ---- J3: restart ----
  // The worker and Core run as their own processes and are really killed. Only a lease's expiry is
  // moved by SQL, so that the next worker reaps it without waiting out the minute.
  describe.skipIf(!process.env.P4_CORE_CONTROL)('J3 restart', () => {
    type Hold = 'pass' | 'hold-before' | 'hold-after';
    type Worker = { text: () => string; kill: () => Promise<void> };

    let proxy: ReturnType<typeof createServer>;
    let proxyUrl = '';
    let hold: Hold = 'pass';
    const turns: { hold: Hold; path: string; body: any; answered?: number }[] = [];
    let decoder = '';
    let fault: ((request: Parameters<typeof meta.state.reply>[0]) => ReturnType<typeof meta.state.reply> | undefined) | undefined;
    let ordinaryReply: typeof meta.state.reply;
    const outbound: any[] = [];
    let workers: Worker[] = [];
    // One page, one channel: enough for the worker's own Ogg check. The stand-in decoder ignores it.
    const OGG = Buffer.concat([Buffer.from('OggS'), Buffer.from([0, 0x02]), Buffer.alloc(20), Buffer.from([1, 19]), Buffer.from('OpusHead'), Buffer.from([1, 1]), Buffer.alloc(9)]);

    beforeAll(async () => {
      const dir = mkdtempSync(join(tmpdir(), 'wa-j3-'));
      const pcm = join(dir, 'pcm');
      decoder = join(dir, 'opusdec');
      writeFileSync(pcm, Buffer.from(new Int16Array(8000).fill(600).buffer));
      writeFileSync(decoder, `#!/bin/sh\nexec /bin/cat ${pcm}\n`);
      chmodSync(decoder, 0o755);

      proxy = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(chunk);
        }
        const raw = Buffer.concat(chunks);
        const path = req.url!;
        const isTurn = /\/conversations\/send(?:-audio)?$/.test(path);
        let body: any = {};
        try {
          body = JSON.parse(raw.toString());
        } catch {}
        const held = isTurn ? hold : 'pass';
        const record = { hold: held, path, body, answered: undefined as number | undefined };
        if (isTurn) {
          turns.push(record);
        }
        if (held === 'hold-before') {
          return;
        }
        try {
          const dropped = ['host', 'connection', 'content-length', 'transfer-encoding', 'expect', 'keep-alive'];
          const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => !dropped.includes(name))) as Record<string, string>;
          const response = await fetch(new URL(path, process.env.CORE_BASE_URL), { method: req.method, headers, ...(raw.length ? { body: raw } : {}) });
          const data = Buffer.from(await response.arrayBuffer());
          record.answered = response.status;
          if (held === 'hold-after') {
            return;
          }
          res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/json' });
          res.end(data);
        } catch {
          res.destroy();
        }
      });
      await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
      proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;

      ordinaryReply = meta.state.reply;
      meta.state.reply = (request) => {
        if (request.body?.to) {
          outbound.push(request.body);
        }
        return fault?.(request) ?? ordinaryReply(request);
      };
    });

    afterEach(async () => {
      fault = undefined;
      hold = 'pass';
      for (const worker of workers) {
        await worker.kill();
      }
      workers = [];
      turns.splice(0);
      outbound.splice(0);
    });

    afterAll(() => {
      meta.state.reply = ordinaryReply;
      proxy.closeAllConnections();
      proxy.close();
    });

    const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

    function startWorker(extra: Record<string, string> = {}): Worker {
      let output = '';
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/services/whatsappJourneys.worker.ts'], {
        env: { ...process.env, CORE_BASE_URL: proxyUrl, CLERK_SECRET_KEY: 'sk_test_offline', J3_SESSIONS: JSON.stringify(Object.fromEntries(sessions)), J3_META_URL: meta.url, J3_OGG: OGG.toString('base64'), J3_DECODER: decoder, ...extra },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      children.add(child);
      child.stdout!.on('data', (chunk) => {
        output += chunk;
      });
      child.stderr!.on('data', (chunk) => {
        output += chunk;
      });
      const exited = new Promise(resolve => child.once('exit', resolve));
      const worker = {
        text: () => output,
        kill: async () => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
            await exited;
          }
          children.delete(child);
        },
      };
      workers.push(worker);
      return worker;
    }

    async function until(what: string, condition: () => unknown) {
      for (let attempt = 0; attempt < 600; attempt++) {
        if (await condition()) {
          return;
        }
        await sleep(100);
      }
      throw new Error(`timed out: ${what}\n${workers.at(-1)?.text().slice(-3000)}`);
    }

    const lastEvent = async (wa: Phone) => (await db.rows('SELECT state, outcome, attempts, dispatch_count FROM whatsapp_events WHERE installation_id=$1 ORDER BY seq DESC LIMIT 1', [wa.target.installationId]))[0]!;
    const unsent = async (wa: Phone) => (await db.rows('SELECT 1 FROM whatsapp_deliveries WHERE installation_id=$1 AND state IN (\'pending\',\'sending\')', [wa.target.installationId])).length;
    // What a minute's wait and the retry backoff would do.
    const expireLeases = async () => {
      await db.rows('UPDATE whatsapp_events SET lease_until=clock_timestamp() - interval \'1 second\' WHERE state=\'claimed\'');
      await db.rows('UPDATE whatsapp_deliveries SET lease_until=clock_timestamp() - interval \'1 second\' WHERE state=\'sending\'');
    };
    const settled = async (wa: Phone) => {
      await db.rows('UPDATE whatsapp_events SET available_at=clock_timestamp() - interval \'1 second\' WHERE state=\'pending\'');
      return (await lastEvent(wa)).state === 'done' && !await unsent(wa);
    };
    const identity = ({ retry, conversation, actor, organization, text: said, sent_at }: any) => ({ retry, conversation, actor, organization, said, sent_at });
    const interpreted = () => readFileSync(process.env.P4_NLU_LOG!, 'utf8').split('\n').filter(Boolean).length;
    const noTemplate = () => expect(outbound.map(body => body.type)).not.toContain('template');

    // A conversation at the recap, with the customer's "yes" stored and nothing yet claimed.
    async function awaitingYes(name: string) {
      const wa = await phone(name);
      await recapOnWhatsapp(wa, consultationAt('09'));

      expect(await count()).toBe(0);

      await sleep(1100);
      await wa.post(text(wa.from, 'yes'));
      outbound.splice(0);
      return wa;
    }

    const confirmedOnce = async (wa: Phone, replies: string[]) => {
      expect(await count(), 'bookings').toBe(1);
      expect(replies.filter(reply => /appointment is confirmed/i.test(reply)), 'confirmation replies').toHaveLength(1);
      expect(replies).toHaveLength(1);
      expect(await lastEvent(wa)).toMatchObject({ state: 'done' });

      noTemplate();
      noRedirect(replies);
    };

    it('J3: a voice turn killed after its claim and before Core is called runs once after restart', async () => {
      const wa = await phone('j3claimed');
      await recapOnWhatsapp(wa, consultationAt('09'));
      vi.stubEnv('WHATSAPP_VOICE', '1');
      let stalled = true;
      let fetched = 0;
      fault = (request) => {
        if (!request.url.includes('900100200300')) {
          return undefined;
        }
        fetched++;
        return stalled ? { hang: true } : { body: { url: 'https://media.example.test/private', mime_type: 'audio/ogg', file_size: OGG.length } };
      };
      const voice = wa.voiceMessage();
      await wa.post({ ...voice, audio: { ...voice.audio, sha256: createHash('sha256').update(OGG).digest('base64') } });
      outbound.splice(0);
      const first = startWorker();
      await until('the media request', () => fetched);
      const claimed = await lastEvent(wa);
      await first.kill();

      expect(claimed.state).toBe('claimed');
      expect(turns, 'Core was called before the kill').toEqual([]);

      stalled = false;
      await expireLeases();
      startWorker();
      await until('the voice turn', () => settled(wa));
      const heard = await wa.flush();
      note({ step: 'J3 claimed', heard, event: await lastEvent(wa), calls: turns.map(turn => turn.path) });

      expect(turns).toHaveLength(1);
      expect(heard).toHaveLength(1);
      expect(heard[0]).toMatch(/11:00/);
      expect(await count(), 'booked from voice without approval').toBe(0);

      await sleep(1100);
      await wa.post(text(wa.from, 'yes'));
      await until('the confirmation', () => settled(wa));
      await confirmedOnce(wa, await wa.flush());
    });

    it('J3: a turn Core never received is sent again with the same identity and books once', async () => {
      const wa = await awaitingYes('j3never');
      hold = 'hold-before';
      const first = startWorker();
      await until('the Core call', () => turns.length);
      await first.kill();
      await restartCore('/start');

      expect(await count()).toBe(0);

      hold = 'pass';
      await expireLeases();
      startWorker();
      await until('the retried turn', () => settled(wa));
      const replies = await wa.flush();
      note({ step: 'J3 never received', replies, event: await lastEvent(wa), identities: turns.map(turn => identity(turn.body)) });

      expect(turns).toHaveLength(2);
      expect(identity(turns[1]!.body)).toEqual(identity(turns[0]!.body));

      await confirmedOnce(wa, replies);
    });

    it('J3: a worker killed after Core committed does not execute the turn again', async () => {
      const wa = await awaitingYes('j3receipt');
      hold = 'hold-after';
      const first = startWorker();
      await until('Core\'s answer', () => turns[0]?.answered);
      await first.kill();
      const committed = await outcomes();
      const before = interpreted();

      expect(committed, 'Core did not commit').toHaveLength(1);

      hold = 'pass';
      await expireLeases();
      startWorker();
      await until('the replayed turn', () => settled(wa));
      const replies = await wa.flush();
      note({ step: 'J3 receipt', replies, event: await lastEvent(wa), answered: turns.map(turn => turn.answered) });

      expect(await outcomes()).toEqual(committed);
      expect(interpreted(), 'the turn was interpreted again').toBe(before);
      expect(identity(turns[1]!.body)).toEqual(identity(turns[0]!.body));

      await confirmedOnce(wa, replies);
    });

    it('J3: a reply saved and not sent is sent once after restart', async () => {
      const wa = await awaitingYes('j3saved');
      const first = startWorker({ J3_STOP_AFTER_SETTLE: '1' });
      await until('the settled turn', () => first.text().includes('j3 settled'));
      await first.kill();

      expect(outbound, 'sent before the kill').toEqual([]);
      expect(await unsent(wa)).toBeGreaterThan(0);

      startWorker();
      await until('the send', () => settled(wa));
      await sleep(2000);
      const sends = outbound.length;
      const replies = await wa.flush();
      note({ step: 'J3 saved', replies, sends, event: await lastEvent(wa) });

      expect(sends).toBe(1);
      expect(turns).toHaveLength(1);

      await confirmedOnce(wa, replies);
    });

    it('J3: a send with an unknown outcome is never repeated, is alerted, and a later status settles it', async () => {
      const wa = await awaitingYes('j3unknown');
      fault = request => request.body?.to ? { hang: true } : undefined;
      const first = startWorker();
      await until('the send', () => outbound.length);
      await first.kill();
      fault = undefined;
      const callback = outbound[0].biz_opaque_callback_data as string;

      expect(callback).toBeTruthy();

      const delivery = async () => (await db.rows('SELECT state FROM whatsapp_deliveries WHERE installation_id=$1 AND id=$2', [wa.target.installationId, callback]))[0]!.state as string;

      expect(await delivery()).toBe('sending');

      await expireLeases();
      const second = startWorker();
      await until('the unknown state', async () => await delivery() === 'unknown');
      await until('the alert', () => second.text().includes('whatsapp_send_unknown'));
      await sleep(3000);

      expect(outbound.filter(body => body.biz_opaque_callback_data === callback), 'resent').toHaveLength(1);
      expect(await count()).toBe(1);

      const report = async (value: string) => expect(await webhook(payload(entry(wa.target, { statuses: [status('wamid.out.late', value, callback)] })))).toBe(200);
      await report('delivered');
      await until('the delivered status', async () => await delivery() === 'delivered');
      await report('sent');
      await sleep(1000);

      expect(await delivery(), 'status went backwards').toBe('delivered');
      expect(outbound).toHaveLength(1);

      note({ step: 'J3 unknown', state: await delivery(), alerted: second.text().split('\n').filter(line => line.includes('whatsapp_send_unknown')) });
      noTemplate();
    });

    it('J3: a turn out of attempts stops in a terminal state with a visible outcome', async () => {
      const wa = await phone('j3attempts');
      await wa.post(text(wa.from, consultationAt('09')));
      const lines = captureConsole();
      for (let attempt = 0; attempt < 5; attempt++) {
        await db.rows('UPDATE whatsapp_events SET available_at=clock_timestamp() - interval \'1 second\' WHERE state=\'pending\'');

        expect(await claimEvent(), `claim ${attempt + 1}`).toBeTruthy();

        await expireLeases();
        await reapLeases();
      }
      await cleanup();
      const event = await lastEvent(wa);
      note({ step: 'J3 attempts', event, signals: lines.filter(line => line.includes('whatsapp_')) });

      expect(event).toMatchObject({ state: 'failed', outcome: 'attempts', attempts: 5 });
      expect(await claimEvent()).toBeFalsy();
      expect(await count()).toBe(0);
      expect(meta.requests).toEqual([]);
      expect.soft(lines.join('\n'), 'no log or metric records the turn that ran out of attempts').toMatch(/attempts/i);
    });
  });

  // ---- J1(ii) component: information only (ADR-008 D09 C) ----
  // Fixture of Core tests/e2e/test_configurable_schema_cross_vertical.py, published by the real validator.
  it('J1(ii) component: selecting it activates the mandatory detail on both channels and nothing is booked', async () => {
    const id = services['Document formatting']!;
    const actions = await publisher();
    const revision = (await db.rows('SELECT revision FROM organization_entity_publications WHERE organization_id=1'))[0]!.revision as string;
    const published = await actions.publishBookingRequirements({
      schema_version: 3,
      entities: {
        layout: { type: 'enum', role: 'booking_subject', required: false, values: [{ value: 'Standard' }, { value: 'Custom' }], clarification_question: 'Which layout would you like?' },
        reference: { type: 'text', role: 'booking_subject', required: true, applicable: false, clarification_question: 'What is the layout reference?' },
      },
      service_overrides: { [String(id)]: { reference: { applicable: true, applicable_when: { layout: ['Custom'] }, activate_on_selection: true } } },
    }, revision, [{ service_id: id, completion_operation: 'information' }], 3);
    note({ step: 'component publication', published });

    expect(published.ok, JSON.stringify(published)).toBe(true);

    try {
      // `fill` makes the stand-in add the defaults the fixture adds for properties the request schema declares.
      const evidence = (field: string, ledger: string, values: string[], ownership: string) => ({ fill: true, stage1: decision('REQUEST_SERVICE'), stage2: booking({ custom_evidence: [{ field, status: ledger, values, ownership }] }) });
      const turns = JSON.parse(readFileSync(process.env.P4_SCRIPT!, 'utf8'));
      Object.assign(turns, {
        'I’d like document formatting': { fill: true, stage1: decision('REQUEST_SERVICE'),stage2: booking({ entities: { service: 'Document formatting' }, custom_evidence: [] }) },
        'Custom': evidence('layout', 'RESOLVED', ['Custom'], 'NONE'),
        'Prefer not to say': evidence('layout', 'DECLINED', [], 'NONE'),
        'Reference 001A': evidence('reference', 'RESOLVED', ['001A'], 'REQUESTED_ANSWER'),
      });
      for (const turn of Object.values(turns) as { stage2: { text_ownership: object; custom_evidence?: object[] } }[]) {
        turn.stage2.text_ownership = { reference: null, ...turn.stage2.text_ownership };
        turn.stage2.custom_evidence ??= [];
      }
      writeFileSync(process.env.P4_SCRIPT!, JSON.stringify(turns));
      await new Promise(resolve => setTimeout(resolve, 61_000));

      const slots = async (conversation: string) => (await coreDb('SELECT payload FROM core_state.sessions WHERE user_id=$1 ORDER BY expires_at DESC LIMIT 1', [`web-${conversation}`]))[0]?.payload.planning.slots ?? null;
      const paths = { selected: ['I’d like document formatting', 'Custom', 'Reference 001A'], omitted: ['I’d like document formatting', 'Prefer not to say'] };
      const results: Record<string, Record<string, unknown[]>> = { web: {}, whatsapp: {} };
      for (const [path, messages] of Object.entries(paths)) {
        const web = browser(randomUUID());
        await web.call({ action: 'issue', consent: true });
        for (const message of messages) {
          const reply = await web.say(message);
          (results.web![path] ??= []).push({ message, reply, slots: await slots(await web.conversation()) });
        }
        const wa = await phone(`j1c-${path}`);
        for (const message of messages) {
          const reply = (await wa.say(message)).join('\n');
          (results.whatsapp![path] ??= []).push({ message, reply, slots: await slots((await wa.grant()).conversation) });
        }
      }
      note({ step: 'component outcomes', ...results });

      for (const channel of ['web', 'whatsapp']) {
        const selected = results[channel]!.selected as { reply: string; slots: any }[];
        const omitted = results[channel]!.omitted as { reply: string; slots: any }[];

        expect(selected[1]!.reply, `${channel}: selecting did not activate the detail`).toContain('What is the layout reference?');
        expect(selected[2]!.slots?.reference, channel).toBe('001A');
        expect(selected[2]!.reply, `${channel}: the information request did not complete`)
          .toBe('I have all the information needed for Document formatting.\nLayout: Custom\nReference: 001A');
        expect(omitted.at(-1)!.reply, `${channel}: omitted did not complete`).toBe('I have all the information needed for Document formatting.');
        expect(omitted.at(-1)!.reply, `${channel}: omitted`).not.toContain('layout reference');
        expect(omitted.at(-1)!.slots?.reference ?? null, channel).toBeNull();
      }

      expect(results.whatsapp).toEqual(results.web);
      expect(await count(), 'an information request booked').toBe(0);
    } finally {
      await flag({});
      script();
      await new Promise(resolve => setTimeout(resolve, 61_000));
    }
  });

  // ---- J4: head state for floors (b) and (c), left in the database that the floor then runs on ----
  const forFloor = async (web: ReturnType<typeof browser>, who: { subject: string; session: string }) => {
    const page = await web.call({ action: 'customer-history', revision: null, after: 0, read: null });
    writeFileSync(process.env.P4_STATE!, JSON.stringify({
      day,
      site: sites[1],
      digest: DIGEST,
      privateKey: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      sessions: Object.fromEntries(sessions),
      web: { slot: web.slot, who, cookie: web.cookie(), messages: page.body.messages.map((item: any) => item.body) },
    }, null, 1));
  };
  const signedInAccount = async () => {
    const who = account();
    const slot = randomUUID();
    const issued = await browser(slot).call({ action: 'issue', consent: true });
    const identified = await request({ action: 'customer-identify', installation: sites[1], origin: siteOrigin }, { cookie: issued.set!, authorization: `Bearer ${bearer(who)}` });
    const web = browser(slot, [issued.set, identified.set].filter(Boolean).join('; '), who);
    await web.call({ action: 'customer-start' });
    return { who, web };
  };
  // The plan's stop procedure, in order: linking off, endpoints stopped, worker drained, installations off.
  const stopForRollback = async () => {
    vi.stubEnv('CHAT_CHANNEL_LINKING', '');
    await db.rows('UPDATE whatsapp_endpoints SET active=false');
    const open = await db.rows(`SELECT (SELECT count(*) FROM whatsapp_events WHERE state IN ('pending','claimed'))::int
      + (SELECT count(*) FROM whatsapp_deliveries WHERE state IN ('pending','sending'))::int AS n`);

    expect(open[0]!.n, 'the worker was not drained').toBe(0);

    await db.rows('UPDATE chat_installations SET enabled=false WHERE channel=\'whatsapp\'');
  };

  it.runIf(process.env.P4_MAKE === 'b')('J4 make b: WhatsApp grants and bookings with linking never enabled', async () => {
    vi.stubEnv('CHAT_CHANNEL_LINKING', '');
    const { who, web } = await signedInAccount();
    await bookOnWeb(web, consultationAt('10'));
    await web.say('yes');

    expect(await count()).toBe(1);

    const wa = await phone('j4b');
    const heard = [...await wa.say(consultationAt('12'))];
    if (/What name|send the name for the booking/.test(heard.join())) {
      heard.push(...await wa.say(NAME));
    }
    heard.push(...await wa.say('yes'));
    note({ step: 'make b', heard, bookings: await count() });

    expect((await wa.grant()).conversation, 'no WhatsApp grant').toBeTruthy();

    await forFloor(web, who);
    await stopForRollback();
  });

  it.runIf(process.env.P4_MAKE === 'c')('J4 make c: links used, conversation joined, version 4 republished without the flag', async () => {
    const { who, web } = await signedInAccount();
    await bookOnWeb(web, consultationAt('10'));
    await web.say('yes');

    expect(await count()).toBe(1);

    const wa = await phone('j4c');
    const offer = await web.call({ action: 'link-whatsapp' });

    expect(offer.body?.status).toBe('return');

    const offered = await wa.say(waMessage(offer.body.url));
    const joined = await wa.say('join');
    const secret = secretIn([...offered, ...joined]);

    expect(secret, 'no verification link').toBeTruthy();

    const replies = await verify(wa, secret!, who);

    expect(replies.join()).toContain('continuing your web chat here');
    expect((await wa.grant()).binding).toBeTruthy();

    await wa.say(NAME);

    const actions = await publisher();
    const stored = async () => (await db.rows('SELECT revision, entity_configuration->>\'schema_version\' AS version FROM organization_entity_publications WHERE organization_id=1'))[0]!;
    const flagged = await actions.publishBookingRequirements({
      schema_version: 4,
      entities: { policy_number: { type: 'text', role: 'booking_subject', required: true, channel_restricted: true, display_label: 'Policy number', clarification_question: 'What is your policy number?' } },
      service_overrides: {},
    }, (await stored()).revision as string, [], 3);
    note({ step: 'version 4 publication', flagged, stored: await stored() });

    expect((await stored()).version).toBe('4');

    const unflagged = await actions.publishBookingRequirements({ schema_version: 2, entities: {}, service_overrides: {} }, (await stored()).revision as string, [], 4);
    note({ step: 'republication without the flag', unflagged, stored: await stored() });

    expect((await stored()).version).toBe('2');

    await forFloor(web, who);
    await stopForRollback();
  });
});
