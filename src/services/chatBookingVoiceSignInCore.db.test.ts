import { Buffer } from 'node:buffer';
import { createHash, createSign, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';

import { type NextFetchEvent, NextRequest } from 'next/server';
import { Client } from 'pg';
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';

import { POST as attachmentPost } from '@/app/api/chat/attachments/route';
import { POST as audioPost } from '@/app/api/chat/audio/route';
import { POST } from '@/app/api/chat/route';
import { connection } from '@/libs/DB';
import middleware from '@/middleware';
import { viewBookingDocument } from '@/services/bookingDocuments';

import { memory } from '../../tests/support/attachmentStore';
import { frame } from './chatFrame';

// ADR-012 5D paired: one journey across voice, a required document, sign-in and the typed yes. Commerce
// routes against a real Core and the real NLU pipeline behind the application middleware; only object
// storage, the provider, the transcriber and Clerk are stand-ins.
const { auth, orgList, userList, updateUser } = vi.hoisted(() => ({ auth: vi.fn(), orgList: vi.fn(), userList: vi.fn(), updateUser: vi.fn() }));
vi.mock('@clerk/nextjs/server', async original => ({
  ...await original<typeof import('@clerk/nextjs/server')>(),
  auth,
  clerkClient: async () => ({ organizations: { getOrganizationMembershipList: orgList }, users: { getOrganizationMembershipList: userList, updateUser } }),
}));
vi.mock('@/utils/storage', async original => ({
  ...await original<typeof import('@/utils/storage')>(),
  attachmentObject: (await import('../../tests/support/attachmentStore')).memory.object,
}));

const paired = process.env.RUN_EXACT_CREATE_DB_TESTS === '1' && process.env.DB_NAME === 'dialogcart_test_chat'
  && !!process.env.P4_PROVIDER && !!process.env.P4_SCRIPT;

const own = 'https://chat.example.org';
const referral = 'requirement_referral_1a2b3c4d';

type Route = Record<string, ((request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>) | undefined>;

it.skipIf(!paired)('prepares anonymously by voice and file, then books after sign-in with the same file', { timeout: 200000 }, async () => {
  const site = { installation: randomUUID(), origin: 'https://shop.example.net' };
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  vi.stubEnv('CHAT_COMMERCE_ORIGIN', own);
  vi.stubEnv('CHAT_INSTALL_ORIGINS', site.origin);
  vi.stubEnv('CLERK_JWT_KEY', keys.publicKey.export({ type: 'spki', format: 'pem' }).toString());
  vi.stubEnv('CUSTOMER_IDENTITY_KEY_ID', 'k1');
  vi.stubEnv('CUSTOMER_IDENTITY_DIGEST_KEY', randomBytes(32).toString('base64url'));
  vi.stubEnv('DIALOGCART_CUSTOMER_ATTACHMENTS', '1');
  vi.stubEnv('DIALOGCART_CUSTOMER_VOICE', '1');
  vi.stubEnv('DIALOGCART_ATTACHMENT_POLICY', JSON.stringify({ unsent_seconds: 600, retention_seconds: 604800, anonymous: { enabled: true, files: 5, bytes: 15_000_000 }, classes: { short: { seconds: 2_592_000, label: '30 days' } } }));
  for (const [name, value] of Object.entries({ ENDPOINT: 'http://127.0.0.1:9', REGION: 'r', BUCKET: 'files', ENVIRONMENT: 'test', ACCESS_KEY_ID: 'run', SECRET_ACCESS_KEY: 's', CLEANUP_ACCESS_KEY_ID: 'clean', CLEANUP_SECRET_ACCESS_KEY: 's' })) {
    vi.stubEnv(`ATTACHMENT_S3_${name}`, value);
  }
  const observer = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.CHAT_FIXTURE_USER, database: 'dialogcart_test_chat' });
  await observer.connect();

  // The business: one appointment service, one staff member, open all week, one required document.
  const day = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  await observer.query('UPDATE organizations SET business_category_id=\'other_services\', timezone=\'UTC\', clerk_org_id=CASE WHEN id=1 THEN \'one\' ELSE \'two\' END');
  const service = (await observer.query('INSERT INTO catalog_items(organization_id,type,name,config) VALUES (1,\'service\',\'Consultation\',\'{"durationMinutes":30,"price":0,"reservationFee":0}\') RETURNING id')).rows[0].id;
  const staff = (await observer.query('INSERT INTO staff(organization_id,name,role,is_available,work_start_time,work_end_time) VALUES (1,\'Ana\',\'stylist\',true,\'08:00\',\'18:00\') RETURNING id')).rows[0].id;
  await observer.query('INSERT INTO staff_services(staff_id,service_id) VALUES ($1,$2)', [staff, service]);
  await observer.query('INSERT INTO availability_settings(id,organization_id,config) VALUES ($1,1,$2)', [randomUUID(), {
    business_hours: Array.from({ length: 7 }, (_, dayOfWeek) => ({ dayOfWeek, isOpen: true, startTime: '08:00', endTime: '18:00' })),
    booking_rules: { earliestBookingHours: 0, latestBookingHours: 24 * 30 },
    cancellation_rules: { refundType: 'none', cancelBeforeHours: 0, refundPercent: 0 },
    rescheduling_policy: { type: 'always' },
  }]);
  const revision = randomUUID();
  await observer.query('INSERT INTO organization_entity_publications(organization_id,revision,entity_configuration) VALUES (1,$1,$2)', [revision, {
    schema_version: 3,
    revision,
    entities: { [referral]: { type: 'document', formats: ['pdf', 'png'], retention_class: 'short', display_label: 'Referral letter', required: true } },
    service_overrides: {},
  }]);
  await observer.query(`INSERT INTO organization_speech_settings (organization_id,incoming,attachments) VALUES (1,true,true)
    ON CONFLICT (organization_id) DO UPDATE SET incoming=true, attachments=true`);
  await observer.query('INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at) VALUES (1,$1,$2,true,now()-interval \'1 hour\')', [site.installation, site.origin]);
  userList.mockResolvedValue({ data: [], totalCount: 0 });

  const spoken = process.env.VOICE_TRANSCRIPT!;
  const booking = (values: object) => ({ entities: {}, text_ownership: { customer_contact_name: null }, calendar_assertion: { weekday: 'none', day: 0 }, semantic_availability: 'direct', date: { start: '' }, availability_branches: [], excluded_dates: [], ...values });
  const decision = (intent: string) => ({ intent, response_act: null, secondary_intent: null, has_material_condition: false });
  writeFileSync(process.env.P4_SCRIPT!, JSON.stringify({
    [`Book a consultation on ${day} at 11:00`]: { stage1: decision('CREATE_APPOINTMENT'), stage2: booking({ entities: { service: 'Consultation' }, date: { start: day }, time: { start: '11:00' } }) },
    'My name is Liz Stone': { stage1: decision('CREATE_APPOINTMENT'), stage2: booking({ entities: { customer_contact_name: 'Liz Stone' }, text_ownership: { customer_contact_name: 'REQUESTED_ANSWER' } }) },
    'Here is my referral': { stage1: decision('CREATE_APPOINTMENT'), stage2: booking({}), satisfies: [referral] },
    'yes': { stage1: decision('CONFIRM_ACTION'), stage2: booking({}) },
    // The recording's words are the runner's; run with VOICE_TRANSCRIPT=yes for the spoken-yes case.
    [spoken]: { stage1: decision('CREATE_APPOINTMENT'), stage2: booking({}) },
  }));

  // Every internal route Core calls, served by the real route module.
  const modules = import.meta.glob<Route>('../app/api/internal/**/route.ts');
  const served: { method: string; path: string; status: number; body: string }[] = [];
  const admitted: string[] = [];
  const bridge = createServer(async (req, res) => {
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
    // The application middleware decides first: only what it passes on reaches a route.
    const gate = await middleware(new NextRequest(url, { method: req.method, headers: req.headers as Record<string, string> }), {} as NextFetchEvent);
    if (gate?.headers.get('x-middleware-next') !== '1') {
      response = new Response(null, { status: gate?.status ?? 500 });
    } else if (found && handler) {
      admitted.push(`${req.method} ${url.pathname.replace('/api/internal/', '')}`);
      const params = Object.fromEntries(found.pattern.flatMap((part, i) => part.startsWith('[') ? [[part.slice(1, -1), segments[i]!]] : []));
      response = await handler(new NextRequest(url, { method: req.method, headers: req.headers as Record<string, string>, ...(body.length ? { body } : {}) }), { params: Promise.resolve(params) });
    }
    const data = Buffer.from(await response.arrayBuffer());
    served.push({ method: req.method!, path: url.pathname.replace('/api/internal/', ''), status: response.status, body: data.toString().slice(0, 300) });
    res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/json' });
    res.end(data);
  });
  await new Promise<void>(resolve => bridge.listen(Number(process.env.P4_BRIDGE_PORT), '127.0.0.1', resolve));

  try {
    const slot = randomUUID();
    let cookie = '';
    const subject = `user_${randomBytes(6).toString('hex')}`;
    const session = `sess_${randomUUID()}`;
    const bearer = () => {
      const now = Math.floor(Date.now() / 1000);
      const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
      const body = `${encode({ alg: 'RS256', typ: 'JWT', kid: 'ins_test' })}.${encode({ sub: subject, sid: session, azp: own, iss: 'https://clerk.example.org', iat: now - 1, nbf: now - 1, exp: now + 60 })}`;
      return `${body}.${createSign('RSA-SHA256').update(body).sign(keys.privateKey).toString('base64url')}`;
    };
    const headers = (type: string, signed: boolean) => ({ 'content-type': type, 'sec-fetch-site': 'same-origin', 'origin': own, cookie, ...(signed ? { authorization: `Bearer ${bearer()}` } : {}) });
    const chat = async (body: object, signed = true) => {
      const response = await POST(new NextRequest(`${own}/api/chat`, { method: 'POST', body: JSON.stringify({ ...site, slot, ...body }), headers: headers('application/json', signed) }));
      const set = response.headers.get('set-cookie');
      cookie = set ? set.split(';')[0]! : cookie;
      return { status: response.status, body: await response.json() };
    };
    await chat({ action: 'issue', consent: true }, false);

    let current: number | null = null;
    let signedIn = false;
    const transcript: { said: string; status: number; reply: string | null }[] = [];
    const explain = () => JSON.stringify({ transcript, served: served.map(item => `${item.method} ${item.path} ${item.status}${item.status >= 400 ? ` ${item.body}` : ''}`) }, null, 1);
    const history = async () => (await chat({ action: signedIn ? 'customer-history' : 'history', revision: null, after: 0, read: null }, signedIn)).body;
    const replied = async (receipt: { reply?: number; revision?: number }) => {
      current = receipt.revision ?? current;
      const page = await history();
      return receipt.reply ? String(page.messages.find((item: { ordinal: number }) => item.ordinal === receipt.reply)?.body) : 'null';
    };
    const say = async (text: string, attachments?: string[]) => {
      const sent = await chat({ action: signedIn ? 'customer-send' : 'send', retry: randomUUID(), revision: current, text, ...(attachments ? { attachments } : {}) }, signedIn);
      const reply = await replied(sent.body ?? {});
      transcript.push({ said: text, status: sent.status, reply });
      return reply;
    };

    // Anonymous: a recording, the date and time, then the required file.
    const wav = Buffer.from(JSON.parse(readFileSync('tests/contracts/multimodal/voice-send.json', 'utf8')).wav_hex, 'hex');
    const recorded = await audioPost(new NextRequest(`${own}/api/chat/audio`, { method: 'POST', body: frame({ ...site, slot, mode: 'visitor', retry: randomUUID(), revision: current }, new Uint8Array(wav)), headers: headers('application/octet-stream', false) }));
    const receipt = await recorded.json();

    expect(recorded.status, JSON.stringify(receipt) + explain()).toBe(200);

    transcript.push({ said: `(recording) ${spoken}`, status: recorded.status, reply: await replied(receipt) });
    await say(`Book a consultation on ${day} at 11:00`);

    const image = await sharp({ create: { width: 40, height: 40, channels: 3, background: 'white' } }).png().toBuffer();
    const uploaded = await (await attachmentPost(new NextRequest(`${own}/api/chat/attachments`, { method: 'POST', body: frame({ ...site, slot, mode: 'visitor', upload: randomUUID(), declared_type: 'image/png' }, new Uint8Array(image)), headers: headers('application/octet-stream', false) }))).json();

    expect(uploaded.id, JSON.stringify(uploaded) + explain()).toBeTruthy();

    const offered = await say('Here is my referral', [uploaded.id]);

    expect(offered, explain()).not.toContain('Would you like me to go ahead?');

    expect((await observer.query('SELECT 1 FROM bookings WHERE organization_id=1')).rowCount, explain()).toBe(0);

    // Sign-in keeps the conversation and its file.
    const identified = await POST(new NextRequest(`${own}/api/chat`, { method: 'POST', body: JSON.stringify({ ...site, action: 'customer-identify' }), headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'origin': own, 'authorization': `Bearer ${bearer()}` } }));

    expect(identified.status).toBe(200);

    const started = await chat({ action: 'customer-start' });

    expect(started.status, JSON.stringify(started.body)).toBe(200);

    signedIn = true;
    const carried = await history();
    current = carried.revision;

    expect(carried.messages.filter((item: { modality?: string }) => item.modality === 'audio'), explain()).toHaveLength(1);
    expect(carried.messages.flatMap((item: { attachments?: { id: string }[] }) => item.attachments ?? []), explain())
      .toEqual([expect.objectContaining({ id: uploaded.id })]);

    // The requirement is still satisfied by the file sent before sign-in: no second upload.
    const recap = await say('My name is Liz Stone');

    expect(recap, explain()).toContain('Referral letter: your file (required). It will be kept with your booking, visible to authorised staff, for 30 days.');

    const booked = await say('yes');
    const rows = (await observer.query('SELECT id FROM bookings WHERE organization_id=1')).rows;

    expect(rows, explain()).toHaveLength(1);

    const file = (await observer.query('SELECT * FROM chat_attachments WHERE id=$1', [uploaded.id])).rows[0];

    expect(file, explain()).toMatchObject({ booking_id: rows[0].id, requirements: [referral], hold_key: null, hold_bound: false });
    expect(file.retain_until.getTime() - Date.now()).toBeGreaterThan(2_500_000_000);
    expect(served.filter(item => /hold|bookings$/.test(item.path) && item.method === 'POST').map(item => `${item.path} ${item.status}`), explain())
      .toEqual(['chat/attachments/hold 200', 'chat/attachments/hold/bind 200', 'bookings 201']);

    // Every call Core made reached its route through the middleware.
    expect(admitted).toEqual(served.map(item => `${item.method} ${item.path}`));

    for (const path of ['chat/attachments/manifest', 'chat/attachments/bind', 'chat/attachments/content', 'chat/attachments/state', 'chat/attachments/hold', 'chat/attachments/hold/bind', 'organizations/1/details', 'organizations/1/speech', 'bookings']) {
      expect(served.some(item => item.path === path && item.status < 300), path + explain()).toBe(true);
    }

    // Staff with the right see the kept image.
    await observer.query('INSERT INTO chat_operator_access(organization_id,user_id,membership_id,documents) VALUES(1,\'staff\',\'s\',true)');
    orgList.mockResolvedValue({ data: [{ id: 's', organization: { id: 'one' }, role: 'org:member', publicUserData: { userId: 'staff', identifier: 'x' } }], totalCount: 1 });
    auth.mockResolvedValue({ orgId: 'one', userId: 'staff', orgRole: 'org:member' });
    const view = await viewBookingDocument({ bookingId: rows[0].id, attachment: uploaded.id });

    expect(view.status).toBe('image');
    expect(view.status === 'image' && createHash('sha256').update(view.data).digest('hex')).toBe(file.sha256);
    expect(memory.objects.has(file.object_key)).toBe(true);

    // ADR-012 MM-A06: after sign-out the same chat can neither add, remove nor have Core read a file.
    const another = frame({ ...site, slot, mode: 'customer', upload: randomUUID(), declared_type: 'image/png' }, new Uint8Array(image));
    const attach = async (body: Uint8Array) => (await attachmentPost(new NextRequest(`${own}/api/chat/attachments`, { method: 'POST', body, headers: headers('application/octet-stream', true) }))).status;
    const added = await (await attachmentPost(new NextRequest(`${own}/api/chat/attachments`, { method: 'POST', body: another, headers: headers('application/octet-stream', true) }))).json();
    const live = (await observer.query('SELECT conversation_id, actor_id, content_revision FROM chat_attachments WHERE id=$1', [added.id])).rows[0];
    const ask = async (path: string, body: object) => (await fetch(`http://127.0.0.1:${process.env.P4_BRIDGE_PORT}/api/internal/chat/attachments/${path}`, { method: 'POST', headers: { 'x-internal-service-key': process.env.INTERNAL_API_SECRET! }, body: JSON.stringify({ organization: 1, conversation: live.conversation_id, actor: live.actor_id, ...body }) })).status;
    const reads = async () => [await ask('manifest', { attachments: [added.id] }), await ask('content', { attachment: added.id, revision: live.content_revision, representation: 'image', purpose: 'send' })];

    expect(await reads(), explain()).toEqual([200, 200]);

    const stale = cookie;

    expect((await chat({ action: 'customer-end' })).status).toBe(200);

    cookie = stale;

    expect(await attach(another)).toBe(403);
    expect(await attach(frame({ ...site, slot, mode: 'customer', remove: added.id }, new Uint8Array()))).toBe(403);
    expect(await reads(), explain()).toEqual([404, 404]);
    expect((await observer.query('SELECT delete_requested_at FROM chat_attachments WHERE id=$1', [added.id])).rows[0].delete_requested_at).toBeNull();

    process.stdout.write(`PAIRED_TRANSCRIPT ${JSON.stringify({ recap, booked })}\n`);
  } finally {
    bridge.close();
    await observer.end();
    await connection.end();
  }
});
