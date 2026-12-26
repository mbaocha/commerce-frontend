import { Buffer } from 'node:buffer';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { promisify } from 'node:util';

import { eq } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { POST as viewRoute } from '@/app/api/booking-documents/route';
import { POST as contentRoute } from '@/app/api/internal/chat/attachments/content/route';
import { POST as bindHoldRoute } from '@/app/api/internal/chat/attachments/hold/bind/route';
import { POST as releaseHoldRoute } from '@/app/api/internal/chat/attachments/hold/release/route';
import { POST as holdRoute } from '@/app/api/internal/chat/attachments/hold/route';
import { POST as manifestRoute } from '@/app/api/internal/chat/attachments/manifest/route';
import { connection, db } from '@/libs/DB';
import { validateBookingPayload } from '@/libs/validation/booking';
import { bookingsSchema } from '@/models/Schema';
import { commitDeletion, finishDeletion, offboardAttachments } from '@/services/attachmentDeletion';
import { releaseHold } from '@/services/attachmentHold';
import { renderPages } from '@/services/attachmentInspect';
import { reconcileAttachments } from '@/services/attachmentReconcile';
import { deleteBookingDocument, listBookingDocuments, viewBookingDocument } from '@/services/bookingDocuments';
import { createBooking, lookupExactServiceCreate } from '@/services/bookings';
import { issueVisitor } from '@/services/chatAdmission';
import { removeAttachment } from '@/services/chatAttachments';
import { setOperator } from '@/services/chatOperators';
import { writePublication } from '@/services/organizationEntityPublication';
import { createServiceBookingDbFixture } from '@/services/serviceBookingDbFixture';

import { memory } from '../../tests/support/attachmentStore';

const { auth, members } = vi.hoisted(() => ({ auth: vi.fn(), members: vi.fn() }));
vi.mock('@clerk/nextjs/server', () => ({ auth, clerkClient: async () => ({ organizations: { getOrganizationMembershipList: members } }) }));
vi.mock('@/utils/storage', async original => ({
  ...await original<typeof import('@/utils/storage')>(),
  attachmentObject: (await import('../../tests/support/attachmentStore')).memory.object,
}));

// ADR-012 5C.4 on isolated Commerce PostgreSQL: hold, bind, release, association, retention, deletion and
// what staff may see.
const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && process.env.DB_NAME === 'dialogcart_test_chat' && process.env.DB_HOST?.startsWith('/');

const shared = JSON.parse(readFileSync('tests/contracts/multimodal/hold-associate.json', 'utf8'));
const sha256 = (value: Buffer) => createHash('sha256').update(value).digest('hex');
const referral = shared.hold_request.items[0].requirement as string;
const policy = {
  unsent_seconds: 600,
  retention_seconds: 86400,
  anonymous: { enabled: true, files: 5, bytes: 15_728_640 },
  classes: { short: { seconds: 3600, label: '1 hour' }, long: { seconds: 7200, label: '2 hours' } },
  categories: ['referral'],
};

// One page; `font` names the typeface the page asks for.
function pdf(text = 'Referral') {
  const content = `BT /F1 12 Tf 1 0 0 1 10 700 Tm (${text}) Tj ET`;
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Count 1 /Kids [4 0 R] >>', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>', `<< /Length ${content.length} >>\nstream\n${content}\nendstream`];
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

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWpXjwAAAABJRU5ErkJggg==', 'base64');

