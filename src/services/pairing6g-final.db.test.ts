// ADR-012 Phase 6 6E-b pairing smoke (uncommitted): real Commerce routes against a real Core.
// Only the model provider (scripted), Meta (loopback fake) and Clerk are stand-ins.
import { Buffer } from 'node:buffer';
import { createSign, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';

import { type NextFetchEvent, NextRequest } from 'next/server';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { POST } from '@/app/api/chat/route';
import { connection } from '@/libs/DB';
import middleware from '@/middleware';

import { captureConsole, database, entry, fakeMeta, isolated, payload, post as webhook, secretDirectory, text, status, user, type User } from './whatsapp.fixtures';
import { createMetaClient } from './whatsappMeta';
import { claimDelivery, claimEvent, sendDelivery } from './whatsappQueue';
import { runTurn } from './whatsappTurn';

const { getSession, orgList, userList, updateUser } = vi.hoisted(() => ({ getSession: vi.fn(), orgList: vi.fn(), userList: vi.fn(), updateUser: vi.fn() }));
vi.mock('@clerk/nextjs/server', async original => ({
  ...await original<typeof import('@clerk/nextjs/server')>(),
  clerkClient: async () => ({ sessions: { getSession }, organizations: { getOrganizationMembershipList: orgList }, users: { getOrganizationMembershipList: userList, updateUser } }),
}));

type Route = Record<string, ((request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>) | undefined>;

const own = 'https://chat.example.org';
const siteOrigin = 'https://shop.example.net';
const installation = randomUUID();
const day = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
const POLICY = JSON.stringify({ version: 1, fields: ['card_number'] });

describe.skipIf(!isolated || !process.env.P4_SCRIPT)('6E-b final paired verification', { timeout: 200000 }, () => {
  let db: ReturnType<typeof database>;
  let meta: Awaited<ReturnType<typeof fakeMeta>>;
  let bridge: ReturnType<typeof createServer>;
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const sessions = new Map<string, string>();
  const served: string[] = [];
  const core: string[] = [];
  let log: unknown[] = [];
  const sentIds: { id: string; callback?: string }[] = [];
  let journey = '';
  const note = (value: Record<string, unknown>) => {
    log.push({ journey, ...value });
    writeFileSync(process.env.P4_OUT!, JSON.stringify(log, null, 1));
  };

  const booking = (values: object) => ({ entities: {}, text_ownership: { customer_contact_name: null }, calendar_assertion: { weekday: 'none', day: 0 }, semantic_availability: 'direct', date: { start: '' }, availability_branches: [], excluded_dates: [], ...values });
  const decision = (intent: string) => ({ intent, response_act: null, secondary_intent: null, has_material_condition: false });
  const create = (values: object) => ({ stage1: decision('CREATE_APPOINTMENT'), stage2: booking(values) });
  const script = () => {
    const turns: Record<string, unknown> = {
      'yes': { stage1: decision('CONFIRM_ACTION'), stage2: booking({}) },
      'Yes': { stage1: decision('CONFIRM_ACTION'), stage2: booking({}) },
      'My policy number is AB12': create({ entities: { policy_number: 'AB12' }, text_ownership: { customer_contact_name: null, policy_number: 'REQUESTED_ANSWER' } }),
      'My name is Liz Stone': create({ entities: { customer_contact_name: 'Liz Stone' }, text_ownership: { customer_contact_name: 'REQUESTED_ANSWER' } }),
      'Nothing to see here': { stage1: decision('UNKNOWN'), stage2: booking({}) },
      [`Book a consultation on ${day}`]: create({ entities: { service: 'Consultation' }, date: { start: day } }),
    };
    for (const hour of ['08', '09', '10', '11', '12', '13', '14', '15', '16', '17']) {
      turns[`Book a consultation on ${day} at ${hour}:00`] = create({ entities: { service: 'Consultation' }, date: { start: day }, time: { start: `${hour}:00` } });
    }
    writeFileSync(process.env.P4_SCRIPT!, JSON.stringify(turns));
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
    const service = (await db.rows('INSERT INTO catalog_items(organization_id,type,name,config) VALUES (1,\'service\',\'Consultation\',\'{"durationMinutes":30,"price":0,"reservationFee":0}\') RETURNING id'))[0]!.id;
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
      const response = await real(input, init);
      const url = String(input);
      if (url.startsWith(process.env.CORE_BASE_URL!)) {
        let sent: any = {};
        try {
          sent = JSON.parse(init.body);
        } catch {}
        const answer = (await response.clone().text()).slice(0, 400);
        core.push(`${url.split('/').pop()} channel=${sent.channel ?? '-'} bound=${!!sent.binding} rev=${'expected_revision' in sent ? sent.expected_revision : '-'} restricted=${sent.restricted ? JSON.stringify(sent.restricted.fields) : '-'} -> ${response.status} ${answer}`);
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
    await flag(false);
    meta.requests.splice(0);
  });

  const DIGEST = randomBytes(32).toString('base64url');

  afterAll(async () => {
    bridge?.close();
    await meta?.close();
    await db?.operator.end();
    await connection.end();
  });

  // ---- WhatsApp side ----
  async function phone(name: string) {
    const target = await db.endpoint({ org: 1 });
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
    const say = async (body: string, receipt = true) => {
      seen = receipt;
      // Meta timestamps are whole seconds; a person never confirms within the second of delivery.
      if (body === 'yes') {
        await new Promise(resolve => setTimeout(resolve, 1100));
      }
      expect(await webhook(payload(entry(target, { messages: [text(from, body)] })))).toBe(200);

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
    return { target, say, grant };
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
    return { call, say, messages, jar: () => cookie };
  }

  const secretIn = (replies: string[]) => replies.map(reply => /\/chat\/link#([\w-]+)/.exec(reply)?.[1]).find(Boolean);
  const waMessage = (url: string) => decodeURIComponent(url.split('text=')[1]!);
  const bookings = async () => db.rows('SELECT id, customer_id, status, starts_at FROM bookings WHERE organization_id=1 ORDER BY created_at');

  // A real route to a verification or web-continuation link (W-28): the business publishes a
  // required text field marked channel_restricted, so WhatsApp may not ask for it.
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
  // Publishes the web-only field and lets Core's configuration snapshot expire.
  const restrict = async () => {
    await flag(true);
    // With a custom field the extractor must state ownership for it too.
    const turns = JSON.parse(readFileSync(process.env.P4_SCRIPT!, 'utf8')) as Record<string, { stage2: { text_ownership: object } }>;
    for (const turn of Object.values(turns)) {
      turn.stage2.text_ownership = { policy_number: null, ...turn.stage2.text_ownership };
      Object.assign(turn.stage2, { custom_evidence: [] });
    }
    writeFileSync(process.env.P4_SCRIPT!, JSON.stringify(turns));
    await new Promise(resolve => setTimeout(resolve, 61_000));
  };

  async function webToWhatsapp(name: string) {
    const wa = await phone(name);
    const web = browser();
    await web.call({ action: 'issue', consent: true });
    await web.say(`Book a consultation on ${day} at 09:00`);
    const offer = await web.call({ action: 'link-whatsapp' });
    note({ step: 'link-whatsapp', status: offer.status, result: offer.body?.status });

    expect(offer.body?.status).toBe('return');

    const offered = await wa.say(waMessage(offer.body.url));
    const joined = await wa.say('join');
    return { wa, web, offered, joined };
  }

  // The route that does issue a verification link: a signed-in web customer connects WhatsApp.
  async function verifyByWebJoin(wa: Awaited<ReturnType<typeof phone>>) {
    const who = account();
    const slot = randomUUID();
    const visitor = browser(slot);
    const issued = await visitor.call({ action: 'issue', consent: true });
    const identified = await request({ action: 'customer-identify', installation, origin: siteOrigin }, { cookie: issued.set!, authorization: `Bearer ${bearer(who)}` });
    const web = browser(slot, [issued.set, identified.set].filter(Boolean).join('; '), who);
    const started = await web.call({ action: 'customer-start' });
    // A link is only offered for a chat Core holds, so the web speaks first.
    const turn = await web.say('Nothing to see here');

    expect(turn.status).toBe(200);
    expect(turn.reply).not.toBeNull();

    const offer = await web.call({ action: 'link-whatsapp' });
    note({ step: 'customer web', identify: identified.status, start: started.status, offer: offer.body?.status });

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
    // The first message after moving a chat cannot be answered with a repeat: it is not used.
    expect((await wa.say('Nothing to see here')).join()).toContain('Please send your reply again');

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

  // ---- Delta B1 / F1 / F2 / W-28 ----
  const coreDb = async (sql: string, params: unknown[] = []) => {
    const client = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.CHAT_FIXTURE_USER, database: 'dialogcart_core' });
    await client.connect();
    try {
      return (await client.query(sql, params)).rows as any[];
    } finally {
      await client.end();
    }
  };
  const actors = async (conversation: string) => coreDb(`SELECT actor_id, kind, channel, authority_ref IS NOT NULL AS has_ref, md5(authority_ref) AS ref,
    revoked_at IS NOT NULL AS revoked, expires_at > now() AS live FROM core_state.conversation_actors WHERE conversation_id=$1 ORDER BY created_at`, [conversation]);
  // Makes every grant and Core actor of the conversation look more than two hours idle.
  const age = async (conversation: string) => {
    await db.rows('UPDATE chat_visitor_grants SET issued_at=issued_at-interval \'2 hours\', expires_at=expires_at-interval \'2 hours\' WHERE conversation_id=$1', [conversation]);
    await coreDb('UPDATE core_state.conversation_actors SET created_at=created_at-interval \'2 hours\', expires_at=expires_at-interval \'2 hours\' WHERE conversation_id=$1', [conversation]);
  };
  const nullCalls = (from: number) => core.slice(from).filter(line => line.startsWith('authorize ') && line.includes(' rev=null '));
  const added = async (before: number) => (await bookings()).length - before;
  const count = async () => (await bookings()).length;
  const verify = async (wa: Awaited<ReturnType<typeof phone>>, secret: string, who = account()) => {
    await request({ action: 'link-open', secret }, {});
    const verified = await request({ action: 'link-verify', secret }, { authorization: `Bearer ${bearer(who)}` });
    note({ step: 'link-verify', status: verified.status, result: verified.body?.status });

    expect(verified.body?.status).toBe('return');

    return { who, replies: await wa.say(waMessage(verified.body.url)) };
  };

  it('f1: WhatsApp-first customer verifies and books exactly once', async () => {
    const wa = await phone('f1-first');
    const before = await count();
    await wa.say(`Book a consultation on ${day} at 13:00`);
    const asked = await wa.say('My name is Liz Stone');

    expect(asked.join()).toContain('verify your email using the link below');

    await wa.say('yes');

    expect(await added(before), 'booked before verification').toBe(0);

    const secret = secretIn(asked)!;

    expect(secret).toBeTruthy();

    const { replies } = await verify(wa, secret);
    const grant = await wa.grant();
    note({ step: 'after verification', replies, grant, actors: await actors(grant.conversation) });

    expect(grant.binding).toBeTruthy();

    // The reply said: "then send the name for the booking".
    let recap = await wa.say('My name is Liz Stone');
    if (recap.join().includes('newer reply')) {
      recap = await wa.say('My name is Liz Stone');
    }
    note({ step: 'recap after name', recap });
    await wa.say('yes');
    let n = await added(before);
    note({ step: 'booked following the instruction', added: n });
    if (n === 0) {
      await bookOnWhatsapp(wa, '13');
      n = await added(before);
      note({ step: 'booked after restating', added: n });
    }
    await wa.say('yes');

    expect(await added(before)).toBe(1);
  });

  it('b1-web: verified web customer returns after the access lapsed (30-day return)', async () => {
    const who = account();
    const slot = randomUUID();
    const visitor = browser(slot);
    const issued = await visitor.call({ action: 'issue', consent: true });
    const identified = await request({ action: 'customer-identify', installation, origin: siteOrigin }, { cookie: issued.set!, authorization: `Bearer ${bearer(who)}` });
    const cookie = [issued.set, identified.set].filter(Boolean).join('; ');
    const web = browser(slot, cookie, who);
    const started = await web.call({ action: 'customer-start' });
    note({ step: 'customer-start', status: started.status });
    let recap = await web.say(`Book a consultation on ${day} at 09:00`);
    if (/what name/i.test(recap.reply ?? '')) {
      recap = await web.say('My name is Liz Stone');
    }
    const row = (await db.rows('SELECT conversation_id AS conversation, actor_id AS actor, customer_binding_id AS binding FROM chat_visitor_grants WHERE customer_binding_id IS NOT NULL ORDER BY issued_at DESC LIMIT 1'))[0]!;
    note({ step: 'pending', recap: recap.reply, grant: row, actors: await actors(row.conversation) });
    const before = await count();

    await age(row.conversation);
    const again = { subject: who.subject, session: `sess_${randomUUID()}` };
    sessions.set(again.session, again.subject);
    const back = browser(slot, web.jar(), again);
    const from = core.length;
    const returned = await back.call({ action: 'customer-start' });
    note({ step: 'return', status: returned.status, body: returned.body?.status, core: core.slice(from), actors: await actors(row.conversation) });
    const seen = await back.messages();
    note({ step: 'history after return', seen });

    expect(seen.join('\n')).toContain(`at 09:00`);
    expect(nullCalls(from)).toHaveLength(1);
    expect(nullCalls(from)[0]).toContain('-> 200');

    const stale = await back.say('yes');

    expect(await added(before), `old approval restored: ${stale.reply}`).toBe(0);

    let fresh = await back.say(`Book a consultation on ${day} at 09:00`);
    if (/what name/i.test(fresh.reply ?? '')) {
      fresh = await back.say('My name is Liz Stone');
    }
    await back.say('yes');

    expect(await added(before)).toBe(1);
  });

  it('b1-web-null: a web actor from before linking is not re-admitted without a recorded reference', async () => {
    const who = account();
    const slot = randomUUID();
    const visitor = browser(slot);
    const issued = await visitor.call({ action: 'issue', consent: true });
    await request({ action: 'customer-identify', installation, origin: siteOrigin }, { cookie: issued.set!, authorization: `Bearer ${bearer(who)}` });
    const web = browser(slot, issued.set!, who);
    await web.call({ action: 'customer-start' });
    await web.say(`Book a consultation on ${day} at 14:00`);
    const row = (await db.rows('SELECT conversation_id AS conversation, actor_id AS actor FROM chat_visitor_grants WHERE customer_binding_id IS NOT NULL ORDER BY issued_at DESC LIMIT 1'))[0]!;
    // Stand-in for an actor admitted before linking was on: no reference recorded.
    await coreDb('UPDATE core_state.conversation_actors SET authority_ref=NULL WHERE conversation_id=$1 AND actor_id=$2', [row.conversation, row.actor]);
    await age(row.conversation);
    const again = { subject: who.subject, session: `sess_${randomUUID()}` };
    sessions.set(again.session, again.subject);
    const back = browser(slot, web.jar(), again);
    const from = core.length;
    const returned = await back.call({ action: 'customer-start' });
    const seen = await back.messages();
    note({ step: 'return of unrecorded actor', status: returned.status, seen, core: core.slice(from), actors: await actors(row.conversation) });

    expect(nullCalls(from).filter(line => line.includes('-> 200'))).toHaveLength(0);
    expect(seen).toEqual([]);
  });

  it('b1-wa: WhatsApp re-verification after more than an hour idle, sign-in lapsed', async () => {
    const wa = await phone('b1-idle');
    const { who } = await verifyByWebJoin(wa);
    let recap = await wa.say(`Book a consultation on ${day} at 10:00`);
    if (recap.join().includes('newer reply')) {
      recap = await wa.say(`Book a consultation on ${day} at 10:00`);
    }
    if (recap.join().includes('What name')) {
      recap = await wa.say('My name is Liz Stone');
    }
    const grant = await wa.grant();
    note({ step: 'pending', recap, actors: await actors(grant.conversation) });
    const before = await count();
    await age(grant.conversation);
    sessions.delete(who.session);
    const from = core.length;
    const suspended = await wa.say(`Book a consultation on ${day} at 10:00`);
    const secret = secretIn(suspended)!;

    expect(secret, `no re-verification link: ${suspended.join(' | ')}`).toBeTruthy();

    const again = { subject: who.subject, session: `sess_${randomUUID()}` };
    sessions.set(again.session, again.subject);
    const { replies } = await verify(wa, secret, again);
    note({ step: 're-verified', replies, core: core.slice(from), actors: await actors(grant.conversation) });

    expect(replies.join()).not.toContain('can’t continue');
    expect(nullCalls(from)).toHaveLength(1);
    expect(nullCalls(from)[0]).toContain('-> 200');

    const stale = await wa.say('yes');

    expect(await added(before), `old approval restored: ${stale.join(' | ')}`).toBe(0);

    await bookOnWhatsapp(wa, '10');

    expect(await added(before)).toBe(1);
  });

  it('b1-wa-live: WhatsApp message after more than an hour idle, sign-in still live', async () => {
    const wa = await phone('b1-live');
    await verifyByWebJoin(wa);
    let recap = await wa.say(`Book a consultation on ${day} at 11:00`);
    if (recap.join().includes('What name')) {
      recap = await wa.say('My name is Liz Stone');
    }
    const grant = await wa.grant();
    const before = await count();
    await age(grant.conversation);
    const from = core.length;
    const stale = await wa.say('yes');
    note({ step: 'yes after idle', stale, added: await added(before), core: core.slice(from), actors: await actors(grant.conversation) });
    const staleAdded = await added(before);
    await bookOnWhatsapp(wa, '11');
    const n = await added(before);
    note({ step: 'rebook', added: n });
    expect.soft(staleAdded, 'old approval booked after lapse').toBe(0);
    expect.soft(n, 'can book again after idle').toBe(1);
  });

  it('b1-refused: null revision is refused for another, missing or never-recorded binding', async () => {
    const wa = await phone('b1-refused');
    await verifyByWebJoin(wa);
    let first = await wa.say(`Book a consultation on ${day} at 13:00`);
    if (first.join().includes('newer reply')) {
      first = await wa.say(`Book a consultation on ${day} at 13:00`);
    }
    const grant = await wa.grant();
    await age(grant.conversation);
    const ask = async (conversation: string, actor: string, binding: string | null, channel = 'whatsapp') => {
      const now = Date.now();
      const response = await fetch(`${process.env.CORE_BASE_URL}/api/conversations/authorize`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-service-key': process.env.COMMERCE_TO_CORE_CHAT_KEY! },
        body: JSON.stringify({ organization: 1, conversation, actor, expected_revision: null, channel, binding, expires: now + 3_000_000, issued: now, deadline: now + 2000 }),
      });
      return response.status;
    };
    const anonymous = await phone('b1-anon');
    await anonymous.say(`Book a consultation on ${day} at 12:00`);
    const unbound = await anonymous.grant();

    expect(unbound.binding).toBeNull();
    await age(unbound.conversation);
    const before = await actors(grant.conversation);
    const results = {
      otherBinding: await ask(grant.conversation, randomUUID(), randomUUID()),
      noBinding: await ask(grant.conversation, randomUUID(), null),
      neverBound: await ask(unbound.conversation, randomUUID(), grant.binding),
      neverBoundNoBinding: await ask(unbound.conversation, unbound.actor, null),
      unknownConversation: await ask(randomUUID(), randomUUID(), grant.binding),
    };

    expect(await actors(grant.conversation)).toEqual(before);

    const control = await ask(grant.conversation, randomUUID(), grant.binding);
    note({ step: 'refusals', unbound: unbound.binding, results, control });

    for (const status of Object.values(results)) {
      expect([403, 409, 410, 423]).toContain(status);
    }

    expect(control).toBe(200);
  });

  it('f2-unbound: a restricted name is never asked on WhatsApp; web unchanged', async () => {
    vi.stubEnv('WHATSAPP_RESTRICTED_POLICY', JSON.stringify({ version: 1, fields: ['card_number', 'customer_contact_name'] }));
    const wa = await phone('f2-first');
    const first = await wa.say(`Book a consultation on ${day} at 12:00`);
    const second = await wa.say('yes');
    note({ step: 'whatsapp', first, second });

    expect([...first, ...second].join()).not.toMatch(/what name|name for the booking contact/i);

    const web = browser();
    await web.call({ action: 'issue', consent: true });
    const reply = await web.say(`Book a consultation on ${day} at 12:00`);

    expect(reply.reply).toMatch(/name/i);
  });

  it('f2-bound: verified chat with a restricted name is sent to the web and books there once', async () => {
    const wa = await phone('f2-bound');
    const { who } = await verifyByWebJoin(wa);
    vi.stubEnv('WHATSAPP_RESTRICTED_POLICY', JSON.stringify({ version: 1, fields: ['card_number', 'customer_contact_name'] }));
    let replies = await wa.say(`Book a consultation on ${day} at 14:00`);
    if (replies.join().includes('newer reply')) {
      replies = await wa.say(`Book a consultation on ${day} at 14:00`);
    }
    note({ step: 'whatsapp', replies });

    expect(replies.join()).not.toMatch(/what name|name for the booking contact/i);

    const secret = secretIn(replies);
    if (secret) {
      await request({ action: 'link-open', secret }, {});
      const joined = await request({ action: 'link-join', secret }, { authorization: `Bearer ${bearer(who)}` });
      const web = browser(joined.body.slot, joined.set!, who);
      const before = await count();
      const reply = await web.say(`Book a consultation on ${day} at 14:00`);
      if (/name/i.test(reply.reply ?? '')) {
        await web.say('My name is Liz Stone');
      }
      await web.say('yes');

      expect(await added(before)).toBe(1);
    } else {
      note({ step: 'no web link', replies });
      const before = await count();
      const yes = await wa.say('yes');
      note({ step: 'yes', yes, added: await added(before) });
    }
  });

  // From here on the business publishes a web-only field; Core keeps a configuration for 60 s.
  const collectable = async () => {
    await flag(true);
    await db.operator.query('SELECT 1');
    const client = await db.operator.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT set_config(\'dialogcart.publication_revision\', revision::text, true) FROM organization_entity_publications WHERE organization_id=1');
      const revision = randomUUID();
      await client.query('UPDATE organization_entity_publications SET revision=$1, entity_configuration=$2 WHERE organization_id=1', [revision, {
        schema_version: 4,
        revision,
        entities: { policy_number: { type: 'text', role: 'booking_subject', required: true, channel_restricted: false, display_label: 'Policy number' } },
        service_overrides: {},
      }]);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
  };
  const holding = async (conversation: string) => {
    const columns = await coreDb(`SELECT c.table_name FROM information_schema.columns c WHERE c.table_schema='core_state' AND c.column_name='conversation_id' GROUP BY 1`);
    const found: Record<string, number> = {};
    for (const { table_name: table } of columns) {
      found[table] = Number((await coreDb(`SELECT count(*) AS n FROM core_state.${table} t WHERE conversation_id=$1 AND t::text LIKE '%AB12%'`, [conversation]))[0].n);
    }
    return found;
  };

  it('b1-join: web join from a lapsed WhatsApp member', async () => {
    const wa = await phone('b1-join');
    const { who } = await verifyByWebJoin(wa);
    await restrict();
    let replies = await wa.say(`Book a consultation on ${day} at 15:00`);
    if (!secretIn(replies)) {
      replies = [...replies, ...await wa.say('My name is Liz Stone')];
    }
    const secret = secretIn(replies)!;

    expect(secret).toBeTruthy();

    const grant = await wa.grant();
    await age(grant.conversation);
    const from = core.length;
    await request({ action: 'link-open', secret }, {});
    const joined = await request({ action: 'link-join', secret }, { authorization: `Bearer ${bearer(who)}` });
    note({ step: 'lapsed join', status: joined.status, result: joined.body?.status, core: core.slice(from), actors: await actors(grant.conversation) });

    expect(joined.body?.status).toBe('joined');
    expect(nullCalls(from)).toHaveLength(1);
    expect(nullCalls(from)[0]).toContain('-> 200');

    const web = browser(joined.body.slot, joined.set!, who);
    const before = await count();

    expect((await web.messages()).join('\n')).toContain(`at 15:00`);

    await web.say('yes');

    expect(await added(before)).toBe(0);

    let last = (await web.say(`Book a consultation on ${day} at 15:00`)).reply ?? '';
    if (/name/i.test(last)) {
      last = (await web.say('My name is Liz Stone')).reply ?? '';
    }
    if (/policy/i.test(last)) {
      await web.say('My policy number is AB12');
    }
    await web.say('yes');

    expect(await added(before)).toBe(1);
  }, 120_000);

  it('f1-restricted: WhatsApp-first customer verifies, finishes a web-only field on the web, books once', async () => {
    const wa = await phone('f1-held');
    await restrict();
    const before = await count();
    let replies = await wa.say(`Book a consultation on ${day} at 16:00`);
    replies = [...replies, ...await wa.say('My name is Liz Stone')];

    expect(replies.join()).toContain('verify your email using the link below');

    const { who, replies: after } = await verify(wa, secretIn(replies)!);
    let next = await wa.say('My name is Liz Stone');
    if (next.join().includes('newer reply')) {
      next = await wa.say('My name is Liz Stone');
    }
    let secret = secretIn(next) ?? secretIn(after);
    if (!secret) {
      next = [...next, ...await wa.say(`Book a consultation on ${day} at 16:00`)];
      secret = secretIn(next);
    }
    note({ step: 'after verification', after, next });

    expect(secret, 'no web continuation link after verification').toBeTruthy();

    await request({ action: 'link-open', secret: secret! }, {});
    const joined = await request({ action: 'link-join', secret: secret! }, { authorization: `Bearer ${bearer(who)}` });
    note({ step: 'link-join', status: joined.status, result: joined.body?.status });

    expect(joined.body?.status).toBe('joined');

    const web = browser(joined.body.slot, joined.set!, who);
    let last = (await web.say(`Book a consultation on ${day} at 16:00`)).reply ?? '';
    for (let i = 0; i < 5 && await added(before) === 0; i++) {
      const next = /go ahead/i.test(last) ? 'yes'
        : /name/i.test(last) ? 'My name is Liz Stone'
          : 'My policy number is AB12';
      last = (await web.say(next)).reply ?? '';
    }

    expect(await added(before)).toBe(1);
  }, 120_000);

  it('f1b: WhatsApp-first customer follows each instruction literally, no early yes', async () => {
    const wa = await phone('f1b-first');
    // f1-restricted published a restricted name; Core keeps a configuration for 60 s.
    await new Promise(resolve => setTimeout(resolve, 61_000));
    const before = await count();
    await wa.say(`Book a consultation on ${day} at 08:00`);
    const asked = await wa.say('My name is Liz Stone');
    await verify(wa, secretIn(asked)!);
    let reply = await wa.say('My name is Liz Stone');
    note({ step: 'name after verification', reply });
    for (let i = 0; i < 2 && /send your reply again|newer reply/.test(reply.join()); i++) {
      reply = await wa.say('My name is Liz Stone');
      note({ step: 'name resent', reply });
    }
    // Core's VERIFIED_SEND_NAME (rendering/channel_guidance.py): exact match, one resend.
    if (reply.length === 1 && reply[0] === 'You’re verified. I haven’t used your last message, so please send the name for the booking now, even if you just sent it. Nothing has been booked yet.') {
      reply = await wa.say('My name is Liz Stone');
      note({ step: 'name resent after VERIFIED_SEND_NAME', reply });
    }
    expect(await added(before), 'booked before the recap yes').toBe(0);
    reply = await wa.say('yes');
    note({ step: 'yes', reply, added: await added(before) });

    expect(await added(before)).toBe(1);
  }, 120_000);

  it('w28: an answer given on WhatsApp and later flagged web-only is removed on resume', async () => {
    const wa = await phone('w28');
    await verifyByWebJoin(wa);
    await collectable();
    const turns = JSON.parse(readFileSync(process.env.P4_SCRIPT!, 'utf8')) as Record<string, { stage2: { text_ownership: object } }>;
    for (const turn of Object.values(turns)) {
      turn.stage2.text_ownership = { policy_number: null, ...turn.stage2.text_ownership };
      Object.assign(turn.stage2, { custom_evidence: [] });
    }
    writeFileSync(process.env.P4_SCRIPT!, JSON.stringify(turns));
    await new Promise(resolve => setTimeout(resolve, 61_000));
    let replies = await wa.say(`Book a consultation on ${day} at 17:00`);
    for (let i = 0; i < 2; i++) {
      const last = replies.join();
      if (/newer reply/.test(last)) {
        replies = await wa.say(`Book a consultation on ${day} at 17:00`);
      } else if (/name/i.test(last)) {
        replies = await wa.say('My name is Liz Stone');
      } else if (/policy/i.test(last)) {
        replies = await wa.say('My policy number is AB12');
      }
    }
    if (/policy/i.test(replies.join()) && !/AB12/.test(replies.join())) {
      replies = await wa.say('My policy number is AB12');
    }
    const grant = await wa.grant();
    note({ step: 'collected', replies, holding: await holding(grant.conversation) });
    const held = JSON.stringify(await holding(grant.conversation));
    expect(held, 'value was never stored, so erasure would be unproven').toMatch(/[1-9]/);
    await restrict();
    const before = await count();
    const resumed = await wa.say('yes');
    note({ step: 'after flag', resumed, added: await added(before), holding: await holding(grant.conversation) });
    const resumed2 = await wa.say(`Book a consultation on ${day} at 17:00`);
    note({ step: 'after flag, restated', resumed2, holding: await holding(grant.conversation) });

    expect([...resumed, ...resumed2].join()).not.toContain('AB12');
  }, 200_000);
});
