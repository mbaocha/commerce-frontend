// ADR-012 6F-2: a WhatsApp file turn, its retries and its recovery (T4, T6).
import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';

import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { memory } from '../../tests/support/attachmentStore';
import type { User } from './whatsapp.fixtures';
import { captureConsole, database, entry, fakeMeta, isolated, payload, secretDirectory, text, user } from './whatsapp.fixtures';
import { ingest } from './whatsappIngress';
import { createMetaClient } from './whatsappMeta';
import { FILE_BUSY_REPLY, FILE_EXPIRED_REPLY, FILE_OFF_REPLY, FILE_QUOTA_REPLY, FILE_TOO_LARGE_REPLY, FILE_UNREADABLE_REPLY, FILE_UNSUPPORTED_REPLY, NEW_CHAT_FILE_REPLY } from './whatsappOutgoing';
import { ATTEMPTS, claimDelivery, claimEvent, reapLeases, sendDelivery } from './whatsappQueue';
import { runTurn } from './whatsappTurn';

vi.mock('@clerk/nextjs/server', () => ({ auth: vi.fn(), clerkClient: vi.fn() }));
vi.mock('@/utils/storage', async importOriginal => ({
  ...await importOriginal<typeof import('@/utils/storage')>(),
  attachmentObject: (await import('../../tests/support/attachmentStore')).memory.object,
}));

type Answer = 'lost' | { status?: number; body?: unknown };

