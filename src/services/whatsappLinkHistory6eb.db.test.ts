// ADR-012 6E-b: no link joins two channels before Core holds the conversation.
// "Real Core" rows run real Commerce routes against a real Core (only the model provider, Meta and
// Clerk are stand-ins). "Fake Core" rows prove Commerce decisions only.
import { Buffer } from 'node:buffer';
import { createSign, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';

import { type NextFetchEvent, NextRequest } from 'next/server';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { POST } from '@/app/api/chat/route';
import { connection } from '@/libs/DB';
import middleware from '@/middleware';

import { authorizeLinkedActor, coreConfig, issueLink, LINK_FAILED, type LinkPurpose } from './chatLinks';
import type { MetaReply, MetaRequest, User } from './whatsapp.fixtures';
import { captureConsole, database, entry, fakeMeta, isolated, payload, post as webhook, secretDirectory, status, text, user } from './whatsapp.fixtures';
import { createMetaClient } from './whatsappMeta';
import { JOIN_OFFER_REPLY, JOINED_REPLY, LINKED_REPLY } from './whatsappOutgoing';
import { claimDelivery, claimEvent, sendDelivery } from './whatsappQueue';
import { runTurn } from './whatsappTurn';

const { getSession, getSessionList, orgList, userList, updateUser } = vi.hoisted(() => ({ getSession: vi.fn(), getSessionList: vi.fn(), orgList: vi.fn(), userList: vi.fn(), updateUser: vi.fn() }));
vi.mock('@clerk/nextjs/server', async original => ({
  ...await original<typeof import('@clerk/nextjs/server')>(),
  clerkClient: async () => ({ sessions: { getSession, getSessionList }, organizations: { getOrganizationMembershipList: orgList }, users: { getOrganizationMembershipList: userList, updateUser } }),
}));

type Route = Record<string, ((request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>) | undefined>;
type Who = { subject: string; session: string };

const own = 'https://chat.example.org';
const siteOrigin = 'https://shop.example.net';
const installation = randomUUID();
const day = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
const realCore = Boolean(process.env.P4_SCRIPT);

let db: ReturnType<typeof database>;
let meta: Awaited<ReturnType<typeof fakeMeta>>;
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const sessions = new Map<string, string>();
const core: string[] = [];
const log: unknown[] = [];
const sentIds: { id: string; callback?: string }[] = [];
const DIGEST = randomBytes(32).toString('base64url');
let journey = '';

const note = (value: Record<string, unknown>) => {
  log.push({ journey, ...value });
  if (process.env.P4_OUT) {
    writeFileSync(process.env.P4_OUT, JSON.stringify(log, null, 1));
  }
};

async function setUp() {
  const secrets = await secretDirectory();
  meta = await fakeMeta();
  meta.state.reply = (request) => {
    const id = `wamid.out.${randomUUID()}`;
    sentIds.push({ id, callback: request.body.biz_opaque_callback_data });
    return { body: { messages: [{ id }] } };
  };
  db = database();
  vi.stubEnv('DIALOGCART_WHATSAPP_SECRET_DIR', secrets.dir);
  await db.rows('INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at) VALUES (1,$1,$2,true,now()-interval \'1 hour\')', [installation, siteOrigin]);
}

async function each(name: string) {
  journey = name;
  captureConsole();
  for (const [key, value] of Object.entries({
    DIALOGCART_ASSISTANCE_TENANTS: '',
    DIALOGCART_ASSISTANCE_DRAIN_TENANTS: '',
    WHATSAPP_RESTRICTED_POLICY: JSON.stringify({ version: 1, fields: ['card_number'] }),
    WHATSAPP_NOTICE: JSON.stringify({ version: 'n1', text: 'the notice' }),
    WHATSAPP_NATIVE_INTERACTIONS: '',
    CHAT_CHANNEL_LINKING: '1',
    CHAT_COMMERCE_ORIGIN: own,
    CHAT_INSTALL_ORIGINS: siteOrigin,
    CLERK_JWT_KEY: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    CUSTOMER_IDENTITY_KEY_ID: 'k1',
    CUSTOMER_IDENTITY_DIGEST_KEY: DIGEST,
  })) {
    vi.stubEnv(key, value);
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
  getSessionList.mockImplementation(async ({ userId, limit, offset }: { userId: string; limit: number; offset: number }) => ({
    data: [...sessions].filter(([, subject]) => subject === userId).reverse().slice(offset, offset + limit)
      .map(([id]) => ({ id, status: 'active', userId, expireAt: Date.now() + 3_600_000, abandonAt: Date.now() + 3_600_000 })),
  }));
  await db.clear();
  await db.rows('DELETE FROM chat_usage');
  await db.rows('DELETE FROM bookings WHERE organization_id=1');
  meta.requests.splice(0);
  core.splice(0);
}

// ---- WhatsApp side ----
type Phone = Awaited<ReturnType<typeof phone>>;
async function phone(name: string, endpoint?: Awaited<ReturnType<ReturnType<typeof database>['endpoint']>>) {
  const target = endpoint ?? await db.endpoint({ org: 1 });
  await db.rows('UPDATE whatsapp_endpoints SET web_installation_id=$2, display_phone_number=$3 WHERE installation_id=$1', [target.installationId, installation, '+447700900123']);
  const from: User = user(name);
  const flush = async () => {
    const client = createMetaClient({ baseUrl: meta.url, timeoutMs: 1000 });
    for (let claim = await claimDelivery(); claim; claim = await claimDelivery()) {
      await sendDelivery(claim, client);
    }
    const receipts = sentIds.splice(0);
    if (receipts.length) {
      expect(await webhook(payload(entry(target, { statuses: receipts.map(item => status(item.id, 'delivered', item.callback)) })))).toBe(200);
    }
    return meta.requests.splice(0).map(request => (request.body.text?.body ?? request.body.interactive?.body?.text) as string).filter(body => body !== 'the notice');
  };
  const say = async (body: string) => {
    // Meta timestamps are whole seconds; a person never confirms within the second of delivery.
    if (body === 'yes') {
      await new Promise(resolve => setTimeout(resolve, 1100));
    }

    expect(await webhook(payload(entry(target, { messages: [text(from, body)] })))).toBe(200);

    let result = 'released';
    for (let attempt = 0; attempt < 3 && result === 'released'; attempt++) {
      await db.rows('UPDATE whatsapp_events SET available_at=clock_timestamp() - interval \'1 second\'');
      const claim = await claimEvent();
      result = claim ? await runTurn(claim) : 'none';
    }
    const replies = await flush();
    const said = body.startsWith('DCLINK1') ? 'DCLINK1 <secret>' : body;
    note({ channel: 'whatsapp', said, result, replies: replies.map(reply => reply?.replace(/#[\w-]+/, '#<secret>').replace(/DCLINK1%20[\w-]+/, 'DCLINK1%20<secret>')) });
    return replies;
  };
  // The newest thread grant on this number.
  const grant = async () => (await db.rows(`SELECT conversation_id AS conversation, actor_id AS actor, customer_binding_id AS binding
    FROM chat_visitor_grants WHERE thread_id IS NOT NULL AND installation_id=$1 AND revoked_at IS NULL ORDER BY issued_at DESC LIMIT 1`, [target.installationId]))[0]! as { conversation: string; actor: string; binding: string | null };
  return { target, say, grant };
}

// ---- Web side ----
const bearer = (who: Who) => {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const body = `${encode({ alg: 'RS256', typ: 'JWT', kid: 'ins_test' })}.${encode({ sub: who.subject, sid: who.session, azp: own, iss: 'https://clerk.example.org', iat: now - 1, nbf: now - 1, exp: now + 60, fva: [0, -1] })}`;
  return `${body}.${createSign('RSA-SHA256').update(body).sign(keys.privateKey).toString('base64url')}`;
};
const account = (): Who => {
  const who = { subject: `user_${randomBytes(6).toString('hex')}`, session: `sess_${randomUUID()}` };
  sessions.set(who.session, who.subject);
  return who;
};
const request = async (body: object, headers: Record<string, string>) => {
  const response = await POST(new NextRequest(`${own}/api/chat`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'origin': own, ...headers } }));
  const raw = await response.text();
  return { status: response.status, body: raw ? JSON.parse(raw) : null, set: response.headers.get('set-cookie')?.split(';')[0] };
};

function browser(slot: string, initial: string, who?: Who) {
  let cookie = initial;
  const call = async (body: object) => {
    const response = await request({ installation, origin: siteOrigin, slot, ...body }, { cookie, ...(who ? { authorization: `Bearer ${bearer(who)}` } : {}) });
    cookie = response.set ?? cookie;
    return response;
  };
  const history = () => call({ action: who ? 'customer-history' : 'history', revision: null, after: 0, read: null });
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
    const sent = await call({ action: who ? 'customer-send' : 'send', retry: randomUUID(), revision: page.body?.revision ?? null, text: body, displayed: page.body?.messages?.at(-1)?.ordinal });
    const reply = sent.body?.reply ? (await history()).body?.messages.find((item: any) => item.ordinal === sent.body.reply)?.body as string : null;
    note({ channel: 'web', said: body, history: page.status, status: sent.status, reply });
    await read();
    return { history: page.status, status: sent.status, reply };
  };
  return { call, say, who, slot, cookie: () => cookie };
}
type Web = ReturnType<typeof browser>;

async function anonymousWeb() {
  const slot = randomUUID();
  const issued = await request({ action: 'issue', consent: true, installation, origin: siteOrigin, slot }, {});

  expect(issued.set).toBeTruthy();

  return browser(slot, issued.set!);
}

async function signedInWeb() {
  const who = account();
  const slot = randomUUID();
  const issued = await request({ action: 'issue', consent: true, installation, origin: siteOrigin, slot }, {});
  const identified = await request({ action: 'customer-identify', installation, origin: siteOrigin }, { cookie: issued.set!, authorization: `Bearer ${bearer(who)}` });
  const web = browser(slot, [issued.set, identified.set].filter(Boolean).join('; '), who);
  await web.call({ action: 'customer-start' });
  return web;
}

const webGrant = async () => (await db.rows(`SELECT conversation_id AS conversation, actor_id AS actor, customer_binding_id AS binding
  FROM chat_visitor_grants WHERE installation_id=$1 AND thread_id IS NULL AND revoked_at IS NULL ORDER BY issued_at DESC LIMIT 1`, [installation]))[0]! as { conversation: string; actor: string; binding: string | null };
const threadGrantsOf = async (conversation: string) => Number((await db.rows(`SELECT count(*) AS total FROM chat_visitor_grants
  WHERE thread_id IS NOT NULL AND conversation_id=$1`, [conversation]))[0]!.total);
const joinLinks = async (conversation: string) => Number((await db.rows(`SELECT count(*) AS total FROM chat_channel_links
  WHERE conversation_id=$1 AND purpose='join_whatsapp'`, [conversation]))[0]!.total);
const revisionOf = async (id: string) => (await db.rows('SELECT revision FROM chat_installations WHERE id=$1', [id]))[0]!.revision as string;

async function issue(wa: Phone, purpose: LinkPurpose, about: { conversation: string; actor: string; binding: string | null }) {
  const endpoint = { id: wa.target.installationId, revision: await revisionOf(wa.target.installationId) };
  const web = { installationId: installation, revision: await revisionOf(installation) };
  const client: PoolClient = await connection.connect();
  try {
    await client.query('BEGIN');
    const made = await issueLink(client, {
      organizationId: 1,
      purpose,
      conversationId: about.conversation,
      actorId: about.actor,
      bindingId: about.binding,
      endpoint,
      ...(purpose === 'whatsapp_verify' ? {} : { web }),
    });
    await client.query('COMMIT');
    return made.secret;
  } finally {
    client.release();
  }
}

// Seeds the join link a web chat would be given. The product route now refuses to issue one for a
// conversation Core does not hold, so a row about redeeming such a link has to write it directly.
const seedJoin = async (wa: Phone, about: { conversation: string; actor: string; binding: string | null }) => `DCLINK1 ${await issue(wa, 'join_whatsapp', about)}`;

const secretIn = (replies: string[]) => replies.map(reply => /\/chat\/link#([\w-]+)/.exec(reply)?.[1]).find(Boolean);
const waMessage = (url: string) => decodeURIComponent(url.split('text=')[1]!);

// Opens a WhatsApp verification link on the web and sends what it returns from the thread.
async function verify(wa: Phone, secret: string, who: Who) {
  await request({ action: 'link-open', secret }, {});
  const verified = await request({ action: 'link-verify', secret }, { authorization: `Bearer ${bearer(who)}` });

  expect(verified.body?.status).toBe('return');

  return wa.say(waMessage(verified.body.url));
}

// Sends a join message and says "join"; a signed-in chat is then verified. Returns the final replies.
async function redeem(wa: Phone, message: string, who?: Who) {
  const offered = await wa.say(message);
  const joined = await wa.say('join');
  const secret = secretIn([...offered, ...joined]);
  return secret ? verify(wa, secret, who!) : joined;
}

const bookings = async () => Number((await db.rows('SELECT count(*) AS total FROM bookings WHERE organization_id=1'))[0]!.total);
const booking = (hour: string) => `Book a consultation on ${day} at ${hour}:00`;

// Answers what the thread asks until one booking is made. A first answer after joining, or one given
// before the recap has been delivered long enough, is shown the question again.
async function confirmOnWhatsapp(wa: Phone, asked: string[] = []) {
  const before = await bookings();
  let replies = asked;
  let said = '';
  for (let turn = 0; turn < 5 && await bookings() === before; turn++) {
    // Core never repeats a reply on WhatsApp; it asks for the same answer again.
    said = /What name|send the name/.test(replies.join())
      ? 'My name is Liz Stone'
      : said && /send your reply again/.test(replies.join()) ? said : 'yes';
    replies = await wa.say(said);
  }

  expect(await bookings() - before, `no booking from WhatsApp: ${replies.join(' | ')}`).toBe(1);
}

async function bookOnWhatsapp(wa: Phone, hour: string) {
  let replies = await wa.say(booking(hour));
  if (/newer reply|send your reply again/.test(replies.join())) {
    replies = await wa.say(booking(hour));
  }
  await confirmOnWhatsapp(wa, replies);
}

async function askOnWeb(web: Web, hour: string) {
  const asked = await web.say(booking(hour));

  expect(asked.status).toBeLessThan(300);

  if (asked.reply?.includes('What name')) {
    await web.say('My name is Liz Stone');
  }
}

async function bookOnWeb(web: Web, hour: string) {
  const before = await bookings();
  await askOnWeb(web, hour);
  await web.say('yes');
  if (await bookings() === before) {
    // A recap the web had not displayed long enough is shown again before an answer is taken.
    await new Promise(resolve => setTimeout(resolve, 6000));
    await web.say('yes');
  }

  expect(await bookings() - before, `no booking from the web at ${hour}:00`).toBe(1);
}

// After the refusal: one web message, then the product's own button and link.
async function thenJoins(wa: Phone, web: Web) {
  expect((await web.say(booking('09'))).status).toBeLessThan(300);

  expect((await web.call({ action: 'link-status' })).body).toMatchObject({ joined: false, offered: true });

  const offer = await web.call({ action: 'link-whatsapp' });

  expect(offer.body?.status).toBe('return');

  const replies = await redeem(wa, waMessage(offer.body.url), web.who);

  expect(replies.join()).toContain(web.who ? 'continuing your web chat' : JOINED_REPLY);

  if (web.who) {
    await bookOnWeb(web, '10');
    await bookOnWhatsapp(wa, '11');
    return;
  }

  // Core takes no booking from an anonymous web chat (it asks for sign-in), so on the web an accepted
  // and answered send is what can be shown. WhatsApp confirms by the verification Core asks it for;
  // the signed-in row confirms on both channels.
  const sent = await web.say(booking('10'));

  expect(sent.status).toBeLessThan(300);
  expect(sent.reply).toBeTruthy();

  let asked = await wa.say(booking('11'));
  if (/newer reply|send your reply again/.test(asked.join())) {
    asked = await wa.say(booking('11'));
  }
  if (!secretIn(asked)) {
    asked = await wa.say('My name is Liz Stone');
  }

  expect(await verify(wa, secretIn(asked)!, account())).toEqual([LINKED_REPLY]);

  await confirmOnWhatsapp(wa, await wa.say('My name is Liz Stone'));
}

// ---- Real Core ----
describe.skipIf(!isolated || !realCore)('linking before Core holds the conversation: real Core', { timeout: 200000 }, () => {
  let bridge: ReturnType<typeof createServer>;

  const slots = (values: object) => ({ entities: {}, text_ownership: { customer_contact_name: null }, calendar_assertion: { weekday: 'none', day: 0 }, semantic_availability: 'direct', date: { start: '' }, availability_branches: [], excluded_dates: [], ...values });
  const decision = (intent: string) => ({ intent, response_act: null, secondary_intent: null, has_material_condition: false });
  const create = (values: object) => ({ stage1: decision('CREATE_APPOINTMENT'), stage2: slots(values) });
  const script = (restricted = false) => {
    const turns: Record<string, any> = {
      'yes': { stage1: decision('CONFIRM_ACTION'), stage2: slots({}) },
      'My policy number is AB12': create({ entities: { policy_number: 'AB12' }, text_ownership: { customer_contact_name: null, policy_number: 'REQUESTED_ANSWER' } }),
      'My name is Liz Stone': create({ entities: { customer_contact_name: 'Liz Stone' }, text_ownership: { customer_contact_name: 'REQUESTED_ANSWER' } }),
    };
    for (const hour of ['08', '09', '10', '11', '12', '13', '14', '15', '16', '17']) {
      turns[booking(hour)] = create({ entities: { service: 'Consultation' }, date: { start: day }, time: { start: `${hour}:00` } });
    }
    if (restricted) {
      // With a custom field the extractor must state ownership for it too.
      for (const turn of Object.values(turns)) {
        turn.stage2.text_ownership = { policy_number: null, ...turn.stage2.text_ownership };
        turn.stage2.custom_evidence = [];
      }
    }
    writeFileSync(process.env.P4_SCRIPT!, JSON.stringify(turns));
  };

  // Publishes a required web-only field and lets Core's configuration snapshot expire.
  const restrict = async () => {
    const revision = randomUUID();
    const client = await db.operator.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT set_config(\'dialogcart.publication_revision\', revision::text, true) FROM organization_entity_publications WHERE organization_id=1');
      await client.query('UPDATE organization_entity_publications SET revision=$1, entity_configuration=$2 WHERE organization_id=1', [revision, {
        schema_version: 4,
        revision,
        entities: { policy_number: { type: 'text', role: 'booking_subject', required: true, channel_restricted: true, display_label: 'Policy number' } },
        service_overrides: {},
      }]);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    script(true);
    await new Promise(resolve => setTimeout(resolve, 61_000));
  };

  beforeAll(async () => {
    script();
    await setUp();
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
      res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/json' });
      res.end(data);
    });
    await new Promise<void>(resolve => bridge.listen(Number(process.env.P4_BRIDGE_PORT), '127.0.0.1', resolve));
  });

  beforeEach(async (context) => {
    await each(context.task.name);
  });

  afterAll(async () => {
    bridge?.close();
    await meta?.close();
    await db?.operator.end();
    await connection.end();
  });

  it.each([['anonymous', anonymousWeb], ['signed-in', signedInWeb]] as const)('L1 %s: a link from an empty web chat is not offered and cannot be redeemed; P1: it joins after one web message', async (kind, open) => {
    const web = await open();
    const wa = await phone(`l1-${kind}`);
    await wa.say(booking('08'));
    const empty = await webGrant();

    expect(empty.binding === null).toBe(kind === 'anonymous');

    expect.soft((await web.call({ action: 'link-status' })).body).toMatchObject({ joined: false, offered: false });
    expect.soft((await web.call({ action: 'link-whatsapp' })).body?.status).not.toBe('return');
    expect.soft(await joinLinks(empty.conversation), 'a link was issued').toBe(0);

    const replies = await redeem(wa, await seedJoin(wa, empty), web.who);

    expect(replies).toEqual([LINK_FAILED]);
    expect(await threadGrantsOf(empty.conversation)).toBe(0);

    await thenJoins(wa, web);
  });

  it('L3: WhatsApp speaking first cannot strand an empty web chat; P1: it joins after one web message', async () => {
    const web = await signedInWeb();
    const wa = await phone('l3');
    await wa.say(booking('08'));
    const empty = await webGrant();
    const replies = await redeem(wa, await seedJoin(wa, empty), web.who);
    await wa.say(booking('12'));
    const first = await web.say(booking('13'));

    expect.soft(replies).toEqual([LINK_FAILED]);
    expect.soft(await threadGrantsOf(empty.conversation)).toBe(0);
    expect.soft(first.history).toBe(200);
    expect(first.status).toBeLessThan(300);

    await thenJoins(wa, web);
  });

  it('P2: a WhatsApp chat with one message joins the web, and both channels book', async () => {
    const who = account();
    const wa = await phone('p2');
    await wa.say(booking('08'));
    const before = await wa.grant();

    expect(await verify(wa, await issue(wa, 'whatsapp_verify', before), who)).toEqual([LINKED_REPLY]);

    const secret = await issue(wa, 'join_web', await wa.grant());
    await request({ action: 'link-open', secret }, {});
    const joined = await request({ action: 'link-join', secret }, { authorization: `Bearer ${bearer(who)}` });

    expect(joined.body?.status).toBe('joined');

    const web = browser(joined.body.slot, joined.set!, who);
    await bookOnWeb(web, '09');
    await bookOnWhatsapp(wa, '10');
  });

  it('S1: a thread verifies its own conversation before Core holds it, and its next send is accepted', async () => {
    const wa = await phone('s1');

    expect(await wa.say(`DCLINK1 ${randomBytes(32).toString('base64url')}`)).toEqual([LINK_FAILED]);
    expect(await verify(wa, await issue(wa, 'whatsapp_verify', await wa.grant()), account())).toEqual([LINKED_REPLY]);

    await bookOnWhatsapp(wa, '14');
  });

  it.each(['L4', 'L6', 'L8'] as const)('%s control: a web chat with a message joins and confirms as before', async (row) => {
    const web = await signedInWeb();
    const wa = await phone(row.toLowerCase());
    await wa.say(booking('08'));
    if (row === 'L8') {
      await askOnWeb(web, '14');
    } else {
      expect((await web.say(booking('16'))).status).toBeLessThan(300);
    }
    const offer = await web.call({ action: 'link-whatsapp' });

    expect(offer.body?.status).toBe('return');
    expect((await redeem(wa, waMessage(offer.body.url), web.who)).join()).toContain('continuing your web chat');

    if (row === 'L6') {
      await askOnWeb(web, '17');
    }
    // L4 leaves Core asking for the name, which only the web chat showed.
    await confirmOnWhatsapp(wa, row === 'L4' ? ['What name'] : []);
  });

  // Last: it leaves Core's cached configuration with the web-only field.
  it('S4: a first turn holding only a restricted field still counts as history for the web continuation', async () => {
    const who = account();
    const wa = await phone('s4');

    expect(await wa.say(`DCLINK1 ${randomBytes(32).toString('base64url')}`)).toEqual([LINK_FAILED]);
    expect(await verify(wa, await issue(wa, 'whatsapp_verify', await wa.grant()), who)).toEqual([LINKED_REPLY]);

    const join = async (secret: string) => {
      await request({ action: 'link-open', secret }, {});
      const joined = await request({ action: 'link-join', secret }, { authorization: `Bearer ${bearer(who)}` });

      expect(joined.body?.status).toBe('joined');

      const web = browser(joined.body.slot, joined.set!, who);

      expect((await web.call({ action: 'customer-history', revision: null, after: 0, read: null })).status).toBe(200);
    };

    await restrict();
    let replies = await wa.say('My policy number is AB12');
    // After that one turn alone, a web continuation is accepted.
    await join(await issue(wa, 'join_web', await wa.grant()));
    // And the product's own continue_on_web link, once Core asks for it.
    for (const message of [booking('15'), 'My name is Liz Stone']) {
      if (!secretIn(replies)) {
        replies = await wa.say(message);
      }
    }

    expect(secretIn(replies), `no continue_on_web link: ${replies.join(' | ')}`).toBeTruthy();

    await join(secretIn(replies)!);
  });
});

// ---- Fake Core: Commerce decisions only ----
describe.skipIf(!isolated || realCore)('linking before Core holds the conversation: fake Core', { timeout: 30000 }, () => {
  let fake: Awaited<ReturnType<typeof fakeMeta>>;
  // Conversations some turn has reached. Until then history answers revision null.
  const held = new Map<string, number>();
  let ordinal = 0;
  let history: MetaReply | null = null;

  const answer = async (incoming: MetaRequest): Promise<MetaReply> => {
    const body = incoming.body;
    if (incoming.url.endsWith('/authorize')) {
      return { body: { revision: ++ordinal } };
    }
    if (incoming.url.endsWith('/history')) {
      // A send's reply is read back from history; without it the turn is left unresolved.
      const reply = held.get(body.conversation);
      return history ?? { body: { revision: reply ? ordinal : null, messages: reply ? [{ ordinal: reply, kind: 'ai', body: 'Understood.' }] : [] } };
    }
    ordinal += 2;
    held.set(body.conversation, ordinal);
    return { body: { revision: ordinal, input: ordinal - 1, reply: ordinal, withhold: false } };
  };
  const calls = (path: string, conversation: string) => fake.requests.filter(item => item.url.endsWith(`/${path}`) && item.body.conversation === conversation);

  beforeAll(async () => {
    await setUp();
    fake = await fakeMeta();
    fake.state.reply = answer;
  });

  beforeEach(async (context) => {
    await each(context.task.name);
    vi.stubEnv('DIALOGCART_LOCAL_DEVELOPMENT', '1');
    vi.stubEnv('CORE_BASE_URL', fake.url);
    vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'ab'.repeat(32));
    fake.requests.splice(0);
    held.clear();
    history = null;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await fake?.close();
    await meta?.close();
    await db?.operator.end();
    await connection.end();
  });

  it('L10: an empty web chat is refused again on a relink before any WhatsApp turn', async () => {
    const web = await anonymousWeb();
    const wa = await phone('l10');
    await wa.say('hello');
    const empty = await webGrant();

    expect.soft((await web.call({ action: 'link-status' })).body).toMatchObject({ offered: false });
    expect.soft((await web.call({ action: 'link-whatsapp' })).body?.status).not.toBe('return');
    expect.soft(await joinLinks(empty.conversation)).toBe(0);

    for (const attempt of [1, 2]) {
      expect(await redeem(wa, await seedJoin(wa, empty)), `attempt ${attempt}`).toEqual([LINK_FAILED]);
      expect(await threadGrantsOf(empty.conversation)).toBe(0);
    }

    expect(calls('authorize', empty.conversation)).toHaveLength(0);
  });

  it.each([['403', { status: 403, body: {} }], ['503', { status: 503, body: {} }], ['a body with no revision', { body: {} }]] as const)('history answering %s offers nothing and issues no link', async (_, failure) => {
    const web = await anonymousWeb();
    await phone('outage');
    history = failure;
    const empty = await webGrant();

    expect((await web.call({ action: 'link-status' })).body).toMatchObject({ offered: false });
    expect((await web.call({ action: 'link-whatsapp' })).body?.status).not.toBe('return');
    expect(await joinLinks(empty.conversation)).toBe(0);
  });

  it('revision 0 is history, the read is the visitor\'s own, and a joined chat is not read again', async () => {
    const web = await anonymousWeb();
    const wa = await phone('zero');
    history = { body: { revision: 0, messages: [] } };
    const empty = await webGrant();

    expect((await web.call({ action: 'link-status' })).body).toMatchObject({ offered: true });
    expect(calls('history', empty.conversation).at(-1)!.body).toMatchObject({ actor: empty.actor, channel: 'web', revision: null });

    const offer = await web.call({ action: 'link-whatsapp' });

    expect(offer.body?.status).toBe('return');
    expect((await redeem(wa, waMessage(offer.body.url))).join()).toContain(JOINED_REPLY);

    const read = calls('history', empty.conversation).length;

    expect((await web.call({ action: 'link-status' })).body).toMatchObject({ joined: true, offered: true });
    expect(calls('history', empty.conversation)).toHaveLength(read);
  });

  it('J0: a join_web sign-in from an empty WhatsApp chat is refused and the link stays unused', async () => {
    const who = account();
    const wa = await phone('j0');

    expect(await wa.say(`DCLINK1 ${randomBytes(32).toString('base64url')}`)).toEqual([LINK_FAILED]);
    expect(await verify(wa, await issue(wa, 'whatsapp_verify', await wa.grant()), who)).toEqual([LINKED_REPLY]);

    const bound = await wa.grant();
    const secret = await issue(wa, 'join_web', bound);
    await request({ action: 'link-open', secret }, {});
    const joined = await request({ action: 'link-join', secret }, { authorization: `Bearer ${bearer(who)}` });

    expect(joined.body?.status).not.toBe('joined');
    expect(joined.set).toBeUndefined();
    expect(await db.rows('SELECT 1 FROM chat_visitor_grants WHERE thread_id IS NULL AND conversation_id=$1', [bound.conversation])).toHaveLength(0);
    expect(await db.rows('SELECT used_at FROM chat_channel_links WHERE conversation_id=$1 AND purpose=\'join_web\'', [bound.conversation])).toEqual([{ used_at: null }]);
  });

  it('S2: the same web actor returns under a new sign-in to an empty chat', async () => {
    const web = await signedInWeb();
    const empty = await webGrant();
    const before = calls('history', empty.conversation).length;
    const later = { subject: web.who!.subject, session: `sess_${randomUUID()}` };
    sessions.set(later.session, later.subject);
    const again = await browser(web.slot, web.cookie(), later).call({ action: 'customer-start' });

    expect(again.status).toBe(200);
    expect(calls('history', empty.conversation).length).toBeGreaterThan(before);
    expect(calls('authorize', empty.conversation)).toHaveLength(0);

    const actor = { actorId: empty.actor, channel: 'web' as const, binding: empty.binding! };

    expect(await authorizeLinkedActor(coreConfig()!, { organizationId: 1, conversationId: empty.conversation, ...actor, member: actor, expires: Date.now() + 60_000, returning: true }))
      .toEqual({ ok: true, revision: null });
  });

  it('S3: another WhatsApp thread cannot join an empty chat, though the channels are equal', async () => {
    const first = await phone('s3-a');
    const second = await phone('s3-b', first.target);

    expect(await first.say(`DCLINK1 ${randomBytes(32).toString('base64url')}`)).toEqual([LINK_FAILED]);

    const source = await first.grant();
    const message = await seedJoin(second, source);
    await second.say('hello');

    const [business] = await db.rows('SELECT business_name AS name FROM organizations WHERE id=1');

    expect(await second.say(message)).toEqual([JOIN_OFFER_REPLY(business!.name as string)]);
    expect(await second.say('join')).toEqual([LINK_FAILED]);
    expect(await threadGrantsOf(source.conversation)).toBe(1);
  });
});
