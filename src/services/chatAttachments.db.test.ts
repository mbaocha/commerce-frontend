import { Buffer } from 'node:buffer';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { NextRequest } from 'next/server';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { POST as upload } from '@/app/api/chat/attachments/route';
import { POST as audio } from '@/app/api/chat/audio/route';
import { POST as bindRoute } from '@/app/api/internal/chat/attachments/bind/route';
import { POST as contentRoute } from '@/app/api/internal/chat/attachments/content/route';
import { POST as manifestRoute } from '@/app/api/internal/chat/attachments/manifest/route';
import { POST as stateRoute } from '@/app/api/internal/chat/attachments/state/route';
import { connection } from '@/libs/DB';
import { bindHold, holdAttachments } from '@/services/attachmentHold';
import { renderPages } from '@/services/attachmentInspect';
import { reconcileAttachments } from '@/services/attachmentReconcile';
import { authorizeVisitor, issueVisitor, sendVisitor, tokenDigest, widgetHistory } from '@/services/chatAdmission';
import { attachmentContent, attachmentManifest, attachmentState, bindAttachments, type Grant, removeAttachment, storeUpload, type TokenHolder } from '@/services/chatAttachments';
import { frame, frameReader } from '@/services/chatFrame';

import { memory } from '../../tests/support/attachmentStore';

vi.mock('@/utils/storage', async original => ({
  ...await original<typeof import('@/utils/storage')>(),
  attachmentObject: (await import('../../tests/support/attachmentStore')).memory.object,
}));

// ADR-012 5C.1 on isolated Commerce PostgreSQL: upload, removal, Core's manifest and bind, and sends.
const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && process.env.DB_NAME === 'dialogcart_test_chat' && process.env.DB_HOST?.startsWith('/');

const own = 'https://chat.example.org';
const load = (name: string) => JSON.parse(readFileSync(`tests/contracts/multimodal/${name}.json`, 'utf8'));
const sha256 = (value: Buffer) => createHash('sha256').update(value).digest('hex');
const policy = { unsent_seconds: 600, retention_seconds: 86400, anonymous: { enabled: true, files: 5, bytes: 15_728_640 } };
const PDF = 'application/pdf';

// Three pages; the second is empty.
function pdf(texts = ['First page', '', 'Third page']) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Count ${texts.length} /Kids [${texts.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] >>`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  texts.forEach((text, i) => {
    const content = text ? `BT /F1 6 Tf 1 0 0 1 10 700 Tm (${text}) Tj ET` : '';
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  });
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

const png = () => sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).png().toBuffer();

async function participant(organization = 1) {
  const installation = randomUUID();
  const origin = `https://a${installation.replaceAll('-', '')}.example.org`;
  await connection.query('INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at) VALUES ($1,$2,$3,true,now()-interval \'1 hour\')', [organization, installation, origin]);
  const issued = (await issueVisitor({ installation, origin }, true))!;
  vi.stubEnv('CHAT_INSTALL_ORIGINS', `${process.env.CHAT_INSTALL_ORIGINS},${origin}`);
  return { installation, origin, token: issued.token, slot: randomUUID(), conversation: issued.conversationId, actor: issued.actorId };
}
type Participant = Awaited<ReturnType<typeof participant>>;

function request(who: Participant, header: object, bytes: Uint8Array = new Uint8Array(), body?: ReadableStream<Uint8Array>) {
  return new NextRequest(`${own}/api/chat/attachments`, {
    method: 'POST',
    body: body ?? frame({ installation: who.installation, origin: who.origin, slot: who.slot, mode: 'visitor', ...header }, bytes),
    duplex: 'half',
    headers: { 'content-type': 'application/octet-stream', 'sec-fetch-site': 'same-origin', 'origin': own, 'cookie': `__Host-dc-${who.installation}-${who.slot}=${who.token}` },
  } as never);
}

async function send(who: Participant, bytes: Uint8Array, change: { upload?: string; declared_type?: string } = {}) {
  const response = await upload(request(who, { upload: randomUUID(), declared_type: PDF, ...change }, bytes));
  return { status: response.status, body: await response.json() };
}

const stored = async (who: Participant, bytes = pdf()) => (await send(who, bytes)).body.id as string;
const remove = async (who: Participant, id: string) => {
  const response = await upload(request(who, { remove: id }));
  return { status: response.status, body: await response.json() };
};
const row = async (id: string) => (await connection.query('SELECT * FROM chat_attachments WHERE id=$1', [id])).rows[0];
const keysHeld = async (id: string) => {
  const found = await row(id);
  return [found.object_key, found.text_key].filter(key => key && memory.objects.has(key)).length;
};
const count = async (who: Participant) => (await connection.query('SELECT count(*)::int AS n FROM chat_attachments WHERE conversation_id=$1', [who.conversation])).rows[0].n;
async function usage(who: Participant, capability: string) {
  return (await connection.query('SELECT coalesce(sum(consumed),0)::int AS n FROM chat_usage WHERE installation_id=$1 AND capability=$2', [who.installation, capability])).rows[0].n;
}

const internal = (route: typeof manifestRoute, body: object, key = 'b'.repeat(64)) => route(new Request('http://commerce/internal', { method: 'POST', headers: { 'x-internal-service-key': key }, body: JSON.stringify(body) }));
const scope = (who: Participant, attachments: string[]) => ({ organization: 1, conversation: who.conversation, actor: who.actor, attachments });
const manifest = async (who: Participant, ids: string[], change: object = {}) => {
  const response = await internal(manifestRoute, { ...scope(who, ids), ...change });
  return { status: response.status, body: await response.json() };
};

// Core answers deletion and sends; each call is recorded.
function core(answer: (url: string, body: any) => Response | Promise<Response> = url => Response.json(url.endsWith('/delete') ? { deleted: true } : load('attachment-send').responses.accepted)) {
  const calls: { url: string; body: any }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const raw = init.body as string | Uint8Array;
    const body = typeof raw === 'string' ? JSON.parse(raw) : await frameReader(new Response(raw.slice()).body).header(1000);
    calls.push({ url, body });
    return answer(url, body);
  }));
  return calls;
}