describe.skipIf(!isolated)('WhatsApp file turns on PostgreSQL', { timeout: 30_000 }, () => {
  let db: ReturnType<typeof database>;
  let secrets: Awaited<ReturnType<typeof secretDirectory>>;
  let meta: Awaited<ReturnType<typeof fakeMeta>>;
  let target: Awaited<ReturnType<ReturnType<typeof database>['endpoint']>>;
  let from: User;
  let image: Buffer;
  let sends: Record<string, any>[] = [];
  let answers: Answer[] = [];
  let media: string[] = [];
  let lookupStatus = 200;
  let download: () => Promise<Response> | Response;
  let revision = 0;
  const network = globalThis.fetch;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  async function fakeFetch(input: any, init?: RequestInit): Promise<Response> {
    const url = String(input);
    if (url.startsWith('https://graph.facebook.com/')) {
      media.push('lookup');
      return json({ url: 'https://media.example.test/private-media-path', mime_type: 'image/png', file_size: image.length }, lookupStatus);
    }
    if (url.startsWith('https://media.')) {
      media.push('download');
      return download();
    }
    if (!url.startsWith('https://core:8000/')) {
      return network(input, init);
    }
    const header = JSON.parse(init!.body as string);
    if (url.endsWith('/history')) {
      return json({ messages: [{ ordinal: header.after + 1, kind: 'ai', body: 'the answer' }] });
    }
    sends.push(header);
    const answer = answers.shift();
    if (answer === 'lost') {
      throw new TypeError('fetch failed');
    }
    if (answer) {
      return json(answer.body ?? {}, answer.status ?? 200);
    }
    revision += 2;
    return json({ revision, input: revision - 1, reply: revision, withhold: false });
  }

  const policy = (files: number) => vi.stubEnv('DIALOGCART_ATTACHMENT_POLICY', JSON.stringify({ unsent_seconds: 600, retention_seconds: 604800, anonymous: { enabled: true, files, bytes: 15000000 }, classes: { short: { seconds: 2592000, label: '30 days' } } }));
  const speech = (attachments: boolean) => db.rows(`INSERT INTO organization_speech_settings (organization_id,attachments,incoming,revision) VALUES ($1,$2,true,gen_random_uuid())
    ON CONFLICT (organization_id) DO UPDATE SET attachments=$2`, [target.organizationId, attachments]);

  beforeAll(async () => {
    secrets = await secretDirectory();
    meta = await fakeMeta();
    vi.stubEnv('DIALOGCART_WHATSAPP_SECRET_DIR', secrets.dir);
    db = database();
    image = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).png().toBuffer();
  });

  beforeEach(async () => {
    captureConsole();
    memory.reset();
    vi.stubGlobal('fetch', fakeFetch);
    await db.clear();
    await db.rows('DELETE FROM chat_attachments');
    await db.rows('DELETE FROM chat_usage');
    target = await db.endpoint();
    from = user(`file-${randomUUID()}`);
    [sends, answers, media, lookupStatus, revision] = [[], [], [], 200, 0];
    download = () => new Response(image);
    meta.requests.splice(0);
    vi.stubEnv('WHATSAPP_DOCUMENTS', '1');
    vi.stubEnv('WHATSAPP_MEDIA_HOSTS', 'media.example.test');
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');
    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '');
    vi.stubEnv('DIALOGCART_LOCAL_DEVELOPMENT', '1');
    vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
    vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'ab'.repeat(32));
    vi.stubEnv('WHATSAPP_RESTRICTED_POLICY', JSON.stringify({ version: 1, fields: ['card_number'] }));
    vi.stubEnv('WHATSAPP_NOTICE', JSON.stringify({ version: 'n1', text: 'the notice' }));
    vi.stubEnv('DIALOGCART_CUSTOMER_ATTACHMENTS', '1');
    policy(5);
    for (const [name, value] of Object.entries({ ENDPOINT: 'http://127.0.0.1:1', REGION: 'r', BUCKET: 'files', ENVIRONMENT: 'test', ACCESS_KEY_ID: 'ra', SECRET_ACCESS_KEY: 'rb', CLEANUP_ACCESS_KEY_ID: 'ca', CLEANUP_SECRET_ACCESS_KEY: 'cb' })) {
      vi.stubEnv(`ATTACHMENT_S3_${name}`, value);
    }
    await db.rows(`INSERT INTO chat_attachment_storage (bucket, environment) VALUES ('files','test') ON CONFLICT (singleton) DO NOTHING`);
    await speech(true);
  });

  afterAll(async () => {
    await db?.rows('DELETE FROM chat_attachments');
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await meta?.close();
    await db?.operator.end();
  });

  const file = (change: { caption?: string; mime?: string; bytes?: Buffer } = {}) => ({
    ...text(from, ''),
    type: 'document',
    text: undefined,
    document: { id: '900100200300', sha256: createHash('sha256').update(change.bytes ?? image).digest('base64'), mime_type: change.mime ?? 'image/png', caption: change.caption },
  });
  const deliver = (message: unknown) => ingest(target.appRef, payload(entry(target, { messages: [message] })));
  const due = () => db.rows(`UPDATE whatsapp_events SET available_at=clock_timestamp() - interval '1 second'`);
  const claim = async () => {
    await due();
    const found = await claimEvent();

    expect(found).not.toBeNull();

    return found!;
  };
  const turn = async () => runTurn(await claim());
  const send = async (change: Parameters<typeof file>[0] = {}) => {
    await deliver(file(change));
    return turn();
  };
  const flush = async () => {
    const client = createMetaClient({ baseUrl: meta.url, timeoutMs: 1000 });
    for (let found = await claimDelivery(); found; found = await claimDelivery()) {
      await sendDelivery(found, client);
    }
    return meta.requests.splice(0).map(request => request.body.text.body as string).filter(body => body !== 'the notice');
  };
  const events = () => db.rows(`SELECT state, outcome, attempts, content, dispatch_count AS dispatched,
    dispatch_conversation_id AS conversation FROM whatsapp_events ORDER BY seq`);
  const files = () => db.rows('SELECT id, state, conversation_id AS conversation FROM chat_attachments ORDER BY state_version, id');
  const charges = async () => Number((await db.rows(`SELECT COALESCE(sum(consumed),0) AS total FROM chat_usage WHERE capability='upload'`))[0]!.total);
  const exhaust = async () => {
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      if (await turn() === 'settled') {
        return;
      }
    }
  };
  // The next message of the thread is answered in the conversation the file was refused in.
  const carriesOn = async (conversation: string) => {
    await deliver(text(from, 'still there?'));

    expect(await turn()).toBe('settled');
    expect(await flush()).toEqual(['the answer']);
    expect(sends.at(-1)!.conversation).toBe(conversation);
  };

  it('stores a file once, sends it with its caption and keeps nothing of it on the event', async () => {
    expect(await send({ caption: 'here it is' })).toBe('settled');
    expect(await flush()).toEqual(['the answer']);
    expect(media).toEqual(['lookup', 'download']);

    const [row, ...rest] = await files();

    expect(rest).toEqual([]);
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ text: 'here it is', attachments: [row!.id], contract: 'attachment-v1', channel: 'whatsapp' });
    expect(await charges()).toBe(1);
    expect(await events()).toMatchObject([{ state: 'done', outcome: 'replied', content: null }]);
  });

  it('returns the accepted reply after a lost response, with the media gone and the flag off', async () => {
    answers = ['lost'];

    expect(await send()).toBe('released');
    expect(await events()).toMatchObject([{ state: 'pending', dispatched: 1 }]);

    lookupStatus = 404;
    vi.stubEnv('WHATSAPP_DOCUMENTS', '0');

    expect(await turn()).toBe('settled');
    expect(await flush()).toEqual(['the answer']);
    expect(media).toEqual(['lookup', 'download']);
    expect(sends[1]).toMatchObject({ text: '', attachments: sends[0]!.attachments, retry: sends[0]!.retry });
  });

  it('keeps one row and one charge when the process stops after storing', async () => {
    await db.rows(`CREATE FUNCTION test_crash() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'crash'; END $$`);
    await db.rows(`CREATE TRIGGER test_crash BEFORE UPDATE ON whatsapp_events FOR EACH ROW
      WHEN (NEW.dispatch_count > OLD.dispatch_count) EXECUTE FUNCTION test_crash()`);

    try {
      await expect(send()).rejects.toThrow('crash');
    } finally {
      await db.rows('DROP TRIGGER test_crash ON whatsapp_events');
      await db.rows('DROP FUNCTION test_crash()');
    }

    const [stored] = await files();
    await db.rows(`UPDATE whatsapp_events SET lease_until=clock_timestamp() - interval '1 second'`);
    await reapLeases();

    expect(await turn()).toBe('settled');
    expect(await flush()).toEqual(['the answer']);
    expect(media).toEqual(['lookup', 'download']);
    expect(sends.map(sent => sent.attachments)).toEqual([[stored!.id]]);
    expect(await files()).toMatchObject([{ id: stored!.id }]);
    expect(await charges()).toBe(1);
  });

  it('renews the lease while storage is slow', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let extended = 0;
    memory.onPut = async () => {
      await db.rows(`UPDATE whatsapp_events SET lease_until=clock_timestamp() + interval '5 seconds'`);
      await vi.advanceTimersByTimeAsync(20_000);
      await new Promise(resolve => setTimeout(resolve, 500));
      [{ extended }] = await db.rows(`SELECT extract(epoch FROM lease_until - clock_timestamp())::float AS extended FROM whatsapp_events`) as [{ extended: number }];
    };

    try {
      expect(await send()).toBe('settled');
    } finally {
      vi.useRealTimers();
    }

    expect(extended).toBeGreaterThan(30);
  });

  it.each(['during the download', 'during storage'])('writes and sends nothing once the lease is lost %s', async (when) => {
    const steal = () => db.rows('UPDATE whatsapp_events SET lease_token=gen_random_uuid()');
    if (when === 'during storage') {
      memory.onPut = steal;
    } else {
      download = async () => {
        await steal();
        return new Response(image);
      };
    }

    expect(await send()).toBe('lost');
    expect(sends).toEqual([]);
    expect(await events()).toMatchObject([{ state: 'claimed', dispatched: 0 }]);
    expect(await files()).toHaveLength(when === 'during storage' ? 1 : 0);
  });

  it('gives no expired reply after Core could not read the attachment once', async () => {
    answers = [{ body: { failed: 'attachments' } }];

    expect(await send()).toBe('released');
    expect(await turn()).toBe('settled');
    expect(await flush()).toEqual(['the answer']);
    expect(sends[1]!.attachments).toEqual(sends[0]!.attachments);
    expect(await files()).toHaveLength(1);
    expect(await charges()).toBe(1);
  });

  it('stores the file again in the new conversation after a restart, charged once', async () => {
    answers = [{ status: 410 }];

    expect(await send()).toBe('released');
    expect(await turn()).toBe('settled');
    expect(await flush()).toEqual(['the answer']);
    expect(sends[1]!.conversation).not.toBe(sends[0]!.conversation);

    const stored = await files();

    expect(stored.filter(row => row.conversation === sends[1]!.conversation).map(row => row.id)).toEqual(sends[1]!.attachments);
    expect(await charges()).toBe(1);
  });

  it('finishes the same row when the put fails after the row commits', async () => {
    let failures = 1;
    memory.onPut = () => {
      if (failures-- > 0) {
        throw new Error('put failed');
      }
    };

    expect(await send()).toBe('released');

    const [before] = await files();

    expect(before!.state).toBe('received');
    expect(await turn()).toBe('settled');
    expect(await flush()).toEqual(['the answer']);
    expect(await files()).toMatchObject([{ id: before!.id }]);
    expect(sends.map(sent => sent.attachments)).toEqual([[before!.id]]);
    expect(await charges()).toBe(1);
  });

  it('says busy once attempts run out on Core, then carries on in the same conversation', async () => {
    answers = Array.from({ length: ATTEMPTS }, () => ({ body: { failed: 'attachments' } }));
    await deliver(file());
    await exhaust();

    expect(await flush()).toEqual([FILE_BUSY_REPLY]);
    expect(await events()).toMatchObject([{ state: 'done', dispatched: 0 }]);
    expect(await charges()).toBe(1);

    await carriesOn(sends[0]!.conversation);
  });

  it('says expired when Core finds the file gone, then carries on in the same conversation', async () => {
    answers = [{ body: { failed: 'attachments' } }];
    await deliver(file());
    // Removed while Core was asked.
    const ask = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: any, init?: RequestInit) => {
      if (String(input).endsWith('/send') && answers.length) {
        await db.rows(`UPDATE chat_attachments SET delete_reason='removed', delete_requested_at=clock_timestamp()`);
      }
      return ask(input, init);
    });

    expect(await turn()).toBe('settled');
    expect(await flush()).toEqual([FILE_EXPIRED_REPLY]);
    expect(await events()).toMatchObject([{ state: 'done', dispatched: 0 }]);

    await carriesOn(sends[0]!.conversation);
  });

  it.each([
    ['a type that is not accepted', () => {}, { mime: 'text/plain' }, FILE_UNSUPPORTED_REPLY],
    ['bytes that differ from the event', () => {}, { bytes: Buffer.from('other') }, FILE_UNREADABLE_REPLY],
    ['a file that is not what it says', () => {
      download = () => new Response('not a png');
    }, { bytes: Buffer.from('not a png') }, FILE_UNREADABLE_REPLY],
    ['more than the size limit', () => {
      download = () => new Response(Buffer.alloc(6_000_000));
    }, {}, FILE_TOO_LARGE_REPLY],
    ['media Meta no longer has', () => {
      lookupStatus = 404;
    }, {}, FILE_EXPIRED_REPLY],
    ['a full allowance', () => policy(0), {}, FILE_QUOTA_REPLY],
    ['attachments turned off by the business', () => speech(false), {}, FILE_OFF_REPLY],
    ['the flag turned off', () => {
      vi.stubEnv('WHATSAPP_DOCUMENTS', '0');
    }, {}, FILE_OFF_REPLY],
  ] as const)('replies to %s', async (_, arrange, change, reply) => {
    await deliver(file(change));
    await arrange();

    expect(await turn()).toBe('settled');
    expect(await flush()).toEqual([reply]);
    expect(sends).toEqual([]);
    expect(await events()).toMatchObject([{ state: 'done', dispatched: 0, content: null }]);
  });

  const yes = async () => {
    await deliver(text(from, 'yes'));

    expect(await turn()).toBe('settled');
  };

  it.each([
    ['for its type', () => {}, { mime: 'text/plain' }, FILE_UNSUPPORTED_REPLY],
    ['for its size', () => {
      download = () => new Response(Buffer.alloc(6_000_000));
    }, {}, FILE_TOO_LARGE_REPLY],
    ['by the allowance', () => policy(0), {}, FILE_QUOTA_REPLY],
    ['by the business', () => speech(false), {}, FILE_OFF_REPLY],
  ] as const)('a file refused %s makes the next "yes" not continuous, and only that one', async (_, arrange, change, reply) => {
    await deliver(text(from, 'book'));
    await turn();
    await flush();
    await deliver(file(change));
    await arrange();

    expect(await turn()).toBe('settled');
    expect(await flush()).toEqual([reply]);

    await yes();
    await yes();

    expect(sends.map(sent => [sent.text, sent.continuous])).toEqual([['book', false], ['yes', false], ['yes', true]]);
  });

  it('says busy when storage never answers', async () => {
    memory.onPut = () => {
      throw new Error('put failed');
    };
    await deliver(file());
    await exhaust();

    expect(await flush()).toEqual([FILE_BUSY_REPLY]);
    expect(sends).toEqual([]);
    expect(await charges()).toBe(1);
  });

  it('starts a new chat on its caption without fetching the file', async () => {
    expect(await send({ caption: 'new chat' })).toBe('settled');
    expect(await flush()).toEqual([NEW_CHAT_FILE_REPLY]);
    expect(media).toEqual([]);
    expect(sends).toEqual([]);
    expect(await files()).toEqual([]);
  });
});
