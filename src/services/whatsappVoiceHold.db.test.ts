// ADR-012 Phase 6 (6F-1), proposal B4: how long a voice turn holds its transaction, and what waits for it.
// A measurement, not a regression: it runs only with WHATSAPP_VOICE_MEASURE=1 and takes about four minutes.
import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { connection } from '@/libs/DB';

import { decodeVoice } from './voiceDecode';
import type { User } from './whatsapp.fixtures';
import { captureConsole, change, database, entry, isolated, payload, secretDirectory, text, user } from './whatsapp.fixtures';
import { disableEndpoint } from './whatsappEndpoints';
import { ingest } from './whatsappIngress';
import { claimEvent } from './whatsappQueue';
import { runTurn } from './whatsappTurn';

vi.mock('./voiceDecode', async original => ({ ...await original<typeof import('./voiceDecode')>(), decodeVoice: vi.fn() }));

const RECORDING = Buffer.from('synthetic recording');

describe.skipIf(!isolated || process.env.WHATSAPP_VOICE_MEASURE !== '1')('whatsApp voice lock hold', () => {
  let db: ReturnType<typeof database>;
  let secrets: Awaited<ReturnType<typeof secretDirectory>>;
  let delay = 0;
  let never = false;
  let lose = false;
  let ordinal = 0;
  let submitted = 0;
  const network = globalThis.fetch;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  async function fakeFetch(input: any, init?: RequestInit): Promise<Response> {
    const url = String(input);
    if (url.startsWith('https://graph.facebook.com/')) {
      return json({ url: 'https://media.example.test/x', mime_type: 'audio/ogg', file_size: RECORDING.length });
    }
    if (url.startsWith('https://media.')) {
      return new Response(RECORDING);
    }
    if (!url.startsWith('https://core:8000/')) {
      return network(input, init);
    }
    const path = url.split('/').at(-1)!;
    if (path === 'history') {
      const { after } = JSON.parse(init!.body as string);
      return json({ messages: [{ ordinal: after + 1, kind: 'ai', body: 'the answer' }] });
    }
    if (path === 'send-audio') {
      const body = Buffer.from(init!.body as Uint8Array);
      if (JSON.parse(body.subarray(4, 4 + body.readUInt32BE(0)).toString()).resolve) {
        return json({ resolved: 'none' });
      }
      submitted++;
      if (lose) {
        return json({}, 500);
      }
      // A Core that never answers is ended by the caller's own timeout.
      await sleep(never ? 600_000 : delay, undefined, { signal: init!.signal! });
    }
    ordinal += 2;
    return json({ revision: ordinal, input: ordinal - 1, reply: ordinal, withhold: false });
  }

  beforeAll(async () => {
    secrets = await secretDirectory();
    vi.stubEnv('DIALOGCART_WHATSAPP_SECRET_DIR', secrets.dir);
    db = database();
    await db.operator.query('ALTER TABLE whatsapp_events DROP CONSTRAINT whatsapp_event_content_type');
    await db.operator.query('ALTER TABLE whatsapp_events ADD CONSTRAINT whatsapp_event_content_type CHECK (content_type IN (\'text\',\'unsupported\',\'audio\'))');
  });

  beforeEach(async () => {
    captureConsole();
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
    [delay, never, lose, submitted] = [0, false, false, 0];
    vi.mocked(decodeVoice).mockReset().mockImplementation(async () => ({ ok: true, wav: Buffer.from('synthetic wav') }));
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await db?.operator.end();
  });

  type Target = Awaited<ReturnType<ReturnType<typeof database>['endpoint']>>;

  const deliver = (target: Target, message: unknown, options?: { lockTimeoutMs: number }) =>
    ingest(target.appRef, payload(entry(target, { messages: [message] })), options);
  const note = (from: User) => ({
    ...text(from, ''),
    type: 'audio',
    text: undefined,
    audio: { id: '900100200300', mime_type: 'audio/ogg; codecs=opus', sha256: createHash('sha256').update(RECORDING).digest('base64') },
  });
  const due = () => db.rows('UPDATE whatsapp_events SET available_at=clock_timestamp() - interval \'1 second\' WHERE state=\'pending\'');
  const since = (start: number) => Math.round(performance.now() - start);
  const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

  // Four voice turns, two on each of two endpoints, claimed before any runs.
  async function four() {
    const targets = [await db.endpoint(), await db.endpoint()];
    const speakers = [0, 1, 2, 3].map(index => ({ target: targets[index % 2]!, from: user(`hold-${index}-${randomUUID()}`) }));
    for (const { target, from } of speakers) {
      await deliver(target, note(from));
    }
    await due();
    const claims = [];
    for (let index = 0; index < 4; index++) {
      claims.push((await claimEvent())!);
    }

    expect(claims.every(Boolean)).toBe(true);

    return { targets, speakers, claims };
  }

  // Runs the claimed turns and samples transactions and the application pool until they end.
  async function held(claims: NonNullable<Awaited<ReturnType<typeof claimEvent>>>[]) {
    const started = performance.now();
    const holds: number[] = [];
    const peak = { pool: 0, waiting: 0, transactions: 0, oldestMs: 0 };
    const state = { running: true };
    const sample = (async () => {
      while (state.running) {
        const [row] = await db.rows(`SELECT count(*)::int AS open,
          COALESCE(max(extract(epoch FROM clock_timestamp() - xact_start)), 0)::float * 1000 AS oldest
          FROM pg_stat_activity WHERE datname=current_database() AND state='idle in transaction'`) as [{ open: number; oldest: number }];
        peak.pool = Math.max(peak.pool, connection.totalCount - connection.idleCount);
        peak.waiting = Math.max(peak.waiting, connection.waitingCount);
        peak.transactions = Math.max(peak.transactions, row.open);
        peak.oldestMs = Math.max(peak.oldestMs, Math.round(row.oldest));
        await sleep(100);
      }
    })();
    const done = Promise.all(claims.map(async (claim) => {
      const result = await runTurn(claim);
      holds.push(since(started));
      return result;
    })).finally(() => {
      state.running = false;
    });
    return { started, holds, peak, done, finish: async () => {
      const results = await done;
      await sample;
      return { results, holdP50Ms: median(holds), holdMaxMs: Math.max(...holds), ...peak };
    } };
  }

  const report = (name: string, values: unknown) => process.stdout.write(`HOLD ${name} ${JSON.stringify(values)}\n`);

  it('leaves another installation alone while three voice turns are held', { timeout: 120_000 }, async () => {
    const targets = [await db.endpoint(), await db.endpoint()];
    for (const index of [0, 1, 2]) {
      await deliver(targets[index % 2]!, note(user(`three-${index}-${randomUUID()}`)));
    }
    await due();
    const claims = [(await claimEvent())!, (await claimEvent())!, (await claimEvent())!];
    delay = 10_000;
    const turns = await held(claims);
    await sleep(500);
    const other = await db.endpoint();
    const mark = performance.now();
    await deliver(other, text(user(`other-${randomUUID()}`), 'hello'));
    const unrelated = (await claimEvent())!;

    expect(unrelated.installationId).toBe(other.installationId);
    expect(await runTurn(unrelated)).toBe('settled');

    const unrelatedMs = since(mark);
    const measured = await turns.finish();

    expect(unrelatedMs).toBeLessThan(5000);

    report('three-10s', { ...measured, unrelatedMs });
  });

  it.each([1, 10, 20])('with a %s s transcriber, holds only its own thread', { timeout: 120_000 }, async (seconds) => {
    const { speakers, claims } = await four();
    delay = seconds * 1000;
    const turns = await held(claims);
    await sleep(500);

    // A second message on a held thread is stored at once and is not claimable until the first settles.
    const first = speakers[0]!;
    let mark = performance.now();
    await deliver(first.target, text(first.from, 'and another thing'));
    const secondStoredMs = since(mark);
    const secondQueuedAt = performance.now();

    // Another installation: the worker's total limit is four, so it waits for a slot, not for a lock.
    const other = await db.endpoint();
    mark = performance.now();
    await deliver(other, text(user(`other-${randomUUID()}`), 'hello'));
    const unrelatedStoredMs = since(mark);
    await due();

    expect(await claimEvent()).toBeNull();

    const measured = await turns.finish();
    await due();
    const later = [(await claimEvent())!, (await claimEvent())!];

    expect(later.map(claim => claim.installationId)).toContain(other.installationId);
    expect(await Promise.all(later.map(runTurn))).toEqual(['settled', 'settled']);

    const unrelatedSettledMs = since(mark);
    const secondSettledMs = since(secondQueuedAt);

    expect(measured.results).toEqual(['settled', 'settled', 'settled', 'settled']);
    expect(measured.holdMaxMs).toBeLessThan(seconds * 1000 + 8000);

    report(`${seconds}s`, { ...measured, secondStoredMs, secondSettledMs, unrelatedStoredMs, unrelatedSettledMs });
  });

  it('lets disabling stop new work at once and finish when the held turns end', { timeout: 120_000 }, async () => {
    const { targets, speakers, claims } = await four();
    delay = 10_000;
    const turns = await held(claims);
    await sleep(500);
    const [target] = targets as [Target];
    // More work waiting behind a held thread on the endpoint being disabled.
    await deliver(target, text(speakers[0]!.from, 'still there?'));
    const [{ revision }] = await db.rows('SELECT revision FROM whatsapp_endpoints WHERE installation_id=$1', [target.installationId]) as [{ revision: string }];
    const mark = performance.now();
    const disabling = disableEndpoint(db.operator, { organizationId: target.organizationId, installationId: target.installationId, actor: 'operator', revision }, { lockTimeoutMs: 5000, drainTimeoutMs: 80_000 });
    await vi.waitFor(async () => {
      expect(await db.rows('SELECT 1 FROM whatsapp_endpoints WHERE installation_id=$1 AND NOT active', [target.installationId])).toHaveLength(1);
    }, { interval: 20 });
    const stopFlagMs = since(mark);
    const result = await disabling;
    const disabledMs = since(mark);
    const measured = await turns.finish();
    await due();
    const after = await claimEvent();

    expect(result).toEqual({ revision: expect.any(String), installationDisabled: true });
    expect(after).toBeNull();

    report('disable-10s', { ...measured, stopFlagMs, disabledMs, submitted });
  });

  it('defers an identity change, which revokes the grant, until the held turn ends', { timeout: 120_000 }, async () => {
    const { speakers, claims } = await four();
    delay = 10_000;
    const turns = await held(claims);
    await sleep(500);
    const first = speakers[0]!;
    const message = change(first.from, user(`next-${randomUUID()}`), `wamid.${randomUUID()}`);
    const mark = performance.now();
    let refused = 0;
    while (!await deliver(first.target, message, { lockTimeoutMs: 200 }).then(() => true, () => false)) {
      refused++;
      await sleep(500);
    }
    const appliedMs = since(mark);
    const measured = await turns.finish();

    report('identity-10s', { ...measured, appliedMs, refused });
  });

  it('holds for one transcriber call when resolve finds nothing and the note is submitted again', { timeout: 120_000 }, async () => {
    const target = await db.endpoint();
    await deliver(target, note(user(`resubmit-${randomUUID()}`)));
    await due();
    lose = true;

    expect(await runTurn((await claimEvent())!)).toBe('released');

    lose = false;
    delay = 20_000;
    await due();
    const turns = await held([(await claimEvent())!]);
    const measured = await turns.finish();

    expect(measured.results).toEqual(['settled']);
    expect(submitted).toBe(2);

    report('resubmit-20s', measured);
  });

  it('ends a Core call that never answers at its own timeout', { timeout: 200_000 }, async () => {
    const { claims } = await four();
    never = true;
    const turns = await held(claims);
    const measured = await turns.finish();

    expect(measured.results).toEqual(['released', 'released', 'released', 'released']);
    expect(measured.holdMaxMs).toBeLessThan(73_000);

    report('timeout', measured);
  });
});
