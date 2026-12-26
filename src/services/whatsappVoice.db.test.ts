import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { decodeVoice } from './voiceDecode';
import type { User } from './whatsapp.fixtures';
import { captureConsole, database, entry, fakeMeta, isolated, payload, secretDirectory, text, user } from './whatsapp.fixtures';
import { ingest } from './whatsappIngress';
import { createMetaClient } from './whatsappMeta';
import { ABANDONED_REPLY, BOUND_DISPATCHED_REPLY, BOUND_REPLY, UNSUPPORTED_REPLY, VOICE_SPENT_REPLY, VOICE_TOO_LONG_REPLY, VOICE_UNAVAILABLE_REPLY, VOICE_UNCLEAR_REPLY, VOICE_UNOPENED_REPLY } from './whatsappOutgoing';
import type { EventClaim } from './whatsappQueue';
import { ATTEMPTS, claimDelivery, claimEvent, reapLeases, releaseEvent, sendDelivery } from './whatsappQueue';
import { runTurn } from './whatsappTurn';

// The decoder has its own tests, and its pinned `opusdec` is only in the worker image.
vi.mock('./voiceDecode', async original => ({ ...await original<typeof import('./voiceDecode')>(), decodeVoice: vi.fn() }));

const RECORDING = Buffer.from('synthetic recording');
const WAV = 'synthetic wav';
const MEDIA_ID = '900100200300';
const MEDIA_URL = 'https://media.example.test/private-media-path';

type Call = { path: string; header: Record<string, any>; audio: string };
type Answer = { status?: number; body?: unknown } | 'refused';

