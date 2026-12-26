// ADR-012 Phase 6 portion 6G, journey J4: one phase of a floor check, on a database kept across runs.
// Self-contained on purpose: it is copied unchanged into pinned floor trees. It never resets, reseeds or
// migrates; only the make phases seed. Run through paired-6g-j4.py; skipped without P4_PHASE.
import { Buffer } from 'node:buffer';
import { createSign, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';

import { type NextFetchEvent, NextRequest } from 'next/server';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { POST } from '@/app/api/chat/route';
import { connection } from '@/libs/DB';
import middleware from '@/middleware';

const { getSession } = vi.hoisted(() => ({ getSession: vi.fn() }));
vi.mock('@clerk/nextjs/server', async original => ({
  ...await original<typeof import('@clerk/nextjs/server')>(),
  auth: vi.fn(),
  clerkClient: async () => ({
    sessions: { getSession },
    organizations: { getOrganizationMembershipList: async () => ({ data: [], totalCount: 0 }) },
    users: { getOrganizationMembershipList: async () => ({ data: [], totalCount: 0 }), updateUser: async () => ({}) },
  }),
}));

type Route = Record<string, ((request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>) | undefined>;
type Who = { subject: string; session: string };
type Snapshot = Record<string, Record<string, unknown>[]>;

const phase = process.env.P4_PHASE ?? '';
const own = 'https://chat.example.org';
const siteOrigin = 'https://shop.example.net';
const NAME = 'My name is Liz Stone';

describe.skipIf(!phase || process.env.DB_NAME !== 'dialogcart_test_p6_whatsapp')('ADR-012 6G J4 floor', { timeout: 400000 }, () => {
  const statePath = process.env.P4_STATE!;
  const state: any = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {};
  const save = () => writeFileSync(statePath, JSON.stringify(state, null, 1));
  const note = (value: Record<string, unknown>) => {
    process.stdout.write(`J4 ${phase} ${JSON.stringify(value)}\n`);
  };
  let db: Client;
  let bridge: ReturnType<typeof createServer>;

  const open = async (database: string) => {
    const client = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.CHAT_FIXTURE_USER, database });
    await client.connect();
    return client;
  };
  const rows = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows as any[];

  // Every row of every table of both databases, in a stable order.
  const snapshot = async () => {
    const out: Snapshot = {};
    for (const database of [process.env.DB_NAME!, 'dialogcart_core']) {
      const client = await open(database);
      try {
        const tables = (await client.query('SELECT table_schema AS s, table_name AS t FROM information_schema.tables WHERE table_type=\'BASE TABLE\' AND table_schema NOT IN (\'pg_catalog\',\'information_schema\') ORDER BY 1,2')).rows;
        for (const { s, t } of tables) {
          out[`${s}.${t}`] = (await client.query(`SELECT row_to_json(x)::text AS r FROM "${s}"."${t}" x ORDER BY 1`)).rows.map(row => JSON.parse(row.r));
        }
      } finally {
        await client.end();
      }
    }
    return out;
  };

  // Rows recorded earlier that no longer exist with the same values. Columns added since are ignored.
  const missing = (before: Snapshot, after: Snapshot, ignore: string[] = []) => Object.entries(before).flatMap(([table, list]) => {
    const left = [...(after[table] ?? [])];
    return list.filter((row) => {
      const at = left.findIndex(other => Object.entries(row).every(([column, value]) => ignore.includes(column) || JSON.stringify(other[column]) === JSON.stringify(value)));
      if (at >= 0) {
        left.splice(at, 1);
      }
      return at < 0;
    }).map(row => ({ table, row }));
  });
  const changed = (before: Snapshot, after: Snapshot) => [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter(table => JSON.stringify(before[table]) !== JSON.stringify(after[table]));

  const bookings = async () => JSON.parse(JSON.stringify(await rows(`SELECT b.id, c.name AS service, b.status, b.starts_at, b.ends_at, b.total_amount
    FROM bookings b JOIN catalog_items c ON c.id=b.catalog_item_id WHERE b.organization_id=1 ORDER BY b.created_at`)));

  const whatsappRows = async () => {
    const all = await snapshot();
    return Object.fromEntries(Object.entries(all).flatMap(([table, list]) => {
      if (table.startsWith('public.whatsapp_')) {
        return [[table, list]];
      }
      return table === 'public.chat_installations' ? [[table, list.filter(row => row.channel === 'whatsapp')]] : [];
    }));
  };

  // A signed message to an endpoint the stop procedure disabled is acknowledged and leaves nothing behind.
  const refusedByStoppedEndpoint = async () => {
    const wa: any = await import('./whatsapp.fixtures');
    vi.stubEnv('DIALOGCART_WHATSAPP_SECRET_DIR', (await wa.secretDirectory()).dir);
    const target = (await rows(`SELECT organization_id AS "organizationId", installation_id AS "installationId", app_ref AS "appRef",
      waba_id AS "wabaId", phone_number_id AS "phoneNumberId", active FROM whatsapp_endpoints LIMIT 1`))[0]!;

    expect(target.active).toBe(false);

    const before = await whatsappRows();
    // The discard is signalled as a warning; it is expected here and asserted.
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const status = await wa.post(wa.payload(wa.entry(target, { messages: [wa.text(wa.user('after-stop'), 'Hello after the stop')] })));
    note({ step: 'webhook to a stopped endpoint', status });

    expect(warned.mock.calls.map(call => String(call[0])).join('\n')).toContain('"discarded":1');

    warned.mockRestore();

    expect(status).toBe(200);
    expect(await whatsappRows()).toEqual(before);
  };

  // ---- Web side ----
  const account = (): Who => ({ subject: `user_${randomBytes(6).toString('hex')}`, session: `sess_${randomUUID()}` });
  const remember = (who: Who) => {
    state.sessions = { ...state.sessions, [who.session]: who.subject };
    return who;
  };
  const bearer = (who: Who) => {
    const now = Math.floor(Date.now() / 1000);
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const body = `${encode({ alg: 'RS256', typ: 'JWT', kid: 'ins_test' })}.${encode({ sub: who.subject, sid: who.session, azp: own, iss: 'https://clerk.example.org', iat: now - 1, nbf: now - 1, exp: now + 60, fva: [0, -1] })}`;
    return `${body}.${createSign('RSA-SHA256').update(body).sign(state.privateKey).toString('base64url')}`;
  };
  const request = async (body: object, headers: Record<string, string>) => {
    const response = await POST(new NextRequest(`${own}/api/chat`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'origin': own, ...headers } }));
    const raw = await response.text();
    return { status: response.status, body: raw ? JSON.parse(raw) : null, set: response.headers.get('set-cookie')?.split(';')[0] };
  };

  function browser(slot: string, initial = '', who?: Who) {
    let cookie = initial;
    const call = async (body: object) => {
      await rows('DELETE FROM chat_usage');
      const response = await request({ installation: state.site, origin: siteOrigin, slot, ...body }, { cookie, ...(who ? { authorization: `Bearer ${bearer(who)}` } : {}) });
      cookie = response.set ?? cookie;
      return response;
    };
    const history = () => call({ action: who ? 'customer-history' : 'history', revision: null, after: 0, read: null });
    const say = async (body: string) => {
      let page = await history();
      const last = page.body?.messages?.at(-1)?.ordinal;
      if (last) {
        await call({ action: who ? 'customer-history' : 'history', revision: page.body.revision, after: 0, read: last });
        page = await history();
      }
      // The pinned base and floor (a) route schemas are strict and do not know `displayed`.
      const displayed = readFileSync('src/app/api/chat/route.ts', 'utf8').includes('displayed') ? { displayed: last } : {};
      const sent = await call({ action: who ? 'customer-send' : 'send', retry: randomUUID(), revision: page.body?.revision ?? null, text: body, ...displayed });
      const reply = (sent.body?.reply ? (await history()).body?.messages.find((item: any) => item.ordinal === sent.body.reply)?.body : '') as string;
      note({ channel: 'web', said: body, status: sent.status, reply });

      expect(sent.status, JSON.stringify(sent.body)).toBe(200);

      return reply;
    };
    const messages = async () => ((await history()).body?.messages ?? []).map((item: any) => item.body as string);
    return { call, say, history, messages, slot, who, cookie: () => cookie };
  }

  const signedIn = async () => {
    const who = remember(account());
    const slot = randomUUID();
    const visitor = browser(slot);
    const issued = await visitor.call({ action: 'issue', consent: true });

    expect(issued.status, 'new visitor admission').toBe(200);

    const identified = await request({ action: 'customer-identify', installation: state.site, origin: siteOrigin }, { cookie: issued.set!, authorization: `Bearer ${bearer(who)}` });
    const web = browser(slot, [issued.set, identified.set].filter(Boolean).join('; '), who);
    const started = await web.call({ action: 'customer-start' });

    expect([identified.status, started.status]).toEqual([200, 200]);

    return web;
  };

  const consultationAt = (hour: string) => `Book a consultation on ${state.day} at ${hour}:00`;

  // One recap, one typed approval (shown again at most once), one more booking.
  async function book(web: ReturnType<typeof browser>, hour: string) {
    const before = (await bookings()).length;
    let recap = await web.say(consultationAt(hour));
    if (/what name/i.test(recap)) {
      recap = await web.say(NAME);
    }

    expect((await bookings()).length, 'booked before approval').toBe(before);

    for (let typed = 0; typed < 2 && (await bookings()).length === before; typed++) {
      await web.say('yes');
    }

    expect((await bookings()).length, 'approval did not book once').toBe(before + 1);
  }

  const reopen = () => browser(state.web.slot, state.web.cookie, state.web.who);
  const keep = async (web: ReturnType<typeof browser>) => {
    state.web = { slot: web.slot, who: web.who, messages: await web.messages() };
    state.web.cookie = web.cookie();
  };

  beforeAll(async () => {
    state.day ??= new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
    state.site ??= randomUUID();
    state.digest ??= randomBytes(32).toString('base64url');
    if (!state.privateKey) {
      const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
      state.privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
      state.publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    }
    const booking = (values: object) => ({ entities: {}, text_ownership: { customer_contact_name: null }, calendar_assertion: { weekday: 'none', day: 0 }, semantic_availability: 'direct', date: { start: '' }, availability_branches: [], excluded_dates: [], ...values });
    const decision = (intent: string) => ({ intent, response_act: null, secondary_intent: null, has_material_condition: false });
    const create = (values: object) => ({ stage1: decision('CREATE_APPOINTMENT'), stage2: booking(values) });
    const turns: Record<string, unknown> = {
      'yes': { stage1: decision('CONFIRM_ACTION'), stage2: booking({}) },
      [NAME]: create({ entities: { customer_contact_name: 'Liz Stone' }, text_ownership: { customer_contact_name: 'REQUESTED_ANSWER' } }),
    };
    for (const hour of ['08', '09', '10', '11', '12', '13', '14', '15', '16', '17']) {
      turns[consultationAt(hour)] = create({ entities: { service: 'Consultation' }, date: { start: state.day }, time: { start: `${hour}:00` } });
    }
    writeFileSync(process.env.P4_SCRIPT!, JSON.stringify(turns));

    // Linking is off in every J4 phase: the stop procedure turns it off before any rollback. P4_LINKING=1 is only for a
    // separately labelled control that departs from that procedure, to tell a linking-off refusal from a floor defect.
    for (const [name, value] of Object.entries({
      DIALOGCART_ASSISTANCE_TENANTS: '',
      DIALOGCART_ASSISTANCE_DRAIN_TENANTS: '',
      WHATSAPP_TEXT_TURNS: '',
      WHATSAPP_VOICE: '',
      WHATSAPP_NATIVE_INTERACTIONS: '',
      CHAT_CHANNEL_LINKING: process.env.P4_LINKING ?? '',
      // The operator's restricted policy, which a web turn must carry while linking is on (the same value as the journeys).
      ...(process.env.P4_LINKING === '1' ? { WHATSAPP_RESTRICTED_POLICY: JSON.stringify({ version: 1, fields: ['card_number'] }) } : {}),
      CHAT_COMMERCE_ORIGIN: own,
      CHAT_INSTALL_ORIGINS: siteOrigin,
      CLERK_JWT_KEY: state.publicKey,
      CUSTOMER_IDENTITY_KEY_ID: 'k1',
      CUSTOMER_IDENTITY_DIGEST_KEY: state.digest,
    })) {
      vi.stubEnv(name, value);
    }
    getSession.mockImplementation(async (id: string) => {
      const userId = state.sessions?.[id];
      if (!userId) {
        throw Object.assign(new Error('gone'), { status: 404 });
      }
      return { status: 'active', userId, createdAt: Date.now(), expireAt: Date.now() + 3_600_000, abandonAt: Date.now() + 3_600_000 };
    });
    db = await open(process.env.DB_NAME!);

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
      res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/json' });
      res.end(Buffer.from(await response.arrayBuffer()));
    });
    await new Promise<void>(resolve => bridge.listen(Number(process.env.P4_BRIDGE_PORT), '127.0.0.1', resolve));
  });

  afterAll(async () => {
    bridge?.close();
    await db?.end();
    await connection.end();
  });

  // ---- Make: seed once and create web state (floor a and the upgrade from the accepted base) ----
  it.runIf(phase === 'make')('J4 make: seeded business, a web booking and, when asked, an unused WhatsApp installation', async () => {
    await rows('UPDATE organizations SET business_category_id=\'other_services\', timezone=\'UTC\', clerk_org_id=CASE WHEN id=1 THEN \'one\' ELSE \'two\' END');
    const staff = (await rows('INSERT INTO staff(organization_id,name,role,is_available,work_start_time,work_end_time) VALUES (1,\'Ana\',\'stylist\',true,\'08:00\',\'18:00\') RETURNING id'))[0].id;
    const service = (await rows('INSERT INTO catalog_items(organization_id,type,name,config) VALUES (1,\'service\',\'Consultation\',$1) RETURNING id', [{ durationMinutes: 30, price: 0, reservationFee: 0 }]))[0].id;
    await rows('INSERT INTO staff_services(staff_id,service_id) VALUES ($1,$2)', [staff, service]);
    await rows('INSERT INTO availability_settings(id,organization_id,config) VALUES ($1,1,$2)', [randomUUID(), {
      business_hours: Array.from({ length: 7 }, (_, dayOfWeek) => ({ dayOfWeek, isOpen: true, startTime: '08:00', endTime: '18:00' })),
      booking_rules: { earliestBookingHours: 0, latestBookingHours: 24 * 30 },
      cancellation_rules: { refundType: 'none', cancelBeforeHours: 0, refundPercent: 0 },
      rescheduling_policy: { type: 'always' },
    }]);
    const revision = randomUUID();
    // Version 1: what a business with no Phase 5 or 6 requirement holds, and what every floor Core reads.
    await rows('INSERT INTO organization_entity_publications(organization_id,revision,entity_configuration) VALUES (1,$1,$2)', [revision, { schema_version: 1, revision, entities: {}, service_overrides: {} }]);
    await rows('INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at) VALUES (1,$1,$2,true,now()-interval \'1 hour\')', [state.site, siteOrigin]);
    if (process.env.P4_WHATSAPP_UNUSED === '1') {
      const installation = randomUUID();
      await rows('INSERT INTO chat_installations(organization_id,id,channel,enabled,verified_at) VALUES(1,$1,\'whatsapp\',true,now())', [installation]);
      await rows('INSERT INTO whatsapp_endpoints(organization_id,installation_id,phone_number_id,waba_id,app_ref,credential_ref,display_name,consent_mode,active,revision,web_installation_id,display_phone_number) VALUES(1,$1,\'5550001\',\'900\',\'main\',\'wa-first\',\'Shop\',\'notice\',false,gen_random_uuid(),$2,\'+447700900123\')', [installation, state.site]);
    }
    const web = await signedIn();
    await book(web, '10');
    await keep(web);
    state.snapshot = await snapshot();
    save();
    note({ step: 'made', bookings: await bookings() });
  });

  // Records the state that a make run under the journeys file left, without changing it.
  it.runIf(phase === 'snap')('J4 snapshot', async () => {
    state.snapshot = await snapshot();
    save();
  });

  // ---- Check: floor (a), the upgrade, the old send contract and every redeploy ----
  it.runIf(phase === 'check')('J4 check: stored records are unchanged and the web works', async () => {
    const now = await snapshot();
    const before = await bookings();
    if (process.env.P4_COMPARE === 'kept') {
      // Per-minute rate counters, which this driver itself deletes before each web call (a failed phase leaves the
      // recorded ones deleted). They are not records.
      delete state.snapshot['public.chat_usage'];
      // Upgrade or redeploy with migrations: every earlier row is still there with its values.
      // One change is by design: a floor older than the binding record cannot close it on erasure, so the
      // backfill closes it (binding NULL). Only a record naming an erased binding may change that way.
      const bindings = 'public.chat_conversation_bindings';
      if (state.snapshot[bindings]) {
        const live = new Set(now['public.customer_identity_bindings']!.map(row => row.id));
        state.snapshot[bindings] = state.snapshot[bindings].map((row: any) => {
          const current = now[bindings]!.find(other => other.organization_id === row.organization_id && other.conversation_id === row.conversation_id);
          if (row.binding_id && !live.has(row.binding_id) && current && current.binding_id === null) {
            note({ step: 'backfill closed the record of an erased binding', conversation: row.conversation_id });
            return current;
          }
          return row;
        });
      }
      expect(missing(state.snapshot, now, (process.env.P4_IGNORE ?? '').split(','))).toEqual([]);
    } else {
      expect(changed(state.snapshot, now), 'starting these processes changed the stored data').toEqual([]);
    }
    const whatsapp = await whatsappRows();
    if (state.erased) {
      const page = await reopen().history();
      note({ step: 'erased history', status: page.status });

      expect(page.status).toBeLessThan(500);

      const shown = JSON.stringify(page.body ?? {});

      expect(state.web.messages.filter((body: string) => shown.includes(body))).toEqual([]);
    } else {
      const page = await reopen().history();

      expect(page.status).toBe(200);
      expect(page.body.messages.map((item: any) => item.body)).toEqual(expect.arrayContaining(state.web.messages));
    }
    const web = await signedIn();
    await book(web, process.env.P4_HOUR!);

    expect((await bookings()).slice(0, before.length), 'an earlier booking changed').toEqual(before);
    expect(await whatsappRows()).toEqual(whatsapp);

    // Before linking could be enabled again, every bound-grant conversation needs its binding record. The plan places
    // this after redeploy and the migrator's backfill, not while the floor is running (old code writes no records).
    if (process.env.P4_UPGRADE === '1') {
      expect(await rows(`SELECT g.conversation_id FROM chat_visitor_grants g WHERE g.customer_binding_id IS NOT NULL AND g.revoked_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM chat_conversation_bindings b WHERE b.organization_id=g.organization_id AND b.conversation_id=g.conversation_id)`)).toEqual([]);
    }

    state.snapshot = await snapshot();
    save();
  });

  // ---- Floor (b): WhatsApp grants and a booking; linking never enabled ----
  it.runIf(phase === 'floor-b')('J4 floor b: retention ages WhatsApp grants and content, erasure works, bookings stay', async () => {
    expect(changed(state.snapshot, await snapshot()), 'starting these processes changed the stored data').toEqual([]);

    const booked = await bookings();
    await refusedByStoppedEndpoint();
    const queue: any = await import('./whatsappQueue');
    const identity: any = await import('./customerBinding');
    const grants = () => rows('SELECT revoked_at FROM chat_visitor_grants WHERE thread_id IS NOT NULL');
    const content = async () => (await rows(`SELECT (SELECT count(*) FROM whatsapp_events WHERE content IS NOT NULL)::int
      + (SELECT count(*) FROM whatsapp_deliveries WHERE content IS NOT NULL)::int AS n`))[0].n as number;
    const stored = { grants: await grants(), content: await content(), threads: await rows('SELECT id FROM whatsapp_threads') };

    expect(stored.grants.filter(row => !row.revoked_at).length).toBeGreaterThan(0);

    await rows('UPDATE whatsapp_threads SET created_at=created_at - interval \'31 days\'');
    await rows('UPDATE whatsapp_events SET received_at=received_at - interval \'31 days\', sent_at=sent_at - interval \'31 days\'');
    await rows('UPDATE whatsapp_deliveries SET created_at=created_at - interval \'31 days\'');
    // Cleanup logs its maintenance counts; that line is expected here and asserted.
    const logged = vi.spyOn(console, 'info').mockImplementation(() => {});
    const report = await queue.cleanup();
    note({ step: 'cleanup', stored: { grants: stored.grants.length, content: stored.content, threads: stored.threads.length }, report });

    expect(logged.mock.calls.map(call => String(call[0])).join('\n')).toContain('"event":"whatsapp_maintenance"');

    expect(report.idleThreads).toBeGreaterThan(0);
    expect(report.grantsRevoked).toBeGreaterThan(0);
    expect(report.deleted).toBeGreaterThan(0);
    expect((await grants()).filter(row => !row.revoked_at)).toEqual([]);
    expect(await content()).toBe(0);
    expect(await rows('SELECT id FROM whatsapp_threads WHERE address IS NOT NULL')).toEqual([]);
    // A second pass over aged, revoked rows finds nothing and does not fail.
    await expect(queue.cleanup()).resolves.toBeTruthy();

    const binding = (await rows('SELECT customer_binding_id AS id FROM chat_visitor_grants WHERE customer_binding_id IS NOT NULL AND revoked_at IS NULL LIMIT 1'))[0]!.id;

    expect(await identity.eraseCustomerIdentity(1, binding, 'operator_6g')).toBe(true);

    const page = await reopen().history();
    note({ step: 'erased history', status: page.status });

    expect(page.status).toBeLessThan(500);
    expect(page.status).not.toBe(200);

    state.erased = true;

    expect(await bookings()).toEqual(booked);

    await book(await signedIn(), process.env.P4_HOUR!);
    state.snapshot = await snapshot();
    save();
  });

  // ---- Floor (c): links used, conversation joined ----
  it.runIf(phase === 'floor-c')('J4 floor c: the web actor reads and continues the joined conversation; binding enforced', async () => {
    expect(changed(state.snapshot, await snapshot()), 'starting these processes changed the stored data').toEqual([]);

    const identity: any = await import('./customerBinding');
    const booked = await bookings();
    await refusedByStoppedEndpoint();
    const web = reopen();
    const page = await web.history();

    expect(page.status).toBe(200);
    expect(page.body.messages.map((item: any) => item.body)).toEqual(expect.arrayContaining(state.web.messages));

    const leaks = (value: unknown) => state.web.messages.filter((body: string) => JSON.stringify(value ?? {}).includes(body));
    const other = remember(account());
    const different = await browser(state.web.slot, state.web.cookie, other).history();
    const anonymous = await browser(state.web.slot, state.web.cookie).history();
    note({ step: 'refusals', different: different.status, anonymous: anonymous.status });

    expect([different.status >= 400 && different.status < 500, anonymous.status >= 400 && anonymous.status < 500]).toEqual([true, true]);
    expect([...leaks(different.body), ...leaks(anonymous.body)]).toEqual([]);

    // Recap and approval are both on web, so nothing depends on a confirmation crossing channels.
    await book(web, process.env.P4_HOUR!);
    await keep(web);

    expect((await bookings()).slice(0, booked.length)).toEqual(booked);

    const kept = await bookings();
    const binding = (await rows('SELECT customer_binding_id AS id FROM chat_visitor_grants WHERE customer_binding_id IS NOT NULL AND revoked_at IS NULL LIMIT 1'))[0]!.id;
    const proofs = () => rows('SELECT * FROM chat_channel_links');
    const before = await proofs();
    note({ step: 'link proofs before erasure', count: before.length });

    expect(before.length, 'no link proof to erase').toBeGreaterThan(0);
    expect(await identity.eraseCustomerIdentity(1, binding, 'operator_6g')).toBe(true);
    expect(await proofs()).toEqual([]);
    expect(await rows('SELECT 1 FROM chat_visitor_grants WHERE customer_binding_id=$1 AND revoked_at IS NULL', [binding])).toEqual([]);

    const refused = await reopen().history();
    note({ step: 'erased history', status: refused.status });

    expect(refused.status >= 400 && refused.status < 500).toBe(true);
    expect(leaks(refused.body)).toEqual([]);
    expect(await bookings()).toEqual(kept);

    state.erased = true;
    state.snapshot = await snapshot();
    save();
  });
});