describe.skipIf(!isolated)('documents kept with a booking', () => {
  const organizations: number[] = [];
  let owner: Client;

  beforeAll(async () => {
    owner = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.CHAT_FIXTURE_USER, database: 'dialogcart_test_chat' });
    await owner.connect();
    // The harness inserts tenants 1 and 2 by id.
    await owner.query('SELECT setval(pg_get_serial_sequence(\'organizations\',\'id\'), 100)');
  });

  beforeEach(async () => {
    memory.reset();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
    vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
    vi.stubEnv('INTERNAL_API_SECRET', 'b'.repeat(64));
    vi.stubEnv('DIALOGCART_CUSTOMER_ATTACHMENTS', '1');
    vi.stubEnv('DIALOGCART_ATTACHMENT_POLICY', JSON.stringify(policy));
    for (const [name, value] of Object.entries({ ENDPOINT: 'http://127.0.0.1:9', REGION: 'r', BUCKET: 'files', ENVIRONMENT: 'test', ACCESS_KEY_ID: 'run', SECRET_ACCESS_KEY: 's', CLEANUP_ACCESS_KEY_ID: 'clean', CLEANUP_SECRET_ACCESS_KEY: 's' })) {
      vi.stubEnv(`ATTACHMENT_S3_${name}`, value);
    }
    await owner.query('DELETE FROM chat_attachments');
    await owner.query(`INSERT INTO chat_attachment_storage (bucket, environment) VALUES ('files','test') ON CONFLICT (singleton) DO NOTHING`);
    core('none');
  });

  afterEach(() => {
    vi.mocked(console.warn).mockRestore();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  // The database is disposable: fixtures are not removed.
  afterAll(async () => {
    await owner.end();
    await connection.end();
  });

  // Core's answers to deletion and to "what became of this booking attempt".
  function core(status: string | null) {
    const calls: { url: string; body: any }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, body: typeof init.body === 'string' ? JSON.parse(init.body) : null });
      if (url.endsWith('/operation')) {
        return status === null ? new Response('', { status: 503 }) : Response.json({ status });
      }
      return Response.json({ deleted: true });
    }));
    return calls;
  }

  async function business() {
    const created = await createServiceBookingDbFixture(organizations, 0);
    const org = created.payload.organizationId;
    const revision = randomUUID();
    const field = (retention_class: string) => ({ type: 'document', formats: ['pdf', 'png'], retention_class, display_label: 'Referral letter' });
    await owner.query('INSERT INTO organization_entity_publications (organization_id,revision,entity_configuration) VALUES ($1,$2,$3)', [org, revision, {
      schema_version: 3,
      revision,
      entities: { [referral]: field('short'), requirement_second: field('long') },
      service_overrides: {},
    }]);
    return { ...created, org, conversation: randomUUID(), actor: randomUUID() };
  }
  type Business = Awaited<ReturnType<typeof business>>;

  async function file(shop: Business, change: Record<string, unknown> = {}, bytes = png) {
    const id = randomUUID();
    const row = {
      organization_id: shop.org,
      id,
      conversation_id: shop.conversation,
      actor_id: shop.actor,
      state: 'ready',
      type: 'png',
      bytes: bytes.length,
      sha256: sha256(bytes),
      pages: 1,
      object_key: `attachments/${shop.org}/${randomUUID()}`,
      upload: randomUUID(),
      input_sha256: 'i',
      expires_at: new Date(Date.now() + 600_000),
      showable: 'yes',
      puts_started: 1,
      puts_confirmed: 1,
      ...change,
    };
    const names = Object.keys(row);
    await owner.query(`INSERT INTO chat_attachments (${names.join(',')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row));
    memory.write(row.object_key as string, bytes);
    return { attachment: id, revision: 1, sha256: row.sha256 as string, requirement: referral, key: row.object_key as string };
  }
  type Stored = Awaited<ReturnType<typeof file>>;

  const row = async (id: string) => (await owner.query('SELECT * FROM chat_attachments WHERE id=$1', [id])).rows[0];
  const item = ({ key, ...rest }: Stored) => rest;
  const internal = async (route: (request: Request) => Promise<Response>, body: object, key = 'b'.repeat(64)) => {
    const response = await route(new Request('http://commerce/internal', { method: 'POST', headers: { 'x-internal-service-key': key }, body: JSON.stringify(body) }));
    return { status: response.status, body: await response.json() };
  };
  const operation = () => `service-create:confirmation:${sha256(Buffer.from(randomUUID()))}`;
  const hold = async (shop: Business, key: string, files: Stored[], change: object = {}) => (await internal(holdRoute, {
    organization: shop.org,
    conversation: shop.conversation,
    actor: shop.actor,
    operation_key: key,
    items: files.map(item),
    ...change,
  })).body.data;
  const members_ = (files: Stored[]) => files.map(value => ({ ...item(value), requirement_revision: 'b'.repeat(64) }));
  const book = (shop: Business, key: string, files: Stored[]) =>
    createBooking({ ...shop.payload, operationKey: key, attachments: members_(files) }, shop.options);
  const bookings = async (org: number) => db.select().from(bookingsSchema).where(eq(bookingsSchema.organizationId, org));

  it('holds all or nothing, only a usable file of this conversation, and renews the same attempt', async () => {
    const shop = await business();
    const good = await file(shop);
    const older = await file(shop, { showable: null });
    const refusedCases: [string, Stored][] = [
      ['not ready', await file(shop, { state: 'stored' })],
      ['cannot be shown', await file(shop, { showable: 'no' })],
      ['typeface', await file(shop, { showable: 'font' })],
      ['unjudged PDF', await file(shop, { showable: null, type: 'pdf' })],
      ['expired', await file(shop, { expires_at: new Date(Date.now() - 1000) })],
      ['deleted', await file(shop, { delete_reason: 'removed', delete_requested_at: new Date() })],
      ['other conversation', await file(shop, { conversation_id: randomUUID() })],
      ['other customer', await file(shop, { actor_id: randomUUID() })],
      ['other revision', { ...await file(shop), revision: 2 }],
      ['other bytes', { ...await file(shop), sha256: 'c'.repeat(64) }],
      ['not a published document', { ...await file(shop), requirement: 'member_code' }],
    ];
    const key = operation();

    for (const [name, refused] of refusedCases) {
      expect(await hold(shop, key, [good, refused]), name).toEqual({ refused: [refused.attachment] });
    }

    expect((await row(good.attachment)).hold_key).toBeNull();

    const held = await hold(shop, key, [good, older]);

    expect(Object.keys(held)).toEqual(['held_until']);
    expect(held.held_until - Date.now()).toBeGreaterThan(890_000);
    expect(held.held_until - Date.now()).toBeLessThanOrEqual(900_000);
    expect(await row(good.attachment)).toMatchObject({ hold_key: key, hold_bound: false, booking_id: null });
    expect((await hold(shop, key, [good])).held_until).toBeGreaterThanOrEqual(held.held_until);
    // Another attempt is refused, whether or not the first one's claim is bound.
    expect(await hold(shop, operation(), [good])).toEqual({ refused: [good.attachment] });

    const scope = { organization: shop.org, conversation: shop.conversation, actor: shop.actor, operation_key: key };

    // Binding follows the conversation and the operation, so a hold made before the actor's grant ends still binds.
    expect((await internal(bindHoldRoute, { ...scope, conversation: randomUUID() })).status).toBe(404);
    expect((await internal(bindHoldRoute, { ...scope, organization: shop.org + 1 })).status).toBe(404);
    expect((await internal(bindHoldRoute, scope)).body.data).toEqual({ bound: true });
    expect(await hold(shop, operation(), [good])).toEqual({ refused: [good.attachment] });

    await internal(releaseHoldRoute, { organization: shop.org, operation_key: key });

    expect(await row(good.attachment)).toMatchObject({ hold_key: null, held_until: null, hold_bound: false });
    expect(await hold(shop, operation(), [good])).toHaveProperty('held_until');
  });

  it('serves the shared request shapes only to Core', async () => {
    for (const [route, body] of [[holdRoute, shared.hold_request], [bindHoldRoute, shared.bind_request], [releaseHoldRoute, shared.release_request]] as const) {
      expect((await internal(route, body, 'c'.repeat(64))).status).toBe(401);
      expect((await internal(route, { ...body, extra: 1 })).status).toBe(422);
      // Nothing is held for the example identities, so there is nothing to bind.
      expect((await internal(route, body)).status).toBe(route === bindHoldRoute ? 404 : 200);
    }

    expect((await internal(holdRoute, shared.hold_request)).body).toEqual(shared.refused_response);

    const parsed = validateBookingPayload({
      organization_id: 1,
      customer_id: 1,
      item_id: 1,
      booking_type: 'service',
      start_time: '2030-01-01T09:00:00Z',
      expected_end_time: '2030-01-01T09:30:00Z',
      ...shared.create_members,
    });

    expect(parsed).toMatchObject({ success: true, data: { operationKey: shared.create_members.operation_key, attachments: shared.create_members.attachments } });
  });

  it('associates files with the booking in its own transaction and keeps them for the longest class', async () => {
    const shop = await business();
    const value = await file(shop);
    const other = await file(shop);
    const second = { ...value, requirement: 'requirement_second' };
    const key = operation();
    await hold(shop, key, [value, second, other]);

    const created = await book(shop, key, [value, second, other]);
    const kept = await row(value.attachment);

    expect(kept).toMatchObject({ booking_id: (await bookings(shop.org))[0]!.id, hold_key: null, held_until: null, hold_bound: false });
    expect([...kept.requirements].sort()).toEqual([referral, 'requirement_second'].sort());
    expect(kept.retain_until.getTime() - Date.now()).toBeGreaterThan(7_100_000);
    expect((await row(other.attachment)).retain_until.getTime() - Date.now()).toBeLessThanOrEqual(3_600_000);
    // The same request answers the same booking and changes nothing.
    expect(await book(shop, key, [value, second, other])).toEqual(created);
    // Core's recovery lookup sends the same frozen members and finds the same booking.
    expect(await lookupExactServiceCreate({ ...shop.payload, operationKey: key, attachments: members_([value, second, other]) }, shop.options.idempotencyKey))
      .toMatchObject({ status: 'succeeded' });
    expect(await lookupExactServiceCreate(shop.payload, shop.options.idempotencyKey)).toBeNull();
    expect((await row(value.attachment)).state_version).toBe(kept.state_version);
    // Another set of files under the same idempotency key is a different request.
    await expect(book(shop, key, [value])).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await bookings(shop.org)).toHaveLength(1);
  });

  it.each([
    ['released', 'UPDATE chat_attachments SET hold_key=NULL, held_until=NULL WHERE id=$1'],
    ['held by another attempt', 'UPDATE chat_attachments SET hold_key=\'other\' WHERE id=$1'],
    ['purged', 'UPDATE chat_attachments SET delete_reason=\'removed\', delete_requested_at=now(), core_deleted_at=now(), purged_at=now() WHERE id=$1'],
    ['changed', 'UPDATE chat_attachments SET content_revision=2 WHERE id=$1'],
  ])('rolls the booking back when a held file was %s', async (_, change) => {
    const shop = await business();
    const value = await file(shop);
    const other = await file(shop);
    const key = operation();
    await hold(shop, key, [value, other]);
    // The second file in id order is the one spoiled, so an earlier association must be undone too.
    const [first, last] = [value, other].sort((a, b) => a.attachment.localeCompare(b.attachment));
    await owner.query(change, [last!.attachment]);

    await expect(book(shop, key, [value, other])).rejects.toMatchObject({ code: 'ATTACHMENT_UNAVAILABLE' });
    expect(await bookings(shop.org)).toEqual([]);
    expect((await row(first!.attachment)).booking_id).toBeNull();
  });

  it('books an erased file\'s held attempt without retaining it', async () => {
    const shop = await business();
    const value = await file(shop);
    const key = operation();
    await hold(shop, key, [value]);
    await owner.query('UPDATE chat_attachments SET delete_reason=\'erasure\', delete_requested_at=now() WHERE id=$1', [value.attachment]);

    await book(shop, key, [value]);

    expect(await row(value.attachment)).toMatchObject({ retain_until: null, hold_key: null });
    expect(await finishDeletion(shop.org, value.attachment)).toBe('deleted');
    expect(memory.objects.has(value.key)).toBe(false);
  });

  it.each(['cancelled', 'expired'])('never purges a held or retained file, and purges it once the booking is %s', async (ended) => {
    const shop = await business();
    const value = await file(shop);
    const key = operation();
    await hold(shop, key, [value]);
    await owner.query('UPDATE chat_attachments SET delete_reason=\'removed\', delete_requested_at=now() WHERE id=$1', [value.attachment]);
    const calls = core('pending');

    expect(await finishDeletion(shop.org, value.attachment)).toBe('retained');
    expect(memory.objects.has(value.key)).toBe(true);
    expect(calls).toHaveLength(1);
    expect((await row(value.attachment)).core_deleted_at).not.toBeNull();

    await book(shop, key, [value]);

    expect(await finishDeletion(shop.org, value.attachment)).toBe('retained');
    expect(await reconcileAttachments()).toMatchObject({ deleted: 0, retained: 0 });
    expect(memory.objects.has(value.key)).toBe(true);

    // The booking ends: its files are no longer kept.
    await owner.query('UPDATE bookings SET status=$2 WHERE organization_id=$1', [shop.org, ended]);

    expect(await reconcileAttachments()).toMatchObject({ deleted: 1 });
    expect(memory.objects.has(value.key)).toBe(false);
    expect((await row(value.attachment)).purged_at).not.toBeNull();
  });

  it('expires a kept file from chat while the booking keeps it, then purges after retention', async () => {
    const shop = await business();
    const value = await file(shop);
    const key = operation();
    await hold(shop, key, [value]);
    await book(shop, key, [value]);
    await owner.query('UPDATE chat_attachments SET expires_at=now()-interval \'1 second\' WHERE id=$1', [value.attachment]);

    expect(await reconcileAttachments()).toMatchObject({ expired: 1, retained: 1, deleted: 0 });
    expect(memory.objects.has(value.key)).toBe(true);

    await owner.query('UPDATE chat_attachments SET retain_until=now()-interval \'1 second\' WHERE id=$1', [value.attachment]);

    expect(await reconcileAttachments()).toMatchObject({ deleted: 1 });
    expect(memory.objects.has(value.key)).toBe(false);
  });

  it.each([
    ['none', true],
    ['failed', true],
    ['pending', false],
    ['succeeded', false],
    [null, false],
  ] as const)('settles an overdue hold by Core\'s record: %s', async (status, released) => {
    const shop = await business();
    const value = await file(shop);
    const key = operation();
    await hold(shop, key, [value]);
    const calls = core(status);

    expect(await reconcileAttachments()).toMatchObject({ holds_overdue: 0 });
    expect(calls).toEqual([]);

    await owner.query('UPDATE chat_attachments SET held_until=now()-interval \'1 second\' WHERE id=$1', [value.attachment]);
    const lines: string[] = [];
    const counts = await reconcileAttachments({}, line => lines.push(line));

    expect(counts).toMatchObject({ holds_overdue: 1, holds_released: released ? 1 : 0, holds_unreadable: status === null ? 1 : 0 });
    expect(calls).toEqual([{ url: 'https://core:8000/api/attachments/operation', body: { organization: shop.org, operation_key: key } }]);
    expect((await row(value.attachment)).hold_key).toBe(released ? null : key);
    expect(lines.join()).not.toContain(key);
  });

  it('keeps a hold renewed while Core was being asked about the overdue one', async () => {
    const shop = await business();
    const value = await file(shop);
    const key = operation();
    await hold(shop, key, [value]);
    await owner.query('UPDATE chat_attachments SET held_until=now()-interval \'1 second\' WHERE id=$1', [value.attachment]);
    vi.stubGlobal('fetch', vi.fn(async () => {
      await hold(shop, key, [value]);
      return Response.json({ status: 'none' });
    }));

    expect(await reconcileAttachments()).toMatchObject({ holds_overdue: 1, holds_released: 0 });
    expect((await row(value.attachment)).hold_key).toBe(key);
  });

  it('marks a booked or bound file as used, and reports the verdict only when asked', async () => {
    const shop = await business();
    // The manifest answers only the live chat of this visitor.
    const installation = randomUUID();
    const origin = `https://a${installation.replaceAll('-', '')}.example.org`;
    vi.stubEnv('CHAT_COMMERCE_ORIGIN', 'https://chat.example.org');
    vi.stubEnv('CHAT_INSTALL_ORIGINS', origin);
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');
    await owner.query('INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at) VALUES ($1,$2,$3,true,now()-interval \'1 hour\')', [shop.org, installation, origin]);
    const visitor = (await issueVisitor({ installation, origin }, true))!;
    Object.assign(shop, { conversation: visitor.conversationId, actor: visitor.actorId });
    await owner.query(`INSERT INTO organization_speech_settings (organization_id,attachments,incoming) VALUES ($1,true,true)`, [shop.org]);
    const value = await file(shop, { showable: null });
    const scope = { organization: shop.org, conversation: shop.conversation, actor: shop.actor, attachments: [value.attachment] };
    const manifest = async (change: object = {}) => (await internal(manifestRoute, { ...scope, ...change })).body.data.attachments[0];

    expect(await manifest()).not.toHaveProperty('used');
    expect(await manifest()).not.toHaveProperty('showable');
    expect(await manifest({ showable: true })).toMatchObject({ showable: null });

    const key = operation();
    await hold(shop, key, [value]);

    // An unbound hold is judged only by hold itself.
    expect(await manifest()).not.toHaveProperty('used');

    await internal(bindHoldRoute, { organization: shop.org, conversation: shop.conversation, actor: shop.actor, operation_key: key });

    expect(await manifest()).toMatchObject({ used: true });

    await book(shop, key, [value]);

    expect(await manifest()).toMatchObject({ used: true });
  });

  it('upgrades an expired or removed intent for offboarding and purges, and never downgrades erasure', async () => {
    const shop = await business();
    const value = await file(shop);
    const erased = await file(shop);
    const key = operation();
    await hold(shop, key, [value, erased]);
    await book(shop, key, [value, erased]);
    await owner.query('UPDATE chat_attachments SET delete_reason=\'expired\', delete_requested_at=now(), core_deleted_at=now() WHERE id=$1', [value.attachment]);
    await owner.query('UPDATE chat_attachments SET delete_reason=\'erasure\', delete_requested_at=now() WHERE id=$1', [erased.attachment]);
    const client = await connection.connect();
    try {
      await commitDeletion(client, shop.org, value.attachment, 'offboarding');
      await commitDeletion(client, shop.org, erased.attachment, 'offboarding');
    } finally {
      client.release();
    }

    expect(await row(value.attachment)).toMatchObject({ delete_reason: 'offboarding', retain_until: null, core_deleted_at: null });
    expect((await row(erased.attachment)).delete_reason).toBe('erasure');

    const calls = core('none');

    expect(await reconcileAttachments()).toMatchObject({ deleted: 2, offboarding_outstanding: 0 });
    expect(calls.map(call => call.body.reason).sort()).toEqual(['erasure', 'offboarding']);
    expect(memory.objects.has(value.key)).toBe(false);
  });

  it.each(['off', 'on'])('grants and revokes the documents right through the existing control with assistance %s', async (assistance) => {
    const shop = await business();
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', assistance === 'on' ? String(shop.org) : '');
    const clerkOrg = `clerk-${shop.org}`;
    await owner.query('UPDATE organizations SET clerk_org_id=$2 WHERE id=$1', [shop.org, clerkOrg]);
    const admin = `admin-${randomUUID()}`;
    const staff = `staff-${randomUUID()}`;
    await owner.query('INSERT INTO organization_members(organization_id,clerk_user_id,role) VALUES($1,$2,\'admin\')', [shop.org, admin]);
    const member = (userId: string, role: string) => ({ id: `member-${userId}`, organization: { id: clerkOrg }, role, publicUserData: { userId, identifier: 'x' } });
    members.mockImplementation(async ({ userId }: { userId?: string[] }) => {
      const data = [member(admin, 'org:admin'), member(staff, 'org:member')].filter(item => !userId || userId.includes(item.publicUserData.userId));
      return { data, totalCount: data.length };
    });
    auth.mockResolvedValue({ orgId: clerkOrg, userId: admin, orgRole: 'org:admin' });
    const none = { reply: false, triage: false, history: false, reassign: false, customer_identity: false, documents: false };
    const change = { orgId: clerkOrg, actor: admin, user: staff, membership: `member-${staff}` };

    const granted = await setOperator({ ...change, revision: null, rights: { ...none, documents: true } });

    expect(granted).toBeTruthy();

    auth.mockResolvedValue({ orgId: clerkOrg, userId: staff, orgRole: 'org:member' });

    expect(await listBookingDocuments(1)).toMatchObject({ documents: [] });

    auth.mockResolvedValue({ orgId: clerkOrg, userId: admin, orgRole: 'org:admin' });

    expect(await setOperator({ ...change, revision: granted!, rights: none })).toBeTruthy();

    auth.mockResolvedValue({ orgId: clerkOrg, userId: staff, orgRole: 'org:member' });

    expect(await listBookingDocuments(1)).toBeNull();
  });

  // --- removal, offboarding and lost answers around a hold -------------------

  it.each(['a refused claim', 'a failed booking'])('purges a file removed while held once %s releases it', async (how) => {
    const shop = await business();
    const value = await file(shop);
    const key = operation();
    await hold(shop, key, [value]);
    await owner.query('UPDATE chat_attachments SET delete_reason=\'removed\', delete_requested_at=now() WHERE id=$1', [value.attachment]);

    expect(await finishDeletion(shop.org, value.attachment)).toBe('retained');

    // A refused claim reaches Commerce as a release alone; a failed booking first rolls back its association.
    if (how === 'a failed booking') {
      await expect(book(shop, key, [{ ...value, revision: 2 }])).rejects.toMatchObject({ code: 'ATTACHMENT_UNAVAILABLE' });
      expect(await bookings(shop.org)).toEqual([]);
      expect(await row(value.attachment)).toMatchObject({ hold_key: key, booking_id: null });
    }
    await internal(releaseHoldRoute, { organization: shop.org, operation_key: key });

    expect(await reconcileAttachments()).toMatchObject({ deleted: 1 });
    expect(memory.objects.has(value.key)).toBe(false);
  });

  it('keeps an offboarded file of a held attempt until it settles, then books without retaining it', async () => {
    const shop = await business();
    const value = await file(shop);
    const key = operation();
    await hold(shop, key, [value]);
    const client = await connection.connect();
    try {
      await commitDeletion(client, shop.org, value.attachment, 'offboarding');
    } finally {
      client.release();
    }

    expect(await finishDeletion(shop.org, value.attachment)).toBe('retained');

    await book(shop, key, [value]);

    expect(await row(value.attachment)).toMatchObject({ retain_until: null, hold_key: null });
    expect(await finishDeletion(shop.org, value.attachment)).toBe('deleted');
  });

  // --- ADR-012 5D: tenant offboarding --------------------------------------

  describe('tenant offboarding', () => {
    const uploads = (org: number) => owner.query(`INSERT INTO organization_speech_settings (organization_id,attachments) VALUES ($1,true)
      ON CONFLICT (organization_id) DO UPDATE SET attachments=true`, [org]);

    async function linked() {
      const shop = await business();
      const clerk = `org_${randomUUID().replaceAll('-', '')}`;
      await owner.query('UPDATE organizations SET clerk_org_id=$2 WHERE id=$1', [shop.org, clerk]);
      await uploads(shop.org);
      return { ...shop, clerk };
    }
    const settings = async (org: number) => (await owner.query('SELECT * FROM organization_speech_settings WHERE organization_id=$1', [org])).rows[0];
    const files = async (org: number) => (await owner.query('SELECT * FROM chat_attachments WHERE organization_id=$1 ORDER BY id', [org])).rows;
    const audits = async (org: number) => (await owner.query('SELECT entity_type, entity_id, user_id, metadata FROM audit_logs WHERE organization_id=$1 AND action=\'chat_attachments_offboarded\'', [org])).rows;
    const intent = (value: Stored, reason: string) => owner.query('UPDATE chat_attachments SET delete_reason=$2, delete_requested_at=now(), core_deleted_at=now() WHERE id=$1', [value.attachment, reason]);
    const gone = { delete_reason: 'removed', delete_requested_at: new Date(), core_deleted_at: new Date(), purged_at: new Date() };
    async function keep(shop: Business, values: Stored[]) {
      const key = operation();
      await hold(shop, key, values);
      await book(shop, key, values);
    }

    it('deletes every file of one tenant once Core confirms and holds settle, and nothing of another', async () => {
      const shop = await linked();
      const other = await linked();
      const [stored, held, kept, removed, erased, sensitive] = [await file(shop, { state: 'stored' }), await file(shop), await file(shop), await file(shop), await file(shop), await file(shop)];
      const purged = await file(shop, gone);
      const heldKey = operation();
      await hold(shop, heldKey, [held]);
      await keep(shop, [kept, removed, erased, sensitive]);
      await intent(removed, 'removed');
      await intent(erased, 'erasure');
      await intent(sensitive, 'sensitive');
      const theirs = [await file(other, { state: 'stored' }), await file(other)];
      await keep(other, [theirs[1]!]);
      const before = { files: await files(other.org), settings: await settings(other.org), purged: await row(purged.attachment), revision: (await settings(shop.org)).revision };

      expect(await offboardAttachments(shop.org, shop.clerk)).toBe(6);

      for (const value of [stored, held, kept, removed]) {
        expect(await row(value.attachment)).toMatchObject({ delete_reason: 'offboarding', core_deleted_at: null, retain_until: null });
      }

      expect(await row(erased.attachment)).toMatchObject({ delete_reason: 'erasure', core_deleted_at: expect.any(Date), retain_until: null });
      expect(await row(sensitive.attachment)).toMatchObject({ delete_reason: 'sensitive', core_deleted_at: expect.any(Date), retain_until: null });
      expect(await row(purged.attachment)).toEqual(before.purged);
      expect((await settings(shop.org)).attachments).toBe(false);
      expect((await settings(shop.org)).revision).not.toBe(before.revision);
      expect(await audits(shop.org)).toEqual([{ entity_type: 'organization', entity_id: shop.org, user_id: null, metadata: { files: 6 } }]);

      const calls = core('none');

      expect(await reconcileAttachments()).toMatchObject({ deleted: 5, retained: 1, offboarding_outstanding: 1, erasure_outstanding: 0, sensitive_outstanding: 0 });
      expect(calls.map(call => call.body.reason)).toEqual(['offboarding', 'offboarding', 'offboarding', 'offboarding']);
      expect(memory.objects.has(held.key)).toBe(true);

      await owner.query('UPDATE chat_attachments SET held_until=now()-interval \'1 second\' WHERE id=$1', [held.attachment]);

      expect(await reconcileAttachments()).toMatchObject({ holds_released: 1, deleted: 1, offboarding_outstanding: 0 });

      for (const value of [stored, held, kept, removed, erased, sensitive]) {
        expect(memory.objects.has(value.key)).toBe(false);
      }
      for (const value of theirs) {
        expect(memory.objects.has(value.key)).toBe(true);
      }

      expect(await files(other.org)).toEqual(before.files);
      expect(await settings(other.org)).toEqual(before.settings);
      expect(await audits(other.org)).toEqual([]);
    });

    it('counts every unpurged intent while Core is unavailable', async () => {
      const shop = await linked();
      for (const reason of ['erasure', 'sensitive', 'offboarding']) {
        const value = await file(shop);
        await owner.query('UPDATE chat_attachments SET delete_reason=$2, delete_requested_at=now() WHERE id=$1', [value.attachment, reason]);
      }
      vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));

      expect(await reconcileAttachments()).toMatchObject({ deleted: 0, uncertain: 3, erasure_outstanding: 1, sensitive_outstanding: 1, offboarding_outstanding: 1 });
    });

    it('books a held sensitive file without retaining it', async () => {
      const shop = await business();
      const value = await file(shop);
      const key = operation();
      await hold(shop, key, [value]);
      await owner.query('UPDATE chat_attachments SET delete_reason=\'sensitive\', delete_requested_at=now() WHERE id=$1', [value.attachment]);

      await book(shop, key, [value]);

      expect(await row(value.attachment)).toMatchObject({ booking_id: expect.any(Number), retain_until: null, hold_key: null });
      expect(await finishDeletion(shop.org, value.attachment)).toBe('deleted');
    });

    it('deletes a booked file in the state a restore leaves it when run again', async () => {
      const shop = await linked();
      const value = await file(shop);
      await keep(shop, [value]);

      expect(await row(value.attachment)).toMatchObject({ delete_reason: null, retain_until: expect.any(Date) });
      expect((await settings(shop.org)).attachments).toBe(true);
      expect(await offboardAttachments(shop.org, shop.clerk)).toBe(1);
      expect(await reconcileAttachments()).toMatchObject({ deleted: 1, offboarding_outstanding: 0 });
      expect((await settings(shop.org)).attachments).toBe(false);
      expect(memory.objects.has(value.key)).toBe(false);
    });

    it('leaves files added after the tenant returns to reconciliation untouched', async () => {
      const shop = await linked();
      const old = await file(shop);
      await offboardAttachments(shop.org, shop.clerk);
      await uploads(shop.org);
      const later = await file(shop);
      await keep(shop, [later]);
      const kept = await row(later.attachment);

      expect(await reconcileAttachments()).toMatchObject({ deleted: 1, offboarding_outstanding: 0 });
      expect(memory.objects.has(old.key)).toBe(false);
      expect(memory.objects.has(later.key)).toBe(true);
      expect(await row(later.attachment)).toEqual(kept);
    });

    it('keeps erasure and sensitive, and purged rows, when run again', async () => {
      const shop = await linked();
      const [erased, sensitive, plain] = [await file(shop), await file(shop), await file(shop)];
      const purged = await file(shop, gone);
      await intent(erased, 'erasure');
      await intent(sensitive, 'sensitive');
      const before = [await row(erased.attachment), await row(sensitive.attachment), await row(purged.attachment)];

      expect(await offboardAttachments(shop.org, shop.clerk)).toBe(3);
      expect(await offboardAttachments(shop.org, shop.clerk)).toBe(3);

      expect(await row(erased.attachment)).toMatchObject({ delete_reason: 'erasure', core_deleted_at: before[0].core_deleted_at });
      expect(await row(sensitive.attachment)).toMatchObject({ delete_reason: 'sensitive', core_deleted_at: before[1].core_deleted_at });
      expect(await row(plain.attachment)).toMatchObject({ delete_reason: 'offboarding' });
      expect(await row(purged.attachment)).toEqual(before[2]);
    });

    it('changes nothing for a wrong, unknown or missing Clerk organization id', async () => {
      const shop = await linked();
      const unlinked = await linked();
      await owner.query('UPDATE organizations SET clerk_org_id=NULL WHERE id=$1', [unlinked.org]);
      await file(shop);
      await file(unlinked);
      const state = async () => [await files(shop.org), await settings(shop.org), await audits(shop.org), await files(unlinked.org), await settings(unlinked.org), await audits(unlinked.org)];
      const before = await state();

      await expect(offboardAttachments(shop.org, unlinked.clerk)).rejects.toThrow('No organization has that id and Clerk organization id; nothing was deleted');
      await expect(offboardAttachments(2147483647, shop.clerk)).rejects.toThrow('nothing was deleted');
      await expect(offboardAttachments(unlinked.org, unlinked.clerk)).rejects.toThrow('has no Clerk organization id; nothing was deleted');
      expect(await state()).toEqual(before);
    });

    it('rolls everything back when a row cannot be locked in time', async () => {
      const shop = await linked();
      const value = await file(shop);
      const before = [await row(value.attachment), await settings(shop.org)];
      await owner.query('BEGIN');
      try {
        await owner.query('SELECT 1 FROM chat_attachments WHERE id=$1 FOR UPDATE', [value.attachment]);

        await expect(offboardAttachments(shop.org, shop.clerk)).rejects.toThrow('lock timeout');
      } finally {
        await owner.query('ROLLBACK');
      }

      expect([await row(value.attachment), await settings(shop.org)]).toEqual(before);
      expect(await audits(shop.org)).toEqual([]);
    }, 20_000);

    // The real script as its own process, with the runtime database role and no Core or storage.
    it('acknowledges the committed intent as its only output, and exits non-zero on a mismatch', async () => {
      const shop = await linked();
      const value = await file(shop);
      const run = (clerk: string) => promisify(execFile)('node_modules/.bin/tsx', ['scripts/offboard-attachments.ts', '--organization', String(shop.org), '--clerk-organization', clerk], {
        env: { ...process.env, DB_USER: 'dcart_app' },
      });

      await expect(run('org_other')).rejects.toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('nothing was deleted') });
      expect((await row(value.attachment)).delete_reason).toBeNull();
      expect((await run(shop.clerk)).stdout).toBe('chat-offboarding-committed 1\n');
      expect((await row(value.attachment)).delete_reason).toBe('offboarding');
      expect(await audits(shop.org)).toHaveLength(1);
    }, 60_000);
  });

  it('releases idempotently, and a late or repeated release leaves a booked file kept', async () => {
    const shop = await business();
    const value = await file(shop);
    const key = operation();
    await hold(shop, key, [value]);
    await book(shop, key, [value]);
    const kept = await row(value.attachment);

    await releaseHold(shop.org, key);
    await releaseHold(shop.org, key);

    expect(await row(value.attachment)).toEqual(kept);
  });

  it('makes one booking and one association from two dispatches of the same attempt', async () => {
    const shop = await business();
    const value = await file(shop);
    const key = operation();
    await hold(shop, key, [value]);

    const results = await Promise.allSettled([book(shop, key, [value]), book(shop, key, [value])]);

    expect(results.filter(result => result.status === 'fulfilled').length).toBeGreaterThan(0);

    for (const result of results) {
      if (result.status === 'rejected') {
        expect(result.reason).toMatchObject({ code: 'IDEMPOTENCY_IN_PROGRESS' });
      }
    }

    expect(await bookings(shop.org)).toHaveLength(1);
    expect(await row(value.attachment)).toMatchObject({ booking_id: (await bookings(shop.org))[0]!.id, hold_key: null });
  });

  it('lets a page be read while a render slot is busy only later, changing nothing about the file', async () => {
    const shop = await business();
    const installation = randomUUID();
    const origin = `https://a${installation.replaceAll('-', '')}.example.org`;
    vi.stubEnv('CHAT_COMMERCE_ORIGIN', 'https://chat.example.org');
    vi.stubEnv('CHAT_INSTALL_ORIGINS', origin);
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');
    await owner.query('INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at) VALUES ($1,$2,$3,true,now()-interval \'1 hour\')', [shop.org, installation, origin]);
    await owner.query('INSERT INTO organization_speech_settings (organization_id,attachments,incoming) VALUES ($1,true,true)', [shop.org]);
    const visitor = (await issueVisitor({ installation, origin }, true))!;
    Object.assign(shop, { conversation: visitor.conversationId, actor: visitor.actorId });
    const value = await file(shop, { type: 'pdf', state: 'stored' }, pdf());
    const read = () => contentRoute(new Request('http://commerce/internal', {
      method: 'POST',
      headers: { 'x-internal-service-key': 'b'.repeat(64) },
      body: JSON.stringify({ organization: shop.org, conversation: shop.conversation, actor: shop.actor, attachment: value.attachment, revision: 1, representation: 'image', purpose: 'send', pages: [1] }),
    }));
    // Both shared slots are taken, as while another upload's verdict render runs.
    const busy = [renderPages(pdf(), [1]), renderPages(pdf(), [1])];

    expect((await read()).status).toBe(503);
    expect(await row(value.attachment)).toMatchObject({ state: 'stored', showable: 'yes' });

    await Promise.all(busy);

    expect((await read()).status).toBe(200);
  });

  describe('staff', () => {
    async function operator(shop: Business, rights: { documents?: boolean; role?: string } = {}) {
      const clerkOrg = `clerk-${shop.org}`;
      await owner.query('UPDATE organizations SET clerk_org_id=$2 WHERE id=$1', [shop.org, clerkOrg]);
      const user = `user-${randomUUID()}`;
      const role = rights.role ?? 'org:member';
      await owner.query(`INSERT INTO chat_operator_access(organization_id,user_id,membership_id,reply,triage,history,reassign,customer_identity,documents)
        VALUES($1,$2,$3,true,true,true,true,true,$4)`, [shop.org, user, `member-${user}`, rights.documents ?? true]);
      members.mockImplementation(async () => ({ data: [{ id: `member-${user}`, organization: { id: clerkOrg }, role, publicUserData: { userId: user, identifier: 'x' } }], totalCount: 1 }));
      if (role === 'org:admin') {
        await owner.query('INSERT INTO organization_members(organization_id,clerk_user_id,role) VALUES($1,$2,\'admin\')', [shop.org, user]);
      }
      auth.mockResolvedValue({ orgId: clerkOrg, userId: user, orgRole: role });
      return user;
    }

    async function booked(shop: Business, change: Record<string, unknown> = {}, bytes = png) {
      const value = await file(shop, change, bytes);
      const key = operation();
      await hold(shop, key, [value]);
      await book(shop, key, [value]);
      return { ...value, bookingId: (await bookings(shop.org))[0]!.id };
    }
    const target = (value: { bookingId: number; attachment: string }) => ({ bookingId: value.bookingId, attachment: value.attachment });
    const audits = async (org: number) => (await owner.query('SELECT action, entity_id, metadata FROM audit_logs WHERE organization_id=$1 AND action LIKE \'booking_document%\'', [org])).rows;

    const ask = (value: { bookingId: number; attachment: string }) => viewRoute(new NextRequest('https://commerce.example.org/api/booking-documents', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify(target(value)),
    }));

    it('answers busy through the route while both render slots are taken, then serves the pages', async () => {
      const shop = await business();
      const value = await booked(shop, { type: 'pdf' }, pdf());
      await operator(shop);
      const busy = [renderPages(pdf(), [1]), renderPages(pdf(), [1])];
      const refused = await ask(value);

      expect([refused.status, await refused.json()]).toEqual([503, { status: 'busy' }]);
      expect(await audits(shop.org)).toEqual([]);

      await Promise.all(busy);
      const served = await ask(value);

      expect(served.status).toBe(200);
      expect((await served.json()).pages).toHaveLength(1);
      expect(await audits(shop.org)).toHaveLength(1);
    });

    it('answers denied when membership ends while the file is being read', async () => {
      const shop = await business();
      const value = await booked(shop);
      await operator(shop);
      memory.onGet = () => {
        members.mockResolvedValue({ data: [], totalCount: 0 });
      };

      expect(await viewBookingDocument(target(value))).toEqual({ status: 'denied' });
      expect(await audits(shop.org)).toEqual([]);
    });

    it.each(['expired', 'removed'])('upgrades an %s intent on deletion and purges every stored version', async (reason) => {
      const shop = await business();
      const value = await booked(shop);
      memory.write(value.key, Buffer.from('an older version'));
      await owner.query('UPDATE chat_attachments SET delete_reason=$2, delete_requested_at=now()-interval \'1 hour\', core_deleted_at=now() WHERE id=$1', [value.attachment, reason]);
      const before = await row(value.attachment);
      await operator(shop, { role: 'org:admin' });
      const calls = core('none');

      expect(await deleteBookingDocument(target(value))).toBe(true);

      const after = await row(value.attachment);

      expect(after).toMatchObject({ delete_reason: 'removed', delete_requested_at: before.delete_requested_at, retain_until: null });
      expect(calls.map(call => call.body.reason)).toEqual(['removed']);
      expect(after.purged_at).not.toBeNull();
      expect(memory.objects.has(value.key)).toBe(false);
    });

    it('writes no file name, digest or storage key to the console while holding, viewing and deleting', async () => {
      const written: unknown[] = [];
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(name => vi.spyOn(console, name).mockImplementation((...args) => {
        written.push(...args);
      }));
      const shop = await business();
      const value = await booked(shop, { type: 'pdf' }, pdf('PRIVATE-4417'));
      await operator(shop, { role: 'org:admin' });
      await viewBookingDocument(target(value));
      await deleteBookingDocument(target(value));
      spies.forEach(spy => spy.mockRestore());
      const text = written.map(item => String(item instanceof Error ? item.stack : JSON.stringify(item))).join('\n');

      for (const secret of [value.sha256, value.key, 'PRIVATE-4417']) {
        expect(text).not.toContain(secret);
      }
    });

    // The real publication path with the real validator of this candidate's Core.
    it.skipIf(!process.env.DIALOGCART_SERVING_VALIDATOR_MANIFEST)('keeps an association when the service stops being scheduled, which needs the document optional in the same publish', async () => {
      const shop = await business();
      const value = await booked(shop);
      const kept = await row(value.attachment);
      await owner.query('UPDATE organizations SET business_category_id=\'other_services\' WHERE id=$1', [shop.org]);
      await owner.query('INSERT INTO organization_speech_settings (organization_id,attachments,incoming) VALUES ($1,true,true) ON CONFLICT (organization_id) DO UPDATE SET attachments=true', [shop.org]);
      vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');
      const current = (await owner.query('SELECT revision, entity_configuration FROM organization_entity_publications WHERE organization_id=$1', [shop.org])).rows[0];
      const publish = (required: boolean) => writePublication({
        action: 'publish',
        organization_id: shop.org,
        expected_revision: current.revision,
        expected_schema_version: 3,
        document: {
          schema_version: 3,
          entities: { [referral]: { type: 'document', formats: ['pdf', 'png'], retention_class: 'short', display_label: 'Referral letter', required } },
          service_overrides: {},
        },
        service_operations: [{ service_id: shop.payload.itemId, completion_operation: 'information' }],
      });

      await expect(publish(true)).rejects.toThrow('A document can be required only for scheduled services.');

      await publish(false);

      expect((await owner.query('SELECT config FROM catalog_items WHERE id=$1', [shop.payload.itemId])).rows[0].config.completionOperation).toBe('information');

      await reconcileAttachments();

      expect(await row(value.attachment)).toEqual(kept);

      await operator(shop);

      expect((await viewBookingDocument(target(value))).status).toBe('image');
    });

    it('lists and shows a kept image to an operator with the documents right, with an audit entry', async () => {
      const shop = await business();
      const value = await booked(shop);
      await operator(shop);

      expect(await listBookingDocuments(value.bookingId)).toMatchObject({ canDelete: false, documents: [{ id: value.attachment, type: 'png', requirements: ['Referral letter'] }] });

      const view = await viewBookingDocument(target(value));

      expect(view).toMatchObject({ status: 'image', contentType: 'image/png' });
      expect(view.status === 'image' && view.data.equals(png)).toBe(true);
      expect(await audits(shop.org)).toEqual([{ action: 'booking_document_viewed', entity_id: value.bookingId, metadata: { attachment: value.attachment } }]);
    });

    it('shows a PDF only as rendered page images', async () => {
      const shop = await business();
      const value = await booked(shop, { type: 'pdf' }, pdf());
      await operator(shop);

      const view = await viewBookingDocument(target(value));

      expect(view.status).toBe('pages');
      expect(view.status === 'pages' && view.pages.map(page => page.page)).toEqual([1]);
      expect(view.status === 'pages' && Buffer.from(view.pages[0]!.data, 'base64').subarray(0, 4).toString('latin1')).not.toBe('%PDF');
    });

    it('never serves a PDF that cannot be rendered, and never a changed object', async () => {
      const shop = await business();
      const value = await booked(shop, { type: 'pdf' }, Buffer.from('%PDF-1.7\nnot a document'));
      await operator(shop);

      expect(await viewBookingDocument(target(value))).toEqual({ status: 'undisplayable' });

      memory.write(value.key, Buffer.from('other bytes'));

      expect(await viewBookingDocument(target(value))).toEqual({ status: 'undisplayable' });
      expect(await audits(shop.org)).toEqual([]);
    });

    it('denies without the right, to another business, unassociated, expired or deleted', async () => {
      const shop = await business();
      const value = await booked(shop);
      const loose = await file(shop);
      const elsewhere = await business();

      await operator(shop, { documents: false });

      expect(await listBookingDocuments(value.bookingId)).toBeNull();
      expect(await viewBookingDocument(target(value))).toEqual({ status: 'denied' });
      expect(await deleteBookingDocument(target(value))).toBe(false);

      await operator(elsewhere, { role: 'org:admin' });

      expect((await listBookingDocuments(value.bookingId))?.documents).toEqual([]);
      expect(await viewBookingDocument(target(value))).toEqual({ status: 'denied' });
      expect(await deleteBookingDocument(target(value))).toBe(false);

      await operator(shop);

      expect(await viewBookingDocument({ bookingId: value.bookingId, attachment: loose.attachment })).toEqual({ status: 'denied' });
      expect(await viewBookingDocument({ ...target(value), bookingId: value.bookingId + 1000 })).toEqual({ status: 'denied' });
      // Chat expiry and the customer's removal leave the booking's copy visible.

      for (const reason of ['expired', 'removed']) {
        await owner.query('UPDATE chat_attachments SET delete_reason=$2, delete_requested_at=now() WHERE id=$1', [value.attachment, reason]);

        expect((await viewBookingDocument(target(value))).status).toBe('image');
      }
      for (const reason of ['erasure', 'sensitive', 'offboarding']) {
        await owner.query('UPDATE chat_attachments SET delete_reason=$2 WHERE id=$1', [value.attachment, reason]);

        expect(await viewBookingDocument(target(value))).toEqual({ status: 'denied' });
      }
      await owner.query('UPDATE chat_attachments SET delete_reason=NULL, delete_requested_at=NULL, retain_until=now()-interval \'1 second\' WHERE id=$1', [value.attachment]);

      expect(await viewBookingDocument(target(value))).toEqual({ status: 'denied' });
    });

    it('keeps the booking\'s copy when a second actor of the conversation removes the file', async () => {
      const shop = await business();
      const installation = randomUUID();
      const origin = `https://a${installation.replaceAll('-', '')}.example.org`;
      vi.stubEnv('CHAT_COMMERCE_ORIGIN', 'https://chat.example.org');
      vi.stubEnv('CHAT_INSTALL_ORIGINS', origin);
      vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');
      await owner.query('INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at) VALUES ($1,$2,$3,true,now()-interval \'1 hour\')', [shop.org, installation, origin]);
      const visitor = (await issueVisitor({ installation, origin }, true))!;
      Object.assign(shop, { conversation: visitor.conversationId, actor: visitor.actorId });
      const value = await booked(shop);
      const actor = randomUUID();
      const digest = sha256(Buffer.from(randomUUID()));
      await owner.query(`INSERT INTO chat_visitor_grants
        SELECT (jsonb_populate_record(g, jsonb_build_object('actor_id',$2::text,'token_digest',$3::text))).*
        FROM chat_visitor_grants g WHERE g.conversation_id=$1`, [shop.conversation, actor, digest]);

      expect(await removeAttachment({ organizationId: shop.org, conversationId: shop.conversation, actorId: actor, holder: { kind: 'token', digest }, expires: 0, signedIn: false }, value.attachment)).toBe('retained');
      expect(await row(value.attachment)).toMatchObject({ delete_reason: 'removed', booking_id: value.bookingId, purged_at: null });
      expect(memory.objects.has(value.key)).toBe(true);

      await operator(shop);

      expect((await viewBookingDocument(target(value))).status).toBe('image');
    });

    it('asks staff to try again when storage cannot be read', async () => {
      const shop = await business();
      const value = await booked(shop);
      await operator(shop);
      memory.onGet = () => {
        throw new Error('storage unavailable');
      };

      expect(await viewBookingDocument(target(value))).toEqual({ status: 'busy' });
      expect(await audits(shop.org)).toEqual([]);
    });

    it('refuses deletion on a grant made to an earlier membership', async () => {
      const shop = await business();
      const value = await booked(shop);
      const user = await operator(shop, { role: 'org:admin' });
      await owner.query('UPDATE chat_operator_access SET membership_id=\'member-earlier\' WHERE organization_id=$1 AND user_id=$2', [shop.org, user]);

      expect(await deleteBookingDocument(target(value))).toBe(false);
      expect(memory.objects.has(value.key)).toBe(true);
    });

    it('answers denied when the right is revoked while the page is being read', async () => {
      const shop = await business();
      const value = await booked(shop);
      const user = await operator(shop);
      memory.onGet = async () => {
        await owner.query('UPDATE chat_operator_access SET documents=false WHERE organization_id=$1 AND user_id=$2', [shop.org, user]);
      };

      expect(await viewBookingDocument(target(value))).toEqual({ status: 'denied' });
      expect(await audits(shop.org)).toEqual([]);
    });

    it('keeps offboarding, and Core\'s confirmation, when a stale page deletes the file', async () => {
      const shop = await business();
      const value = await booked(shop);
      await operator(shop, { role: 'org:admin' });
      const client = await connection.connect();
      try {
        await commitDeletion(client, shop.org, value.attachment, 'offboarding');
      } finally {
        client.release();
      }
      await owner.query('UPDATE chat_attachments SET core_deleted_at=now() WHERE id=$1', [value.attachment]);
      const before = await row(value.attachment);
      const calls = core('none');

      expect(await deleteBookingDocument(target(value))).toBe(true);

      const after = await row(value.attachment);

      expect(after).toMatchObject({ delete_reason: 'offboarding', retain_until: null });
      expect(after.core_deleted_at).toEqual(before.core_deleted_at);
      expect(calls).toEqual([]);
      expect(after.purged_at).not.toBeNull();
    });

    it('lets only an administrator with the right delete, purging once, with an audit entry', async () => {
      const shop = await business();
      const value = await booked(shop);

      await operator(shop);

      expect(await deleteBookingDocument(target(value))).toBe(false);

      await operator(shop, { documents: false, role: 'org:admin' });

      expect(await deleteBookingDocument(target(value))).toBe(false);
      expect(memory.objects.has(value.key)).toBe(true);

      await operator(shop, { role: 'org:admin' });

      expect((await listBookingDocuments(value.bookingId))?.canDelete).toBe(true);
      expect(await deleteBookingDocument(target(value))).toBe(true);
      expect(await row(value.attachment)).toMatchObject({ delete_reason: 'removed', retain_until: null, booking_id: value.bookingId });
      expect((await row(value.attachment)).purged_at).not.toBeNull();
      expect(memory.objects.has(value.key)).toBe(false);
      expect(await deleteBookingDocument(target(value))).toBe(false);
      expect((await audits(shop.org)).map(entry => entry.action)).toEqual(['booking_document_deleted']);
    });
  });
});
