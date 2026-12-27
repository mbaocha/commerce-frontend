// ADR-012 Phase 6 6D-2, 6D-3 and 6H paired cases: real Commerce routes against a real Core.
// The model provider (scripted), Meta (loopback fake), Clerk and Stripe are stand-ins; no paid or live call.
// Needs a Core runner that serves CORE_BASE_URL and sets P4_SCRIPT, P4_NLU_LOG, P4_OUT and P4_BRIDGE_PORT.
import { Buffer } from 'node:buffer';
import { createHash, createSign, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';

import { type NextFetchEvent, NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { POST } from '@/app/api/chat/route';
import { GET as checkoutReturn } from '@/app/api/checkout-return/route';
import { connection } from '@/libs/DB';
import middleware from '@/middleware';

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
const day = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
// A day no other journey books on.
const later = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
const POLICY = JSON.stringify({ version: 1, fields: ['card_number'] });
const spoken = 'Send the payment link for PAY123';
const linking = process.env.P4_LINK !== '0';
const URL_IN_REPLY = /https:\/\/checkout\.stripe\.test\/\w+/;
const NO_LINK_SENT = 'I haven\'t sent a payment link. Please send your booking reference together with your request for the payment link.';
const NO_CHANGES_HERE = 'I can\'t view or change bookings in this chat. Please contact the business.';

describe.skipIf(!isolated || !process.env.P4_SCRIPT)('phase 6 visitor journeys against Core', { timeout: 200000 }, () => {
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
  // Bookings outlive a test, so each one looks only at its own.
  let since = '';
  const note = (value: Record<string, unknown>) => {
    log.push({ journey, ...value });
    writeFileSync(process.env.P4_OUT!, JSON.stringify(log, null, 1));
  };

  const booking = (values: object) => ({ entities: {}, text_ownership: { customer_contact_name: null }, calendar_assertion: { weekday: 'none', day: 0 }, semantic_availability: 'direct', date: { start: '' }, availability_branches: [], excluded_dates: [], ...values });
  const decision = (intent: string) => ({ intent, response_act: null, secondary_intent: null, has_material_condition: false, condition_utterance: [] });
  const create = (values: object) => ({ stage1: decision('CREATE_APPOINTMENT'), stage2: booking(values) });
  const about = (intent: string, values: object) => ({ stage1: decision(intent), stage2: values });
  const extra: Record<string, unknown> = {};
  const script = () => {
    const turns: Record<string, unknown> = {
      'yes': { stage1: decision('CONFIRM_ACTION'), stage2: booking({}) },
      'Yes': { stage1: decision('CONFIRM_ACTION'), stage2: booking({}) },
      'Nothing to see here': { stage1: decision('UNKNOWN'), stage2: booking({}) },
      'My policy number is AB12': create({ custom_evidence: [{ field: 'policy_number', status: 'RESOLVED', values: ['AB12'], ownership: 'REQUESTED_ANSWER' }] }),
      'My name is Liz Stone': create({ entities: { customer_contact_name: 'Liz Stone' }, text_ownership: { customer_contact_name: 'REQUESTED_ANSWER' } }),
      [`Book a consultation on ${day}`]: create({ entities: { service: 'Consultation' }, date: { start: day } }),
    };
    for (const hour of ['09', '10', '11', '12', '13', '14', '15', '16']) {
      turns[`Book a consultation on ${day} at ${hour}:00`] = create({ entities: { service: 'Consultation' }, date: { start: day }, time: { start: `${hour}:00` } });
    }
    for (const hour of ['10', '11']) {
      turns[`Book a consultation on ${later} at ${hour}:00`] = create({ entities: { service: 'Consultation' }, date: { start: later }, time: { start: `${hour}:00` } });
    }
    writeFileSync(process.env.P4_SCRIPT!, JSON.stringify({ ...turns, ...extra }));
  };
  // The runner reads the script again on every turn.
  const askLink = (code: string) => {
    const said = `Send the payment link for ${code}`;
    extra[said] = about('BOOKING_INQUIRY', { booking_id: code, payment_request: 'link' });
    script();
    return said;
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
    const service = (await db.rows('INSERT INTO catalog_items(organization_id,type,name,config) VALUES (1,\'service\',\'Consultation\',\'{"durationMinutes":30,"price":20,"reservationFee":5}\') RETURNING id'))[0]!.id;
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
      const response = await real(input, init);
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
        core.push(`${url.split('/').pop()} channel=${sent.channel ?? '-'} bound=${!!sent.binding} authenticated=${sent.authenticated === true} phone=${'contact_phone' in sent} composed=${sent.composed_at_ordinal ?? '-'} displayed=${sent.displayed?.ordinal ?? '-'} restricted=${sent.restricted ? JSON.stringify(sent.restricted.fields) : '-'} -> ${response.status} ${answer}`);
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
      CHAT_CHANNEL_LINKING: journey.includes('SF1 paired') && !linking ? '' : '1',
      CHAT_COMMERCE_ORIGIN: own,
      CHAT_INSTALL_ORIGINS: siteOrigin,
      CLERK_JWT_KEY: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      CUSTOMER_IDENTITY_KEY_ID: 'k1',
      CUSTOMER_IDENTITY_DIGEST_KEY: DIGEST,
      CHECKOUT_RETURN_LINK: '1',
      NEXT_PUBLIC_APP_URL: 'https://fixture.invalid',
      WHATSAPP_VOICE: '1',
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
  // How the last WhatsApp turn ended: 'released' is retried, so no reply was accepted.
  let settled = '';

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
      settled = result;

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
    return { target, say, grant, media };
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

  function browser(slot: string = randomUUID(), initial = '', who?: { subject: string; session: string }) {
    let cookie = initial;
    const call = async (body: object) => {
      const response = await request({ installation, origin: siteOrigin, slot, ...body }, { cookie, ...(who ? { authorization: `Bearer ${bearer(who)}` } : {}) });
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
    const messages = async () => ((await history()).body?.messages ?? []).map((item: any) => `${item.ordinal} ${item.kind}: ${item.body}`) as string[];
    const say = async (body: string) => {
      const page = await read();
      const before = core.length;
      const beforeServed = served.length;
      const sent = await call({ action: who ? 'customer-send' : 'send', retry: randomUUID(), revision: page.body?.revision ?? null, text: body, displayed: page.body?.messages?.at(-1)?.ordinal });
      const calls = core.slice(before);
      const reply = sent.body?.reply ? (await history()).body?.messages.find((item: any) => item.ordinal === sent.body.reply)?.body : null;
      note({ channel: 'web', said: body, status: sent.status, reply, core: calls, served: served.slice(beforeServed) });
      await read();
      return { status: sent.status, reply: reply as string | null, core: calls };
    };
    return { call, say, messages };
  }

  const secretIn = (replies: string[]) => replies.map(reply => /\/chat\/link#([\w-]+)/.exec(reply)?.[1]).find(Boolean);
  const waMessage = (url: string) => decodeURIComponent(url.split('text=')[1]!);
  const bookings = async () => db.rows('SELECT booking_code AS code, meta, customer_id, status, starts_at FROM bookings WHERE organization_id=1 AND created_at > $1 ORDER BY created_at', [since]);

  // The route that does issue a verification link: a signed-in web customer connects WhatsApp.
  async function webChat(who: ReturnType<typeof account>) {
    const slot = randomUUID();
    const visitor = browser(slot);
    const issued = await visitor.call({ action: 'issue', consent: true });
    const identified = await request({ action: 'customer-identify', installation, origin: siteOrigin }, { cookie: issued.set!, authorization: `Bearer ${bearer(who)}` });
    const web = browser(slot, [issued.set, identified.set].filter(Boolean).join('; '), who);
    const started = await web.call({ action: 'customer-start' });
    note({ step: 'customer web', identify: identified.status, start: started.status });

    return web;
  }

  it.each([true, false])('SF1 paired validates original composition ordinal before forwarding (signed %s)', async (signed) => {
    const web = signed ? await webChat(account()) : browser();
    if (!signed) {
      expect((await web.call({ action: 'issue', consent: true })).status).toBe(200);
    }
    const first = await web.say('Nothing to see here');

    expect(first.status).toBe(200);

    const page = await web.call({ action: signed ? 'customer-history' : 'history', revision: null, after: 0, read: null });
    const ordinal = page.body.messages.at(-1).ordinal;
    const input = {
      action: signed ? 'customer-send' : 'send',
      retry: randomUUID(),
      revision: page.body.revision,
      text: 'Nothing to see here',
      displayed: ordinal,
    };
    const before = core.length;
    for (const invalid of [0, 1.5, Number.MAX_SAFE_INTEGER + 1, null, '2']) {
      expect((await web.call({ ...input, composed_at_ordinal: invalid })).status).toBe(403);
    }

    expect(core).toHaveLength(before);
    expect((await web.call({ ...input, composed_at_ordinal: ordinal })).status).toBe(200);
    expect(core.slice(before).join()).toContain(`composed=${ordinal} `);
    expect(created).toHaveLength(0);
  });

  it('SF1 paired customer-send separates withdrawal review from fresh appointment approval', async () => {
    const web = await webChat(account());
    const restriction = 'Only if the consultation is free';
    const remove = 'Price no longer matters';
    extra[restriction] = {
      stage1: { ...decision('CORRECTION'), has_material_condition: true, condition_utterance: [restriction] },
      stage2: booking({}),
    };
    extra[remove] = {
      stage1: { ...decision('CORRECTION'), has_material_condition: true, withdraw_refs: [1], independent_draft: false },
      stage2: booking({}),
    };
    extra['Yes, remove it'] = {
      stage1: { ...decision('CONFIRM_ACTION'), withdraw_refs: [] },
      stage2: booking({}),
    };
    extra['Yes, remove that'] = {
      stage1: { ...decision('UNKNOWN'), withdraw_refs: [] },
      stage2: booking({}),
    };
    script();

    let previous: { ordinal: number; others: string } | undefined;
    const say = async (body: string, proof = true) => {
      const page = await web.call({ action: 'customer-history', revision: null, after: 0, read: null });
      const shown = page.body.messages.at(-1)?.ordinal;
      const continuous = previous !== undefined && previous.ordinal === shown;
      const sent = await web.call({
        action: 'customer-send',
        text: body,
        retry: randomUUID(),
        revision: page.body.revision,
        continuous,
        others: continuous ? previous?.others : undefined,
        displayed: shown,
        composed_at_ordinal: proof ? shown : undefined,
      });

      expect(sent.status).toBe(200);
      expect(sent.body.reply).toBeGreaterThan(0);

      previous = { ordinal: sent.body.reply, others: page.body.others };
      const result = await web.call({ action: 'customer-history', revision: null, after: 0, read: null });
      const answer = result.body.messages.find((m: { ordinal: number }) => m.ordinal === sent.body.reply)?.body;
      note({ channel: 'web', proof, continuous, ordinal: sent.body.reply, created: created.length });
      return answer as string;
    };

    let recap = await say(`Book a consultation on ${day} at 11:00`);
    if (recap.includes('What name')) {
      recap = await say('My name is Liz Stone');
    }

    expect(recap).toContain('Would you like me to go ahead?');
    expect(await say(restriction)).toContain('kept your restriction');
    expect(await say(remove)).toContain(restriction);
    expect(await say('Yes, remove that', false)).not.toContain('removed the restrictions');
    expect(await say(remove)).toContain('remove all restrictions');
    expect(await say('Yes, remove it')).toContain('removed the restrictions');
    expect(created).toHaveLength(0);
    expect(await bookings()).toHaveLength(0);
    expect(await say(`Book a consultation on ${day} at 15:00`)).toContain('Would you like me to go ahead?');

    await say('yes', false);

    expect(created).toHaveLength(0);
    expect(await bookings()).toHaveLength(0);

    await say('yes');

    expect(created).toHaveLength(1);

    const rows = await bookings();

    expect(rows).toHaveLength(1);
    expect(new Date(rows[0]!.starts_at).toISOString()).toBe(`${day}T15:00:00.000Z`);
  });

  async function verifyByWebJoin(wa: Awaited<ReturnType<typeof phone>>, first?: (web: Awaited<ReturnType<typeof webChat>>) => Promise<unknown>) {
    const who = account();
    const web = await webChat(who);
    // A link is only offered for a chat Core holds, so the web speaks first.
    if (first) {
      await first(web);
    } else {
      const turn = await web.say('Nothing to see here');

      expect(turn.status).toBe(200);
      expect(turn.reply).not.toBeNull();
    }

    const offer = await web.call({ action: 'link-whatsapp' });
    note({ step: 'customer web offer', offer: offer.body?.status });

    expect(offer.body?.status).toBe('return');

    const offered = await wa.say(waMessage(offer.body.url));
    const joined = await wa.say('join');
    const secret = secretIn([...offered, ...joined]);

    expect(secret, 'join of a signed-in web chat gave no verification link').toBeTruthy();

    const opened = await request({ action: 'link-open', secret }, {});
    const verified = await request({ action: 'link-verify', secret }, { authorization: `Bearer ${bearer(who)}` });
    note({ step: 'link-open/link-verify', open: opened.body, status: verified.status, result: verified.body?.status });

    expect(verified.body?.status).toBe('return');

    const replies = await wa.say(waMessage(verified.body.url));

    expect(replies.join()).toContain('continuing your web chat here');
    expect((await wa.grant()).binding).toBeTruthy();

    if (!first) {
      // The first message after moving a chat is answered with where the chat had got to.
      expect((await wa.say('Nothing to see here')).join()).toContain('Please send your reply again');
    }

    return { who, web };
  }

  async function bookOnWhatsapp(wa: Awaited<ReturnType<typeof phone>>, hour: string) {
    let replies = await wa.say(`Book a consultation on ${day} at ${hour}:00`);
    // A newer-reply notice means the message was not read; send it again.
    if (replies.join().includes('newer reply')) {
      replies = await wa.say(`Book a consultation on ${day} at ${hour}:00`);
    }
    if (replies.join().includes('What name')) {
      replies = await wa.say('My name is Liz Stone');
    }
    return wa.say('yes');
  }

  // Every request that could issue or return a checkout page.
  const recoveries = () => served.filter(item => /^POST bookings\/[^/]+\/payment-url/.test(item));
  const issuance = async () => (await bookings())[0]!.meta?.checkout_issuance;
  async function returnsToWhatsapp(wa: Awaited<ReturnType<typeof phone>>) {
    const issued = await issuance();

    expect(issued?.origin).toMatchObject({ installationId: wa.target.installationId, conversationId: (await wa.grant()).conversation });

    const back = await checkoutReturn(new Request(`http://localhost/api/checkout-return${new URL(issued.returnUrl).search}`));

    expect(await back.json()).toEqual({ href: 'https://wa.me/447700900123' });
  }

  it('6D-3: a WhatsApp-created booking keeps its origin and returns to WhatsApp', async () => {
    const wa = await phone('d3');
    await verifyByWebJoin(wa);
    const done = await bookOnWhatsapp(wa, '14');

    expect(done.join()).toMatch(URL_IN_REPLY);
    expect(await bookings()).toHaveLength(1);
    // Created from a chat whose turns never carried a contact number.
    expect(core.filter(item => item.includes('channel=whatsapp'))).not.toHaveLength(0);
    expect(core.filter(item => item.includes('phone=true'))).toEqual([]);
    expect(created).toHaveLength(1);

    note({ step: 'create body', keys: Object.keys(created[0]!) });
    await returnsToWhatsapp(wa);
  });

  it.runIf(linking)('6D-3: checkout unavailable at create, then recovery issues first and keeps the WhatsApp origin', async () => {
    const wa = await phone('d3-recover');
    await verifyByWebJoin(wa);
    stripe.down = 1000;
    const done = await bookOnWhatsapp(wa, '10');

    expect(done.join()).not.toMatch(URL_IN_REPLY);
    expect(await bookings()).toHaveLength(1);
    expect(await issuance()).toBeUndefined();

    stripe.down = 0;
    served.length = 0;
    const replies = await wa.say(askLink((await bookings())[0]!.code));

    expect(replies.join()).toMatch(URL_IN_REPLY);
    expect(recoveries()).toHaveLength(1);

    await returnsToWhatsapp(wa);
  });

  it.runIf(linking)('6D-2: a bound live chat gets the link by reference, the same as webchat', async () => {
    const wa = await phone('d2');
    // Booked and asked on webchat first, so both chats speak for the customer who owns the booking.
    let said = '';
    let onWeb: string | undefined;
    await verifyByWebJoin(wa, async (web) => {
      await web.say(`Book a consultation on ${day} at 11:00`);
      await web.say('My name is Liz Stone');
      await web.say('yes');
      said = askLink((await bookings())[0]!.code);
      served.length = 0;
      onWeb = (await web.say(said)).reply?.match(URL_IN_REPLY)?.[0];
    });

    expect(await bookings()).toHaveLength(1);
    expect(recoveries()).toHaveLength(1);
    expect(onWeb).toBeDefined();
    // The first message after moving a chat is answered with where the chat had got to.
    expect((await wa.say(said)).join()).toContain('Please send your reply again');

    served.length = 0;
    const replies = await wa.say(said);

    expect(recoveries()).toHaveLength(1);
    expect(replies.join().match(URL_IN_REPLY)?.[0]).toBe(onWeb);
  });

  it.runIf(linking)('6D-2: voice, attachment and a lapsed sign-in start no recovery', async () => {
    const wa = await phone('d2-shapes');
    const { who } = await verifyByWebJoin(wa);
    await bookOnWhatsapp(wa, '12');
    await db.rows('UPDATE bookings SET booking_code=\'PAY123\' WHERE organization_id=1 AND created_at > $1', [since]);
    askLink('PAY123');
    served.length = 0;
    core.length = 0;

    const heard = await wa.media('audio');

    expect(core.filter(item => item.startsWith('send-audio') && item.includes('authenticated=true'))).toHaveLength(1);
    expect(heard.join()).not.toMatch(URL_IN_REPLY);
    expect(recoveries()).toEqual([]);

    core.length = 0;
    const attached = await wa.media('image');

    expect(core).toEqual([]);
    expect(attached.join()).not.toMatch(URL_IN_REPLY);
    expect(recoveries()).toEqual([]);

    // The same words typed do reach recovery, so the refusals above are about the shape.
    expect((await wa.say(spoken)).join()).toMatch(URL_IN_REPLY);
    expect(recoveries()).toHaveLength(1);

    sessions.delete(who.session);
    served.length = 0;
    core.length = 0;
    const lapsed = await wa.say(spoken);

    expect(lapsed.join()).not.toMatch(URL_IN_REPLY);
    expect(core.filter(item => item.includes('authenticated=true'))).toEqual([]);
    expect(recoveries()).toEqual([]);
  });

  it.runIf(linking)('6D-2: an unverified chat and another customer get no link and start no recovery', async () => {
    const owner = await phone('d2-owner');
    await verifyByWebJoin(owner);
    await bookOnWhatsapp(owner, '13');
    const owned = (await bookings())[0]!;
    const said = askLink(owned.code);
    const stranger = await phone('d2-anonymous');
    served.length = 0;
    const anonymous = await stranger.say(said);

    expect(anonymous.join()).not.toMatch(URL_IN_REPLY);
    expect(recoveries()).toEqual([]);

    const other = await phone('d2-other');
    await verifyByWebJoin(other);
    // A booking of their own makes them an authenticated customer, so only ownership can refuse the reference.
    await bookOnWhatsapp(other, '09');
    const theirs = (await bookings())[1]!;

    expect(theirs.customer_id).not.toBe(owned.customer_id);

    served.length = 0;
    core.length = 0;
    const refused = await other.say(said);

    expect(core.filter(item => item.startsWith('send') && item.includes('authenticated=true'))).toHaveLength(1);
    expect(served).toContain(`GET customers/${theirs.customer_id}/financial-summary 200`);
    expect(served.join()).toContain(`GET bookings/${owned.code} 404`);
    expect(refused).toEqual([NO_LINK_SENT]);
    expect(settled).toBe('settled');
    expect(recoveries()).toEqual([]);

    // A reference that exists for nobody reads exactly the same.
    served.length = 0;

    expect(await other.say(askLink('NOPE99'))).toEqual([NO_LINK_SENT]);
    expect(served.join()).toContain('GET bookings/NOPE99 404');
    expect(settled).toBe('settled');
    expect(recoveries()).toEqual([]);

    // Their own reference still works, on the message after a refusal.
    served.length = 0;

    expect((await other.say(askLink(theirs.code))).join()).toMatch(URL_IN_REPLY);
    expect(recoveries()).toHaveLength(1);
  });

  it.runIf(linking)('6D-2: a refused reference does not leave a waiting recap approvable', async () => {
    const wa = await phone('d2-waiting');
    const { who } = await verifyByWebJoin(wa);
    const book = `Book a consultation on ${later} at 10:00`;
    let recap = (await wa.say(book)).join();
    if (recap.includes('What name')) {
      recap = (await wa.say('My name is Liz Stone')).join();
    }

    expect(recap).toContain('Would you like me to go ahead?');

    const before = (await bookings()).length;
    served.length = 0;

    expect(await wa.say(askLink('NOPE99'))).toEqual([NO_LINK_SENT]);
    expect(settled).toBe('settled');

    // Neither this "yes" nor the next approves what waited before the other question.
    for (let answer = 0; answer < 2; answer++) {
      const replies = await wa.say('yes');

      expect(await bookings(), replies.join()).toHaveLength(before);
    }

    // Asking again puts the terms again, and those can be approved.
    expect((await wa.say(book)).join()).toContain('Would you like me to go ahead?');
    expect(await bookings()).toHaveLength(before);

    await wa.say('yes');

    expect(await bookings()).toHaveLength(before + 1);

    // The same interruption on a signed-in web chat of this customer.
    const web = await webChat(who);
    let webRecap = (await web.say(`Book a consultation on ${later} at 11:00`)).reply;
    if (webRecap?.includes('What name')) {
      webRecap = (await web.say('My name is Liz Stone')).reply;
    }

    expect(webRecap).toContain('Would you like me to go ahead?');

    // Somebody else's reference and nobody's read the same here as on WhatsApp.
    const notTheirs = (await db.rows('SELECT booking_code AS code FROM bookings WHERE organization_id=1 AND customer_id<>$1 LIMIT 1', [(await bookings()).at(-1)!.customer_id]))[0]!.code;
    for (const code of [notTheirs, 'NOPE99']) {
      served.length = 0;
      const refused = await web.say(askLink(code));

      expect(served.join()).toContain(`GET bookings/${code} 404`);
      expect(refused, code).toMatchObject({ status: 200, reply: NO_LINK_SENT });
      expect(recoveries()).toEqual([]);
    }

    const answered = await web.say('yes');

    expect(await bookings(), answered.reply ?? '').toHaveLength(before + 1);
  });

  it.runIf(linking)('6D-2: cancel and reschedule still defer on WhatsApp', async () => {
    const wa = await phone('d2-defer');
    await verifyByWebJoin(wa);
    await bookOnWhatsapp(wa, '15');
    const before = (await bookings())[0]!;
    extra['Cancel my booking'] = about('CANCEL_BOOKING', { booking_id: before.code });
    extra['Move my booking'] = about('MODIFY_BOOKING', { booking_id: before.code, date: { start: day }, time: { start: '16:00' } });
    script();
    // Each is refused at once, so there is no confirmation to answer.
    for (const said of ['Cancel my booking', 'Move my booking']) {
      served.length = 0;
      const replies = await wa.say(said);

      expect(replies, said).toEqual([NO_CHANGES_HERE]);
      expect(served.filter(item => !item.startsWith('GET ') && item.includes('bookings')), said).toEqual([]);
    }

    expect((await bookings())[0]).toMatchObject({ status: before.status, starts_at: before.starts_at });
  });

  // The runner reads the flag, so this runs on its own with P4_LINK=0.
  it.runIf(linking)('6H: an unbound chat held by a flagged field verifies, continues on the web and books there', async () => {
    const wa = await phone('h');
    await flag(true);
    // Core keeps an organization's published fields for up to 60 seconds; earlier tests loaded the unpublished set.
    await new Promise(resolve => setTimeout(resolve, 61_000));
    const said = `Book a consultation on ${day} at 16:00`;
    // With a text field published, the stand-in NLU has to account for it on every message.
    extra['My name is Liz Stone'] = create({ entities: { customer_contact_name: 'Liz Stone' }, text_ownership: { customer_contact_name: 'REQUESTED_ANSWER' }, custom_evidence: [] });
    extra[said] = create({ entities: { service: 'Consultation' }, date: { start: day }, time: { start: '16:00' }, custom_evidence: [] });
    script();
    const untilLink = async () => {
      const replies: string[] = [];
      // The contact name is asked, or a catch-up notice sent, before the message is read.
      for (let turn = 0; turn < 3 && !replies.join().includes('Continue on the web'); turn++) {
        replies.push(...await wa.say(said));
      }
      return replies;
    };
    const linkIn = (replies: string[]) => replies.join('\n').match(/Continue on the web to finish: \S+\/chat\/link#([\w-]+)/)?.[1];

    const first = await untilLink();
    const proof = linkIn(first);

    expect(first.join()).toContain('I can’t collect that detail in this chat');
    expect(proof, 'an unbound chat was given no verification link').toBeTruthy();
    expect(first.join()).not.toMatch(/policy/i);

    const who = account();
    const verified = await request({ action: 'link-verify', secret: proof }, { authorization: `Bearer ${bearer(who)}` });
    note({ step: 'link-verify', status: verified.status, result: verified.body?.status });

    expect(verified.body?.status).toBe('return');

    await wa.say(waMessage(verified.body.url));

    expect((await wa.grant()).binding).toBeTruthy();

    const second = await untilLink();
    const onward = linkIn(second);

    expect(onward, 'the verified chat was given no web link').toBeTruthy();
    expect(second.join()).not.toMatch(/policy/i);

    const joined = await request({ action: 'link-join', secret: onward }, { authorization: `Bearer ${bearer(who)}` });
    note({ step: 'link-join', status: joined.status, result: joined.body?.status });

    expect(joined.body?.status).toBe('joined');
    expect(await bookings()).toHaveLength(0);

    const web = browser(joined.body.slot, joined.set, who);
    let answer = await web.say('My policy number is AB12');
    for (let turn = 0; turn < 4 && !(await bookings()).length; turn++) {
      const asked = answer.reply ?? '';
      answer = await web.say(asked.includes('go ahead') ? 'yes' : asked.includes('What name') ? 'My name is Liz Stone' : 'My policy number is AB12');
    }

    expect(await bookings()).toHaveLength(1);
    expect(JSON.stringify(created)).toContain('AB12');
  });

  it.runIf(!linking)('6D-2: with the flag off a bound live chat gets no link and starts no recovery', async () => {
    const wa = await phone('d2-off');
    await verifyByWebJoin(wa);
    await bookOnWhatsapp(wa, '09');
    const said = askLink((await bookings())[0]!.code);
    served.length = 0;
    core.length = 0;
    const replies = await wa.say(said);

    expect(core.filter(item => item.startsWith('send') && item.includes('authenticated=true'))).toHaveLength(1);
    expect(replies.join()).not.toMatch(URL_IN_REPLY);
    expect(recoveries()).toEqual([]);
  });
});
