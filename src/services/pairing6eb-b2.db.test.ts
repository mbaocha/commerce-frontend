// ADR-012 Phase 6 6E-b B2 paired verification: real Commerce routes against a real Core.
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

import { captureConsole, database, entry, fakeMeta, isolated, payload, post as webhook, secretDirectory, status, text, type User, user } from './whatsapp.fixtures';
import { createMetaClient } from './whatsappMeta';
import { claimDelivery, claimEvent, sendDelivery } from './whatsappQueue';
import { runTurn } from './whatsappTurn';

const { getSession, getSessionList, orgList, userList, updateUser } = vi.hoisted(() => ({ getSession: vi.fn(), getSessionList: vi.fn(), orgList: vi.fn(), userList: vi.fn(), updateUser: vi.fn() }));
vi.mock('@clerk/nextjs/server', async original => ({
  ...await original<typeof import('@clerk/nextjs/server')>(),
  clerkClient: async () => ({ sessions: { getSession, getSessionList }, organizations: { getOrganizationMembershipList: orgList }, users: { getOrganizationMembershipList: userList, updateUser } }),
}));

type Route = Record<string, ((request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>) | undefined>;

const own = 'https://chat.example.org';
const siteOrigin = 'https://shop.example.net';
const installation = randomUUID();
const day = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
const POLICY = JSON.stringify({ version: 1, fields: ['card_number'] });

describe.skipIf(!isolated || !process.env.P4_SCRIPT)('6E-b B2: no approval survives a lapse', { timeout: 200000 }, () => {
  let db: ReturnType<typeof database>;
  let meta: Awaited<ReturnType<typeof fakeMeta>>;
  let bridge: ReturnType<typeof createServer>;
  // Stands for Commerce's organization read being unavailable to Core.
  let organizationDown = false;
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const sessions = new Map<string, string>();
  const served: string[] = [];
  const core: string[] = [];
  const log: unknown[] = [];
  const sentIds: { id: string; callback?: string }[] = [];
  const DIGEST = randomBytes(32).toString('base64url');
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
      'Nothing to see here': { stage1: decision('UNKNOWN'), stage2: booking({}) },
      'My policy number is AB12': create({ entities: { policy_number: 'AB12' }, text_ownership: { customer_contact_name: null, policy_number: 'REQUESTED_ANSWER' } }),
      'My name is Liz Stone': create({ entities: { customer_contact_name: 'Liz Stone' }, text_ownership: { customer_contact_name: 'REQUESTED_ANSWER' } }),
      [`Book a consultation on ${day}`]: create({ entities: { service: 'Consultation' }, date: { start: day } }),
    };
    for (const hour of ['08', '09', '10', '11', '12', '13', '14', '15', '16', '17']) {
      turns[`Book a consultation on ${day} at ${hour}:00`] = create({ entities: { service: 'Consultation' }, date: { start: day }, time: { start: `${hour}:00` } });
    }
    writeFileSync(process.env.P4_SCRIPT!, JSON.stringify(turns));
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
      } else if (organizationDown && /^\/api\/internal\/organizations\/\d+\/details$/u.test(url.pathname)) {
        response = new Response(null, { status: 503 });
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
    // Newest first, a page at a time.
    getSessionList.mockImplementation(async ({ userId, limit, offset }: { userId: string; limit: number; offset: number }) => ({
      data: [...sessions].filter(([, subject]) => subject === userId).reverse().slice(offset, offset + limit)
        .map(([id]) => ({ id, status: 'active', userId, expireAt: Date.now() + 3_600_000, abandonAt: Date.now() + 3_600_000 })),
    }));
    getSessionList.mockClear();
    await db.clear();
    await db.rows('DELETE FROM chat_usage');
    // Each test books the same hours again.
    await db.rows('DELETE FROM bookings WHERE organization_id=1');
    await flag(false);
    meta.requests.splice(0);
  });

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
    const offered: { id: string; title: string }[] = [];
    const flush = async () => {
      const client = createMetaClient({ baseUrl: meta.url, timeoutMs: 1000 });
      for (let claim = await claimDelivery(); claim; claim = await claimDelivery()) {
        await sendDelivery(claim, client);
      }
      const receipts = sentIds.splice(0);
      if (seen && receipts.length) {
        expect(await webhook(payload(entry(target, { statuses: receipts.map(item => status(item.id, 'delivered', item.callback)) })))).toBe(200);
      }
      offered.push(...meta.requests.flatMap(request => request.body.interactive?.action?.buttons?.map((button: any) => button.reply) ?? []));
      return meta.requests.splice(0).map(request => (request.body.text?.body ?? request.body.interactive?.body?.text) as string).filter(body => body !== 'the notice');
    };
    const say = async (body: string | { id: string; title: string }, receipt = true) => {
      seen = receipt;
      // Meta timestamps are whole seconds; a person never confirms within the second of delivery.
      if (body === 'yes' || typeof body !== 'string') {
        await new Promise(resolve => setTimeout(resolve, 1100));
      }
      const inbound = typeof body === 'string' ? text(from, body) : { ...text(from, 'x'), type: 'interactive', text: undefined, interactive: { type: 'button_reply', button_reply: body } };

      expect(await webhook(payload(entry(target, { messages: [inbound] })))).toBe(200);

      const before = core.length;
      const beforeServed = served.length;
      let result = 'released';
      for (let attempt = 0; attempt < 3 && result === 'released'; attempt++) {
        await db.rows('UPDATE whatsapp_events SET available_at=clock_timestamp() - interval \'1 second\'');
        const claim = await claimEvent();
        result = claim ? await runTurn(claim) : 'none';
      }
      const replies = await flush();
      const said = typeof body !== 'string' ? `tap ${body.title}` : body.startsWith('DCLINK1') ? 'DCLINK1 <secret>' : body;
      note({ channel: 'whatsapp', said, result, receipts: seen, replies: replies.map(reply => reply?.replace(/#[\w-]+/, '#<secret>').replace(/DCLINK1%20[\w-]+/, 'DCLINK1%20<secret>')), core: core.slice(before), served: served.slice(beforeServed) });
      return replies;
    };
    const grant = async () => (await db.rows(`SELECT conversation_id AS conversation, actor_id AS actor, customer_binding_id AS binding
      FROM chat_visitor_grants WHERE thread_id IS NOT NULL AND installation_id=$1 AND revoked_at IS NULL ORDER BY issued_at DESC LIMIT 1`, [target.installationId]))[0]!;
    return { target, say, grant, buttons: () => offered };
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
    // The first message after moving a chat is answered with where the chat had got to.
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
  // ---- B2: nothing approved before a re-verification after a lapse may commit ----
  type Who = ReturnType<typeof account>;
  type Phone = Awaited<ReturnType<typeof phone>>;
  const fresh = (who: Who) => {
    const again = { subject: who.subject, session: `sess_${randomUUID()}` };
    sessions.set(again.session, again.subject);
    return again;
  };
  async function signedIn() {
    const who = account();
    const slot = randomUUID();
    const visitor = browser(slot);
    const issued = await visitor.call({ action: 'issue', consent: true });
    const identified = await request({ action: 'customer-identify', installation, origin: siteOrigin }, { cookie: issued.set!, authorization: `Bearer ${bearer(who)}` });
    const web = browser(slot, [issued.set, identified.set].filter(Boolean).join('; '), who);
    await web.call({ action: 'customer-start' });
    return { who, slot, web };
  }
  const webRecap = async (web: ReturnType<typeof browser>, hour: string) => {
    let recap = await web.say(`Book a consultation on ${day} at ${hour}:00`);
    if (/what name/i.test(recap.reply ?? '')) {
      recap = await web.say('My name is Liz Stone');
    }

    expect(recap.reply).toContain('Would you like me to go ahead?');
  };
  const waRecap = async (wa: Phone, hour: string) => {
    let recap = await wa.say(`Book a consultation on ${day} at ${hour}:00`);
    // A newer reply WhatsApp has not seen is never repeated there (6F-2): the message is not used.
    if (recap.join().includes('newer reply') || recap.join().includes('can’t repeat the last message')) {
      recap = await wa.say(`Book a consultation on ${day} at ${hour}:00`);
    }
    if (recap.join().includes('What name')) {
      recap = await wa.say('My name is Liz Stone');
    }

    expect(recap.join()).toContain('Would you like me to go ahead?');
  };
  const conversationOf = async () => (await db.rows('SELECT conversation_id AS conversation, actor_id AS actor FROM chat_visitor_grants WHERE customer_binding_id IS NOT NULL ORDER BY issued_at DESC LIMIT 1'))[0]!;
  // What Core itself holds: 'pending' while the recap's approval could still be given.
  const sessionOf = async (conversation: string) => {
    const [row] = await coreDb('SELECT payload::text AS payload FROM core_state.sessions WHERE user_id=$1', [`web-${conversation}`]);
    return JSON.parse(row.payload);
  };
  const approvalState = async (conversation: string) => (await sessionOf(conversation)).confirmation_state ?? null;
  // The first message after verifying may be answered with "Where we were ... send your reply again",
  // which shows the recap once more. The customer's answer to that is the approval that counts.
  const approve = async (wa: Phone) => {
    let replies = await wa.say('yes');
    if (replies.join().includes('send your reply again')) {
      replies = await wa.say('yes');
    }
    return replies;
  };
  // The sign-in lapses (grants and Core leases stay well inside the hour); WhatsApp verifies again.
  const reverify = async (wa: Phone, who: Who) => {
    sessions.delete(who.session);
    const suspended = await wa.say('yes');
    const secret = secretIn(suspended)!;

    expect(secret, `no re-verification link: ${suspended.join(' | ')}`).toBeTruthy();

    const { replies } = await verify(wa, secret, fresh(who));

    expect(replies.join()).not.toContain('can’t continue');
  };

  // A create recap carries one Confirm button. Core is told which reply was tapped, so only a tap on
  // the current recap approves it.
  it('r-wa-tap: a tap on a lapsed recap books nothing, and a tap on the current one books once', async () => {
    vi.stubEnv('WHATSAPP_NATIVE_INTERACTIONS', '1');
    const wa = await phone('r-tap');
    const { who } = await verifyByWebJoin(wa);
    const seen = wa.buttons().length;
    await waRecap(wa, '10');
    const [old, ...rest] = wa.buttons().slice(seen);
    note({ step: 'buttons', offered: wa.buttons().slice(seen) });

    expect(old?.title).toBe('Confirm appointment');
    expect(rest).toEqual([]);
    expect(await approvalState((await wa.grant()).conversation)).toBe('pending');

    const before = await count();
    await reverify(wa, who);

    expect(await approvalState((await wa.grant()).conversation), 'the approval survived the lapse').not.toBe('pending');

    const tapped = await wa.say(old!);

    expect(await added(before), `tap committed: ${tapped.join(' | ')}`).toBe(0);

    const stale = await approve(wa);

    expect(await added(before), `old approval committed: ${stale.join(' | ')}`).toBe(0);

    const offered = wa.buttons().length;
    await waRecap(wa, '10');
    const current = wa.buttons().slice(offered).at(-1)!;

    expect(current?.title).toBe('Confirm appointment');

    const confirmed = await wa.say(current);

    expect(await added(before), `tap did not book: ${confirmed.join(' | ')}`).toBe(1);

    await wa.say(current);

    expect(await added(before)).toBe(1);
  });

  it('r-wa-typed: typed yes after WhatsApp re-verification, recap also displayed on web', async () => {
    const wa = await phone('r-typed');
    const { who, web } = await signedIn();
    await webRecap(web, '09');
    const offer = await web.call({ action: 'link-whatsapp' });
    const joining = [...await wa.say(waMessage(offer.body.url)), ...await wa.say('join')];
    await verify(wa, secretIn(joining)!, who);
    await waRecap(wa, '10');
    const started = await web.call({ action: 'customer-start' });
    note({ step: 'web reload', status: started.status, messages: await web.messages() });

    expect((await web.messages()).join('\n')).toContain('Would you like me to go ahead?');

    expect(await approvalState((await wa.grant()).conversation)).toBe('pending');

    const before = await count();
    await reverify(wa, who);

    expect(await approvalState((await wa.grant()).conversation), 'the approval survived the lapse').not.toBe('pending');

    const stale = await approve(wa);

    expect(await added(before), `old approval committed: ${stale.join(' | ')}`).toBe(0);

    await waRecap(wa, '10');
    await wa.say('yes');

    expect(await added(before)).toBe(1);
  });

  it('r-web: typed yes after a web return within the lease', async () => {
    const { who, slot, web } = await signedIn();
    await webRecap(web, '09');
    const before = await count();
    sessions.delete(who.session);
    const back = browser(slot, web.jar(), fresh(who));
    const from = core.length;
    const returned = await back.call({ action: 'customer-start' });
    note({ step: 'return', status: returned.status, core: core.slice(from) });

    expect((await back.messages()).join('\n')).toContain('at 09:00');

    const stale = await back.say('yes');

    expect(await added(before), `old approval committed: ${stale.reply}`).toBe(0);

    await webRecap(back, '09');
    await back.say('yes');

    expect(await added(before)).toBe(1);
  });

  it('r-guest: a WhatsApp thread joined as a guest verifies after the web sign-in lapsed', async () => {
    const wa = await phone('r-guest');
    const who = account();
    const slot = randomUUID();
    const visitor = browser(slot);
    const issued = await visitor.call({ action: 'issue', consent: true });
    await visitor.say(`Book a consultation on ${day} at 09:00`);
    const offer = await visitor.call({ action: 'link-whatsapp' });
    await wa.say(waMessage(offer.body.url));
    await wa.say('join');
    const unbound = await wa.grant();

    expect(unbound.binding).toBeNull();

    const identified = await request({ action: 'customer-identify', installation, origin: siteOrigin }, { cookie: visitor.jar(), authorization: `Bearer ${bearer(who)}` });
    const web = browser(slot, [visitor.jar() || issued.set, identified.set].filter(Boolean).join('; '), who);
    await web.call({ action: 'customer-start' });

    expect((await conversationOf()).conversation).toBe(unbound.conversation);

    await webRecap(web, '10');

    expect(await approvalState(unbound.conversation)).toBe('pending');

    const before = await count();
    const from = core.length;
    await reverify(wa, who);

    expect(await approvalState((await wa.grant()).conversation), 'the approval survived the lapse').not.toBe('pending');

    note({ step: 'guest verified', grant: await wa.grant(), core: core.slice(from), actors: await actors(unbound.conversation) });

    expect((await wa.grant()).conversation).toBe(unbound.conversation);

    const stale = await approve(wa);

    expect(await added(before), `old approval committed: ${stale.join(' | ')}`).toBe(0);

    await waRecap(wa, '10');
    await wa.say('yes');

    expect(await added(before)).toBe(1);
  });

  // Real chat cannot create these (capability flags off): a schema-valid approval is stored in place of
  // the recap's, as Core's own test_a_return_never_restores_a_cancel_or_move_approval does.
  const otherApproval = async (conversation: string, kind: string) => {
    const session = await sessionOf(conversation);
    return (kind === 'cancellation' ? session.pending_cancellation : session.reschedule?.pending_confirmation) ?? null;
  };
  const holdOtherApproval = async (conversation: string, kind: string) => {
    const held = (names: string, values: object = {}) => ({ ...Object.fromEntries(names.split(' ').map(name => [name, 'x'])), ...values });
    const session = await sessionOf(conversation);
    session.confirmation_state = session.metadata.artifacts.confirmation = null;
    if (kind === 'cancellation') {
      session.pending_cancellation = held('operation_id organization_id customer_id appointment_id provider appointment_fingerprint eligibility_hash created_at expires_at', { status: 'PENDING_CONFIRMATION' });
    } else {
      const bound = 'organization_id customer_id appointment_id booking_code';
      session.reschedule = {
        ...session.reschedule,
        target: held(`${bound} service_id starts_at ends_at duration_minutes timezone provider_revision appointment_fingerprint authorized_at expires_at`, { snapshot: held(bound) }),
        proposal: held('timezone proposal_fingerprint updated_at new_starts_at date'),
        availability: held('target_fingerprint target_provider_revision proposal_fingerprint provider_fingerprint search_date timezone expected_revision duration_minutes presentation generated_at created_at expires_at', { available_slots: [], selected_offer: { availability_fingerprint: 'x' } }),
        pending_confirmation: held(`${bound} operation_id expected_provider_revision old_starts_at old_ends_at old_appointment_fingerprint new_starts_at new_ends_at proposal_fingerprint provider_availability_fingerprint selected_slot_fingerprint service_id duration_minutes timezone created_at expires_at`, { operation_type: 'RESCHEDULE_APPOINTMENT', status: 'PENDING_CONFIRMATION' }),
      };
    }
    await coreDb('UPDATE core_state.sessions SET payload=$2 WHERE user_id=$1', [`web-${conversation}`, JSON.stringify(session)]);
  };

  it.each(['cancellation', 'reschedule'])('r-other-web: a pending %s is retired by a web return', async (kind) => {
    const { who, slot, web } = await signedIn();
    await webRecap(web, '09');
    const { conversation } = await conversationOf();
    await holdOtherApproval(conversation, kind);

    expect(await otherApproval(conversation, kind)).toBeTruthy();

    sessions.delete(who.session);
    const back = browser(slot, web.jar(), fresh(who));
    await back.call({ action: 'customer-start' });

    expect(await otherApproval(conversation, kind)).toBeNull();
    expect((await back.messages()).join('\n')).toContain('at 09:00');
  });

  it.each(['cancellation', 'reschedule'])('r-other-wa: a pending %s is retired by WhatsApp re-verification', async (kind) => {
    const wa = await phone(`r-other-${kind}`);
    const { who } = await verifyByWebJoin(wa);
    await waRecap(wa, '09');
    const { conversation } = await wa.grant();
    await holdOtherApproval(conversation, kind);

    expect(await otherApproval(conversation, kind)).toBeTruthy();

    await reverify(wa, who);

    expect(await otherApproval(conversation, kind)).toBeNull();
  });

  it('c-live: joining while signed in keeps the approval, and either channel may give it', async () => {
    const wa = await phone('c-live');
    const { who, web } = await signedIn();
    await webRecap(web, '09');
    const before = await count();
    const from = core.length;
    const offer = await web.call({ action: 'link-whatsapp' });
    const joining = [...await wa.say(waMessage(offer.body.url)), ...await wa.say('join')];
    await verify(wa, secretIn(joining)!, who);
    let approved = await approve(wa);
    if (approved.join().includes('check these details first')) {
      approved = await wa.say('yes');
    }

    expect(await added(before), `live approval lost: ${approved.join(' | ')}`).toBe(1);
    expect(nullCalls(from)).toHaveLength(0);

    await waRecap(wa, '11');
    await web.call({ action: 'customer-start' });

    expect((await web.messages()).join('\n')).toContain('at 11:00');

    await web.say('yes');

    expect(await added(before)).toBe(2);
  });

  it('c-never-seen: a return to a conversation Core never saw sends no authorize', async () => {
    const { who, slot, web } = await signedIn();
    sessions.delete(who.session);
    const back = browser(slot, web.jar(), fresh(who));
    const from = core.length;
    const returned = await back.call({ action: 'customer-start' });
    note({ step: 'return', status: returned.status, core: core.slice(from) });

    expect(returned.status).toBe(200);
    expect(core.slice(from).filter(line => line.startsWith('authorize '))).toHaveLength(0);

    const before = await count();
    await webRecap(back, '09');
    await back.say('yes');

    expect(await added(before)).toBe(1);
  });

  it('c-missing-ref: a return inside the lease whose actor had no recorded reference is still served', async () => {
    const { who, slot, web } = await signedIn();
    await webRecap(web, '09');
    const { conversation } = await conversationOf();
    await coreDb('UPDATE core_state.conversation_actors SET authority_ref=NULL WHERE conversation_id=$1', [conversation]);
    const before = await count();
    sessions.delete(who.session);
    const back = browser(slot, web.jar(), fresh(who));
    const from = core.length;
    await back.call({ action: 'customer-start' });
    note({ step: 'return', core: core.slice(from), actors: await actors(conversation) });

    expect((await back.messages()).join('\n')).toContain('at 09:00');

    await back.say('yes');

    expect(await added(before)).toBe(0);

    await webRecap(back, '09');
    await back.say('yes');

    expect(await added(before)).toBe(1);
  });

  // The web screen of the latest reply, as Core records it (the evidence a WhatsApp "yes" may rest on).
  const webDisplay = async (conversation: string) => (await coreDb(`SELECT
      (SELECT max(displayed_ordinal) FROM core_state.conversation_actors WHERE conversation_id=$1 AND channel='web' AND displayed_at IS NOT NULL) AS shown,
      (SELECT max(m.ordinal) FROM core_state.conversation_messages m JOIN core_state.conversation_actors a USING (organization_id,conversation_id,actor_id)
        WHERE m.conversation_id=$1 AND a.kind IN ('ai','staff')) AS latest`, [conversation]))[0]!;
  // More than Core's five-second margin between the web display and the WhatsApp "yes".
  const pastMargin = () => new Promise(resolve => setTimeout(resolve, 6000));

  // A first join into a bound conversation: the recap is on the web screen only, then WhatsApp joins and
  // verifies. `recorded`: Commerce tells Core what a web screen showed only with a later message, so through
  // the routes alone Core never holds a web display of the latest reply. The stand-in writes what Core
  // records when such a message gets no assistant reply (an interrupted turn), as Core's own tests do.
  async function lateJoin(name: string, lapse: boolean, recorded: boolean, elsewhere = false) {
    const wa = await phone(name);
    const { who, web } = await signedIn();
    await webRecap(web, '09');
    await web.messages();
    const { conversation } = await conversationOf();
    if (recorded) {
      await coreDb('UPDATE core_state.conversation_actors SET displayed_ordinal=(SELECT last_ordinal FROM core_state.conversations WHERE conversation_id=$1), displayed_at=now() WHERE conversation_id=$1 AND channel=\'web\' AND kind IN (\'visitor\',\'customer\')', [conversation]);
    }
    const display = await webDisplay(conversation);
    note({ step: 'web display', display });

    expect(Number(display.shown) === Number(display.latest)).toBe(recorded);

    const before = await count();
    const offer = await web.call({ action: 'link-whatsapp' });
    // More of the customer's sessions than one page holds, all newer than the web one.
    if (elsewhere) {
      for (let index = 0; index < 100; index++) {
        fresh(who);
      }
    }
    if (lapse) {
      sessions.delete(who.session);
    }
    const from = core.length;
    const joining = [...await wa.say(waMessage(offer.body.url)), ...await wa.say('join')];
    await verify(wa, secretIn(joining)!, lapse || elsewhere ? fresh(who) : who);
    await pastMargin();
    const first = await wa.say('yes');
    note({ step: 'first yes', first, booked: await added(before), core: core.slice(from) });
    return { wa, before, from, first, conversation };
  }
  // The approval is gone from Core, a repeated "yes" books nothing, and a recap shown anew can be approved.
  const nothingUntilShownAgain = async ({ wa, before, first, conversation }: Awaited<ReturnType<typeof lateJoin>>) => {
    expect(await added(before), `pre-lapse approval committed: ${first.join(' | ')}`).toBe(0);
    expect(await approvalState(conversation)).not.toBe('pending');

    await approve(wa);

    expect(await added(before)).toBe(0);

    await waRecap(wa, '09');
    await wa.say('yes');

    expect(await added(before)).toBe(1);
  };

  // Limitation 7: a recap shown on another channel is shown here once before the "yes" counts.
  const restatedThenBooks = async ({ wa, before, first }: Awaited<ReturnType<typeof lateJoin>>) => {
    expect(await added(before), `booked before the terms were shown here: ${first.join(' | ')}`).toBe(0);
    expect(first.join('\n').match(/check these details first/g)).toHaveLength(1);
    expect(first.join('\n')).toContain('9:00–9:30 AM');

    await wa.say('yes');

    expect(await added(before)).toBe(1);

    await wa.say('yes');

    expect(await added(before)).toBe(1);
  };

  it('w07-live: web sign-in still live, the web-displayed recap is restated once on WhatsApp, then books once', async () => {
    const joined = await lateJoin('w07-live', false, true);
    await restatedThenBooks(joined);

    expect(nullCalls(joined.from)).toHaveLength(0);
  });

  it('w07-other: web still live, verified from another session: restated once, then books once', async () => {
    const joined = await lateJoin('w07-other', false, true, true);
    await restatedThenBooks(joined);

    expect(nullCalls(joined.from)).toHaveLength(0);
    expect(getSessionList.mock.calls.map(([params]) => params.offset)).toEqual([0, 100]);
  });

  it('w07-unknown: the provider cannot list sessions: the first yes shows the recap again', async () => {
    getSessionList.mockRejectedValue(Object.assign(new Error('down'), { status: 503 }));
    await nothingUntilShownAgain(await lateJoin('w07-unknown', false, true, true));
  });

  it('late-join-other: web sign-in ended, verified from another session with more sessions live', async () => {
    await nothingUntilShownAgain(await lateJoin('late-other', true, true, true));
  });

  it('w07-routes: through the routes alone no web display is recorded: the first yes cannot be repeated to, the second shows the recap again', async () => {
    const { wa, before, from, first } = await lateJoin('w07-routes', false, false);

    expect(await added(before)).toBe(0);
    expect(first.join()).toContain('I can’t repeat the last message in this chat.');
    expect(nullCalls(from)).toHaveLength(0);

    // The current terms are then shown on the phone; the approval of those books.
    const shown = (await wa.say('yes')).join();

    expect(await added(before)).toBe(0);
    expect(shown).toContain('Would you like me to go ahead?');
    expect(shown).toContain('9:00–9:30 AM');

    await wa.say('yes');

    expect(await added(before)).toBe(1);
  });

  it('late-join: web sign-in ended before the first WhatsApp join, the first yes books nothing', async () => {
    await nothingUntilShownAgain(await lateJoin('late-join', true, false));
  });

  it('late-join-seen: the same with a recorded web display of the recap', async () => {
    await nothingUntilShownAgain(await lateJoin('late-seen', true, true));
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

    expect(await approvalState(grant.conversation)).toBe('pending');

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

    expect(await approvalState(grant.conversation)).toBe('pending');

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
    const ask = async (conversation: string, actor: string, binding: string | null, channel = 'whatsapp', revision: number | null = null) => {
      const now = Date.now();
      const response = await fetch(`${process.env.CORE_BASE_URL}/api/conversations/authorize`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-service-key': process.env.COMMERCE_TO_CORE_CHAT_KEY! },
        body: JSON.stringify({ organization: 1, conversation, actor, expected_revision: revision, channel, binding, expires: now + 3_000_000, issued: now, deadline: now + 2000 }),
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

    expect(await ask(grant.conversation, randomUUID(), grant.binding, 'whatsapp', 999_999), 'stale numeric revision').toBe(409);

    const control = await ask(grant.conversation, randomUUID(), grant.binding);
    note({ step: 'refusals', unbound: unbound.binding, results, control });

    for (const status of Object.values(results)) {
      expect([403, 409, 410, 423]).toContain(status);
    }

    expect(control).toBe(200);
  });

  it('outage: a yes sent while the organization cannot be read books nothing, and books once after recovery', async () => {
    const wa = await phone('outage');
    await verifyByWebJoin(wa);
    await waRecap(wa, '09');
    const before = await count();
    const from = core.length;
    organizationDown = true;
    const replies = await wa.say('yes');
    organizationDown = false;
    note({ step: 'yes during the outage', replies, core: core.slice(from) });

    expect(await added(before)).toBe(0);
    expect(replies).toEqual([]);
    expect(await db.rows('SELECT state, attempts FROM whatsapp_events WHERE kind=\'message\' AND state=\'pending\'')).toEqual([{ state: 'pending', attempts: 0 }]);

    await db.rows('UPDATE whatsapp_events SET available_at=clock_timestamp() - interval \'1 second\'');

    expect(await runTurn((await claimEvent())!)).toBe('settled');
    expect(await added(before)).toBe(1);
  }, 120_000);

  it('j-web: a join_web sign-in after the lapse books only from a recap the web has displayed', async () => {
    const wa = await phone('j-web');
    const { who } = await verifyByWebJoin(wa);
    // The continue-on-web link is taken while a web-only field is published, which is then withdrawn.
    const script = readFileSync(process.env.P4_SCRIPT!, 'utf8');
    await restrict();
    let replies = await wa.say(`Book a consultation on ${day} at 15:00`);
    if (!secretIn(replies)) {
      replies = [...replies, ...await wa.say('My name is Liz Stone')];
    }
    const secret = secretIn(replies)!;

    expect(secret).toBeTruthy();

    await flag(false);
    writeFileSync(process.env.P4_SCRIPT!, script);
    await new Promise(resolve => setTimeout(resolve, 61_000));
    await waRecap(wa, '09');
    const { conversation } = await wa.grant();

    expect(await approvalState(conversation)).toBe('pending');

    const before = await count();
    sessions.delete(who.session);
    const again = fresh(who);
    const from = core.length;
    await request({ action: 'link-open', secret }, {});
    const joined = await request({ action: 'link-join', secret }, { authorization: `Bearer ${bearer(again)}` });
    note({ step: 'join_web after lapse', status: joined.status, result: joined.body?.status, core: core.slice(from), approval: await approvalState(conversation) });

    expect(joined.body?.status).toBe('joined');

    const web = browser(joined.body.slot, joined.set!, again);
    const page = await web.call({ action: 'customer-history', revision: null, after: 0, read: null });
    const unseen = await web.call({ action: 'customer-send', retry: randomUUID(), revision: page.body.revision, text: 'yes' });
    note({ step: 'web yes without a display', status: unseen.status, messages: await web.messages(), display: await webDisplay(conversation) });

    expect(unseen.status).toBeLessThan(300);
    expect(await added(before), 'booked without a web display').toBe(0);

    // Sending with the display: Core shows the recap once more before it takes an answer.
    await pastMargin();
    const shown = await web.say('yes');
    note({ step: 'web yes with the display', reply: shown.reply, added: await added(before) });

    expect(await added(before)).toBe(0);
    expect(shown.reply).toContain('Would you like me to go ahead?');

    await pastMargin();
    const answered = await web.say('yes');
    note({ step: 'web answer to the shown recap', reply: answered.reply, added: await added(before) });

    expect(await added(before), `displayed recap did not book: ${answered.reply}`).toBe(1);

    // The phone still needs its own verification, and its answer books nothing more.
    const suspended = await wa.say('yes');

    expect(secretIn(suspended), suspended.join(' | ')).toBeTruthy();
    expect(await added(before)).toBe(1);
  }, 240_000);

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
});