describe.skipIf(!isolated)('whatsApp voice turns on PostgreSQL', () => {
  let db: ReturnType<typeof database>;
  let secrets: Awaited<ReturnType<typeof secretDirectory>>;
  let meta: Awaited<ReturnType<typeof fakeMeta>>;
  let logs: string[];
  let ordinal = 0;
  let audioAnswers: Answer[] = [];
  let resolveAnswers: Answer[] = [];
  let calls: Call[] = [];
  let mediaCalls: string[] = [];
  let redirects: (string | undefined)[] = [];
  let lookup: Record<string, unknown> = {};
  let lookupStatus = 200;
  let download: () => Response;
  const network = globalThis.fetch;

  const resolveAnswersOf = () => resolveAnswers;
  const audioAnswersOf = () => audioAnswers;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const receipt = () => {
    ordinal += 2;
    return { revision: ordinal, input: ordinal - 1, reply: ordinal, withhold: false };
  };

  // Stands in for Core and for both Meta media hosts. Nothing leaves this process but the fake Meta sends.
  async function fakeFetch(input: any, init?: RequestInit): Promise<Response> {
    const url = String(input);
    if (url.startsWith('https://graph.facebook.com/')) {
      mediaCalls.push('lookup');
      redirects.push(init?.redirect);
      return json(lookup, lookupStatus);
    }
    if (url.startsWith('https://media.') || url.startsWith('https://evil.')) {
      mediaCalls.push('download');
      redirects.push(init?.redirect);
      return download();
    }
    if (!url.startsWith('https://core:8000/')) {
      return network(input, init);
    }
    const path = url.split('/').at(-1)!;
    let header: Record<string, any>;
    let audio = '';
    if (path === 'send-audio') {
      const body = Buffer.from(init!.body as Uint8Array);
      const length = body.readUInt32BE(0);
      header = JSON.parse(body.subarray(4, 4 + length).toString());
      audio = body.subarray(4 + length).toString();
    } else {
      header = JSON.parse(init!.body as string);
    }
    calls.push({ path: header.resolve ? 'resolve' : path, header, audio });
    if (path === 'history') {
      return json({ messages: [{ ordinal: header.after + 1, kind: 'ai', body: 'the answer' }] });
    }
    const answer = (header.resolve ? resolveAnswers : path === 'send-audio' ? audioAnswers : []).shift();
    if (answer === 'refused') {
      throw new TypeError('fetch failed');
    }
    return answer ? json(answer.body ?? {}, answer.status ?? 200) : json(header.resolve ? { resolved: 'none' } : receipt());
  }

  beforeAll(async () => {
    secrets = await secretDirectory();
    meta = await fakeMeta();
    vi.stubEnv('DIALOGCART_WHATSAPP_SECRET_DIR', secrets.dir);
    db = database();
  });

  beforeEach(async () => {
    logs = captureConsole();
    vi.stubGlobal('fetch', fakeFetch);
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');
    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '');
    vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
    vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'ab'.repeat(32));
    vi.stubEnv('WHATSAPP_RESTRICTED_POLICY', JSON.stringify({ version: 1, fields: ['card_number'] }));
    vi.stubEnv('WHATSAPP_NOTICE', JSON.stringify({ version: 'n1', text: 'the notice' }));
    vi.stubEnv('WHATSAPP_VOICE', '1');
    vi.stubEnv('WHATSAPP_MEDIA_HOSTS', 'media.example.test');
    await db.clear();
    await db.rows(`INSERT INTO organization_speech_settings(organization_id,incoming) VALUES (1,true),(2,true)
      ON CONFLICT (organization_id) DO UPDATE SET incoming=true`);
    meta.requests.splice(0);
    redirects = [];
    [calls, mediaCalls, audioAnswers, resolveAnswers, lookupStatus] = [[], [], [], [], 200];
    lookup = { url: MEDIA_URL, mime_type: 'audio/ogg', file_size: RECORDING.length };
    download = () => new Response(RECORDING);
    vi.mocked(decodeVoice).mockReset().mockImplementation(async () => ({ ok: true, wav: Buffer.from(WAV) }));
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await meta?.close();
    await db?.operator.end();
  });

  type Target = Awaited<ReturnType<ReturnType<typeof database>['endpoint']>>;

  const deliver = (target: Target, ...messages: unknown[]) => ingest(target.appRef, payload(entry(target, { messages })));
  const note = (from: User) => ({
    ...text(from, ''),
    type: 'audio',
    text: undefined,
    audio: { id: MEDIA_ID, mime_type: 'audio/ogg; codecs=opus', sha256: createHash('sha256').update(RECORDING).digest('base64'), voice: true },
  });
  const due = () => db.rows('UPDATE whatsapp_events SET available_at=clock_timestamp() - interval \'1 second\'');
  const turn = async () => {
    await due();
    const claim = await claimEvent();

    expect(claim).not.toBeNull();

    return runTurn(claim!);
  };
  const speak = async (target: Target, from: User) => {
    await deliver(target, note(from));
    return turn();
  };
  const say = async (target: Target, from: User, body: string) => {
    await deliver(target, text(from, body));
    return turn();
  };
  const flush = async () => {
    const client = createMetaClient({ baseUrl: meta.url, timeoutMs: 1000 });
    for (let claim = await claimDelivery(); claim; claim = await claimDelivery()) {
      await sendDelivery(claim, client);
    }
    return meta.requests.splice(0).map(request => request.body.text.body as string).filter(body => body !== 'the notice');
  };
  const events = () => db.rows(`SELECT state, outcome, attempts, content, content_type AS type, dispatch_count AS dispatched,
    dispatch_retry_id AS retry, dispatch_conversation_id AS conversation, dispatch_restarted AS restarted FROM whatsapp_events ORDER BY seq`);
  const grants = () => db.rows(`SELECT conversation_id AS conversation, revoked_at IS NOT NULL AS revoked
    FROM chat_visitor_grants WHERE thread_id IS NOT NULL ORDER BY issued_at`);
  const of = (path: string) => calls.filter(call => call.path === path);
  const start = async (name: string) => ({ target: await db.endpoint(), from: user(name) });
  // One accepted-or-not submission with no usable answer: the record stays.
  const dispatchThenLose = async (target: Target, from: User) => {
    audioAnswers.push({ status: 500 });

    expect(await speak(target, from)).toBe('released');
    expect((await events()).at(-1)).toMatchObject({ state: 'pending', dispatched: 1 });
  };

  it('submits a voice note once, delivers the reply and keeps nothing of the recording', async () => {
    const { target, from } = await start('voice-ok');

    expect(await speak(target, from)).toBe('settled');
    expect(await flush()).toEqual(['the answer']);
    expect(mediaCalls).toEqual(['lookup', 'download']);
    // The token must never follow a redirect.
    expect(redirects).toEqual(['manual', 'manual']);
    expect(of('send-audio')).toHaveLength(1);
    expect(of('send-audio')[0]!.audio).toBe(WAV);
    expect(of('send-audio')[0]!.header).toMatchObject({ contract: 'voice-v1', channel: 'whatsapp', revision: null, purpose: 'ordinary-v1', restricted: { version: 1 } });
    expect(of('send-audio')[0]!.header.sent_at).toEqual(expect.any(Number));
    expect(of('send-audio')[0]!.header.text).toBeUndefined();
    expect(of('send-audio')[0]!.header.sign_in_available).toBeUndefined();
    expect(of('resolve')).toHaveLength(0);
    expect(await events()).toMatchObject([{ state: 'done', outcome: 'replied', content: null, type: 'audio', dispatched: 1 }]);

    const kept = JSON.stringify([await db.rows('SELECT * FROM whatsapp_events'), await db.rows('SELECT * FROM whatsapp_deliveries'), await db.rows('SELECT * FROM audit_logs')]) + logs.join('\n');

    for (const secret of [MEDIA_ID, 'private-media-path', WAV, RECORDING.toString()]) {
      expect(kept).not.toContain(secret);
    }
  });

  it('offers Core the sign-in with a recording and sends the verification link', async () => {
    const { target, from } = await start('voice-sign-in');
    const id = randomUUID();
    await db.rows('INSERT INTO chat_installations(organization_id,id,origin,enabled,verified_at) VALUES($1,$2,$3,true,now()-interval \'1 hour\')', [target.organizationId, id, `https://w${id.slice(0, 8)}.example.test`]);
    await db.rows('UPDATE whatsapp_endpoints SET web_installation_id=$2 WHERE installation_id=$1', [target.installationId, id]);
    for (const [name, value] of Object.entries({ CHAT_CHANNEL_LINKING: '1', CHAT_COMMERCE_ORIGIN: 'https://shop.example.test', CLERK_JWT_KEY: 'configured', CUSTOMER_IDENTITY_KEY_ID: 'k1', CUSTOMER_IDENTITY_DIGEST_KEY: 'ab'.repeat(32) })) {
      vi.stubEnv(name, value);
    }
    audioAnswers.push({ body: { ...receipt(), continue_on_web: true } });

    expect(await speak(target, from)).toBe('settled');
    expect(of('send-audio')[0]!.header).toMatchObject({ sign_in_available: true });
    expect(of('send-audio')[0]!.header.authenticated).toBeUndefined();
    expect((await flush())[1]).toContain('https://shop.example.test/chat/link#');
  });

  it('stores audio as unsupported while the flag is off, and calls nobody for audio stored before', async () => {
    const { target, from } = await start('voice-flag');
    vi.stubEnv('WHATSAPP_VOICE', '');

    expect(await speak(target, from)).toBe('settled');
    expect((await events())[0]).toMatchObject({ type: 'unsupported' });
    expect(await flush()).toEqual([UNSUPPORTED_REPLY]);

    vi.stubEnv('WHATSAPP_VOICE', '1');
    await deliver(target, note(from));
    vi.stubEnv('WHATSAPP_VOICE', '');

    expect(await turn()).toBe('settled');
    expect(await flush()).toEqual([UNSUPPORTED_REPLY]);
    expect([mediaCalls, calls]).toEqual([[], []]);
  });

  it('does not fetch while the organization has voice input off', async () => {
    const { target, from } = await start('voice-off');
    await db.rows('UPDATE organization_speech_settings SET incoming=false');

    expect(await speak(target, from)).toBe('settled');
    expect(await flush()).toEqual([VOICE_UNAVAILABLE_REPLY]);
    expect([mediaCalls, calls]).toEqual([[], []]);
    expect(await grants()).toMatchObject([{ revoked: false }]);
  });

  it.each([
    ['too_long', VOICE_TOO_LONG_REPLY],
    ['unclear', VOICE_UNCLEAR_REPLY],
    ['unavailable', VOICE_UNAVAILABLE_REPLY],
  ] as const)('answers a %s recording without calling Core', async (reason, reply) => {
    const { target, from } = await start(`voice-${reason}`);
    vi.mocked(decodeVoice).mockResolvedValue({ ok: false, reason });

    expect(await speak(target, from)).toBe('settled');
    expect(await flush()).toEqual([reply]);
    expect(calls).toEqual([]);
  });

  it.each([
    ['foreign host', () => (lookup.url = 'https://evil.example.test/x')],
    ['IP literal', () => (lookup.url = 'https://127.0.0.1/x')],
    ['plain http', () => (lookup.url = 'http://media.example.test/x')],
    ['another port', () => (lookup.url = 'https://media.example.test:8443/x')],
    ['user information', () => (lookup.url = 'https://a:b@media.example.test/x')],
    ['other type', () => (lookup.mime_type = 'audio/mpeg')],
    ['declared oversize', () => (lookup.file_size = 1024 * 1024 + 1)],
    ['unknown media', () => (lookupStatus = 404)],
    ['no configured host', () => vi.stubEnv('WHATSAPP_MEDIA_HOSTS', '')],
  ] as [string, () => unknown][])('refuses %s before any download', async (name, change) => {
    const { target, from } = await start(`voice-${name}`);
    change();

    expect(await speak(target, from)).toBe('settled');
    expect(await flush()).toEqual([VOICE_UNOPENED_REPLY]);
    expect(mediaCalls).toEqual(['lookup']);
    expect(calls).toEqual([]);
  });

  it.each([
    ['redirect', () => new Response(null, { status: 302, headers: { location: 'https://evil.example.test/x' } })],
    ['streamed oversize', () => new Response(Buffer.alloc(1024 * 1024 + 1))],
    ['wrong size', () => new Response(RECORDING.subarray(1))],
    ['wrong hash', () => new Response(Buffer.alloc(RECORDING.length, 1))],
  ])('refuses a download with a %s', async (name, response) => {
    const { target, from } = await start(`voice-${name}`);
    download = response;

    expect(await speak(target, from)).toBe('settled');
    expect(await flush()).toEqual([VOICE_UNOPENED_REPLY]);
    expect(mediaCalls).toEqual(['lookup', 'download']);
    expect(calls).toEqual([]);
    expect(decodeVoice).not.toHaveBeenCalled();
  });

  it.each([
    ['media Meta does not know', () => (lookupStatus = 404)],
    ['a download that is not the recording', () => (download = () => new Response(Buffer.alloc(RECORDING.length, 1)))],
    ['a download failing to the attempt limit', () => (download = () => new Response(null, { status: 503 }))],
  ] as [string, () => unknown][])('a recording not opened for %s makes the next "yes" not continuous, and only that one', async (name, change) => {
    const { target, from } = await start(`unopened-${name}`);
    await say(target, from, 'book');
    change();
    await deliver(target, note(from));
    let result = await turn();
    while (result === 'released') {
      result = await turn();
    }
    await say(target, from, 'yes');
    await say(target, from, 'yes');

    expect(await flush()).toContain(VOICE_UNOPENED_REPLY);
    expect(of('send').map(call => [call.header.text, call.header.continuous])).toEqual([['book', false], ['yes', false], ['yes', true]]);
  });

  it('retries a failing download to the attempt limit, then asks for it again', async () => {
    const { target, from } = await start('voice-fetch');
    download = () => new Response(null, { status: 503 });
    await deliver(target, note(from));
    for (let attempt = 1; attempt < ATTEMPTS; attempt += 1) {
      expect(await turn()).toBe('released');
    }

    expect(await turn()).toBe('settled');
    expect(await flush()).toEqual([VOICE_UNOPENED_REPLY]);
    expect(calls).toEqual([]);
    expect(mediaCalls.filter(call => call === 'lookup')).toHaveLength(ATTEMPTS);
  });

  it.each([
    ['unavailable', VOICE_UNAVAILABLE_REPLY],
    ['retry', VOICE_UNCLEAR_REPLY],
    ['spent', VOICE_SPENT_REPLY],
  ])('clears the record after a definite %s and continues the conversation', async (failed, reply) => {
    for (const earlier of [false, true]) {
      const { target, from } = await start(`voice-${failed}-${earlier}`);
      calls = [];
      if (earlier) {
        await dispatchThenLose(target, from);
        audioAnswers.push({ body: { failed } });

        expect(await turn()).toBe('settled');
      } else {
        audioAnswers.push({ body: { failed } });

        expect(await speak(target, from)).toBe('settled');
      }

      expect(await flush()).toEqual([reply]);
      expect((await events()).at(-1)).toMatchObject({ outcome: 'fixed', dispatched: 0, retry: null, conversation: null, restarted: false });

      const submitted = of('send-audio')[0]!.header.conversation;

      expect(await say(target, from, 'typed instead')).toBe('settled');
      expect(await flush()).toEqual(['the answer']);
      expect(of('send')[0]!.header.conversation).toBe(submitted);
    }
  });

  it.each(['download failure', 'voice off'])('delivers an accepted turn although a later attempt has a %s', async (cause) => {
    const { target, from } = await start(`voice-receipt-${cause}`);
    await dispatchThenLose(target, from);
    if (cause === 'voice off') {
      await db.rows('UPDATE organization_speech_settings SET incoming=false');
    } else {
      download = () => new Response(null, { status: 503 });
    }
    calls = [];
    resolveAnswers.push({ body: receipt() });

    expect(await turn()).toBe('settled');
    expect(await flush()).toEqual(['the answer']);
    expect(calls.map(call => call.path)).toEqual(['resolve', 'history']);
    expect(calls[0]!.header).toMatchObject({ contract: 'voice-v1', resolve: true, channel: 'whatsapp', restricted: { version: 1 }, sent_at: expect.any(Number) });
    expect(calls[0]!.audio).toBe('');
  });

  it.each([
    ['409', { status: 409 }, 0],
    ['403', { status: 403 }, 1],
    ['no answer', 'refused' as const, 1],
    ['unusable answer', { body: { surprise: true } }, 1],
  ])('keeps the record when resolve answers %s', async (name, answer, charged) => {
    const { target, from } = await start(`voice-resolve-${name}`);
    await dispatchThenLose(target, from);
    const [before] = await events();
    calls = [];
    resolveAnswers.push(answer);

    expect(await turn()).toBe('released');
    expect((await events())[0]).toMatchObject({ state: 'pending', dispatched: 1, retry: before!.retry, attempts: before!.attempts + charged });
    expect(calls.map(call => call.path)).toEqual(['resolve']);
  });

  it('abandons when resolve finds the conversation gone after a dispatch', async () => {
    const { target, from } = await start('voice-gone');
    await dispatchThenLose(target, from);
    calls = [];
    resolveAnswers.push({ status: 410 });

    expect(await turn()).toBe('settled');
    expect(await flush()).toEqual([ABANDONED_REPLY]);
    expect(await grants()).toMatchObject([{ revoked: true }]);
    expect(calls.map(call => call.path)).toEqual(['resolve']);
  });

  // ADR-012 6E-b: the customer boundary (contract cases whatsapp_boundary_send_audio and _resolve).
  it('undoes the dispatch and keeps the thread when the boundary refuses a recording', async () => {
    const { target, from } = await start('voice-boundary-send');
    audioAnswers.push({ status: 423 });

    expect(await speak(target, from)).toBe('settled');
    expect(await flush()).toEqual([BOUND_REPLY]);
    expect((await events()).at(-1)).toMatchObject({ dispatched: 0, outcome: 'fixed' });
    expect(await grants()).toMatchObject([{ revoked: false }]);
  });

  it.each([
    ['resolve', resolveAnswersOf, 1],
    ['resubmission', audioAnswersOf, 1],
  ])('reports the earlier call when the boundary refuses the %s', async (name, queue, dispatched) => {
    const { target, from } = await start(`voice-boundary-${name}`);
    await dispatchThenLose(target, from);
    queue().push({ status: 423 });

    expect(await turn()).toBe('settled');
    expect(await flush()).toEqual([BOUND_DISPATCHED_REPLY]);
    expect((await events()).at(-1)).toMatchObject({ dispatched, outcome: 'abandoned' });
    expect(await grants()).toMatchObject([{ revoked: false }]);
  });

  it('submits the same identity again only after resolve finds nothing', async () => {
    const { target, from } = await start('voice-none');
    await dispatchThenLose(target, from);
    const [first] = of('send-audio');
    calls = [];

    expect(await turn()).toBe('settled');
    expect(calls.map(call => call.path)).toEqual(['resolve', 'send-audio', 'history']);
    expect(of('send-audio')[0]!.header).toMatchObject({ retry: first!.header.retry, revision: null, conversation: first!.header.conversation });
    expect(of('send-audio')[0]!.audio).toBe(WAV);
  });

  it('does not offer the event again before the previous deadline, and leaves text timing alone', async () => {
    const spoken = await start('voice-wait');
    audioAnswers.push('refused');

    expect(await speak(spoken.target, spoken.from)).toBe('released');

    const [{ wait }] = await db.rows('SELECT extract(epoch FROM available_at - clock_timestamp())::float AS wait FROM whatsapp_events') as [{ wait: number }];

    expect(wait).toBeGreaterThan(55);
    expect(wait).toBeLessThanOrEqual(60);
    expect(await claimEvent()).toBeNull();

    await db.clear();
    const typed = await start(`voice-text-${randomUUID()}`);
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: any, init?: RequestInit) => String(input).endsWith('/send')
      ? new Response(null, { status: 500 })
      : original(input, init));

    expect(await say(typed.target, typed.from, 'hello')).toBe('released');

    const [{ plain }] = await db.rows('SELECT extract(epoch FROM available_at - clock_timestamp())::float AS plain FROM whatsapp_events') as [{ plain: number }];

    expect(plain).toBeLessThanOrEqual(10);
  });

  it('abandons before any Core call when an earlier voice event ended uncleared', async () => {
    const { target, from } = await start('voice-uncleared');
    await dispatchThenLose(target, from);
    await db.rows('UPDATE whatsapp_events SET state=\'expired\', outcome=\'expired\', content=NULL, content_key_id=NULL, settled_at=clock_timestamp()');
    calls = [];

    expect(await say(target, from, 'are you there')).toBe('settled');
    expect(await flush()).toEqual([ABANDONED_REPLY]);
    expect(calls).toEqual([]);
  });

  it('resolves first after a worker dies with the call dispatched', async () => {
    const { target, from } = await start('voice-crash');
    await dispatchThenLose(target, from);
    await db.rows('UPDATE whatsapp_events SET state=\'claimed\', lease_token=gen_random_uuid(), lease_until=clock_timestamp() - interval \'1 second\'');
    await reapLeases();
    calls = [];
    resolveAnswers.push({ body: receipt() });

    expect(await turn()).toBe('settled');
    expect(calls.map(call => call.path)).toEqual(['resolve', 'history']);
    expect(await flush()).toEqual(['the answer']);
  });

  it('makes no Core call when the lease is lost during the download', async () => {
    const { target, from } = await start('voice-lease');
    vi.mocked(decodeVoice).mockImplementation(async () => {
      await db.rows('UPDATE whatsapp_events SET lease_until=clock_timestamp() - interval \'1 second\'');
      return { ok: true, wav: Buffer.from(WAV) };
    });

    expect(await speak(target, from)).toBe('lost');
    expect(calls).toEqual([]);
    expect((await events())[0]).toMatchObject({ dispatched: 0 });
  });

  it.each([
    ['the media is gone', () => (lookupStatus = 404), VOICE_UNOPENED_REPLY],
    ['the recording is refused', () => vi.mocked(decodeVoice).mockResolvedValue({ ok: false, reason: 'unclear' }), VOICE_UNCLEAR_REPLY],
  ])('clears the record when resolve finds nothing and then %s', async (name, fail, reply) => {
    const { target, from } = await start(`voice-held-${name}`);
    await dispatchThenLose(target, from);
    calls = [];
    fail();

    expect(await turn()).toBe('settled');
    expect(calls.map(call => call.path)).toEqual(['resolve']);
    expect(await flush()).toEqual([reply]);
    expect((await events())[0]).toMatchObject({ outcome: 'fixed', dispatched: 0, retry: null, restarted: false });
    expect(await grants()).toMatchObject([{ revoked: false }]);
  });

  it('accepts one event for a repeated delivery and submits once', async () => {
    const { target, from } = await start('voice-duplicate');
    const message = note(from);
    await deliver(target, message);
    await deliver(target, message);

    expect(await turn()).toBe('settled');
    expect(await events()).toHaveLength(1);
    expect(of('send-audio')).toHaveLength(1);
  });

  it('uses only the media token of the installation that received the note', async () => {
    await secrets.write('wa-second', 'second-installation-token\n');
    await start('voice-token-a');
    const second = await start('voice-token-b');
    await db.rows('UPDATE whatsapp_endpoints SET credential_ref=\'wa-second\' WHERE installation_id=$1', [second.target.installationId]);
    const tokens: string[] = [];
    vi.stubGlobal('fetch', async (input: any, init?: RequestInit) => {
      if (!String(input).startsWith('https://core:8000/') && String(input).includes('://')) {
        const authorization = new Headers(init?.headers).get('authorization');
        if (authorization) {
          tokens.push(authorization);
        }
      }
      return fakeFetch(input, init);
    });

    expect(await speak(second.target, second.from)).toBe('settled');
    expect(tokens).toEqual(['Bearer second-installation-token', 'Bearer second-installation-token']);
  });

  describe('the two voice slots', () => {
    const notes = async (target: Target, count: number) => {
      for (let index = 0; index < count; index++) {
        await deliver(target, note(user(`slot-${index}-${randomUUID()}`)));
      }
    };
    const claimedAudio = async () => (await db.rows('SELECT count(*)::int AS n FROM whatsapp_events WHERE state=\'claimed\' AND content_type=\'audio\''))[0]!.n;

    it('leave another installation its text and delivery, however many notes wait', async () => {
      const voice = [await db.endpoint(), await db.endpoint()];
      // Alternating, so that each endpoint holds one note and keeps room under its own limit.
      for (let index = 0; index < 12; index++) {
        for (const target of voice) {
          await notes(target, 1);
        }
      }
      await due();
      const held = [await claimEvent(), await claimEvent()];

      expect(held.map(claim => claim?.content.type)).toEqual(['audio', 'audio']);

      // More waiting threads than one claim looks at.
      const [{ n }] = await db.rows('SELECT count(DISTINCT (installation_id, thread_id))::int AS n FROM whatsapp_events WHERE state=\'pending\' AND content_type=\'audio\'') as [{ n: number }];

      expect(n).toBe(22);

      const other = await db.endpoint();
      await deliver(other, text(user(`other-${randomUUID()}`), 'hello'));
      const claim = (await claimEvent())!;

      expect(claim.installationId).toBe(other.installationId);
      expect(await runTurn(claim)).toBe('settled');
      expect((await claimDelivery())?.installationId).toBe(other.installationId);
      expect(await claimEvent()).toBeNull();
    });

    it('are never exceeded by claims made at once', async () => {
      for (let index = 0; index < 4; index++) {
        await notes(await db.endpoint(), 2);
      }
      await due();
      const claims = await Promise.all(Array.from({ length: 8 }, () => claimEvent()));

      expect(claims.filter(Boolean)).toHaveLength(2);
      expect(await claimedAudio()).toBe(2);
    });

    it.each([
      ['a turn ends', async (held: EventClaim) => {
        await releaseEvent(held, 60_000);
      }],
      ['a dead worker\'s lease expires', async (held: EventClaim) => {
        await db.rows('UPDATE whatsapp_events SET lease_until=clock_timestamp() - interval \'1 second\' WHERE id=$1', [held.eventId]);
      }],
    ])('pass to a waiting note when %s', async (_cause, free) => {
      const targets = [await db.endpoint(), await db.endpoint()];
      for (const target of targets) {
        await notes(target, 2);
      }
      await due();
      const held = [(await claimEvent())!, (await claimEvent())!];

      expect(await claimEvent()).toBeNull();

      await free(held[0]!);
      const next = (await claimEvent())!;

      expect(next.content.type).toBe('audio');
      expect(held.map(claim => claim.eventId)).not.toContain(next.eventId);
      expect(await claimEvent()).toBeNull();
      expect(await claimedAudio()).toBe(2);
    });

    it('do not narrow the four worker slots for text', async () => {
      for (let index = 0; index < 3; index++) {
        const target = await db.endpoint();
        await deliver(target, text(user(`text-a-${randomUUID()}`), 'hello'), text(user(`text-b-${randomUUID()}`), 'hello'));
      }
      await due();
      const claims = [];
      for (let index = 0; index < 5; index++) {
        claims.push(await claimEvent());
      }

      expect(claims.filter(Boolean)).toHaveLength(4);
    });
  });
});