// Every PDF upload now also renders its pages once (ADR-012 5C.4), so cases with several uploads take longer.
describe.skipIf(!isolated)('customer files', { timeout: 30_000 }, () => {
  beforeEach(async () => {
    memory.reset();
    vi.stubEnv('CHAT_COMMERCE_ORIGIN', own);
    vi.stubEnv('CHAT_INSTALL_ORIGINS', 'https://shop.example.org');
    vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
    vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
    vi.stubEnv('INTERNAL_API_SECRET', 'b'.repeat(64));
    vi.stubEnv('DIALOGCART_CUSTOMER_ATTACHMENTS', '1');
    vi.stubEnv('DIALOGCART_ATTACHMENT_POLICY', JSON.stringify(policy));
    for (const [name, value] of Object.entries({ ENDPOINT: 'http://127.0.0.1:9', REGION: 'r', BUCKET: 'files', ENVIRONMENT: 'test', ACCESS_KEY_ID: 'run', SECRET_ACCESS_KEY: 's', CLEANUP_ACCESS_KEY_ID: 'clean', CLEANUP_SECRET_ACCESS_KEY: 's' })) {
      vi.stubEnv(`ATTACHMENT_S3_${name}`, value);
    }
    await connection.query('DELETE FROM chat_attachments');
    await connection.query(`INSERT INTO chat_attachment_storage (bucket, environment) VALUES ('files','test') ON CONFLICT (singleton) DO NOTHING`);
    await connection.query(`INSERT INTO organization_speech_settings (organization_id,attachments,incoming) VALUES (1,true,true)
      ON CONFLICT (organization_id) DO UPDATE SET attachments=true, incoming=true`);
    core();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  describe('upload', () => {
    it('records the row, then stores a PDF and its text as one string per page', async () => {
      const who = await participant();
      const file = pdf();
      memory.onPut = async () => {
        expect((await connection.query('SELECT state, puts_started, puts_confirmed FROM chat_attachments')).rows[0]).toEqual({ state: 'received', puts_started: 1, puts_confirmed: 0 });
      };
      const { status, body } = await send(who, file);

      expect(status).toBe(200);
      expect(Object.keys(body).sort()).toEqual(['bytes', 'expires', 'id', 'pages', 'revision', 'type']);
      expect(body).toMatchObject({ revision: 1, type: 'pdf', pages: 3, bytes: file.length });

      const saved = await row(body.id);

      expect(saved).toMatchObject({ state: 'stored', puts_started: 1, puts_confirmed: 1, sha256: sha256(file), extracted_chars: 20, conversation_id: who.conversation, actor_id: who.actor });
      expect(saved.object_key).toMatch(/^attachments\/1\/[a-f0-9-]{36}$/);
      expect(memory.objects.get(saved.object_key)![0]).toMatchObject({ type: PDF });
      expect(memory.objects.get(saved.object_key)![0]!.data.equals(file)).toBe(true);

      const text = JSON.parse(memory.objects.get(saved.text_key)![0]!.data.toString('utf8'));

      expect(text).toEqual(['First page', '', 'Third page']);
      expect(text).toHaveLength(saved.pages);
      // Unsent expiry: the policy's seconds, inside the grant's hour.
      expect(body.expires - Date.now()).toBeGreaterThan(590_000);
      expect(body.expires - Date.now()).toBeLessThanOrEqual(600_000);
      expect(await usage(who, 'upload')).toBe(1);
    });

    it('stores only the re-encoded image, with its detected type', async () => {
      const who = await participant();
      const tagged = await sharp(await png()).withExif({ IFD0: { Copyright: 'private-note' } }).png().toBuffer();
      const { body } = await send(who, tagged, { declared_type: 'image/png' });
      const saved = await row(body.id);

      expect(saved).toMatchObject({ type: 'png', pages: 1, text_key: null });
      expect([...memory.objects.keys()]).toEqual([saved.object_key]);
      expect(memory.objects.get(saved.object_key)![0]!.data.includes('private-note')).toBe(false);
      expect(saved.sha256).toBe(sha256(memory.objects.get(saved.object_key)![0]!.data));
    });

    it('refuses before any row, object or debit unless every switch and the storage record agree', async () => {
      const who = await participant();
      const cases: [string, () => unknown, () => unknown][] = [
        ['platform off', () => vi.stubEnv('DIALOGCART_CUSTOMER_ATTACHMENTS', '0'), () => vi.stubEnv('DIALOGCART_CUSTOMER_ATTACHMENTS', '1')],
        ['no policy', () => vi.stubEnv('DIALOGCART_ATTACHMENT_POLICY', ''), () => vi.stubEnv('DIALOGCART_ATTACHMENT_POLICY', JSON.stringify(policy))],
        ['unknown policy key', () => vi.stubEnv('DIALOGCART_ATTACHMENT_POLICY', JSON.stringify({ ...policy, extra: 1 })), () => vi.stubEnv('DIALOGCART_ATTACHMENT_POLICY', JSON.stringify(policy))],
        ['shared key pair', () => vi.stubEnv('ATTACHMENT_S3_CLEANUP_ACCESS_KEY_ID', 'run'), () => vi.stubEnv('ATTACHMENT_S3_CLEANUP_ACCESS_KEY_ID', 'clean')],
        ['other bucket', () => vi.stubEnv('ATTACHMENT_S3_BUCKET', 'other'), () => vi.stubEnv('ATTACHMENT_S3_BUCKET', 'files')],
        ['other environment', () => vi.stubEnv('ATTACHMENT_S3_ENVIRONMENT', 'other'), () => vi.stubEnv('ATTACHMENT_S3_ENVIRONMENT', 'test')],
        ['no record', () => connection.query('DELETE FROM chat_attachment_storage'), () => connection.query('INSERT INTO chat_attachment_storage (bucket, environment) VALUES (\'files\',\'test\')')],
        ['tenant off', () => connection.query('UPDATE organization_speech_settings SET attachments=false'), () => connection.query('UPDATE organization_speech_settings SET attachments=true')],
        ['assistance on', () => vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1'), () => vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '')],
        ['anonymous off', () => vi.stubEnv('DIALOGCART_ATTACHMENT_POLICY', JSON.stringify({ ...policy, anonymous: { ...policy.anonymous, enabled: false } })), () => vi.stubEnv('DIALOGCART_ATTACHMENT_POLICY', JSON.stringify(policy))],
      ];
      for (const [name, off, on] of cases) {
        await off();

        expect((await send(who, pdf())).status, name).toBe(503);

        await on();
      }

      expect(await count(who)).toBe(0);
      expect(memory.calls).toEqual([]);
      expect(await usage(who, 'upload')).toBe(0);
    });

    it('rejects a hostile or unsupported file with no row and no object', async () => {
      const who = await participant();

      expect((await send(who, await png())).body).toEqual({ rejected: 'type' });
      expect((await send(who, Buffer.from('%PDF-1.7\nnothing'))).body).toEqual({ rejected: 'malformed' });
      expect((await send(who, pdf(), { declared_type: 'image/heic' })).body).toEqual({ rejected: 'unsupported' });
      expect((await send(who, Buffer.alloc(5_242_881, '%PDF-'))).body).toEqual({ rejected: 'size' });
      expect(await count(who)).toBe(0);
      expect(memory.calls).toEqual([]);
    });

    it('returns the same record for the same upload, refuses other bytes, and re-puts after a failed put', async () => {
      const who = await participant();
      const id = randomUUID();
      memory.onPut = () => {
        throw new Error('timed out');
      };

      expect((await send(who, pdf(), { upload: id })).status).toBe(503);
      expect((await connection.query('SELECT state, puts_started, puts_confirmed FROM chat_attachments')).rows).toEqual([{ state: 'received', puts_started: 1, puts_confirmed: 0 }]);

      memory.onPut = undefined;
      const first = await send(who, pdf(), { upload: id });

      expect(first.body).toMatchObject({ type: 'pdf' });
      expect(await row(first.body.id)).toMatchObject({ state: 'stored', puts_started: 2, puts_confirmed: 1 });

      const puts = memory.count('put');

      expect((await send(who, pdf(), { upload: id })).body).toEqual(first.body);
      expect((await send(who, pdf(['other']), { upload: id })).status).toBe(409);
      expect(await remove(who, first.body.id)).toEqual({ status: 200, body: { removed: true } });
      expect((await send(who, pdf(), { upload: id })).body).toEqual({ rejected: 'removed' });
      expect(memory.count('put')).toBe(puts);
      expect(await count(who)).toBe(1);
    });

    it('holds the anonymous quota under concurrency, and removal does not free it', async () => {
      const who = await participant();
      vi.stubEnv('DIALOGCART_ATTACHMENT_POLICY', JSON.stringify({ ...policy, anonymous: { ...policy.anonymous, files: 2 } }));
      const { storeUpload, visitorGrant } = await import('@/services/chatAttachments');
      const grant = (await visitorGrant(who))!;
      const results = await Promise.all([1, 2, 3].map(async n => storeUpload(grant, async () => grant, randomUUID(), PDF, pdf([`${n}`])).catch(() => null)));
      // At most two parsers run at once; the third may be told to come back.
      const third = await storeUpload(grant, async () => grant, randomUUID(), PDF, pdf(['4']));

      expect(await count(who)).toBe(2);
      expect([...results, third].filter(result => result && 'body' in result && 'id' in result.body)).toHaveLength(2);
      expect(third).toEqual({ status: 200, body: { rejected: 'quota' } });

      const id = (await connection.query('SELECT id FROM chat_attachments LIMIT 1')).rows[0].id;
      await remove(who, id);

      expect((await send(who, pdf(['5']))).body).toEqual({ rejected: 'quota' });
    });

    it('takes no slot or debit for a forged cookie, allows one upload per installation and two per process', async () => {
      const [first, second, third] = [await participant(), await participant(), await participant()];
      const held: (() => void)[] = [];
      const stalled = (who: Participant) => {
        const head = frame({ installation: who.installation, origin: who.origin, slot: who.slot, mode: 'visitor', upload: randomUUID(), declared_type: PDF }, new Uint8Array());
        return upload(request(who, {}, new Uint8Array(), new ReadableStream({
          start(controller) {
            controller.enqueue(head);
            held.push(() => controller.close());
          },
        })));
      };
      const busy = stalled(first);
      await vi.waitFor(async () => expect(await usage(first, 'upload')).toBe(1));
      await new Promise(resolve => setTimeout(resolve, 100));
      const also = stalled(second);
      await vi.waitFor(async () => expect(await usage(second, 'upload')).toBe(1));
      await new Promise(resolve => setTimeout(resolve, 100));

      expect((await send(first, pdf())).status).toBe(429);
      expect((await send(third, pdf())).status).toBe(429);
      expect((await send({ ...third, token: 'f'.repeat(64) }, pdf())).status).toBe(403);
      expect(await usage(third, 'upload')).toBe(1);

      held.forEach(close => close());

      expect((await busy).status).toBe(200);
      expect((await also).status).toBe(200);
      expect((await send(third, pdf())).body).toMatchObject({ type: 'pdf' });
    });

    it('stores nothing for a grant revoked while the body arrives', async () => {
      const who = await participant();
      const whole = frame({ installation: who.installation, origin: who.origin, slot: who.slot, mode: 'visitor', upload: randomUUID(), declared_type: PDF }, pdf());
      let finish!: () => void;
      const pending = upload(request(who, {}, new Uint8Array(), new ReadableStream({
        start(controller) {
          controller.enqueue(whole.slice(0, -10));
          finish = () => {
            controller.enqueue(whole.slice(-10));
            controller.close();
          };
        },
      })));
      await vi.waitFor(async () => expect(await usage(who, 'upload')).toBe(1));

      expect(await authorizeVisitor(who, 'revoke')).toBeTruthy();

      finish();

      expect((await pending).status).toBe(403);
      expect(await count(who)).toBe(0);
      expect(memory.calls).toEqual([]);
    });

    it('spends 30 uploads a minute per installation', async () => {
      const who = await participant();
      await connection.query(`SELECT pg_sleep(61 - extract(second FROM statement_timestamp())) WHERE extract(second FROM statement_timestamp()) > 57`);
      await connection.query(`INSERT INTO chat_usage (organization_id,installation_id,capability,window_start,consumed)
        VALUES (1,$1,'upload',date_trunc('minute',now()),30)`, [who.installation]);

      expect((await send(who, pdf())).status).toBe(429);
      expect(await count(who)).toBe(0);
    });
  });

  describe('removal', () => {
    it('commits intent, has Core delete, purges every version and reports the file removed, twice', async () => {
      const who = await participant();
      const id = await stored(who);
      const calls = core();

      expect(await remove(who, id)).toEqual({ status: 200, body: { removed: true } });

      const contract = load('attachment-delete').request;

      expect(calls.map(call => call.url)).toEqual(['https://core:8000/api/attachments/delete']);
      expect(Object.keys(calls[0]!.body).sort()).toEqual(Object.keys(contract).sort());
      expect(calls[0]!.body).toEqual({ ...contract, conversation: who.conversation, attachment: id });
      expect(memory.objects.size).toBe(0);
      expect(await row(id)).toMatchObject({ delete_reason: 'removed', core_deleted_at: expect.any(Date), purged_at: expect.any(Date) });
      expect(await remove(who, id)).toEqual({ status: 200, body: { removed: true } });
      expect(calls).toHaveLength(1);
    });

    it.each(['Core is down', 'a version survives the purge'])('reports it removed but never deleted while %s', async (failure) => {
      const who = await participant();
      const id = await stored(who);
      if (failure === 'Core is down') {
        core(() => new Response(null, { status: 503 }));
      } else {
        memory.onRemove = () => true;
      }

      expect(await remove(who, id)).toEqual({ status: 200, body: { removed: true } });
      expect(await row(id)).toMatchObject({ delete_requested_at: expect.any(Date), purged_at: null });
      // Core first: nothing is purged before it confirms.
      expect(memory.count('remove')).toBe(failure === 'Core is down' ? 0 : 1);
      expect((await manifest(who, [id])).status).toBe(404);
    });

    it('is refused across tenants, chats and actors and after revocation, and is never gated by activation', async () => {
      const who = await participant();
      const id = await stored(who);
      for (const other of [await participant(), await participant(2)]) {
        expect((await remove(other, id)).status).toBe(403);
      }

      expect((await remove(who, randomUUID())).status).toBe(403);
      expect(await row(id)).toMatchObject({ delete_requested_at: null });

      vi.stubEnv('DIALOGCART_CUSTOMER_ATTACHMENTS', '0');
      vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1');

      expect((await remove(who, id)).status).toBe(200);

      const revoked = await participant();
      vi.stubEnv('DIALOGCART_CUSTOMER_ATTACHMENTS', '1');
      vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');
      const kept = await stored(revoked);
      await authorizeVisitor(revoked, 'revoke');

      expect((await remove(revoked, kept)).status).toBe(403);
      expect((await manifest(revoked, [kept])).status).toBe(404);
    });

    it('does not wait for a send that holds the chat', async () => {
      const who = await participant();
      const id = await stored(who);
      let answer!: (response: Response) => void;
      const calls = core((url) => {
        if (url.endsWith('/delete')) {
          return Response.json({ deleted: true });
        }
        return new Promise<Response>(resolve => answer = resolve);
      });
      const sending = sendVisitor(who, { retry: randomUUID(), revision: null, text: 'Here', attachments: [id] });
      await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 10_000 });
      const started = Date.now();

      expect((await remove(who, id)).status).toBe(200);
      expect(Date.now() - started).toBeLessThan(2000);
      expect(await row(id)).toMatchObject({ purged_at: expect.any(Date) });

      answer(Response.json(load('attachment-send').responses.failed_attachments));

      expect(await sending).toEqual({ failed: 'attachments' });
    });
  });

  describe('manifest and bind', () => {
    it('lists each owned file in request order with the shared shape, all or nothing', async () => {
      const who = await participant();
      const first = await stored(who);
      const second = (await send(who, await png(), { declared_type: 'image/png' })).body.id;
      const contract = load('attachment-manifest');
      const { status, body } = await manifest(who, [second, first]);

      expect(status).toBe(200);
      expect(Object.keys(body)).toEqual(Object.keys(contract.manifest_response));
      expect(body.data.attachments.map((item: { id: string }) => item.id)).toEqual([second, first]);
      expect(Object.keys(body.data.attachments[0])).toEqual(Object.keys(contract.manifest_response.data.attachments[0]));
      expect(body.data.attachments[1]).toMatchObject({ revision: 1, type: 'pdf', pages: 3, extracted_chars: 20 });

      const refused = await manifest(who, [first, randomUUID()]);

      expect(refused).toEqual({ status: contract.manifest_refused.status, body: contract.manifest_refused.body });

      const other = await participant();
      for (const change of [{ actor: randomUUID() }, { conversation: other.conversation }, { organization: 2 }]) {
        expect((await manifest(who, [first], change)).status).toBe(404);
      }

      expect((await manifest(other, [first])).status).toBe(404);
      expect((await internal(manifestRoute, scope(who, [first]), 'c'.repeat(64))).status).toBe(401);
      expect((await internal(bindRoute, {}, 'c'.repeat(64))).status).toBe(401);
    });

    it('refuses a bundle over the page limit and fails closed on missing configuration', async () => {
      const who = await participant();
      const ids = [await stored(who, pdf(Array.from({ length: 6 }, () => 'a'))), await stored(who, pdf(Array.from({ length: 5 }, () => 'b')))];

      expect((await manifest(who, ids)).status).toBe(404);
      expect((await manifest(who, [ids[0]!])).status).toBe(200);

      for (const [name, value] of [['ATTACHMENT_S3_BUCKET', ''], ['DIALOGCART_ATTACHMENT_POLICY', '{'], ['DIALOGCART_CUSTOMER_ATTACHMENTS', '']] as const) {
        vi.stubEnv(name, value);

        expect((await manifest(who, [ids[0]!])).status, name).toBe(404);

        vi.stubEnv(name, name === 'ATTACHMENT_S3_BUCKET' ? 'files' : name === 'DIALOGCART_CUSTOMER_ATTACHMENTS' ? '1' : JSON.stringify(policy));
      }
    });

    it('binds the expiry to the message within the retention maximum, repeatably', async () => {
      const who = await participant();
      const id = await stored(who);
      const contract = load('attachment-manifest');
      const bind = (message_expires: number) => internal(bindRoute, { ...scope(who, [id]), retry: randomUUID(), ordinal: 3, message_expires });
      const message = Date.now() + 7_200_000;

      expect(await (await bind(message)).json()).toEqual(contract.bind_response);

      const bound = async () => (await row(id)).expires_at.getTime();

      expect(await bound()).toBe(message);
      expect((await bind(message)).status).toBe(200);
      expect(await bound()).toBe(message);
      expect((await bind(Date.now() + 604_800_000)).status).toBe(200);
      expect(await bound()).toBe((await row(id)).created_at.getTime() + 86_400_000);

      await remove(who, id);

      expect((await bind(message)).status).toBe(404);
    });
  });

  describe('messages with files', () => {
    const contract = () => load('attachment-send');
    const say = (who: Participant, change: object = {}) => sendVisitor(who, { retry: randomUUID(), revision: null, text: 'Here is my form', ...change });

    it('pins the shared fixtures', () => {
      const pin = (name: string) => createHash('sha256').update(readFileSync(`tests/contracts/multimodal/${name}.json`)).digest('hex');

      expect(pin('attachment-send')).toBe('3c0f91fd47182b3b8a11b9d7152da0a039883b272397b5f136286371e074602b');
      expect(pin('attachment-manifest')).toBe('80dde25d2da71d05c9a1d9769d75970b59906824a7e1ca41c5abd25429561bbc');
      expect(pin('attachment-delete')).toBe('6d362a78bb818efd2c4597b06222b450c6e6c09b0afc7f1d00e458d54a7f348c');
    });

    it('sends Core the shared fields, with files only when they are named', async () => {
      const who = await participant();
      const ids = [await stored(who), await stored(who)];
      const calls = core();
      const keys = (name: string) => Object.keys(contract()[name]).sort();
      const sent = () => Object.keys(calls.at(-1)!.body).sort();

      expect(await say(who, { attachments: ids })).toEqual(contract().responses.accepted);
      expect(sent()).toEqual(keys('core'));
      expect(calls.at(-1)!.body).toMatchObject({ attachments: ids, contract: 'attachment-v1' });

      await say(who, { attachments: ids, text: '' });

      expect(sent()).toEqual(keys('core_files_only'));

      await say(who, { attachments: ids, supersedes: randomUUID() });

      expect(sent()).toEqual(keys('core_supersede'));

      await say(who, { supersedes: randomUUID() });

      expect(sent()).toEqual(keys('core_supersede_text_only'));

      const before = calls.length;
      const retry = randomUUID();
      for (const bad of [{ text: '' }, { text: '  ', attachments: ids }, { attachments: [ids[0], ids[0]] }, { attachments: [] }, { retry, supersedes: retry }]) {
        expect(await say(who, bad)).toBeNull();
      }

      expect(calls).toHaveLength(before);
    });

    it('returns each failure Core answers', async () => {
      const who = await participant();
      const ids = [await stored(who)];
      for (const name of ['failed_attachments', 'failed_spent', 'failed_unavailable', 'saved_pending']) {
        core(() => Response.json(contract().responses[name]));

        expect(await say(who, { attachments: ids })).toEqual(contract().responses[name]);
      }
    });

    it('refuses before Core and any debit a file never sent that is removed, expired or switched off', async () => {
      const who = await participant();
      const id = await stored(who);
      const calls = core();
      vi.stubEnv('DIALOGCART_CUSTOMER_ATTACHMENTS', '0');

      expect(await say(who, { attachments: [id] })).toEqual({ failed: 'unavailable' });

      vi.stubEnv('DIALOGCART_CUSTOMER_ATTACHMENTS', '1');
      await connection.query('UPDATE chat_attachments SET expires_at=clock_timestamp() WHERE id=$1', [id]);

      expect(await say(who, { attachments: [id] })).toEqual({ rejected: 'removed' });
      // Another chat's file is simply not found.
      expect(await say(await participant(), { attachments: [id] })).toBeNull();

      const many = [await stored(who, pdf(Array.from({ length: 6 }, () => 'a'))), await stored(who, pdf(Array.from({ length: 5 }, () => 'b')))];

      expect(await say(who, { attachments: many })).toEqual({ rejected: 'pages' });
      expect(calls.filter(call => call.url.endsWith('/send'))).toEqual([]);
      expect(await usage(who, 'inference')).toBe(0);
    });

    it('lets Core answer a retry of a dispatched message after removal, expiry and switch-off', async () => {
      const who = await participant();
      const id = await stored(who);
      const calls = core();
      const retry = randomUUID();
      await say(who, { retry, attachments: [id] });
      await remove(who, id);
      vi.stubEnv('DIALOGCART_CUSTOMER_ATTACHMENTS', '0');

      expect(await say(who, { retry, attachments: [id] })).toEqual(contract().responses.accepted);
      expect(calls.filter(call => call.url.endsWith('/send'))).toHaveLength(2);
    });

    it('adds the files to a recording frame, and to nothing when asking about it', async () => {
      const who = await participant();
      const id = await stored(who);
      vi.stubEnv('DIALOGCART_CUSTOMER_VOICE', '1');
      const calls = core(() => Response.json({ revision: 1, input: 1, reply: 2 }));
      const speak = async (header: object, bytes: Uint8Array) => audio(new NextRequest(`${own}/api/chat/audio`, {
        method: 'POST',
        body: frame({ installation: who.installation, origin: who.origin, slot: who.slot, retry: randomUUID(), revision: null, mode: 'visitor', ...header }, bytes),
        duplex: 'half',
        headers: { 'content-type': 'application/octet-stream', 'sec-fetch-site': 'same-origin', 'origin': own, 'cookie': `__Host-dc-${who.installation}-${who.slot}=${who.token}` },
      } as never));

      expect((await speak({ attachments: [id] }, new Uint8Array([1, 2]))).status).toBe(200);
      expect(calls[0]!.body).toMatchObject(contract().core_audio_header_fields.attachment_contract ? { attachments: [id], attachment_contract: 'attachment-v1', contract: 'voice-v1' } : {});

      expect((await speak({ resolve: true, attachments: [id] }, new Uint8Array())).status).toBe(200);
      expect(calls[1]!.body).not.toHaveProperty('attachments');
      expect(calls[1]!.body).not.toHaveProperty('attachment_contract');
    });

    it('shows each history file by type and state from its own table, and offers the control', async () => {
      const who = await participant();
      const kept = await stored(who);
      const gone = (await send(who, await png(), { declared_type: 'image/png' })).body.id;
      await remove(who, gone);
      const unknown = randomUUID();
      const message = { ...contract().core_history_message, attachments: [kept, gone, unknown] };
      core(() => Response.json({ revision: 1, read: 0, unread: false, messages: [message] }));
      const page = await widgetHistory(who, { revision: null, read: null, after: 0 });

      expect(page).toMatchObject({
        attachments: true,
        messages: [{ body: '', attachments: [{ id: kept, type: 'pdf', state: 'available' }, { id: gone, type: 'png', state: 'removed' }, { id: unknown, type: null, state: 'removed' }] }],
      });

      // Off: history still shows the files; no control. Anonymous off: sign-in is offered where it exists.
      vi.stubEnv('DIALOGCART_CUSTOMER_ATTACHMENTS', '0');
      const off = await widgetHistory(who, { revision: null, read: null, after: 0 });

      expect(off).not.toHaveProperty('attachments');
      expect(off).toMatchObject({ messages: [{ attachments: [{ id: kept, state: 'available' }, {}, {}] }] });

      vi.stubEnv('DIALOGCART_CUSTOMER_ATTACHMENTS', '1');
      vi.stubEnv('DIALOGCART_ATTACHMENT_POLICY', JSON.stringify({ ...policy, anonymous: { ...policy.anonymous, enabled: false } }));
      vi.stubEnv('DIALOGCART_CUSTOMER_AUTH', '');

      expect(await widgetHistory(who, { revision: null, read: null, after: 0 })).not.toHaveProperty('attachments');
    });
  });

  // ADR-012 5C.2: a file Core has read, or is reading, stays usable everywhere a stored one is.
  describe('interpretation states', () => {
    const move = (id: string, state: string) => connection.query('UPDATE chat_attachments SET state=$2 WHERE id=$1', [id, state]);

    it.each(['processing', 'ready', 'failed', 'unknown'])('keeps a %s file listed, bindable, shown, sendable, replayable and expiring', async (state) => {
      const who = await participant();
      const upload = randomUUID();
      const first = await send(who, pdf(), { upload });
      const id = first.body.id as string;
      await move(id, state);
      const puts = memory.count('put');

      const listed = await manifest(who, [id]);

      expect(listed.status).toBe(200);
      expect(Object.keys(listed.body.data.attachments[0])).toEqual(Object.keys(load('attachment-manifest').manifest_response.data.attachments[0]));
      expect((await internal(bindRoute, { ...scope(who, [id]), retry: randomUUID(), ordinal: 1, message_expires: Date.now() + 7_200_000 })).status).toBe(200);
      expect((await send(who, pdf(), { upload })).body).toMatchObject({ id, pages: 3 });
      expect(memory.count('put')).toBe(puts);

      core(() => Response.json({ revision: 1, read: 0, unread: false, messages: [{ ...load('attachment-send').core_history_message, attachments: [id] }] }));

      expect(await widgetHistory(who, { revision: null, read: null, after: 0 })).toMatchObject({ messages: [{ attachments: [{ id, state: 'available' }] }] });

      core();

      expect(await sendVisitor(who, { retry: randomUUID(), revision: null, text: 'again', attachments: [id] })).toEqual(load('attachment-send').responses.accepted);

      await connection.query('UPDATE chat_attachments SET expires_at=clock_timestamp()-interval \'2 seconds\' WHERE id=$1', [id]);
      await reconcileAttachments();

      expect(await row(id)).toMatchObject({ delete_reason: 'expired' });
      expect((await manifest(who, [id])).status).toBe(404);
    });

    it('never resets a file that was read while a late put finished', async () => {
      const who = await participant();
      memory.onPut = async (key) => {
        await connection.query('UPDATE chat_attachments SET state=\'ready\', state_version=7 WHERE object_key=$1 OR text_key=$1', [key]);
      };
      const { body } = await send(who, pdf());

      expect(body).toMatchObject({ type: 'pdf' });
      expect(await row(body.id)).toMatchObject({ state: 'ready', state_version: 7 });
    });
  });

  // ADR-012 5C.2 (C4): Core reads a file and reports what became of the reading.
  describe('content and state', () => {
    const contentContract = () => load('attachment-content');
    const stateContract = () => load('attachment-state');
    const one = (who: Participant, attachment: string) => ({ organization: 1, conversation: who.conversation, actor: who.actor, attachment, revision: 1 });
    const content = (who: Participant, id: string, representation = 'text', purpose = 'send', change: object = {}) =>
      internal(contentRoute, { ...one(who, id), representation, purpose, ...change });
    const report = async (who: Participant, id: string, state: string, version: number, retry: string, change: object = {}) => {
      const response = await internal(stateRoute, { ...one(who, id), state_version: version, state, retry, ...change });
      return { status: response.status, body: await response.json() };
    };
    const discard = async (who: Participant, id: string, version: number) => {
      const response = await internal(stateRoute, { ...one(who, id), state_version: version, retry: randomUUID(), discard: 'sensitive' });
      return { status: response.status, body: await response.json() };
    };
    const now = async (id: string) => {
      const found = await row(id);
      return [found.state, found.state_version];
    };

    it('pins the shared fixtures, and each request shape is accepted', async () => {
      const pin = (name: string) => createHash('sha256').update(readFileSync(`tests/contracts/multimodal/${name}.json`)).digest('hex');

      expect(pin('attachment-content')).toBe('26546297f6b1d71c30daa909dd48ca548ab71491c061e1a9581a9b66b9cca295');
      expect(pin('attachment-state')).toBe('07078cf7359a80cee991111bf844c7c8dd79150dd1c8255ece46ae98800ce210');

      const who = await participant();
      const id = await stored(who);
      for (const name of ['request', 'request_pages']) {
        const response = await internal(contentRoute, { ...contentContract()[name], conversation: who.conversation, actor: who.actor, attachment: id });

        expect(response.status, name).toBe(200);
      }
      for (const [name, version] of [['request_processing', 2], ['request_ready', 3], ['request_discard', 4]] as const) {
        const response = await internal(stateRoute, { ...stateContract()[name], conversation: who.conversation, actor: who.actor, attachment: id, state_version: version });
        const body = await response.json();

        expect(response.status, name).toBe(200);
        expect(Object.keys(body), name).toEqual(Object.keys(stateContract().response));
        expect(Object.keys(body.data), name).toEqual(['state_version']);
      }

      const refused = await internal(stateRoute, { ...stateContract().request_ready, conversation: who.conversation, actor: who.actor, attachment: id });

      expect({ status: refused.status, body: await refused.json() }).toEqual(stateContract().refused);

      const gone = await content(who, id);

      expect({ status: gone.status, body: await gone.json() }).toEqual(contentContract().responses.refused);
    });

    it('returns each representation as raw bytes that are never cached', async () => {
      const who = await participant();
      const file = pdf();
      const id = await stored(who, file);
      const text = await content(who, id, 'text');

      expect(text.headers.get('content-type')).toBe('application/json');
      expect(text.headers.get('cache-control')).toBe('private, no-store');
      expect(await text.json()).toEqual(['First page', '', 'Third page']);

      // Page images of the pages named, and only those; the PDF itself is not a representation.
      const written = [memory.count('put'), memory.snapshot()];
      const scans = await content(who, id, 'image', 'send', { pages: [2, 3] });
      const { pages } = await scans.json();

      expect([scans.status, scans.headers.get('content-type')]).toEqual([200, 'application/json']);
      expect(pages.map((item: { page: number }) => item.page)).toEqual([2, 3]);
      expect((await sharp(Buffer.from(pages[0].data, 'base64')).metadata()).height).toBe(2576);
      expect([memory.count('put'), memory.snapshot()]).toEqual(written);
      expect((await content(who, id, 'image')).status).toBe(404);
      expect((await content(who, id, 'text', 'send', { pages: [1] })).status).toBe(404);
      expect((await content(who, id, 'image', 'send', { pages: [4] })).status).toBe(404);

      for (const change of [{ representation: 'original' }, { pages: [1, 1] }, { pages: [] }, { pages: [11] }]) {
        expect((await content(who, id, 'image', 'send', change)).status, JSON.stringify(change)).toBe(422);
      }

      const picture = (await send(who, await sharp({ create: { width: 3000, height: 30, channels: 3, background: 'blue' } }).png().toBuffer(), { declared_type: 'image/png' })).body.id;
      const puts = memory.count('put');
      const stored_ = memory.snapshot();
      const derived = await content(who, picture, 'image');

      expect(derived.headers.get('content-type')).toBe('image/png');
      expect((await sharp(Buffer.from(await derived.arrayBuffer())).metadata()).width).toBe(2576);
      expect((await content(who, picture, 'text')).status).toBe(404);
      expect((await content(who, picture, 'image', 'send', { pages: [1] })).status).toBe(404);
      // Derived on request: nothing is written.
      expect(memory.count('put')).toBe(puts);
      expect(memory.snapshot()).toBe(stored_);
    });

    it.each([['received', false, false], ['stored', true, true], ['processing', false, false], ['ready', true, true], ['failed', true, false], ['unknown', true, false]] as const)('reads a %s file for a send: %s, and for a continuation: %s', async (state, sent, continued) => {
      const who = await participant();
      const id = await stored(who);
      await connection.query('UPDATE chat_attachments SET state=$2 WHERE id=$1', [id, state]);

      expect((await content(who, id, 'text', 'send')).status).toBe(sent ? 200 : 404);
      expect((await content(who, id, 'text', 'continue')).status).toBe(continued ? 200 : 404);
      expect((await content(who, id, 'image', 'continue', { pages: [1] })).status).toBe(continued ? 200 : 404);
    });

    it('refuses content across tenants, chats and actors, when removed, expired, revoked or switched off', async () => {
      const who = await participant();
      const other = await participant();
      const id = await stored(who);
      for (const change of [{ organization: 2 }, { conversation: other.conversation }, { actor: randomUUID() }, { revision: 2 }, { attachment: randomUUID() }]) {
        expect((await content(who, id, 'text', 'send', change)).status, JSON.stringify(change)).toBe(404);
      }

      expect((await internal(contentRoute, { ...one(who, id), representation: 'text', purpose: 'send' }, 'c'.repeat(64))).status).toBe(401);
      expect((await internal(contentRoute, { ...one(who, id), representation: 'text', purpose: 'other' })).status).toBe(422);

      vi.stubEnv('DIALOGCART_CUSTOMER_ATTACHMENTS', '0');

      expect((await content(who, id)).status).toBe(404);

      vi.stubEnv('DIALOGCART_CUSTOMER_ATTACHMENTS', '1');
      await connection.query('UPDATE chat_visitor_grants SET revoked_at=greatest(clock_timestamp(), issued_at) WHERE conversation_id=$1', [who.conversation]);

      expect((await content(who, id)).status).toBe(404);

      const removed = await stored(other);
      memory.onGet = () => connection.query('UPDATE chat_attachments SET delete_reason=\'removed\', delete_requested_at=clock_timestamp() WHERE id=$1', [removed]);

      // Removal while the object is being read: nothing is returned.
      expect((await content(other, removed)).status).toBe(404);

      memory.onGet = undefined;
      const expired = await stored(other);
      await connection.query('UPDATE chat_attachments SET expires_at=clock_timestamp()-interval \'2 seconds\' WHERE id=$1', [expired]);

      expect((await content(other, expired)).status).toBe(404);

      const changed = await stored(other);
      memory.write((await row(changed)).object_key, Buffer.from('%PDF-other'));

      expect((await content(other, changed, 'image', 'send', { pages: [1] })).status).toBe(404);

      memory.onGet = () => {
        throw new Error('down');
      };

      expect((await content(other, await stored(other))).status).toBe(503);
    });

    // The same bytes with a font the renderer cannot reproduce: the page cannot be made an image.
    const unrenderable = () => Buffer.from(pdf(['First page']).toString('latin1').replace('/BaseFont /Helvetica', '/BaseFont /Calibri  '), 'latin1');

    it('answers 415 for a file it cannot make readable, failing one never read and keeping one read', async () => {
      const who = await participant();
      const id = await stored(who, unrenderable());
      const image = (purpose = 'send') => content(who, id, 'image', purpose, { pages: [1] });

      expect(await now(id)).toEqual(['stored', 2]);
      // A page the file does not have is a wrong request, and changes nothing.
      expect((await content(who, id, 'image', 'send', { pages: [2] })).status).toBe(404);
      expect((await content(who, id, 'text')).status).toBe(200);
      expect(await now(id)).toEqual(['stored', 2]);
      expect((await image()).status).toBe(415);
      expect(await now(id)).toEqual(['failed', 3]);
      // A continuation is not offered it again; a send may try once more.
      expect((await image('continue')).status).toBe(404);
      expect((await image()).status).toBe(415);
      expect(await now(id)).toEqual(['failed', 3]);

      for (const state of ['ready', 'unknown']) {
        await connection.query('UPDATE chat_attachments SET state=$2 WHERE id=$1', [id, state]);

        expect((await image()).status, state).toBe(415);
        expect(await now(id), state).toEqual([state, 3]);
      }
    });

    it('treats a photograph no copy can be made from the same way', async () => {
      const who = await participant();
      const png = await sharp({ create: { width: 3, height: 3, channels: 3, background: 'red' } }).png().toBuffer();
      const picture = (await send(who, png, { declared_type: 'image/png' })).body.id as string;
      const found = await row(picture);
      const broken = Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), Buffer.from('not an image')]);
      memory.write(found.object_key, broken);
      await connection.query('UPDATE chat_attachments SET sha256=$2 WHERE id=$1', [picture, createHash('sha256').update(broken).digest('hex')]);

      expect((await content(who, picture, 'image')).status).toBe(415);
      expect(await now(picture)).toEqual(['failed', 3]);
    });

    it('leaves a file alone when both parser slots are busy', async () => {
      const who = await participant();
      const id = await stored(who, unrenderable());
      const held = [renderPages(pdf(), [1]), renderPages(pdf(), [1])];

      expect((await content(who, id, 'image', 'send', { pages: [1] })).status).toBe(503);
      expect(await now(id)).toEqual(['stored', 2]);

      await Promise.all(held);
    });

    it('moves a file by compare-and-set, and repeats a report without moving it again', async () => {
      const who = await participant();
      const id = await stored(who);
      const retry = randomUUID();

      expect(await now(id)).toEqual(['stored', 2]);
      expect((await report(who, id, 'ready', 2, retry)).status).toBe(409);
      expect((await report(who, id, 'processing', 1, retry)).status).toBe(409);
      expect(await report(who, id, 'processing', 2, retry)).toMatchObject({ status: 200, body: { data: { state_version: 3 } } });
      expect(await report(who, id, 'processing', 2, retry)).toMatchObject({ status: 200, body: { data: { state_version: 3 } } });
      // Another turn cannot claim or finish this reading.
      expect((await report(who, id, 'processing', 2, randomUUID())).status).toBe(409);
      expect((await report(who, id, 'processing', 3, randomUUID())).status).toBe(409);
      expect((await report(who, id, 'ready', 3, randomUUID())).status).toBe(409);
      expect((await report(who, id, 'ready', 2, retry)).status).toBe(409);
      expect(await report(who, id, 'ready', 3, retry)).toMatchObject({ status: 200, body: { data: { state_version: 4 } } });
      expect(await report(who, id, 'ready', 3, retry)).toMatchObject({ status: 200, body: { data: { state_version: 4 } } });
      // A file with evidence is never read again.
      expect((await report(who, id, 'processing', 4, randomUUID())).status).toBe(409);
      expect(await now(id)).toEqual(['ready', 4]);
    });

    it.each(['stored', 'failed', 'unknown'])('ends a reading as %s, from where it can be read again', async (state) => {
      const who = await participant();
      const id = await stored(who);
      const retry = randomUUID();
      await report(who, id, 'processing', 2, retry);

      expect((await report(who, id, state, 3, retry)).status).toBe(200);
      expect(await now(id)).toEqual([state, 4]);
      expect((await report(who, id, 'processing', 4, randomUUID())).status).toBe(200);
    });

    it('discards a late result for a removed, expired, revoked or foreign file', async () => {
      const retry = randomUUID();
      const reading = async () => {
        const who = await participant();
        const id = await stored(who);
        await report(who, id, 'processing', 2, retry);
        return { who, id };
      };
      const removed = await reading();
      await remove(removed.who, removed.id);
      const expired = await reading();
      await connection.query('UPDATE chat_attachments SET expires_at=clock_timestamp()-interval \'2 seconds\' WHERE id=$1', [expired.id]);
      const revoked = await reading();
      await connection.query('UPDATE chat_visitor_grants SET revoked_at=greatest(clock_timestamp(), issued_at) WHERE conversation_id=$1', [revoked.who.conversation]);
      for (const { who, id } of [removed, expired, revoked]) {
        for (const version of [3, 4]) {
          expect((await report(who, id, 'ready', version, retry)).status).toBe(409);
        }

        expect((await row(id)).state).toBe('processing');
      }

      const live = await reading();
      for (const change of [{ organization: 2 }, { conversation: removed.who.conversation }, { actor: randomUUID() }, { revision: 2 }]) {
        expect((await report(live.who, live.id, 'ready', 3, retry, change)).status, JSON.stringify(change)).toBe(409);
      }

      expect((await internal(stateRoute, { ...one(live.who, live.id), state_version: 3, state: 'ready', retry }, 'c'.repeat(64))).status).toBe(401);
      expect((await report(live.who, live.id, 'received', 3, retry)).status).toBe(422);
      expect((await report(live.who, live.id, 'ready', 3, retry, { discard: 'sensitive' })).status).toBe(422);

      // A switched-off tenant starts nothing new, and still hears how a running reading ended.
      const idle = await participant();
      const unread = await stored(idle);
      vi.stubEnv('DIALOGCART_CUSTOMER_ATTACHMENTS', '0');

      expect((await report(idle, unread, 'processing', 2, retry)).status).toBe(409);
      expect((await report(live.who, live.id, 'ready', 3, retry)).status).toBe(200);
    });

    it('turns an abandoned reading into unknown', async () => {
      const who = await participant();
      const [late, running] = [await stored(who), await stored(who)];
      for (const id of [late, running]) {
        await report(who, id, 'processing', 2, randomUUID());
      }
      await connection.query('UPDATE chat_attachments SET state_at=clock_timestamp()-interval \'3 minutes\' WHERE id=$1', [late]);
      await reconcileAttachments();

      expect(await now(late)).toEqual(['unknown', 4]);
      expect(await now(running)).toEqual(['processing', 3]);
    });

    it('commits the intent for a sensitive file, then has Core delete it and purges it', async () => {
      const who = await participant();
      const id = await stored(who);
      const calls = core();
      await report(who, id, 'processing', 2, randomUUID());

      expect(await discard(who, id, 3)).toMatchObject({ status: 200, body: { data: { state_version: 4 } } });
      expect(await row(id)).toMatchObject({ delete_reason: 'sensitive' });
      expect((await content(who, id)).status).toBe(404);

      await vi.waitFor(async () => {
        expect((await row(id)).purged_at).not.toBeNull();
      }, { timeout: 5000 });

      expect(calls.filter(call => call.url.endsWith('/delete')).map(call => call.body.reason)).toEqual(['sensitive']);
      expect((await keysHeld(id))).toBe(0);
      expect((await discard(who, id, 3)).status).toBe(200);
      expect((await discard(await participant(), id, 3)).status).toBe(409);
    });

    it('keeps the intent when Core cannot confirm, and is never gated', async () => {
      const who = await participant();
      const id = await stored(who);
      core(() => new Response(null, { status: 503 }));
      vi.stubEnv('DIALOGCART_CUSTOMER_ATTACHMENTS', '0');
      await connection.query('UPDATE chat_visitor_grants SET revoked_at=greatest(clock_timestamp(), issued_at) WHERE conversation_id=$1', [who.conversation]);

      expect((await discard(who, id, 2)).status).toBe(200);
      expect(await row(id)).toMatchObject({ delete_reason: 'sensitive', purged_at: null });
    });

    it('takes no installation or grant lock, which the calling turn may hold', async () => {
      const who = await participant();
      const id = await stored(who);
      const client = await connection.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT 1 FROM chat_installations WHERE id=$1 FOR NO KEY UPDATE', [who.installation]);
        await client.query('SELECT 1 FROM chat_visitor_grants WHERE conversation_id=$1 FOR UPDATE', [who.conversation]);
        const retry = randomUUID();

        expect((await content(who, id)).status).toBe(200);
        expect((await report(who, id, 'processing', 2, retry)).status).toBe(200);
        expect((await report(who, id, 'ready', 3, retry)).status).toBe(200);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    });
  });

  // ADR-012 Phase 6: a second actor of the same conversation with a live grant of its own, as a join creates.
  describe.each(['1', ''])('files of a joined conversation with WHATSAPP_DOCUMENTS=%j', (flag) => {
    beforeEach(async () => {
      vi.stubEnv('WHATSAPP_DOCUMENTS', flag);
      const publication = randomUUID();
      await connection.query(`INSERT INTO organization_entity_publications (organization_id,revision,entity_configuration) VALUES (1,$1,$2)
        ON CONFLICT DO NOTHING`, [publication, { schema_version: 3, revision: publication, entities: { referral: { type: 'document', formats: ['pdf', 'png'], retention_class: 'short', display_label: 'Referral letter' } }, service_overrides: {} }]);
      vi.stubEnv('DIALOGCART_ATTACHMENT_POLICY', JSON.stringify({ ...policy, classes: { short: { seconds: 3600, label: '1 hour' } }, categories: ['referral'] }));
    });

    async function joiner(who: Participant): Promise<Participant> {
      const actor = randomUUID();
      const token = randomBytes(32).toString('hex');
      await connection.query(`INSERT INTO chat_visitor_grants
        SELECT (jsonb_populate_record(g, jsonb_build_object('actor_id',$3::text,'token_digest',$4::text))).*
        FROM chat_visitor_grants g WHERE g.organization_id=1 AND g.conversation_id=$1 AND g.actor_id=$2`, [who.conversation, who.actor, actor, tokenDigest(token)]);
      return { ...who, actor, token };
    }

    // The issuer uploads one file that is ready to keep and one not yet read; then the second actor arrives.
    async function joined() {
      const who = await participant();
      const done = (await send(who, await png(), { declared_type: 'image/png' })).body.id as string;
      const unread = await stored(who);
      await connection.query('UPDATE chat_attachments SET state=\'ready\' WHERE id=$1', [done]);
      return { who, other: await joiner(who), done, unread };
    }
    type Joined = Awaited<ReturnType<typeof joined>>;

    const identifiers = (who: Participant) => ({ organization: 1, conversation: who.conversation, actor: who.actor });
    const grantFor = (who: Participant, organizationId = 1): Grant<TokenHolder> => ({ organizationId, conversationId: who.conversation, actorId: who.actor, holder: { kind: 'token', digest: tokenDigest(who.token) }, expires: 0, signedIn: false });
    const listed = async (who: Participant, id: string, organization = 1) => attachmentManifest({ ...identifiers(who), organization, attachments: [id] });
    const picture = (who: Participant, id: string, organization = 1) => attachmentContent({ ...identifiers(who), organization, attachment: id, revision: 1, representation: 'image', purpose: 'send' });
    const claim = async (who: Participant, id: string, organization = 1) => attachmentState({ ...identifiers(who), organization, attachment: id, revision: 1, state_version: (await row(id)).state_version, retry: randomUUID(), state: 'processing' });
    const keep = async (who: Participant, id: string, key = `op-${randomUUID()}`, organization = 1) => holdAttachments({ ...identifiers(who), organization, operation_key: key, items: [{ attachment: id, revision: 1, sha256: (await row(id)).sha256, requirement: 'referral' }] });
    const rows = async (files: Joined) => [await row(files.done), await row(files.unread)];

    async function refused(files: Joined, who: Participant, { organization = 1, removal = true } = {}) {
      const before = await rows(files);

      expect(await listed(who, files.done, organization), 'manifest').toBeNull();
      expect(await picture(who, files.done, organization), 'content').toBeNull();
      expect(await claim(who, files.unread, organization), 'state').toBeNull();
      expect(await keep(who, files.done, undefined, organization), 'hold').toEqual({ refused: [files.done] });

      if (removal) {
        expect(await removeAttachment(grantFor(who, organization), files.done), 'removal').toBeNull();
      }

      expect(await rows(files)).toEqual(before);
    }

    const newBinding = async () => (await connection.query(`INSERT INTO customer_identity_bindings (organization_id,issuer,subject_digest,key_id)
      VALUES (1,'clerk',$1,'k') RETURNING id`, [randomBytes(32).toString('hex')])).rows[0].id as string;
    const bind = (who: Participant, binding: string) => connection.query(`UPDATE chat_visitor_grants
      SET customer_binding_id=$3, customer_upgraded_at=clock_timestamp(), provider_session_digest=$4
      WHERE conversation_id=$1 AND actor_id=$2`, [who.conversation, who.actor, binding, randomBytes(32).toString('hex')]);
    const record = (who: Participant, binding: string | null) => connection.query('INSERT INTO chat_conversation_bindings (organization_id,conversation_id,binding_id) VALUES (1,$1,$2)', [who.conversation, binding]);
    const grant = (who: Participant, set: string) => connection.query(`UPDATE chat_visitor_grants SET ${set} WHERE conversation_id=$1 AND actor_id=$2`, [who.conversation, who.actor]);

    it.each([false, true])('lets the second actor read, hold and remove the earlier file (bound customer: %s)', async (bound) => {
      const files = await joined();
      if (bound) {
        const binding = await newBinding();
        await record(files.who, binding);
        await bind(files.other, binding);
      }

      expect(await listed(files.other, files.done)).toHaveLength(1);
      expect(await picture(files.other, files.done)).toMatchObject({ contentType: 'image/png' });
      expect(await claim(files.other, files.unread)).toEqual(expect.any(Number));

      const key = `op-${randomUUID()}`;

      expect(await keep(files.other, files.done, key)).toHaveProperty('held_until');
      expect(await bindHold({ ...identifiers(files.other), operation_key: key })).toBe(true);
      expect(await removeAttachment(grantFor(files.other), files.unread)).toBe('removed');
      expect((await row(files.unread)).delete_reason).toBe('removed');
    });

    it('refuses a guest once another actor has bound the conversation', async () => {
      const files = await joined();
      await record(files.who, await newBinding());

      await refused(files, files.other);
    });

    it('refuses everyone on a closed conversation record', async () => {
      const files = await joined();
      await record(files.who, null);

      await refused(files, files.other);
    });

    it.each(['another binding', 'an inactive binding'])('refuses a grant of %s', async (kind) => {
      const files = await joined();
      const mine = await newBinding();
      await record(files.who, mine);
      await bind(files.other, kind === 'another binding' ? await newBinding() : mine);
      if (kind === 'an inactive binding') {
        await connection.query('UPDATE customer_identity_bindings SET state=\'revoked\', revoked_at=clock_timestamp(), revoked_by=\'test\', revoked_reason=\'test\' WHERE id=$1', [mine]);
      }

      await refused(files, files.other);
    });

    it.each([
      ['revoked', 'revoked_at=greatest(clock_timestamp(), issued_at)'],
      ['expired', 'issued_at=clock_timestamp()-interval \'2 hours\', expires_at=clock_timestamp()-interval \'1 hour\''],
    ])('refuses a %s grant', async (_, set) => {
      const files = await joined();
      await grant(files.other, set);

      await refused(files, files.other);
    });

    it.each(['enabled=false', 'revision=gen_random_uuid()'])('refuses once the installation has %s', async (set) => {
      const files = await joined();
      await connection.query(`UPDATE chat_installations SET ${set} WHERE id=$1`, [files.who.installation]);

      await refused(files, files.other);
    });

    it('refuses from another conversation, another organization and an actor with no grant', async () => {
      const files = await joined();
      const elsewhere = await participant();
      const foreign = await participant(2);

      // Its own live conversation, and the file's conversation claimed by an actor of another one.
      await refused(files, elsewhere);
      await refused(files, { ...elsewhere, conversation: files.who.conversation });
      await refused(files, foreign, { organization: 2 });
      await refused(files, files.other, { organization: 2 });
      await refused(files, { ...files.other, actor: randomUUID(), token: randomBytes(32).toString('hex') });
    });

    // Removal of an expired or already deleted file is unchanged: it stays idempotent.
    it.each([
      ['expired', 'expires_at=clock_timestamp()-interval \'2 seconds\''],
      ['delete-requested', 'delete_reason=\'removed\', delete_requested_at=clock_timestamp()'],
      ['purged', 'delete_reason=\'removed\', delete_requested_at=clock_timestamp(), core_deleted_at=clock_timestamp(), purged_at=clock_timestamp()'],
    ])('keeps a %s file unavailable to the second actor', async (_, set) => {
      const files = await joined();
      await connection.query(`UPDATE chat_attachments SET ${set} WHERE id=ANY($1::uuid[])`, [[files.done, files.unread]]);

      await refused(files, files.other, { removal: false });
    });

    it.each(['while the grant is live', 'after the grant ended'])('discards a sensitive file for the second actor %s, only within its conversation', async (when) => {
      const files = await joined();
      const elsewhere = await participant();
      const discard = (who: Participant, organization = 1) => attachmentState({ ...identifiers(who), organization, attachment: files.done, revision: 1, state_version: 1, retry: randomUUID(), discard: 'sensitive' });
      if (when === 'after the grant ended') {
        await grant(files.other, 'revoked_at=greatest(clock_timestamp(), issued_at)');
      }
      const before = await row(files.done);

      expect(await discard(elsewhere)).toBeNull();
      expect(await discard(files.other, 2)).toBeNull();
      expect(await row(files.done)).toEqual(before);
      expect(await discard(files.other)).toEqual(expect.any(Number));
      expect((await row(files.done)).delete_reason).toBe('sensitive');
    });

    it('binds a hold made before the grant ended, only within its conversation', async () => {
      const files = await joined();
      const elsewhere = await participant();
      const key = `op-${randomUUID()}`;

      expect(await keep(files.other, files.done, key)).toHaveProperty('held_until');

      await grant(files.other, 'revoked_at=greatest(clock_timestamp(), issued_at)');

      expect(await bindHold({ ...identifiers(elsewhere), operation_key: key })).toBe(false);
      expect(await bindHold({ ...identifiers(files.other), organization: 2, operation_key: key })).toBe(false);
      expect((await row(files.done)).hold_bound).toBe(false);
      expect(await bindHold({ ...identifiers(files.other), operation_key: key })).toBe(true);
      expect((await row(files.done)).hold_bound).toBe(true);
    });
  });

  // The runtime role: it may record files, never remove rows, and only read the storage record.
  // ADR-012 MM-A18: intake takes a server-verified principal; the web adapter is one way to obtain it.
  it('takes, lists and binds a file for a principal built without a request, cookie or origin', async () => {
    const who = await participant();
    const found = (await connection.query('SELECT token_digest, floor(extract(epoch FROM expires_at)*1000)::float8 AS expires FROM chat_visitor_grants WHERE organization_id=1 AND conversation_id=$1 AND actor_id=$2', [who.conversation, who.actor])).rows[0];
    const principal: Grant = { organizationId: 1, conversationId: who.conversation, actorId: who.actor, holder: { kind: 'token', digest: found.token_digest }, expires: found.expires, signedIn: false };
    vi.stubEnv('CHAT_COMMERCE_ORIGIN', '');
    vi.stubEnv('CHAT_INSTALL_ORIGINS', '');

    const stored = await storeUpload(principal, async () => principal, randomUUID(), PDF, pdf());

    expect(stored).toMatchObject({ status: 200, body: { type: 'pdf', pages: 3 } });

    const id = (stored as { body: { id: string } }).body.id;
    const scoped = { organization: 1, conversation: who.conversation, actor: who.actor, attachments: [id] };

    expect(await attachmentManifest(scoped)).toEqual([expect.objectContaining({ id, type: 'pdf' })]);
    expect(await bindAttachments({ ...scoped, retry: randomUUID(), ordinal: 1, message_expires: Date.now() + 3_600_000 })).toBe(true);
    expect(await row(id)).toMatchObject({ state: 'stored', bound_ordinal: 1 });
  });

  // ADR-012 MM-A05: the limits the upload checks do not reach.
  it('takes at most three files on a message, holds the anonymous byte quota and cannot raise the platform maxima', async () => {
    const who = await participant();
    const calls = core();
    const four = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];

    expect(await sendVisitor(who, { retry: randomUUID(), revision: null, text: 'x', attachments: four })).toBeNull();
    expect((await manifest(who, four)).status).toBe(422);
    expect(calls).toEqual([]);

    const file = pdf(['one']);
    vi.stubEnv('DIALOGCART_ATTACHMENT_POLICY', JSON.stringify({ ...policy, anonymous: { ...policy.anonymous, bytes: file.length + 10 } }));

    expect((await send(who, file)).body).toMatchObject({ type: 'pdf' });
    expect((await send(who, pdf(['two']))).body).toEqual({ rejected: 'quota' });
    expect(await count(who)).toBe(1);

    for (const anonymous of [{ ...policy.anonymous, files: 6 }, { ...policy.anonymous, bytes: 15 * 1024 * 1024 + 1 }]) {
      vi.stubEnv('DIALOGCART_ATTACHMENT_POLICY', JSON.stringify({ ...policy, anonymous }));

      expect((await send(await participant(), pdf())).status, JSON.stringify(anonymous)).toBe(503);
    }
  });

  // ADR-012 MM-A17: each modality has its own platform switch and business setting.
  it.each([
    ['voice', 'platform'],
    ['voice', 'business'],
    ['attachments', 'platform'],
    ['attachments', 'business'],
  ])('serves %s alone when the other is off at the %s level', async (on, level) => {
    const who = await participant();
    const voice = on === 'voice';
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');
    vi.stubEnv('DIALOGCART_CUSTOMER_VOICE', level === 'platform' && !voice ? '0' : '1');
    vi.stubEnv('DIALOGCART_CUSTOMER_ATTACHMENTS', level === 'platform' && voice ? '0' : '1');
    if (level === 'business') {
      await connection.query('UPDATE organization_speech_settings SET incoming=$1, attachments=$2 WHERE organization_id=1', [voice, !voice]);
    }
    const calls = core(url => Response.json(url.endsWith('/history')
      ? { revision: 1, read: 0, unread: false, messages: [] }
      : url.endsWith('/send-audio') ? { revision: 1, input: 1, reply: 2 } : load('attachment-send').responses.accepted));

    const uploaded = await send(who, pdf());

    expect(uploaded.status).toBe(voice ? 503 : 200);

    const recorded = await audio(new NextRequest(`${own}/api/chat/audio`, {
      method: 'POST',
      body: frame({ installation: who.installation, origin: who.origin, slot: who.slot, retry: randomUUID(), revision: null, mode: 'visitor' }, new Uint8Array([1, 2])),
      duplex: 'half',
      headers: { 'content-type': 'application/octet-stream', 'sec-fetch-site': 'same-origin', 'origin': own, 'cookie': `__Host-dc-${who.installation}-${who.slot}=${who.token}` },
    } as never));

    expect(recorded.status).toBe(voice ? 200 : 409);
    expect(calls.filter(call => call.url.endsWith('/send-audio'))).toHaveLength(voice ? 1 : 0);

    const shown = await widgetHistory(who, { revision: null, read: null, after: 0 });

    expect([!!(shown as { voice?: true }).voice, !!(shown as { attachments?: true }).attachments]).toEqual([voice, !voice]);
    // Typed messages are unaffected either way.
    expect(await sendVisitor(who, { retry: randomUUID(), revision: null, text: 'hello' })).toEqual(load('attachment-send').responses.accepted);
  });

  it('grants the runtime role no delete and no write of the storage record', async () => {
    const client = await connection.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE dcart_app');

      expect((await client.query('SELECT bucket FROM chat_attachment_storage')).rows).toEqual([{ bucket: 'files' }]);

      for (const statement of ['INSERT INTO chat_attachment_storage (bucket, environment) VALUES (\'x\',\'y\')', 'UPDATE chat_attachment_storage SET bucket=\'x\'', 'DELETE FROM chat_attachment_storage', 'DELETE FROM chat_attachments']) {
        await client.query('SAVEPOINT s');

        await expect(client.query(statement), statement).rejects.toThrow('permission denied');

        await client.query('ROLLBACK TO SAVEPOINT s');
      }
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
