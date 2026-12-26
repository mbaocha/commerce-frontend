// Limitation 7 paired journeys: the page's own memory and Commerce's admission and worker against a real Core.
// Setup follows phase6VisitorCore.db.test.ts. The model provider (scripted), Meta (loopback fake) and Clerk are
// stand-ins; a lost message is a Core call that fails at the network. No paid or live call.
// Needs the same runner, with VOICE_TRANSCRIPT=yes and Core's cancellation and reschedule capability flags on.
import { Buffer } from 'node:buffer';
import { createHash, createSign, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';

import { type NextFetchEvent, NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { POST as audioPost } from '@/app/api/chat/audio/route';
import { POST } from '@/app/api/chat/route';
import { webMemory } from '@/app/chat/webMemory';
import { connection } from '@/libs/DB';
import middleware from '@/middleware';

import { frame } from './chatFrame';
import { decodeVoice } from './voiceDecode';
import { captureConsole, database, entry, fakeMeta, isolated, payload, post as webhook, secretDirectory, status, text, type User, user } from './whatsapp.fixtures';
import { createMetaClient } from './whatsappMeta';
import { claimDelivery, claimEvent, sendDelivery } from './whatsappQueue';
import { runTurn } from './whatsappTurn';

const { getSession, orgList, userList, updateUser } = vi.hoisted(() => ({ getSession: vi.fn(), orgList: vi.fn(), userList: vi.fn(), updateUser: vi.fn() }));
vi.mock('@clerk/nextjs/server', async original => ({
  ...await original<typeof import('@clerk/nextjs/server')>(),
  clerkClient: async () => ({ sessions: { getSession }, organizations: { getOrganizationMembershipList: orgList }, users: { getOrganizationMembershipList: userList, updateUser } }),
}));

// `down` makes that many account lookups fail: checkout is then unavailable.
const stripe = vi.hoisted(() => ({ down: 0, sessions: new Map<string, any>() }));
vi.mock('stripe', () => ({
  default: Object.assign(vi.fn().mockImplementation(() => ({
    accounts: {
      retrieve: async (id: string) => {
        if (stripe.down > 0) {
          stripe.down--;
          throw new Error('offline');
        }
        return { id, charges_enabled: true, capabilities: { card_payments: 'active' }, business_profile: { name: 'Fixture' } };
      },
    },
    checkout: {
      sessions: {
        create: async (params: any) => {
          const id = `cs_test_${stripe.sessions.size}`;
          const item = params.line_items[0].price_data;
          const session = { id, mode: 'payment', metadata: params.metadata, amount_total: item.unit_amount, currency: item.currency, livemode: false, status: 'open', payment_status: 'unpaid', expires_at: Math.floor(Date.now() / 1000) + 3600, url: `https://checkout.stripe.test/${id}` };
          stripe.sessions.set(id, session);
          return session;
        },
        retrieve: async (id: string) => stripe.sessions.get(id),
      },
    },
  })), { createFetchHttpClient: () => ({}), errors: { StripeInvalidRequestError: class extends Error {} } }),
}));

vi.mock('./voiceDecode', async original => ({ ...await original<typeof import('./voiceDecode')>(), decodeVoice: vi.fn() }));
const RECORDING = Buffer.from('synthetic recording');

type Route = Record<string, ((request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>) | undefined>;

const own = 'https://chat.example.org';
const siteOrigin = 'https://shop.example.net';
const installation = randomUUID();
// A day no other journey books on.
const POLICY = JSON.stringify({ version: 1, fields: ['card_number'] });
const HOURS = ['09', '10', '11', '12', '13', '14', '15'];
// Each set of terms gets its own day and hour; 16:00 is kept for a change that is never booked.
const dates = Array.from({ length: 20 }, (_, index) => new Date(Date.now() + (7 + index) * 86_400_000).toISOString().slice(0, 10));

describe.skipIf(!isolated || !process.env.P4_SCRIPT)('limitation 7: continuity journeys against Core', { timeout: 200000 }, () => {
  let db: ReturnType<typeof database>;
  let meta: Awaited<ReturnType<typeof fakeMeta>>;
  let bridge: ReturnType<typeof createServer>;
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const sessions = new Map<string, string>();
  const served: string[] = [];
  const core: string[] = [];
  const created: Record<string, unknown>[] = [];
  const log: unknown[] = [];
  const sentIds: { id: string; callback?: string }[] = [];
  let journey = '';
  const DIGEST = randomBytes(32).toString('base64url');
  // How the next Core turn call fails, if at all.
  const fault = { down: false, replyLost: false, status: 0, thrown: 0 };
  // Bookings stay between journeys, so no slot is used twice.
  let next = 0;
  // Bookings outlive a test, so each one looks only at its own.
  let since = '';
  const note = (value: Record<string, unknown>) => {
    log.push({ journey, ...value });
    writeFileSync(process.env.P4_OUT!, JSON.stringify(log, null, 1));
  };

  const booking = (values: object) => ({ entities: {}, text_ownership: { customer_contact_name: null }, calendar_assertion: { weekday: 'none', day: 0 }, semantic_availability: 'direct', date: { start: '' }, availability_branches: [], excluded_dates: [], ...values });
  const decision = (intent: string) => ({ intent, response_act: null, secondary_intent: null, has_material_condition: false });
  const create = (values: object) => ({ stage1: decision('CREATE_APPOINTMENT'), stage2: booking(values) });
  const about = (intent: string, values: object) => ({ stage1: decision(intent), stage2: values });
  const extra: Record<string, unknown> = {};
  const script = () => {
    const turns: Record<string, unknown> = {
      'yes': { stage1: decision('CONFIRM_ACTION'), stage2: booking({}) },
      'Yes': { stage1: decision('CONFIRM_ACTION'), stage2: booking({}) },
      'My name is Liz Stone': create({ entities: { customer_contact_name: 'Liz Stone' }, text_ownership: { customer_contact_name: 'REQUESTED_ANSWER' } }),
    };
    for (const date of dates) {
      for (const hour of [...HOURS, '16']) {
        turns[`Book a consultation on ${date} at ${hour}:00`] = create({ entities: { service: 'Consultation' }, date: { start: date }, time: { start: `${hour}:00` } });
      }
    }
    turns['Change it, my card is 4242 4242 4242 4242'] = turns.yes;
    writeFileSync(process.env.P4_SCRIPT!, JSON.stringify({ ...turns, ...extra }));
  };
  const flag = async (on: boolean) => {
    const revision = randomUUID();
    // Stored requirements are guarded: a writer must name the revision it replaces.
    const client = await db.operator.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT set_config(\'dialogcart.publication_revision\', revision::text, true) FROM organization_entity_publications WHERE organization_id=1');
      await client.query('UPDATE organization_entity_publications SET revision=$1, entity_configuration=$2 WHERE organization_id=1', [revision, {
        schema_version: on ? 4 : 3,
        revision,
        entities: on ? { policy_number: { type: 'text', role: 'booking_subject', required: true, channel_restricted: true, display_label: 'Policy number' } } : {},
        service_overrides: {},
      }]);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
  };

  beforeAll(async () => {
    script();
    const secrets = await secretDirectory();
    meta = await fakeMeta();
    meta.state.reply = (request) => {
      const id = `wamid.out.${randomUUID()}`;
      sentIds.push({ id, callback: request.body.biz_opaque_callback_data });
      return { body: { messages: [{ id }] } };
    };
    db = database();
    vi.stubEnv('DIALOGCART_WHATSAPP_SECRET_DIR', secrets.dir);

    await db.rows('UPDATE organizations SET business_category_id=\'other_services\', timezone=\'UTC\', clerk_org_id=CASE WHEN id=1 THEN \'one\' ELSE \'two\' END');
    await db.rows('UPDATE organizations SET stripe_connect_account_id=\'acct_fixture\', country=\'US\' WHERE id=1');
    const service = (await db.rows('INSERT INTO catalog_items(organization_id,type,name,config) VALUES (1,\'service\',\'Consultation\',\'{"durationMinutes":30,"price":0}\') RETURNING id'))[0]!.id;
    const staff = (await db.rows('INSERT INTO staff(organization_id,name,role,is_available,work_start_time,work_end_time) VALUES (1,\'Ana\',\'stylist\',true,\'08:00\',\'18:00\') RETURNING id'))[0]!.id;
    await db.rows('INSERT INTO staff_services(staff_id,service_id) VALUES ($1,$2)', [staff, service]);
    await db.rows('INSERT INTO availability_settings(id,organization_id,config) VALUES ($1,1,$2)', [randomUUID(), {
      business_hours: Array.from({ length: 7 }, (_, dayOfWeek) => ({ dayOfWeek, isOpen: true, startTime: '08:00', endTime: '18:00' })),
      booking_rules: { earliestBookingHours: 0, latestBookingHours: 24 * 30 },
      cancellation_rules: { refundType: 'none', cancelBeforeHours: 0, refundPercent: 0 },
      rescheduling_policy: { type: 'always' },
    }]);
    const revision = randomUUID();
    await db.rows('INSERT INTO organization_entity_publications(organization_id,revision,entity_configuration) VALUES (1,$1,$2)', [revision, { schema_version: 3, revision, entities: {}, service_overrides: {} }]);
    await db.rows('INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at) VALUES (1,$1,$2,true,now()-interval \'1 hour\')', [installation, siteOrigin]);

    const modules = import.meta.glob<Route>('../app/api/internal/**/route.ts');
    bridge = createServer(async (req, res) => {
      const url = new URL(req.url!, 'http://127.0.0.1');
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      const segments = url.pathname.replace(/^\/api\/internal\/|\/$/g, '').split('/');
      if (req.method === 'POST' && segments.join('/') === 'bookings') {
        created.push(JSON.parse(body.toString()));
      }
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

    // Records what Commerce asks of Core and what Core answers; passes through unchanged.
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: any, init?: any) => {
      const url = String(input);
      // Meta's two media hosts.
      if (url.startsWith('https://graph.facebook.com/')) {
        return new Response(JSON.stringify({ url: 'https://media.example.test/private', mime_type: 'audio/ogg', file_size: RECORDING.length }));
      }
      if (url.startsWith('https://media.')) {
        return new Response(RECORDING);
      }
      const turn = url.startsWith(process.env.CORE_BASE_URL!) && /\/send(?:-audio)?$/.test(url);
      if (turn && fault.down) {
        fault.thrown++;
        throw new TypeError('fetch failed');
      }
      if (turn && fault.status) {
        return new Response(JSON.stringify({ detail: 'busy' }), { status: fault.status, headers: { 'content-type': 'application/json' } });
      }
      const response = await real(input, init);
      if (turn && fault.replyLost) {
        await response.arrayBuffer();
        throw new TypeError('fetch failed');
      }
      if (url.startsWith(process.env.CORE_BASE_URL!)) {
        let sent: any = {};
        try {
          if (url.endsWith('/send-audio')) {
            // A voice body is a four-byte header length, the JSON header, then the recording.
            const framed = Buffer.from(init.body);
            sent = JSON.parse(framed.subarray(4, 4 + framed.readUInt32BE(0)).toString());
          } else {
            sent = JSON.parse(init.body);
          }
        } catch {}
        const answer = (await response.clone().text()).slice(0, 400);
        core.push(`${url.split('/').pop()} channel=${sent.channel ?? '-'} bound=${!!sent.binding} authenticated=${sent.authenticated === true} phone=${'contact_phone' in sent} displayed=${sent.displayed?.ordinal ?? '-'} continuous=${sent.continuous} restricted=${sent.restricted ? JSON.stringify(sent.restricted.fields) : '-'} -> ${response.status} ${answer}`);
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
      WHATSAPP_RESTRICTED_POLICY: POLICY,
      WHATSAPP_NOTICE: JSON.stringify({ version: 'n1', text: 'the notice' }),
      WHATSAPP_NATIVE_INTERACTIONS: '',
      CHAT_CHANNEL_LINKING: '1',
      CHAT_COMMERCE_ORIGIN: own,
      CHAT_INSTALL_ORIGINS: siteOrigin,
      CLERK_JWT_KEY: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      CUSTOMER_IDENTITY_KEY_ID: 'k1',
      CUSTOMER_IDENTITY_DIGEST_KEY: DIGEST,
      CHECKOUT_RETURN_LINK: '1',
      NEXT_PUBLIC_APP_URL: 'https://fixture.invalid',
      WHATSAPP_VOICE: '1',
      DIALOGCART_CUSTOMER_VOICE: '1',
      WHATSAPP_MEDIA_HOSTS: 'media.example.test',
    })) {
      vi.stubEnv(name, value);
    }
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
    since = (await db.rows('SELECT clock_timestamp()::text AS now'))[0]!.now as string;
    stripe.down = 0;
    Object.assign(fault, { down: false, replyLost: false, status: 0, thrown: 0 });
    served.length = 0;
    core.length = 0;
    created.length = 0;
    vi.mocked(decodeVoice).mockReset().mockImplementation(async () => ({
      ok: true,
      // The bytes the runner scripted into Core's stand-in transcriber.
      wav: Buffer.from(JSON.parse(readFileSync('tests/contracts/multimodal/voice-send.json', 'utf8')).wav_hex, 'hex'),
    }));
    await db.rows('INSERT INTO organization_speech_settings(organization_id,incoming) VALUES (1,true) ON CONFLICT (organization_id) DO UPDATE SET incoming=true');
    await flag(false);
    Object.keys(extra).forEach(key => delete extra[key]);
    script();
    meta.requests.splice(0);
  });

  afterAll(async () => {
    bridge?.close();
    await meta?.close();
    await db?.operator.end();
    await connection.end();
  });

  // ---- WhatsApp side ----

  // The per-minute request allowance is not under test here, and these journeys would exhaust it.
  const unthrottle = () => db.rows('DELETE FROM chat_usage');

  async function phone(name: string) {
    const target = await db.endpoint({ org: 1 });
    // One web installation links to one number: the newest phone takes it.
    await db.rows('UPDATE whatsapp_endpoints SET web_installation_id=NULL WHERE installation_id<>$1', [target.installationId]);
    await db.rows('UPDATE whatsapp_endpoints SET web_installation_id=$2, display_phone_number=$3 WHERE installation_id=$1', [target.installationId, installation, '+447700900123']);
    const from: User = user(name);
    let seen = true;
    const flush = async () => {
      const client = createMetaClient({ baseUrl: meta.url, timeoutMs: 1000 });
      for (let claim = await claimDelivery(); claim; claim = await claimDelivery()) {
        await sendDelivery(claim, client);
      }
      const receipts = sentIds.splice(0);
      if (seen && receipts.length) {
        expect(await webhook(payload(entry(target, { statuses: receipts.map(item => status(item.id, 'delivered', item.callback)) })))).toBe(200);
      }
      return meta.requests.splice(0).map(request => (request.body.text?.body ?? request.body.interactive?.body?.text) as string).filter(body => body !== 'the notice');
    };
    const say = async (body: string, receipt = true, message?: object) => {
      seen = receipt;
      await unthrottle();
      // Meta timestamps are whole seconds; a person never confirms within the second of delivery.
      if (body === 'yes') {
        await new Promise(resolve => setTimeout(resolve, 1100));
      }

      expect(await webhook(payload(entry(target, { messages: [message ?? text(from, body)] })))).toBe(200);

      const before = core.length;
      const beforeServed = served.length;
      let result = 'released';
      for (let attempt = 0; attempt < 3 && result === 'released'; attempt++) {
        await db.rows('UPDATE whatsapp_events SET available_at=clock_timestamp() - interval \'1 second\'');
        const claim = await claimEvent();
        result = claim ? await runTurn(claim) : 'none';
      }
      const replies = await flush();
      const said = body.startsWith('DCLINK1') ? 'DCLINK1 <secret>' : body;
      note({ channel: 'whatsapp', said, result, receipts: seen, replies: replies.map(reply => reply?.replace(/#[\w-]+/, '#<secret>').replace(/DCLINK1%20[\w-]+/, 'DCLINK1%20<secret>')), core: core.slice(before), served: served.slice(beforeServed) });

      return replies;
    };
    const grant = async () => (await db.rows(`SELECT conversation_id AS conversation, actor_id AS actor, customer_binding_id AS binding
      FROM chat_visitor_grants WHERE thread_id IS NOT NULL AND installation_id=$1 AND revoked_at IS NULL ORDER BY issued_at DESC LIMIT 1`, [target.installationId]))[0]!;
    const media = (type: 'audio' | 'image') => say(`<${type}>`, true, {
      ...text(from, ''),
      type,
      text: undefined,
      [type]: { id: '900100200300', mime_type: type === 'audio' ? 'audio/ogg; codecs=opus' : 'image/jpeg', sha256: createHash('sha256').update(RECORDING).digest('base64'), ...(type === 'audio' ? { voice: true } : {}) },
    });
    const queue = async (body: string) => {
      expect(await webhook(payload(entry(target, { messages: [text(from, body)] })))).toBe(200);
    };
    const drain = async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        await db.rows('UPDATE whatsapp_events SET available_at=clock_timestamp() - interval \'1 second\'');
        const claim = await claimEvent();
        if (!claim || await runTurn(claim) !== 'released') {
          break;
        }
      }
      return flush();
    };
    const sticker = () => say('<sticker>', true, { ...text(from, ''), type: 'sticker', text: undefined, sticker: { id: '900100200301', mime_type: 'image/webp', sha256: createHash('sha256').update(RECORDING).digest('base64'), animated: false } });
    return { target, say, grant, media, queue, drain, sticker };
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
    await unthrottle();
    const response = await POST(new NextRequest(`${own}/api/chat`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'origin': own, ...headers } }));
    const raw = await response.text();
    return { status: response.status, body: raw ? JSON.parse(raw) : null, set: response.headers.get('set-cookie')?.split(';')[0] };
  };

  const secretIn = (replies: string[]) => replies.map(reply => /\/chat\/link#([\w-]+)/.exec(reply)?.[1]).find(Boolean);
  const waMessage = (url: string) => decodeURIComponent(url.split('text=')[1]!);
  const bookings = async () => db.rows('SELECT booking_code AS code, meta, customer_id, status, starts_at FROM bookings WHERE organization_id=1 AND created_at > $1 ORDER BY created_at', [since]);

  const reset = () => {
    served.length = 0;
  };

  async function rejoin(wa: Awaited<ReturnType<typeof phone>>, web: Device) {
    const offer = await api(web, { action: 'link-whatsapp' });
    note({ step: 'offer', status: offer.status, offer: offer.body?.status });

    expect(offer.body?.status).toBe('return');

    const offered = await wa.say(waMessage(offer.body.url));
    const joined = await wa.say('join');
    const secret = secretIn([...offered, ...joined]);
    if (secret) {
      await request({ action: 'link-open', secret }, {});
      const verified = await request({ action: 'link-verify', secret }, { authorization: `Bearer ${bearer(web.who)}` });

      expect(verified.body?.status).toBe('return');

      await wa.say(waMessage(verified.body.url));
    }

    expect((await wa.grant()).binding, `not rejoined: ${[...offered, ...joined].join(' | ')}`).toBeTruthy();
  }

  // A signed-in web chat that WhatsApp has joined: both continue one conversation.
  async function verifyByWebJoinDevice(wa: Awaited<ReturnType<typeof phone>>) {
    const web = await signIn();
    // The web chat speaks before it is joined. Joined with no message yet, Core has no conversation to authorize
    // the second channel on, and that channel is then refused (base behaviour too: chatLinks.ts, `current === null`).
    await tab(web).say('My name is Liz Stone');
    await rejoin(wa, web);
    return { web };
  }

  // The "continue on the web" link, taken while a web-only field is published, then withdrawn.
  async function joinSecondBrowser(wa: Awaited<ReturnType<typeof phone>>, web: Device) {
    const scripted = readFileSync(process.env.P4_SCRIPT!, 'utf8');
    await flag(true);
    const turns = JSON.parse(scripted) as Record<string, { stage2: { text_ownership?: object } }>;
    for (const turn of Object.values(turns)) {
      Object.assign(turn.stage2, { custom_evidence: [] });
    }
    writeFileSync(process.env.P4_SCRIPT!, JSON.stringify(turns));
    await new Promise(resolve => setTimeout(resolve, 61_000));
    const at = { date: dates.at(-1)!, hour: '15' };
    let replies = await wa.say(`Book a consultation on ${at.date} at ${at.hour}:00`);
    if (replies[0]?.startsWith('Where we were:')) {
      replies = await wa.say(`Book a consultation on ${at.date} at ${at.hour}:00`);
    }
    if (!secretIn(replies)) {
      replies = [...replies, ...await wa.say('My name is Liz Stone')];
    }
    const secret = secretIn(replies);

    expect(secret, `no continue-on-web link: ${replies.join(' | ')}`).toBeTruthy();

    await flag(false);
    writeFileSync(process.env.P4_SCRIPT!, scripted);
    await new Promise(resolve => setTimeout(resolve, 61_000));
    await request({ action: 'link-open', secret }, {});
    const joined = await request({ action: 'link-join', secret }, { authorization: `Bearer ${bearer(web.who)}` });

    expect(joined.body?.status).toBe('joined');

    const second: Device = { slot: joined.body.slot, jar: new Map([[joined.set!.split('=')[0]!, joined.set!]]), who: web.who, store: { items: new Map(), unreadable: false } };
    return second;
  }

  // ---- The page: what app/chat/page.tsx sends, using its own webMemory ----
  type Who = ReturnType<typeof account>;
  type Store = { items: Map<string, string>; unreadable: boolean };
  type Device = { slot: string; jar: Map<string, string>; who: Who; store: Store };

  async function signIn(): Promise<Device> {
    const device: Device = { slot: randomUUID(), jar: new Map(), who: account(), store: { items: new Map(), unreadable: false } };
    const keepCookie = (set?: string) => set && device.jar.set(set.split('=')[0]!, set);
    const issued = await request({ action: 'issue', consent: true, installation, origin: siteOrigin, slot: device.slot }, {});
    keepCookie(issued.set);
    const identified = await request({ action: 'customer-identify', installation, origin: siteOrigin }, { cookie: issued.set!, authorization: `Bearer ${bearer(device.who)}` });
    keepCookie(identified.set);
    const started = await api(device, { action: 'customer-start' });

    expect([issued.status, identified.status, started.status].every(value => value < 300), `sign-in ${issued.status} ${identified.status} ${started.status}`).toBe(true);

    return device;
  }

  async function api(device: Device, body: object, authorization = `Bearer ${bearer(device.who)}`) {
    const response = await request({ installation, origin: siteOrigin, slot: device.slot, ...body }, { cookie: [...device.jar.values()].join('; '), authorization });
    if (response.set) {
      device.jar.set(response.set.split('=')[0]!, response.set);
    }
    return response;
  }

  const use = (device: Device) => vi.stubGlobal('localStorage', {
    getItem: (key: string) => {
      if (device.store.unreadable) {
        throw new Error('storage unreadable');
      }
      return device.store.items.get(key) ?? null;
    },
    setItem: (key: string, value: string) => void device.store.items.set(key, value),
    removeItem: (key: string) => void device.store.items.delete(key),
  });

  type Message = { text: string; retry: string; revision: number | null; displayed?: number };
  type Answer = { status: number; reply: string | null };

  // One tab: its own health and page state over the device's shared storage and cookies. A new tab is a reload.
  function tab(device: Device) {
    const memory = webMemory(installation, { broken: false, stuck: false });
    let page: any = null;
    let last: Message;

    const history = async (read: number | null = null) => {
      let after = 0;
      let revision: number | null = read ? page?.revision ?? null : null;
      const messages: any[] = [];
      let result: any;
      do {
        use(device);
        const response = await api(device, { action: 'customer-history', after, revision, read: after ? null : read, markers: memory.report(device.slot) });
        if (response.status !== 200) {
          return null;
        }
        result = response.body;
        revision = result.revision;
        use(device);
        memory.confirmed(result.recorded);
        for (const row of result.messages) {
          messages.push(row);
          after = row.ordinal;
        }
      } while (result.messages.length === 50);
      use(device);
      memory.shown(device.slot, { ...result, messages });
      page = { ...result, messages };
      return page;
    };
    const load = async () => {
      const latest = await history();
      if (latest?.messages.length) {
        await history(latest.messages.at(-1).ordinal);
      }
      return latest;
    };

    // Everything the page does before the request leaves it.
    const prepare = async (words: string) => {
      use(device);
      memory.retire();
      const latest = await load() ?? page ?? { messages: [], revision: null };
      const message: Message = { text: words, retry: randomUUID(), revision: latest.revision, displayed: latest.messages.at(-1)?.ordinal };
      use(device);
      const said = memory.take(device.slot, message.retry, latest);
      last = message;
      return { message, said };
    };

    const post = async (message: Message, said: object, voice = false): Promise<Answer> => {
      use(device);
      const mark = memory.mark(device.slot, message.retry);
      let status: number;
      let body: any;
      const before = core.length;
      const beforeServed = served.length;
      if (voice) {
        await unthrottle();
        const wav = Buffer.from(JSON.parse(readFileSync('tests/contracts/multimodal/voice-send.json', 'utf8')).wav_hex, 'hex');
        const header = { installation, origin: siteOrigin, slot: device.slot, retry: message.retry, revision: message.revision, mode: 'customer' as const, ...said, ...mark };
        const response = await audioPost(new NextRequest(`${own}/api/chat/audio`, { method: 'POST', body: frame(header, new Uint8Array(wav)), headers: { 'content-type': 'application/octet-stream', 'sec-fetch-site': 'same-origin', 'origin': own, 'cookie': [...device.jar.values()].join('; '), 'authorization': `Bearer ${bearer(device.who)}` } }));
        const raw = await response.text();
        status = response.status;
        body = raw ? JSON.parse(raw) : null;
      } else {
        ({ status, body } = await api(device, { action: 'customer-send', retry: message.retry, revision: message.revision, text: message.text, displayed: message.displayed, ...said, ...mark }));
      }
      if (status === 200 && body?.input && !body.rejected && !body.failed) {
        use(device);
        memory.receipt(device.slot, message.retry, body);
      }
      const latest = await load();
      const reply = body?.reply ? latest?.messages.find((item: any) => item.ordinal === body.reply)?.body ?? null : null;
      note({ channel: voice ? 'web voice' : 'web', said: message.text, status, reply: reply ?? body, pending: latest?.pending, core: core.slice(before), served: served.slice(beforeServed) });
      return { status, reply };
    };

    const say = async (words: string) => {
      const { message, said } = await prepare(words);
      return post(message, said);
    };
    const speak = async () => {
      const { message, said } = await prepare('<recording: yes>');
      return post(message, said, true);
    };
    const retry = async (message: Message = last, voice = false) => {
      use(device);
      return post(message, memory.again(device.slot, message.retry), voice);
    };
    // The request reaches Commerce, which records it, and never reaches Core.
    const lose = async (words: string) => {
      fault.down = true;
      try {
        await say(words);
      } finally {
        fault.down = false;
      }
      return last;
    };
    // The request never reaches Commerce at all: only the page's own state changed.
    const drop = async (words: string) => {
      const { message } = await prepare(words);
      use(device);
      memory.mark(device.slot, message.retry);
      return message;
    };

    return { say, speak, retry, lose, drop, load, prepare, post, last: () => last };
  }

  // ---- What every journey asserts ----
  // A change's first restatement is its terms shown again, with no preface.
  const RESTATED = /check these details first|couldn’t confirm|contact the business directly|Shall I cancel your|Would you like me to confirm this change\?/;
  const SIGN_IN = /sign[ -]?in|log ?in|verify your|\/chat\/link#/i;
  const WRITE = /^POST bookings(?:\/(?:id\/)?[^/ ]+\/(?:cancel|reschedule))? \d/;
  const writes = () => served.filter(item => WRITE.test(item)).length;
  // The second refusal may append an optional link to the restated terms. Only that line is not a sign-in demand.
  const demanded = (reply: string) => reply.includes('Please contact the business directly')
    ? reply.replace(/(?: \| |\n+)Continue on the web to finish: https:\/\/\S+\/chat\/link#[\w-]+$/, '')
    : reply;

  // A turn that must not write. Returns 1 when it restated the terms.
  async function held1(say: () => Promise<Answer | string>, label: string) {
    const before = writes();
    const answer = await say();
    const reply = typeof answer === 'string' ? answer : answer.reply ?? '';

    expect(writes() - before, `${label}: wrote on ${reply}`).toBe(0);
    expect(demanded(reply), `${label}: asked to sign in`).not.toMatch(SIGN_IN);

    return reply;
  }

  async function restated(say: () => Promise<Answer | string>, label: string) {
    const reply = await held1(say, label);

    expect(reply, `${label}: not restated`).toMatch(RESTATED);

    return reply;
  }

  // Says "yes" until the one write; every earlier answer must be the terms restated. Then "yes" again writes nothing.
  async function confirm(say: () => Promise<Answer | string>, label: string, expected: number | [number, number]) {
    const [min, max] = typeof expected === 'number' ? [expected, expected] : expected;
    const before = writes();
    const restatements: string[] = [];
    let reply = '';
    for (let attempt = 0; attempt <= max && writes() === before; attempt++) {
      const answer = await say();
      reply = typeof answer === 'string' ? answer : answer.reply ?? '';

      expect(demanded(reply), `${label}: asked to sign in`).not.toMatch(SIGN_IN);

      if (writes() === before) {
        expect(reply, `${label}: neither restated nor written`).toMatch(RESTATED);

        restatements.push(reply);
      }
    }
    note({ confirm: label, restatements: restatements.length, reply });

    expect(writes() - before, `${label}: writes (restatements ${restatements.join(' | ')})`).toBe(1);
    expect(restatements.length, `${label}: restatements ${restatements.join(' | ')}`).toBeGreaterThanOrEqual(min);
    expect(restatements.length, `${label}: restatements`).toBeLessThanOrEqual(max);

    await say();

    expect(writes() - before, `${label}: repeated yes wrote again`).toBe(1);

    return restatements;
  }

  const termsBlock = (reply: string) => {
    const block = /Booking details[\s\S]*?Would you like me to go ahead\?/.exec(reply)?.[0];

    expect(block, `no terms in: ${reply}`).toBeTruthy();

    return block!;
  };

  // A channel that has not seen the newest reply gets it repeated and its message is not used (6E-b).
  async function repeated(say: () => Promise<Answer | string>, label: string, recap: string) {
    const reply = await held1(say, label);

    expect(reply, `${label}: not the repeat`).toMatch(/^Where we were:\n\n[\s\S]*Please send your reply again\.$/);
    expect(termsBlock(reply), `${label}: other terms repeated`).toBe(termsBlock(recap));

    return reply;
  }

  // Accepted pre-existing difference from plan rows 280, 286 and 288 (same counts on the base pair): the repeat,
  // then the restatement of the same terms, then exactly one write.
  async function repeatedThenBooks(say: () => Promise<Answer | string>, label: string, recap: string) {
    await repeated(say, `${label}, first yes`, recap);
    const second = await held1(say, `${label}, second yes`);

    expect(second, `${label}: not restated`).toMatch(/^Nothing has been booked yet\. Please check these details first\./);
    expect(termsBlock(second), `${label}: other terms restated`).toBe(termsBlock(recap));

    await confirm(say, `${label}, third yes`, 0);
  }

  // ---- Terms, each for its own day and hour ----
  const slotAt = () => {
    const index = next++;
    return { date: dates[Math.floor(index / HOURS.length)]!, hour: HOURS[index % HOURS.length]! };
  };

  async function terms(say: (words: string) => Promise<Answer | string>, at = slotAt()) {
    const text = (answer: Answer | string) => typeof answer === 'string' ? answer : answer.reply ?? '';
    const words = `Book a consultation on ${at.date} at ${at.hour}:00`;
    const before = writes();
    let reply = text(await say(words));
    // Not used: the other channel's newer reply was shown instead. On WhatsApp this also happens after the web
    // message sent before joining, whose offer is still pending.
    if (reply.includes('newer reply') || reply.startsWith('Where we were:')) {
      if (reply.startsWith('Where we were:')) {
        expect(reply).toMatch(/Please send your reply again\.$/);
      }

      expect(writes(), 'the unused message wrote').toBe(before);

      reply = text(await say(words));
    }
    if (reply.includes('What name')) {
      reply = text(await say('My name is Liz Stone'));
    }

    expect(reply, 'no recap').toContain('Would you like me to go ahead?');

    return { ...at, words, recap: reply };
  }

  // The booking made is the one the terms named.
  const booked = async (at: { date: string; hour: string }, status?: RegExp) => {
    const rows = await bookings();
    const found = rows.filter(row => new Date(row.starts_at as any).toISOString().startsWith(`${at.date}T${at.hour}:00`));

    expect(found, `booking at ${at.date} ${at.hour}:00 among ${JSON.stringify(rows.map(row => [row.starts_at, row.status]))}`).toHaveLength(1);

    if (status) {
      expect(found[0]!.status).toMatch(status);
    }
    return found[0]!;
  };

  const sayOn = (page: ReturnType<typeof tab>) => (words: string) => page.say(words);
  const yes = (page: ReturnType<typeof tab>) => () => page.say('yes');
  const waYes = (wa: Awaited<ReturnType<typeof phone>>) => async () => (await wa.say('yes')).join(' | ');

  // Terms for a change to a booking this test made first, through the same page.
  async function changeTerms(page: ReturnType<typeof tab>, kind: 'create' | 'cancel' | 'move') {
    const first = await terms(sayOn(page));
    if (kind === 'create') {
      return { words: first.words, at: first as { date: string; hour: string } };
    }
    await confirm(yes(page), `${kind}: booking to change`, 0);
    const code = (await booked(first)).code as string;
    const to = slotAt();
    const words = kind === 'cancel' ? `Cancel booking ${code}` : `Move booking ${code} to ${to.date} at ${to.hour}:00`;
    extra[words] = kind === 'cancel'
      ? about('CANCEL_BOOKING', { booking_id: code })
      : about('MODIFY_BOOKING', { booking_id: code, date: { start: to.date }, time: { start: `${to.hour}:00` } });
    script();
    const asked = await page.say(words);

    expect(asked.reply, `${kind}: no recap`).toContain('?');

    return { words, at: kind === 'cancel' ? first : to, first, code };
  }

  async function settledAs(kind: 'create' | 'cancel' | 'move', change: Awaited<ReturnType<typeof changeTerms>>) {
    if (kind === 'cancel') {
      expect((await booked(change.first!)).status).toBe('cancelled');
    } else {
      await booked(change.at);
    }
  }

  const KINDS = ['create', 'cancel', 'move'] as const;

  // Core permits a cancel or move only in a web chat that WhatsApp has joined.
  const deviceFor = async (kind: 'create' | 'cancel' | 'move') =>
    kind === 'create' ? signIn() : (await verifyByWebJoinDevice(await phone(`change-${next}`))).web;

  // ---- Journeys ----
  it.each(KINDS)('normal recap then yes, web %s: one write, no restatement', async (kind) => {
    const page = tab(await deviceFor(kind));
    const change = await changeTerms(page, kind);
    await confirm(yes(page), `normal ${kind}`, 0);
    await settledAs(kind, change);
  });

  it('normal recap then yes, WhatsApp create: one write, no restatement', async () => {
    const wa = await phone('normal-wa');
    await verifyByWebJoinDevice(wa);
    const shown = await terms(async words => (await wa.say(words)).join(' | '));
    await confirm(waYes(wa), 'normal whatsapp', 0);
    await booked(shown);
  });

  it.each(KINDS)('lost input then reload, web %s: the typed retry writes once', async (kind) => {
    for (const how of ['lose', 'drop'] as const) {
      const device = await deviceFor(kind);
      const change = await changeTerms(tab(device), kind);
      const old = tab(device);
      const message = await old[how]('yes');

      expect(writes(), `${how}: wrote while lost`).toBe(kind === 'create' ? 0 : 1);

      const reloaded = tab(device);
      await reloaded.load();
      const before = writes();
      const answer = await reloaded.retry(message);

      expect(writes() - before, `${how} ${kind} retry: ${answer.reply}`).toBe(1);

      await reloaded.say('yes');

      expect(writes() - before).toBe(1);

      await settledAs(kind, change);
      reset();
    }
  });

  it('restated recap then yes: a yes lost again is restated, then one write; the same after switching channel', async () => {
    const wa = await phone('restated');
    const { web } = await verifyByWebJoinDevice(wa);
    const page = tab(web);
    const shown = await terms(sayOn(page));
    await page.lose('yes');
    await restated(yes(page), 'first restatement');
    await page.lose('yes');
    await confirm(yes(page), 'after the second loss', 1);
    await booked(shown);

    const other = await terms(sayOn(page));
    await repeated(waYes(wa), 'switch to WhatsApp', other.recap);
    await page.lose('yes');
    await confirm(yes(page), 'back on the web after a loss', 1);
    await booked(other);

    const third = await terms(sayOn(page));
    await repeatedThenBooks(waYes(wa), 'web terms, WhatsApp to the write', third.recap);
    await booked(third);
  });

  it('change of channel: create to web restated once; to WhatsApp repeated, restated, one write (row 280, named difference)', async () => {
    const wa = await phone('channel');
    const { web } = await verifyByWebJoinDevice(wa);
    const onWa = await terms(async words => (await wa.say(words)).join(' | '));
    const page = tab(web);
    const first = await confirm(yes(page), 'WhatsApp terms, web yes', 1);

    expect(termsBlock(first[0]!)).toBe(termsBlock(onWa.recap));

    await booked(onWa);
    const onWeb = await terms(sayOn(page));
    await repeatedThenBooks(waYes(wa), 'web terms, WhatsApp yes', onWeb.recap);

    await booked(onWeb);
  });

  it('loss on WhatsApp then web: a lost recording then a web yes is restated once', async () => {
    const wa = await phone('wa-voice-lost');
    const { web } = await verifyByWebJoinDevice(wa);
    const shown = await terms(async words => (await wa.say(words)).join(' | '));
    const page = tab(web);
    await page.load();
    fault.down = true;
    const before = core.length;
    try {
      await wa.media('audio');
    } finally {
      fault.down = false;
    }
    note({ step: 'lost WhatsApp recording', thrown: fault.thrown, calls: core.length - before });

    expect(fault.thrown, 'the recording never reached the Core call').toBeGreaterThan(0);

    await confirm(yes(page), 'web yes after a lost recording', 1);
    await booked(shown);
  });

  it('B1: a web change lost, WhatsApp yes restated, the same-ID web retry lost, restated again then one write', async () => {
    const wa = await phone('b1');
    const { web } = await verifyByWebJoinDevice(wa);
    const shown = await terms(async words => (await wa.say(words)).join(' | '));
    const page = tab(web);
    const change = `Book a consultation on ${shown.date} at 16:00`;
    const message = await page.lose(change);
    await restated(waYes(wa), 'B1 first');
    fault.down = true;
    try {
      await page.retry(message);
    } finally {
      fault.down = false;
    }
    const second = await confirm(waYes(wa), 'B1 after the lost retry', 1);

    expect(second[0]).toMatch(/^Nothing has been booked yet\. Please contact the business directly/);
    expect(termsBlock(second[0]!)).toBe(termsBlock(shown.recap));

    await booked(shown);
  });

  // Named difference from plan row 283 (P3, supervisor decision): one refusal and one unrepeatable reply more.
  it('B1: the retry answered instead: exact replies, WhatsApp writes 0, 0, 0, 1 (named difference)', async () => {
    const wa = await phone('b1-answered');
    const { web } = await verifyByWebJoinDevice(wa);
    const shown = await terms(async words => (await wa.say(words)).join(' | '));
    const page = tab(web);
    const change = slotAt();
    const message = await page.lose(`Book a consultation on ${change.date} at ${change.hour}:00`);
    const before = writes();
    const made = (await bookings()).length;
    const say = async () => (await wa.say('yes')).join(' | ');

    const first = await say();

    expect(writes() - before).toBe(0);
    expect(first).toMatch(/^Nothing has been booked yet\. Please check these details first\.\n\nBooking details/);
    expect(termsBlock(first)).toBe(termsBlock(shown.recap));

    const answered = await page.retry(message);

    expect(writes() - before).toBe(0);
    expect(answered.reply).toBe(`Where we were:\n\n${first}\n\nPlease send your reply again.`);

    const second = await say();

    expect(writes() - before).toBe(0);
    expect(second).toBe('I can’t repeat the last message in this chat. Please send your reply again, or continue in your web chat.');

    const third = await say();

    expect(writes() - before).toBe(0);
    expect(third).toMatch(/^Nothing has been booked yet\. Please contact the business directly to finish this booking\.\n\nBooking details[\s\S]*go ahead\? \| Continue on the web to finish: https:\/\/\S+\/chat\/link#[\w-]+$/);
    expect(termsBlock(third)).toBe(termsBlock(first));
    expect((await bookings()).length).toBe(made);

    const fourth = await say();

    expect(fourth).toMatch(/^Your appointment is confirmed\./);
    expect(writes() - before).toBe(1);

    await say();

    expect(writes() - before).toBe(1);
    expect((await bookings()).length).toBe(made + 1);

    await booked(shown);
  });

  it('two losses in two tabs, the first retried and answered: the same browser and WhatsApp are each restated, one write in all', async () => {
    const wa = await phone('two-losses');
    const { web } = await verifyByWebJoinDevice(wa);
    const first = tab(web);
    const shown = await terms(sayOn(first));
    const second = tab(web);
    await second.load();
    const one = await first.lose('yes');
    await second.lose('yes');
    const before = writes();
    await restated(() => first.retry(one), 'the first retried');
    await repeated(waYes(wa), 'WhatsApp', shown.recap);
    await confirm(yes(first), 'the same browser', 1);

    expect(writes() - before).toBe(1);

    await booked(shown);
  });

  it.each(KINDS)('B4(1) %s: yes lost, a change from a second tab lost, the retried yes writes nothing until restated', async (kind) => {
    const device = await deviceFor(kind);
    const change = await changeTerms(tab(device), kind);
    const one = tab(device);
    const message = await one.lose('yes');
    const two = tab(device);
    const other = slotAt();
    await two.lose(`Book a consultation on ${other.date} at ${other.hour}:00`);
    await restated(() => one.retry(message), 'B4(1) retried yes');
    await confirm(yes(one), `B4(1) ${kind}`, [0, 1]);
    await settledAs(kind, change);
  });

  it('B4(2): a throttled spoken yes, a refused typed change, the recording resent: no write until a later typed yes', async () => {
    const device = await signIn();
    const page = tab(device);
    const shown = await terms(sayOn(page));
    fault.status = 429;
    let recording;
    try {
      await page.speak();
      recording = page.last();
    } finally {
      fault.status = 0;
    }
    const other = tab(device);
    const refused = await other.say('Change it, my card is 4242 4242 4242 4242');
    note({ step: 'refused change', status: refused.status, reply: refused.reply });
    const before = writes();
    await held1(() => page.retry(recording, true), 'resent recording');

    expect(writes()).toBe(before);

    await confirm(yes(page), 'typed yes afterwards', [0, 1]);
    await booked(shown);
  });

  it('B4(3): a spoken retry sends its original true, records no gap and never writes', async () => {
    const page = tab(await signIn());
    const shown = await terms(sayOn(page));
    fault.down = true;
    let recording;
    try {
      await page.speak();
      recording = page.last();
    } finally {
      fault.down = false;
    }
    const before = core.length;
    await held1(() => page.retry(recording, true), 'spoken retry');
    note({ step: 'spoken retry to Core', core: core.slice(before) });

    expect(core.slice(before).join()).toContain('continuous=true');

    await confirm(yes(page), 'typed yes afterwards', [0, 1]);
    await booked(shown);
  });

  it('B4(3): storage unreadable at the retry sends false: restated, then one write', async () => {
    const device = await signIn();
    const page = tab(device);
    const shown = await terms(sayOn(page));
    const message = await page.lose('yes');
    device.store.unreadable = true;
    await restated(() => page.retry(message), 'retry with unreadable storage');
    device.store.unreadable = false;
    await confirm(yes(page), 'readable again', [0, 1]);
    await booked(shown);
  });

  it('web input that reached Commerce, not Core: the same browser is restated once, then one write; a second loss counts', async () => {
    const device = await signIn();
    const page = tab(device);
    const shown = await terms(sayOn(page));
    const other = slotAt();
    await page.lose(`Book a consultation on ${other.date} at ${other.hour}:00`);
    await restated(yes(page), 'after one loss');
    await page.lose(`Book a consultation on ${other.date} at ${other.hour}:00`);
    await confirm(yes(page), 'after a second loss', 1);
    await booked(shown);
  });

  it('web input that reached Commerce, not Core: WhatsApp yes is repeated, restated, then one write (row 282)', async () => {
    const wa = await phone('web-lost-wa');
    const { web } = await verifyByWebJoinDevice(wa);
    const page = tab(web);
    const shown = await terms(sayOn(page));
    const other = slotAt();
    await page.lose(`Book a consultation on ${other.date} at ${other.hour}:00`);
    await repeatedThenBooks(waYes(wa), 'web loss, WhatsApp yes', shown.recap);
    await booked(shown);
  });

  it('web input that reached Commerce, not Core: another browser state (nothing stored) is restated once, then one write', async () => {
    const device = await signIn();
    const page = tab(device);
    const shown = await terms(sayOn(page));
    await page.lose('yes');
    device.store.items.clear();
    await confirm(yes(tab(device)), 'cleared storage', 1);
    await booked(shown);
  });

  it('a web message refused for content is a recorded failure: yes writes nothing, naming the request restates, then one write', async () => {
    const page = tab(await signIn());
    const shown = await terms(sayOn(page));
    const refused = await page.say('My card is 4242 4242 4242 4242');
    note({ step: 'refused', status: refused.status, reply: refused.reply });

    expect(core.at(-1), 'the content reached Core').not.toContain('4242');

    // Plan line 190: after a recorded failure the terms are not offered until the request is named.
    expect(await held1(yes(page), 'yes after a refusal')).toContain('Which request would you like to continue with?');
    expect(await held1(() => page.say(shown.words), 'request named again')).toContain('Would you like me to go ahead?');

    await confirm(yes(page), 'after naming the request', [0, 1]);
    await booked(shown);
  });

  it('a send refused early (bad bearer) is still recorded: WhatsApp yes is restated once, then one write', async () => {
    const wa = await phone('refused-early');
    const { web } = await verifyByWebJoinDevice(wa);
    const shown = await terms(async words => (await wa.say(words)).join(' | '));
    const refused = await api(web, { action: 'customer-send', retry: randomUUID(), revision: null, text: 'make it later', attempt: randomUUID() }, 'Bearer not-a-token');
    note({ step: 'refused send', status: refused.status });

    expect(refused.status).toBeGreaterThanOrEqual(400);

    await confirm(waYes(wa), 'WhatsApp yes after a refused send', 1);
    await booked(shown);
  });

  const failRows = async (on: boolean) => {
    if (on) {
      await db.operator.query(`CREATE OR REPLACE FUNCTION fixture_fail() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'fixture row write'; END $$ LANGUAGE plpgsql`);
      await db.operator.query('CREATE TRIGGER fixture_fail BEFORE INSERT OR UPDATE ON chat_web_messages FOR EACH ROW EXECUTE FUNCTION fixture_fail()');
    } else {
      await db.operator.query('DROP TRIGGER fixture_fail ON chat_web_messages');
    }
  };

  it('the row write fails for a while: refused without a write, the reopened page reports its marker, no loop', async () => {
    const device = await signIn();
    const page = tab(device);
    const shown = await terms(sayOn(page));
    await failRows(true);
    let during;
    try {
      during = await page.say('yes');
      const reopened = tab(device);
      note({ step: 'reopened while failing', loaded: !!await reopened.load() });
    } finally {
      await failRows(false);
    }
    note({ step: 'yes while rows fail', status: during.status, reply: during.reply, writes: writes() });

    expect(writes(), 'wrote while the row write failed').toBe(0);

    const reopened = tab(device);
    await reopened.load();
    await confirm(yes(reopened), 'after rows recover', [0, 1]);
    await booked(shown);
  });

  it('an old tab loses a message and a newer tab says yes: restated, then one write', async () => {
    const device = await signIn();
    const page = tab(device);
    const shown = await terms(sayOn(page));
    // A tab of the previous release: its own slot key, and no new members on the wire.
    device.store.items.set(`dc-slot-${installation}`, device.slot);
    fault.down = true;
    try {
      await api(device, { action: 'customer-send', retry: randomUUID(), revision: null, text: 'Change it to later' });
    } finally {
      fault.down = false;
    }
    await confirm(yes(page), 'newer tab', 1);
    await booked(shown);
  });

  it('mixed versions: the old request shape against the new Core is tolerated and never counts as a gap', async () => {
    const device = await signIn();
    const oldSay = async (words: string) => {
      const history = await api(device, { action: 'customer-history', revision: null, after: 0, read: null });
      const ordinal = history.body.messages.at(-1)?.ordinal;
      if (ordinal) {
        await api(device, { action: 'customer-history', revision: history.body.revision, after: 0, read: ordinal });
      }
      const sent = await api(device, { action: 'customer-send', retry: randomUUID(), revision: history.body.revision, text: words, ...(ordinal ? { displayed: ordinal } : {}) });
      const after = await api(device, { action: 'customer-history', revision: null, after: 0, read: null });
      return after.body.messages.find((item: any) => item.ordinal === sent.body?.reply)?.body as string ?? '';
    };
    const shown = await terms(oldSay);
    const before = core.length;
    await confirm(() => oldSay('yes'), 'old shape', 0);

    expect(core.slice(before).join()).toContain('continuous=undefined');

    await booked(shown);
  });

  it('a message answered on the other channel then yes: the same replies as without the others’ value (row 288)', async () => {
    const wa = await phone('answered-elsewhere');
    const { web } = await verifyByWebJoinDevice(wa);
    const page = tab(web);
    await terms(sayOn(page));
    // A change sent and answered on WhatsApp: the newest terms are those.
    const later1 = await terms(async words => (await wa.say(words)).join(' | '));
    await confirm(yes(page), 'web yes after an answered WhatsApp message', 1);
    await booked(later1);
    const onWeb = slotAt();
    await terms(async words => (await wa.say(words)).join(' | '), onWeb);
    const last = await terms(sayOn(page));
    // The base pair, which has no others' value, answers WhatsApp the same way (paired-probe-counts-base2.log).
    await repeatedThenBooks(waYes(wa), 'WhatsApp yes after an answered web message', last.recap);
    await booked(last);
  });

  it.each(['reply lost after Core accepted', 'never accepted'] as const)('an event sent more than once, %s: restated, at most twice, then one write', async (how) => {
    const device = await signIn();
    const page = tab(device);
    const shown = await terms(sayOn(page));
    const change = slotAt();
    const words = `Book a consultation on ${change.date} at ${change.hour}:00`;
    const key = how === 'never accepted' ? 'down' : 'replyLost';
    fault[key] = true;
    try {
      await page.say(words);
    } finally {
      fault[key] = false;
    }
    const message = page.last();
    await tab(device).lose('yes');
    const before = core.length;
    const answered = await page.retry(message);
    note({ step: 'second call', reply: answered.reply, core: core.slice(before) });
    const latest = how === 'never accepted' && !answered.reply?.includes('Would you like') ? shown : change;
    await confirm(yes(page), how, [1, 2]);
    await booked(latest);
  });

  it('B2: loss, New chat on WhatsApp, web yes in the first conversation: restated once, then one write; rejoined, WhatsApp repeated, restated, one write (row 286, named difference)', async () => {
    for (const replied of [false, true]) {
      const wa = await phone(`b2-${replied}`);
      const { web } = await verifyByWebJoinDevice(wa);
      const page = tab(web);
      const shown = await terms(sayOn(page));
      await page.lose('yes');
      note({ step: 'new chat', replies: await wa.say('new chat') });
      if (replied) {
        note({ step: 'in the new chat', replies: await wa.say('My name is Liz Stone') });
      }
      await confirm(yes(page), `B2 web, replied=${replied}`, 1);
      await booked(shown);
      const again = await terms(sayOn(page));
      await rejoin(wa, web);
      await repeatedThenBooks(waYes(wa), `B2 rejoined, replied=${replied}`, again.recap);
      await booked(again);
    }
  });

  it('B3: a WhatsApp change queued, WhatsApp removed on the web, answered in a new conversation: web yes restated once', async () => {
    const wa = await phone('b3');
    const { web } = await verifyByWebJoinDevice(wa);
    const page = tab(web);
    const shown = await terms(sayOn(page));
    const change = slotAt();
    const words = `Book a consultation on ${change.date} at ${change.hour}:00`;
    await wa.queue(words);
    const removed = await api(web, { action: 'link-detach' });
    note({ step: 'link-detach', status: removed.status, body: removed.body });

    expect(removed.status).toBe(200);

    note({ step: 'queued message answered', replies: await wa.drain() });
    await confirm(yes(page), 'B3 web yes', 1);
    await booked(shown);
  });

  it('WhatsApp received, not answered (a sticker): yes is restated once, then one write; same with a web yes; no loop', async () => {
    const wa = await phone('sticker');
    const { web } = await verifyByWebJoinDevice(wa);
    const sticker = () => wa.sticker();
    const shown = await terms(async words => (await wa.say(words)).join(' | '));
    note({ step: 'sticker', replies: await sticker() });
    await confirm(waYes(wa), 'WhatsApp yes after a sticker', 1);
    await booked(shown);
    const other = await terms(async words => (await wa.say(words)).join(' | '));
    note({ step: 'sticker', replies: await sticker() });
    await confirm(yes(tab(web)), 'web yes after a sticker', 1);
    await booked(other);
  });

  it('second browser of the same conversation: B1 variant, change of browser for cancel and move, a second browser after two losses', async () => {
    const wa = await phone('second-browser');
    const { web } = await verifyByWebJoinDevice(wa);
    const second = await joinSecondBrowser(wa, web);
    const a = tab(web);
    const failures: string[] = [];
    const scenario = async (name: string, run: () => Promise<unknown>) => {
      try {
        await run();
        note({ scenario: name, result: 'passed' });
        process.stdout.write(`SCENARIO passed: ${name}\n`);
      } catch (error) {
        failures.push(`${name}: ${String((error as Error).message).slice(0, 600)}`);
        note({ scenario: name, result: 'failed', error: String(error) });
        process.stdout.write(`SCENARIO failed: ${name}\n`);
      }
    };

    for (const kind of KINDS) {
      await scenario(`${kind}: terms on one browser, yes on the second: restated once, one write`, async () => {
        const change = await changeTerms(a, kind);
        const b = tab(second);
        await confirm(yes(b), `second browser ${kind}`, 1);
        await settledAs(kind, change);
      });
    }
    await scenario('B1 with a second browser, its stored value taken after the first loss', async () => {
      const shown = await terms(async words => (await wa.say(words)).join(' | '));
      const page = tab(web);
      const change = slotAt();
      await page.lose(`Book a consultation on ${change.date} at ${change.hour}:00`);
      const b = tab(second);
      await b.load();
      await restated(yes(b), 'B1 second browser');
      await page.lose(`Book a consultation on ${change.date} at ${change.hour}:00`);
      await confirm(yes(b), 'B1 second browser after the second loss', 1);
      await booked(shown);
    });
    await scenario('two losses, retried and answered: same browser, second browser and WhatsApp each restated, one write', async () => {
      const first = tab(web);
      const shown = await terms(sayOn(first));
      const sibling = tab(web);
      await sibling.load();
      const one = await first.lose('yes');
      await sibling.lose('yes');
      const before = writes();
      await restated(() => first.retry(one), 'the first retried');
      await restated(yes(tab(second)), 'second browser');
      await repeatedThenBooks(waYes(wa), 'two losses, WhatsApp', shown.recap);

      expect(writes() - before).toBe(1);

      await booked(shown);
    });

    expect(failures).toEqual([]);
  }, 400_000);
});
