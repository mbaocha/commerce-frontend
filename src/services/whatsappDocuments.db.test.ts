// ADR-012 6F-2: a document or image from the signed webhook to the claimed event.
import { createHash } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { connection } from '@/libs/DB';

import type { User } from './whatsapp.fixtures';
import { captureConsole, database, entry, isolated, payload, post, secretDirectory, text, user } from './whatsapp.fixtures';
import type { FileContent } from './whatsappIngress';
import { ingest } from './whatsappIngress';
import { claimEvent, keepContent, reapLeases } from './whatsappQueue';

const SHA = createHash('sha256').update('synthetic').digest('base64');
const LIMITS = { total: 10, perEndpoint: 10 };

describe.skipIf(!isolated)('whatsApp documents on PostgreSQL', () => {
  let db: ReturnType<typeof database>;
  let secrets: Awaited<ReturnType<typeof secretDirectory>>;
  let lines: string[];

  beforeAll(async () => {
    secrets = await secretDirectory();
    vi.stubEnv('DIALOGCART_WHATSAPP_SECRET_DIR', secrets.dir);
    db = database();

    expect((await connection.query('SELECT current_user AS name')).rows[0].name).toBe('dcart_app');
  });

  beforeEach(async () => {
    lines = captureConsole();
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');
    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '');
    vi.stubEnv('WHATSAPP_DOCUMENTS', '1');
    vi.stubEnv('WHATSAPP_VOICE', '1');
    await secrets.keys(['k1', 1]);
    await db.clear();
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db?.operator.end();
  });

  type Target = Awaited<ReturnType<ReturnType<typeof database>['endpoint']>>;
  const deliver = (target: Target, ...messages: unknown[]) => ingest(target.appRef, payload(entry(target, { messages })));
  const document = (from: User, caption?: string) => ({
    ...text(from, ''),
    type: 'document',
    text: undefined,
    document: { id: '123', sha256: SHA, mime_type: 'application/pdf', filename: 'secret-name.pdf', ...(caption ? { caption } : {}) },
  });
  const note = (from: User) => ({
    ...text(from, ''),
    type: 'audio',
    text: undefined,
    audio: { id: '456', sha256: SHA, mime_type: 'audio/ogg; codecs=opus' },
  });
  const events = () => db.rows('SELECT content_type AS type, state, content FROM whatsapp_events ORDER BY seq');

  it('stores a file encrypted, and claims it with its caption', async () => {
    const target = await db.endpoint();

    expect(await post(payload(entry(target, { messages: [document(user('file'), 'private caption')] })))).toBe(200);

    const [row] = await events();

    expect(row).toMatchObject({ type: 'file', state: 'pending' });
    expect(row!.content.toString('latin1')).not.toContain('private caption');
    expect((await claimEvent())!.content).toEqual({ type: 'file', id: '123', sha256: SHA, mime: 'application/pdf', caption: 'private caption' });
    expect(lines.join('\n')).not.toMatch(/private caption|secret-name/u);
  });

  it('stores a document as unsupported, without content, while the flag is off', async () => {
    vi.stubEnv('WHATSAPP_DOCUMENTS', '');
    const target = await db.endpoint();
    await deliver(target, document(user('off'), 'ignored'));

    expect(await events()).toEqual([{ type: 'unsupported', state: 'pending', content: null }]);
    expect((await claimEvent())!.content).toEqual({ type: 'unsupported' });
  });

  it('claims at most two files and voice notes together, and still claims text', async () => {
    const target = await db.endpoint();
    await deliver(target, document(user('a')), note(user('b')), document(user('c')), note(user('d')), text(user('e'), 'hello'));
    const claimed: string[] = [];
    for (let claim = await claimEvent(LIMITS); claim; claim = await claimEvent(LIMITS)) {
      claimed.push(claim.content.type);
    }

    expect(claimed).toEqual(['file', 'audio', 'text']);
  });

  it('keeps what the turn adds to a claimed file, for the next claim, and only while the lease is held', async () => {
    const target = await db.endpoint();
    await deliver(target, document(user('keep'), 'form'));
    const claim = (await claimEvent())!;
    const content = { ...claim.content as FileContent, reserved: true as const, attachment: 'attachment-1' };

    expect(await keepContent(connection, { ...claim, leaseToken: claim.eventId }, content)).toBe(false);
    expect(await keepContent(connection, claim, content)).toBe(true);

    await db.rows('UPDATE whatsapp_events SET lease_until=clock_timestamp() - interval \'1 second\'');

    expect(await keepContent(connection, claim, content)).toBe(false);

    await reapLeases();
    await db.rows('UPDATE whatsapp_events SET available_at=clock_timestamp() - interval \'1 second\'');

    expect((await claimEvent())!.content).toEqual(content);
  });
});
