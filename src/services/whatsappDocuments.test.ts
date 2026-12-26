// ADR-012 6F-2: what is stored from a document or image, and how it is retrieved.
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { ACCESS_TOKEN, captureConsole, secretDirectory } from './whatsapp.fixtures';
import { inboundContent, LIMITS } from './whatsappIngress';
import { createMetaClient } from './whatsappMeta';

vi.mock('@/libs/DB', () => ({ connection: {} }));

const BYTES = Buffer.from('synthetic document');
const SHA = createHash('sha256').update(BYTES).digest('base64');
const PDF = 'application/pdf';

const file = (changes: Record<string, unknown> = {}, type = 'document') =>
  ({ type, [type]: { id: '123', sha256: SHA, mime_type: PDF, ...changes } });
const stored = (message: unknown) => inboundContent(message, false, false, true);

describe('whatsApp document ingress', () => {
  it('keeps id, digest, type and caption of a document or image, and never the filename', () => {
    expect(stored(file({ filename: 'passport.pdf', caption: 'my form' }))).toEqual({ type: 'file', id: '123', sha256: SHA, mime: PDF, caption: 'my form' });
    expect(stored(file({ mime_type: 'Image/JPEG', caption: '' }, 'image'))).toEqual({ type: 'file', id: '123', sha256: SHA, mime: 'image/jpeg' });
    // A type that is not accepted is kept, so that the turn can say what is.
    expect(stored(file({ mime_type: 'application/zip' }))).toMatchObject({ type: 'file', mime: 'application/zip' });
    expect(stored(file({ caption: 'join' }))).toMatchObject({ caption: 'join' });
  });

  it.each([
    ['no id', { id: undefined }],
    ['a path as id', { id: '../1' }],
    ['no digest', { sha256: undefined }],
    ['a short digest', { sha256: 'abc' }],
    ['no type', { mime_type: undefined }],
    ['a type with parameters', { mime_type: 'application/pdf; x=1' }],
    ['a caption that is not text', { caption: 7 }],
    ['a caption with NUL', { caption: 'a\0b' }],
    ['a caption over the byte limit', { caption: 'é'.repeat(LIMITS.text / 2 + 1) }],
  ])('stores %s as unsupported', (_, changes) => {
    expect(stored(file(changes))).toEqual({ type: 'unsupported' });
  });

  it('accepts a caption at the byte limit', () => {
    expect(stored(file({ caption: 'é'.repeat(LIMITS.text / 2) }))).toMatchObject({ type: 'file' });
  });

  it('drops a caption that carries a return message, and keeps the file', () => {
    expect(stored(file({ caption: ` DCLINK1 ${'s'.repeat(43)} ` }))).toEqual({ type: 'file', id: '123', sha256: SHA, mime: PDF });
  });

  it('stores documents and images as unsupported while the flag is off', () => {
    vi.stubEnv('WHATSAPP_DOCUMENTS', '');

    for (const type of ['document', 'image']) {
      expect(inboundContent(file({}, type))).toEqual({ type: 'unsupported' });
    }

    vi.stubEnv('WHATSAPP_DOCUMENTS', '1');

    expect(inboundContent(file())).toMatchObject({ type: 'file' });

    vi.unstubAllEnvs();
  });
});

describe('whatsApp document retrieval', () => {
  const accept = { mimes: [PDF, 'image/png', 'image/jpeg'], maxBytes: 64 };
  const url = 'https://media.example.test/path';

  beforeAll(async () => {
    captureConsole();
    vi.stubEnv('DIALOGCART_WHATSAPP_SECRET_DIR', (await secretDirectory()).dir);
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function run(options: { lookup?: Record<string, unknown>; status?: number; body?: Buffer; voice?: boolean } = {}) {
    captureConsole();
    const asked: string[] = [];
    const fetch = vi.fn(async (input: any, init?: RequestInit) => {
      asked.push(String(input));

      expect(init?.redirect).toBe('manual');
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${ACCESS_TOKEN}`);

      return String(input) === url
        ? new Response(new Uint8Array(options.body ?? BYTES))
        : new Response(JSON.stringify({ url, mime_type: PDF, file_size: BYTES.length, ...options.lookup }), { status: options.status ?? 200 });
    });
    const outcome = createMetaClient({ fetch, mediaHosts: 'media.example.test' })
      .media({ credentialRef: 'wa-first', id: '123', sha256: SHA, ...(options.voice ? {} : { accept }) });
    return { asked, outcome };
  }

  it('returns the bytes of an accepted type', async () => {
    expect(await run().outcome).toEqual({ ok: true, bytes: BYTES });
  });

  it.each([
    [400, 'expired'],
    [404, 'expired'],
    [500, 'transient'],
    [401, 'transient'],
  ])('reports a %s lookup as %s', async (status, reason) => {
    expect(await run({ status }).outcome).toEqual({ ok: false, reason });
  });

  it('refuses before the download a declared size over the limit, another type and another host', async () => {
    for (const [lookup, reason] of [
      [{ file_size: accept.maxBytes + 1 }, 'too_large'],
      [{ mime_type: 'application/zip' }, 'unopenable'],
      [{ url: 'https://evil.example.test/path' }, 'unopenable'],
    ] as const) {
      const { asked, outcome } = run({ lookup });

      expect(await outcome).toEqual({ ok: false, reason });
      expect(asked).toHaveLength(1);
    }
  });

  it('stops a download that passes the limit, and refuses bytes that do not match', async () => {
    expect(await run({ body: Buffer.alloc(accept.maxBytes + 1) }).outcome).toEqual({ ok: false, reason: 'too_large' });
    expect(await run({ body: Buffer.from('another document!!') }).outcome).toEqual({ ok: false, reason: 'unopenable' });
  });

  it('fetches only Ogg when no list is given', async () => {
    expect(await run({ voice: true }).outcome).toEqual({ ok: false, reason: 'unopenable' });
    expect(await run({ voice: true, lookup: { mime_type: 'audio/ogg; codecs=opus' } }).outcome).toEqual({ ok: true, bytes: BYTES });
  });
});
