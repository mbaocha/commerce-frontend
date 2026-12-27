// ADR-012 Phase 6 two-channel launch checks 2 to 4: a declined recap, a recap with no delivery status,
// and the stored sign-in text under a restricted policy. The real webhook route, worker, Commerce and
// Core; only the model provider (scripted), Meta (loopback fake) and Clerk are stand-ins.
// Harness copied from whatsappJourneys.db.test.ts. Run through the paired runner; skipped without P4_SCRIPT.
import { Buffer } from 'node:buffer';
import { createSign, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';

import { type NextFetchEvent, NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { POST } from '@/app/api/chat/route';
import { connection } from '@/libs/DB';
import middleware from '@/middleware';

import { captureConsole, database, entry, fakeMeta, isolated, payload, post as webhook, secretDirectory, status, text, type User, user } from './whatsapp.fixtures';
import { createMetaClient } from './whatsappMeta';
import { WITHHELD_REPLY } from './whatsappOutgoing';
import { claimDelivery, claimEvent, sendDelivery } from './whatsappQueue';
import { runTurn } from './whatsappTurn';

const { getSession, orgList, userList, updateUser } = vi.hoisted(() => ({ getSession: vi.fn(), orgList: vi.fn(), userList: vi.fn(), updateUser: vi.fn() }));
vi.mock('@clerk/nextjs/server', async original => ({
  ...await original<typeof import('@clerk/nextjs/server')>(),
  auth: vi.fn(),
  clerkClient: async () => ({ sessions: { getSession }, organizations: { getOrganizationMembershipList: orgList }, users: { getOrganizationMembershipList: userList, updateUser } }),
}));

type Route = Record<string, ((request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>) | undefined>;
type Who = { subject: string; session: string };

const own = 'https://chat.example.org';
const siteOrigin = 'https://shop.example.net';
const site = randomUUID();
const day = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
const NAME = 'My name is Liz Stone';
const consultationAt = (hour: string) => `Book a consultation on ${day} at ${hour}:00`;
const policy = (fields: string[]) => JSON.stringify({ version: 1, fields });

// Core's fixed texts, copied from rendering/channel_guidance.py. Limitation 7 may change them.
const PREFACE = 'Nothing has been booked yet. Please check these details first.';
const LATER_WHATSAPP = 'Nothing has been booked yet. Please contact the business directly to finish this booking.';
const SIGN_IN_WHATSAPP = 'To finish your booking, verify your email using the link below, then send the name for the booking. Nothing has been booked yet.';

const secretIn = (replies: string[]) => replies.map(reply => /\/chat\/link#([\w-]+)/.exec(reply)?.[1]).find(Boolean);
const masked = (reply: string) => reply?.replace(/#[\w-]+/, '#<secret>').replace(/DCLINK1%20[\w-]+/, 'DCLINK1%20<secret>');

describe.skipIf(!isolated || !process.env.P4_SCRIPT)('ADR-012 launch checks: recap and sign-in', { timeout: 400000 }, () => {
  let db: ReturnType<typeof database>;
  let meta: Awaited<ReturnType<typeof fakeMeta>>;
  let bridge: ReturnType<typeof createServer>;
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const DIGEST = randomBytes(32).toString('base64url');
  const sessions = new Map<string, string>();
  const core: string[] = [];
  const log: unknown[] = [];
  const sentIds: { id: string; callback?: string; url: string; receipt?: 'failed' }[] = [];
  // How Meta treats a message naming the service, so the recap, while set.
  let undeliverable: 'failed status' | 'refused' | 'closed window' | 'rate limited' | undefined;
  let journey = '';
  const note = (value: Record<string, unknown>) => {
    log.push({ journey, ...value });
    writeFileSync(process.env.P4_OUT!, JSON.stringify(log, null, 1));
  };

  // ---- Scripted interpretations ----
  const booking = (values: object) => ({ entities: {}, text_ownership: { customer_contact_name: null }, calendar_assertion: { weekday: 'none', day: 0 }, semantic_availability: 'direct', date: { start: '' }, availability_branches: [], excluded_dates: [], ...values });
  const decision = (intent: string) => ({ intent, response_act: null, secondary_intent: null, has_material_condition: false });
  const create = (values: object) => ({ stage1: decision('CREATE_APPOINTMENT'), stage2: booking(values) });
  const script = (yes = 'CONFIRM_ACTION') => {
    const turns: Record<string, unknown> = {
      yes: { stage1: decision(yes), stage2: booking({}) },
      no: { stage1: decision('REJECT_ACTION'), stage2: booking({}) },
      [NAME]: create({ entities: { customer_contact_name: 'Liz Stone' }, text_ownership: { customer_contact_name: 'REQUESTED_ANSWER' } }),
    };
    for (const hour of ['09', '11', '14', '15']) {
      turns[consultationAt(hour)] = create({ entities: { service: 'Consultation' }, date: { start: day }, time: { start: `${hour}:00` } });
    }
    writeFileSync(process.env.P4_SCRIPT!, JSON.stringify(turns));
  };

  // ---- Seed ----
  const seed = async () => {
    const staff = (await db.rows('INSERT INTO staff(organization_id,name,role,is_available,work_start_time,work_end_time) VALUES (1,\'Ana\',\'stylist\',true,\'08:00\',\'18:00\') RETURNING id'))[0]!.id;
    const service = (await db.rows('INSERT INTO catalog_items(organization_id,type,name,config) VALUES (1,\'service\',\'Consultation\',$1) RETURNING id', [{ durationMinutes: 30, price: 0, reservationFee: 0 }]))[0]!.id;
    await db.rows('INSERT INTO staff_services(staff_id,service_id) VALUES ($1,$2)', [staff, service]);
    await db.rows('INSERT INTO availability_settings(id,organization_id,config) VALUES ($1,1,$2)', [randomUUID(), {
      business_hours: Array.from({ length: 7 }, (_, dayOfWeek) => ({ dayOfWeek, isOpen: true, startTime: '08:00', endTime: '18:00' })),
      booking_rules: { earliestBookingHours: 0, latestBookingHours: 24 * 30 },
      cancellation_rules: { refundType: 'none', cancelBeforeHours: 0, refundPercent: 0 },
      rescheduling_policy: { type: 'always' },
    }]);
    const revision = randomUUID();
    await db.rows('INSERT INTO organization_entity_publications(organization_id,revision,entity_configuration) VALUES (1,$1,$2)', [revision, { schema_version: 3, revision, entities: {}, service_overrides: {} }]);
    await db.rows('INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at) VALUES (1,$1,$2,true,now()-interval \'1 hour\')', [site, siteOrigin]);
  };

  beforeAll(async () => {
    script();
    const secrets = await secretDirectory();
    meta = await fakeMeta();
    meta.state.reply = (request) => {
      const id = `wamid.out.${randomUUID()}`;
      const hit = undeliverable && String(request.body.text?.body ?? request.body.interactive?.body?.text).includes('Consultation') ? undeliverable : undefined;
      if (hit === 'refused' || hit === 'closed window') {
        return { status: 400, body: { error: { code: hit === 'refused' ? 100 : 131047 } } };
      }
      if (hit === 'rate limited') {
        return { status: 429, body: { error: { code: 130429 } } };
      }
      sentIds.push({ id, callback: request.body.biz_opaque_callback_data, url: request.url, ...(hit ? { receipt: 'failed' as const } : {}) });
      return { body: { messages: [{ id }] } };
    };
    db = database();
    vi.stubEnv('DIALOGCART_WHATSAPP_SECRET_DIR', secrets.dir);
    await db.rows('UPDATE organizations SET business_category_id=\'other_services\', timezone=\'UTC\', clerk_org_id=CASE WHEN id=1 THEN \'one\' ELSE \'two\' END');
    await seed();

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

    // Records what Commerce asks of Core; the calls pass through unchanged.
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: any, init?: any) => {
      const url = String(input);
      const response = await real(input, init);
      if (url.startsWith(process.env.CORE_BASE_URL!)) {
        const answer = (await response.clone().text()).slice(0, 400);
        core.push(`${url.split('/').pop()} -> ${response.status} ${answer}`);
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
      WHATSAPP_RESTRICTED_POLICY: policy(['card_number']),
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
    await db.rows('UPDATE bookings SET status=\'cancelled\' WHERE status<>\'cancelled\'');
    await db.rows('DELETE FROM chat_usage');
    meta.requests.splice(0);
    sentIds.splice(0);
    undeliverable = undefined;
  });

  afterAll(async () => {
    bridge?.close();
    await meta?.close();
    await db?.operator.end();
    await connection.end();
  });

  const outcomes = async () => (await db.rows('SELECT status, starts_at FROM bookings WHERE organization_id=1 AND status<>\'cancelled\' ORDER BY created_at'))
    .map(row => JSON.parse(JSON.stringify(row)));
  const count = async () => (await outcomes()).length;

  // ---- WhatsApp side ----
  // `receipts`: what Meta reports back for each message sent to this phone.
  async function phone(name: string, receipts: 'delivered' | 'sent' | 'none' = 'delivered') {
    const target = await db.endpoint({ org: 1 });
    await db.rows('UPDATE whatsapp_endpoints SET web_installation_id=$2, display_phone_number=$3 WHERE installation_id=$1', [target.installationId, site, '+447700900123']);
    const from: User = user(name);
    const mine = (url: string) => url.includes(`/${target.phoneNumberId}/`);
    let offeredButton: { id: string; title: string } | undefined;
    const flush = async () => {
      const client = createMetaClient({ baseUrl: meta.url, timeoutMs: 1000 });
      for (let claim = await claimDelivery(); claim; claim = await claimDelivery()) {
        await sendDelivery(claim, client);
      }
      const ids = sentIds.filter(item => mine(item.url));
      sentIds.splice(0, sentIds.length, ...sentIds.filter(item => !mine(item.url)));
      if (ids.length && receipts !== 'none') {
        expect(await webhook(payload(entry(target, { statuses: ids.map(item => status(item.id, item.receipt ?? receipts, item.callback)) })))).toBe(200);
      }

      const requests = meta.requests.filter(request => mine(request.url));
      meta.requests.splice(0, meta.requests.length, ...meta.requests.filter(request => !mine(request.url)));
      // The last button Meta accepted for this phone.
      for (const request of requests) {
        const { interactive } = request.body as any;
        const offered = interactive?.action.buttons?.[0]?.reply ?? interactive?.action.sections?.[0].rows[0];
        if (offered && !(undeliverable && String(interactive.body.text).includes('Consultation'))) {
          offeredButton = offered;
        }
      }
      return requests.map(request => (request.body.text?.body ?? request.body.interactive?.body?.text) as string).filter(body => body !== 'the notice');
    };
    const say = async (message: string | { id: string; title: string }): Promise<string[]> => {
      // Meta timestamps are whole seconds; a person never confirms within the second of delivery.
      if (message === 'yes' || message === 'no' || typeof message !== 'string') {
        await new Promise(resolve => setTimeout(resolve, 1100));
      }

      expect(await webhook(payload(entry(target, { messages: [typeof message === 'string'
        ? text(from, message)
        : { ...text(from, 'x'), type: 'interactive', text: undefined, interactive: { type: 'button_reply', button_reply: message } }] })))).toBe(200);

      const before = core.length;
      let result = 'released';

      for (let attempt = 0; attempt < 4 && result === 'released'; attempt++) {
        await db.rows('UPDATE whatsapp_events SET available_at=clock_timestamp() - interval \'1 second\' WHERE state=\'pending\'');
        const claim = await claimEvent();
        result = claim ? await runTurn(claim) : 'released';
      }
      const replies = await flush();
      note({ said: typeof message !== 'string' ? `tap ${message.title}` : message.startsWith('DCLINK1') ? 'DCLINK1 <secret>' : message, result, replies: replies.map(masked), core: core.slice(before), bookings: await count() });

      expect(new Set(replies).size, 'duplicate reply').toBe(replies.length);

      return replies;
    };
    // Sends what is queued and runs what is waiting, with no new message from the customer.
    const drain = async (): Promise<string[]> => {
      await db.rows('UPDATE whatsapp_deliveries SET available_at=clock_timestamp() - interval \'1 second\' WHERE state=\'pending\'');
      const replies = await flush();
      for (let attempt = 0; attempt < 4; attempt++) {
        await db.rows('UPDATE whatsapp_events SET available_at=clock_timestamp() - interval \'1 second\' WHERE state=\'pending\'');
        const claim = await claimEvent();
        if (claim) {
          await runTurn(claim);
        }
        replies.push(...await flush());
      }
      return replies;
    };
    return { say, drain, button: () => offeredButton };
  }
  type Phone = Awaited<ReturnType<typeof phone>>;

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
  const verify = async (wa: Phone, secret: string, who: Who) => {
    await request({ action: 'link-open', secret }, {});
    const verified = await request({ action: 'link-verify', secret }, { authorization: `Bearer ${bearer(who)}` });
    note({ step: 'link-verify', status: verified.status, result: verified.body?.status });

    expect(verified.body?.status).toBe('return');

    return wa.say(decodeURIComponent((verified.body.url as string).split('text=')[1]!));
  };

  // Brings a WhatsApp conversation to the recap for `message`, verifying the customer on the way.
  async function recapOnWhatsapp(wa: Phone, message: string, who: Who) {
    const ask = async () => {
      let replies = await wa.say(message);
      // A newer-reply notice means the message was not read; send it again.
      if (replies.join().includes('newer reply')) {
        replies = await wa.say(message);
      }
      if (/What name|send the name for the booking/.test(replies.join())) {
        replies = await wa.say(NAME);
      }
      return replies;
    };
    let replies = await ask();
    const secret = secretIn(replies);
    if (secret) {
      await verify(wa, secret, who);
      replies = await ask();
    }
    return replies;
  }

  // Opens a continuation link in a new web browser of the same account and types "yes" up to twice.
  async function continueOnWeb(secret: string, who: Who) {
    await request({ action: 'link-open', secret }, {});
    const joined = await request({ action: 'link-join', secret }, { authorization: `Bearer ${bearer(who)}` });
    if (joined.body?.status !== 'joined') {
      return { joined: `${joined.status} ${JSON.stringify(joined.body)}`, typed: 0, replies: [] as string[], beforeYes: 0 };
    }
    let cookie = joined.set!;
    const call = async (body: object) => {
      await db.rows('DELETE FROM chat_usage');
      const response = await request({ installation: site, origin: siteOrigin, slot: joined.body.slot, ...body }, { cookie, authorization: `Bearer ${bearer(who)}` });
      cookie = response.set ?? cookie;
      return response;
    };
    const history = () => call({ action: 'customer-history', revision: null, after: 0, read: null });
    const read = async () => {
      const page = await history();
      const last = page.body?.messages?.at(-1)?.ordinal;
      if (last) {
        await call({ action: 'customer-history', revision: page.body.revision, after: 0, read: last });
      }
      return page;
    };
    await read();
    const beforeYes = await count();
    const replies: string[] = [];
    let typed = 0;
    for (let attempt = 1; attempt <= 2 && !typed; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 1100));
      const page = await read();
      const sent = await call({ action: 'customer-send', retry: randomUUID(), revision: page.body?.revision ?? null, text: 'yes', displayed: page.body?.messages?.at(-1)?.ordinal });
      replies.push(sent.body?.reply ? (await history()).body?.messages.find((item: any) => item.ordinal === sent.body.reply)?.body : `status ${sent.status}`);
      typed = await count() ? attempt : 0;
    }
    return { joined: 'joined', typed, replies, beforeYes };
  }

  const claimsBooked = (replies: string[]) => replies.filter(reply => /\b(?:confirmed|booked)\b/i.test(reply.replaceAll(/nothing has been booked( yet)?/gi, '')));

  it('LAUNCH-C: a typed "no" to the WhatsApp recap books nothing, and a later "yes" books none of it', async () => {
    const wa = await phone('decline');
    const who = account();
    const recap = await recapOnWhatsapp(wa, consultationAt('09'), who);

    expect(recap.join()).toContain('Consultation');
    expect(await count()).toBe(0);

    const declined = await wa.say('no');

    expect(await count()).toBe(0);
    expect(claimsBooked(declined)).toEqual([]);

    const later: string[] = [];
    for (let typed = 1; typed <= 3; typed++) {
      later.push(...await wa.say('yes'));

      expect(await count(), `"yes" number ${typed} after "no" booked the declined terms`).toBe(0);
    }

    expect(claimsBooked(later)).toEqual([]);

    // With nothing pending, NLU refuses a confirmation (503), so Core never weighs the "yes" above.
    // These two get through NLU, so Core itself must find nothing to book.
    script('UNKNOWN');
    for (let typed = 1; typed <= 2; typed++) {
      const replies = await wa.say('yes');

      expect(await count(), `evaluated "yes" number ${typed} after "no" booked the declined terms`).toBe(0);
      expect(claimsBooked(replies)).toEqual([]);
      expect(replies.join()).not.toContain('process your reply');
    }
    script();

    // Positive control: the same conversation can still book, and only what is asked and approved now.
    await wa.say(consultationAt('14'));

    expect(await count()).toBe(0);

    for (let typed = 1; typed <= 2 && !await count(); typed++) {
      await wa.say('yes');
    }
    const booked = await outcomes();
    note({ step: 'control', booked });

    expect(booked).toHaveLength(1);
    expect(booked[0].starts_at).toContain('T14:00');
  });

  it.each(['none', 'sent'] as const)('LAUNCH-D (%s): no delivery status: no booking on WhatsApp, web offered, one web yes books once', async (receipts) => {
    const wa = await phone(`nostatus-${receipts}`, receipts);
    const who = account();
    const recap = await recapOnWhatsapp(wa, consultationAt(receipts === 'none' ? '11' : '15'), who);

    expect(recap.join()).toContain('Consultation');

    const rounds: string[][] = [];
    for (let typed = 1; typed <= 4; typed++) {
      rounds.push(await wa.say('yes'));

      expect(await count(), `"yes" number ${typed} booked a recap with no delivery status`).toBe(0);
    }
    const seen = await db.rows('SELECT count(*)::int AS total FROM whatsapp_deliveries WHERE delivered_at IS NOT NULL OR read_at IS NOT NULL');

    expect(seen[0]!.total).toBe(0);

    const [first, second, third, fourth] = rounds.map(replies => replies.join('\n'));

    // Limitation 7 (restatement) may change these four.
    expect(first).toContain(PREFACE);
    expect(first).not.toContain(LATER_WHATSAPP);

    for (const reply of [second, third, fourth]) {
      expect(reply).toContain(LATER_WHATSAPP);
      expect(reply).toMatch(/Continue on the web to finish: https:\/\/chat\.example\.org\/chat\/link#[\w-]+/);
    }

    expect(claimsBooked(rounds.flat())).toEqual([]);

    // The offered web page: recorded, and no booking may exist before a web "yes".
    const web = await continueOnWeb(secretIn(rounds[3]!)!, who);
    note({ step: 'web continuation', ...web, booked: await outcomes() });

    expect(web.joined).toBe('joined');
    expect(web.beforeYes).toBe(0);
    expect(web.typed, 'the first web "yes" books').toBe(1);
    expect(await outcomes()).toEqual([{ status: 'confirmed', starts_at: `${day}T${receipts === 'none' ? '11' : '15'}:00:00.000Z` }]);
  });

  // Limitation 7, check 3: a recap Core published that WhatsApp never showed the customer.
  it.each([
    ['failed status', 'failed'],
    ['refused', 'failed'],
    ['closed window', 'expired'],
    ['rate limited', 'pending'],
  ] as const)('LAUNCH-F (%s): a later "yes" to an undelivered recap writes nothing', async (how, state) => {
    const wa = await phone(`undelivered-${how.replaceAll(' ', '-')}`);
    const who = account();
    undeliverable = how;
    const recap = await recapOnWhatsapp(wa, consultationAt('14'), who);

    expect(recap.join()).toContain('Consultation');

    const recapStates = async () => (await db.rows('SELECT state FROM whatsapp_deliveries WHERE reply_ordinal IS NOT NULL ORDER BY reply_ordinal DESC LIMIT 1')).map(row => row.state);

    expect(await recapStates()).toEqual([state]);

    await wa.say('yes');

    expect(await count()).toBe(0);

    // A queued recap goes out later, and the "yes" typed before it was shown still books nothing.
    // After a terminal failure, a second "yes" books nothing either.
    undeliverable = undefined;
    const later = how === 'rate limited' ? await wa.drain() : await wa.say('yes');
    note({ step: 'after delivery resumes', later: later.map(masked), booked: await outcomes() });

    expect(await count()).toBe(0);
  });

  // Limitation 7, check 3, button replies: the earlier recap's button after a newer one never arrived.
  it.each([
    ['failed status', 'failed'],
    // Refused buttons are queued once more as plain text.
    ['refused', 'pending'],
    ['closed window', 'expired'],
    ['rate limited', 'pending'],
  ] as const)('LAUNCH-G (%s): an earlier Confirm button writes nothing after an undelivered recap', async (how, state) => {
    vi.stubEnv('WHATSAPP_NATIVE_INTERACTIONS', '1');
    const wa = await phone(`tap-${how.replaceAll(' ', '-')}`);
    await recapOnWhatsapp(wa, consultationAt('14'), account());
    const button = wa.button();

    expect(button?.title).toBe('Confirm appointment');
    expect(await count()).toBe(0);

    undeliverable = how;
    const changed = await wa.say(consultationAt('15'));

    expect(changed.join()).toContain('Consultation');

    const newest = await db.rows('SELECT state FROM whatsapp_deliveries WHERE reply_ordinal IS NOT NULL ORDER BY reply_ordinal DESC LIMIT 1');

    expect(newest.map(row => row.state)).toEqual([state]);

    await wa.say(button!);

    expect(await count()).toBe(0);

    undeliverable = undefined;
    note({ step: 'after delivery resumes', later: (await wa.drain()).map(masked), booked: await outcomes() });
    await wa.say(button!);

    expect(await count()).toBe(0);
  });

  it.each([
    ['a word the sign-in text uses', ['card_number', 'email', 'name']],
    ['the supplied customer name', ['card_number', 'customer_contact_name']],
  ] as const)('LAUNCH-E: the sign-in text under a policy naming %s', async (_label, fields) => {
    vi.stubEnv('WHATSAPP_RESTRICTED_POLICY', policy([...fields]));
    const wa = await phone(`signin-${fields.length}`);
    const who = account();
    const all: string[] = [];
    const say = async (message: string) => {
      const replies = await wa.say(message);
      all.push(...replies);
      return replies;
    };

    let replies = await say(consultationAt('09'));
    if (/What name/.test(replies.join())) {
      replies = await say(NAME);
    }
    let secret = secretIn(replies);
    if (!secret) {
      replies = await say(consultationAt('09'));
      secret = secretIn(replies);
    }
    const signInText = replies.some(reply => reply.includes(SIGN_IN_WHATSAPP));
    note({ step: 'sign-in', offered: Boolean(secret), signInText });
    const restrictedName = (fields as readonly string[]).includes('customer_contact_name');

    // The link is always offered and delivered. A restricted name field replaces the sign-in text.
    expect(secret, 'no sign-in link was offered').toBeDefined();
    expect(signInText).toBe(!restrictedName);

    if (restrictedName) {
      expect(replies.join()).toContain('I can’t collect that detail in this chat.');
    }
    const sent = await db.rows('SELECT count(*)::int AS total, count(delivered_at)::int AS delivered FROM whatsapp_deliveries');

    expect(sent[0]!.total).toBeGreaterThan(0);
    expect(sent[0]!.delivered).toBe(sent[0]!.total);

    all.push(...await verify(wa, secret!, who));
    await say(NAME);
    await say(consultationAt('09'));
    await say('yes');
    await say('yes');
    const booked = await outcomes();
    const stored = await db.rows('SELECT count(*)::int AS total FROM whatsapp_deliveries WHERE delivered_at IS NOT NULL');
    note({ step: 'end', booked, delivered: stored[0]!.total, withheld: all.filter(reply => reply.includes(WITHHELD_REPLY)).length });

    // Neither variant sends the supplied name, or any email address, back to the phone.
    expect(all.filter(reply => /\bLiz\b|\bStone\b/.test(masked(reply)))).toEqual([]);
    expect(all.filter(reply => /[\w.+-]+@[\w-]+\.\w+/.test(masked(reply)))).toEqual([]);
    expect(booked).toEqual([]);
  });
});
