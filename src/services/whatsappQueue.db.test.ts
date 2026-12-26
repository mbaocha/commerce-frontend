import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { connection } from '@/libs/DB';

import { captureConsole, change, database, entry, fakeMeta, isolated, payload, secretDirectory, status, text, user } from './whatsapp.fixtures';
import { disableEndpoint } from './whatsappEndpoints';
import { ingest } from './whatsappIngress';
import { createMetaClient } from './whatsappMeta';
import { ATTEMPTS, claimDelivery, claimEvent, cleanup, purge, reapLeases, recordOutcome, rekey, rekeyCheck, releaseEvent, renewEvent, runWorker, sendDelivery, settleEvent } from './whatsappQueue';

describe.skipIf(!isolated)('whatsApp queue on PostgreSQL', () => {
  let db: ReturnType<typeof database>;
  let secrets: Awaited<ReturnType<typeof secretDirectory>>;
  let meta: Awaited<ReturnType<typeof fakeMeta>>;
  let echoed: Awaited<ReturnType<typeof fakeMeta>>['state']['reply'];
  let lines: string[];

  beforeAll(async () => {
    secrets = await secretDirectory();
    meta = await fakeMeta();
    echoed = meta.state.reply;
    vi.stubEnv('DIALOGCART_WHATSAPP_SECRET_DIR', secrets.dir);
    db = database();

    expect((await connection.query('SELECT current_user AS name')).rows[0].name).toBe('dcart_app');
  });

  beforeEach(async () => {
    lines = captureConsole();
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');
    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '');
    await secrets.keys(['k1', 1]);
    await db.clear();
    meta.requests.splice(0);
    meta.state.reply = echoed;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await meta?.close();
    await db?.operator.end();
  });

  type Target = Awaited<ReturnType<ReturnType<typeof database>['endpoint']>>;
  type EventClaim = NonNullable<Awaited<ReturnType<typeof claimEvent>>>;
  const client = () => createMetaClient({ baseUrl: meta.url, timeoutMs: 1000 });
  const deliver = (target: Target, ...messages: unknown[]) => ingest(target.appRef, payload(entry(target, { messages })));
  const report = (target: Target, ...statuses: unknown[]) => ingest(target.appRef, payload(entry(target, { statuses })));
  const deliveries = () => db.rows(`SELECT id, part, state, attempts, error_code AS code, content IS NOT NULL AS held,
    provider_digest IS NOT NULL AS provider, delivered_at, read_at, lease_token FROM whatsapp_deliveries ORDER BY created_at, part`);
  const events = () => db.rows('SELECT id, state, outcome, attempts, content IS NOT NULL AS held FROM whatsapp_events ORDER BY seq');
  const failures = () => lines.filter(line => line.includes('"whatsapp_event_failed"'));
  const age = (table: 'whatsapp_events' | 'whatsapp_deliveries', column: string, interval: string) =>
    db.rows(`UPDATE ${table} SET ${column}=${column} - $1::interval`, [interval]);
  const expire = (table: 'whatsapp_events' | 'whatsapp_deliveries') => db.rows(`UPDATE ${table} SET lease_until=clock_timestamp() - interval '1 second' WHERE lease_until IS NOT NULL`);
  const due = (table: 'whatsapp_events' | 'whatsapp_deliveries') => db.rows(`UPDATE ${table} SET available_at=clock_timestamp() - interval '1 second'`);

  async function settle(claim: EventClaim, parts: string[]) {
    const tx = await connection.connect();
    try {
      await tx.query('BEGIN');
      const done = await settleEvent(tx, claim, { parts, outcome: 'replied' });
      await tx.query(done ? 'COMMIT' : 'ROLLBACK');
      return done;
    } finally {
      tx.release();
    }
  }

  // One inbound message, answered: leaves pending deliveries.
  async function answered(parts = ['answer'], name = 'customer', options: Parameters<typeof db.endpoint>[0] = {}) {
    const target = await db.endpoint(options);
    const customer = user(name);
    await deliver(target, text(customer, 'question'));
    const claim = await claimEvent();

    expect(await settle(claim!, parts)).toBe(true);

    return { target, customer };
  }

  const sendNext = async () => {
    const claim = await claimDelivery();
    return claim && sendDelivery(claim, client());
  };

  it('w-04 claims in commit order, one per thread, and only once across concurrent claimers', async () => {
    const target = await db.endpoint();
    const [a, b] = [user('order-a'), user('order-b')];
    await deliver(target, text(a, 'a1'), text(a, 'a2'), text(b, 'b1'));
    const claims = (await Promise.all([claimEvent(), claimEvent(), claimEvent(), claimEvent()])).filter(claim => claim !== null);
    const texts = claims.map(claim => claim.content.type === 'text' && claim.content.text).sort();

    expect(texts).toEqual(['a1', 'b1']);
    expect(await claimEvent()).toBeNull();

    await settle(claims.find(claim => claim.content.type === 'text' && claim.content.text === 'a1')!, []);

    expect((await claimEvent())!.content).toEqual({ type: 'text', text: 'a2' });
  });

  it('w-04 limits work in flight per endpoint and in total', async () => {
    const one = await db.endpoint();
    const two = await db.endpoint({ org: 2 });
    const three = await db.endpoint();
    for (const [index, target] of [one, two, three].entries()) {
      await deliver(target, ...[0, 1, 2].map(n => text(user(`limit-${index}-${n}`), 'x')));
    }
    const claims = [];
    for (let claim = await claimEvent(); claim; claim = await claimEvent()) {
      claims.push(claim);
    }

    expect(claims).toHaveLength(4);
    expect(new Set(claims.map(claim => claim.installationId)).size).toBe(2);
  });

  // Leaves this many threads with a claimable event, and this many with a claimable delivery.
  async function backlog(orgs: number[], sends: number, inbound: number) {
    const targets = [];
    for (const [index, org] of orgs.entries()) {
      const target = await db.endpoint({ org });
      targets.push(target);
      await deliver(target, ...Array.from({ length: sends }, (_, n) => text(user(`send-${index}-${n}`), 'x')));
    }
    for (let n = 0; n < orgs.length * sends; n += 1) {
      const claim = await claimEvent();

      expect(await settle(claim!, ['answer'])).toBe(true);
    }
    for (const [index, target] of targets.entries()) {
      await deliver(target, ...Array.from({ length: inbound }, (_, n) => text(user(`in-${index}-${n}`), 'x')));
    }
  }
  // Every claimer has its own database connection.
  const race = async (claimers: (typeof claimEvent | typeof claimDelivery)[]) =>
    (await Promise.all(claimers.map(claim => claim()))).filter(item => item !== null);
  const both = (count: number) => Array.from({ length: count }, (_, n) => n % 2 ? claimDelivery : claimEvent);

  it.each([
    { name: 'events', claimers: Array.from({ length: 6 }, () => claimEvent) },
    { name: 'deliveries', claimers: Array.from({ length: 6 }, () => claimDelivery) },
    { name: 'events and deliveries together', claimers: both(8) },
  ])('w-04 holds the endpoint limit when $name race', async ({ claimers }) => {
    await backlog([1], 4, 4);

    expect(await race(claimers)).toHaveLength(2);
    expect(await race(claimers)).toHaveLength(0);
  });

  it('w-04 holds one total limit over events and deliveries racing', async () => {
    await backlog([1, 2, 1], 3, 3);
    const claims = await race(both(12));
    const perEndpoint = claims.reduce((counts, claim) => counts.set(claim.installationId, (counts.get(claim.installationId) ?? 0) + 1), new Map<string, number>());

    expect(claims).toHaveLength(4);
    expect(Math.max(...perEndpoint.values())).toBe(2);
    expect(await race(both(12))).toHaveLength(0);
  });

  it('w-05 charges an unreadable event and lets the readable ones behind it through', async () => {
    const target = await db.endpoint();
    await deliver(target, ...Array.from({ length: 25 }, (_, n) => text(user(`sealed-${n}`), 'x')));
    await db.rows('UPDATE whatsapp_events SET content=content || decode(\'00\', \'hex\')');
    await deliver(target, text(user('readable'), 'open'));

    expect(await claimEvent()).toBeNull();
    expect((await claimEvent())!.content).toEqual({ type: 'text', text: 'open' });
    expect((await events()).slice(0, 25)).toEqual(Array.from({ length: 25 }, () => expect.objectContaining({ state: 'pending', attempts: 1, held: true })));
    expect(lines).toContain('{"event":"whatsapp_event_unreadable"}');

    for (let attempt = 2; attempt <= ATTEMPTS; attempt += 1) {
      await due('whatsapp_events');
      await claimEvent();
      await claimEvent();
    }

    expect((await events()).slice(0, 25)).toEqual(Array.from({ length: 25 }, () => expect.objectContaining({ state: 'failed', outcome: 'unreadable', attempts: ATTEMPTS, held: false })));
    expect(failures()).toEqual(Array.from({ length: 25 }, () => '{"event":"whatsapp_event_failed","reason":"unreadable","count":1}'));
  });

  it('w-11 records a status whose error code does not fit the column as having none', async () => {
    const { target } = await answered();
    meta.state.reply = () => ({ body: { messages: [{ id: 'wamid.out.huge' }] } });

    expect(await sendNext()).toBe('accepted');

    await report(target, status('wamid.out.huge', 'failed', undefined, 0, 2 ** 40));

    expect((await deliveries())[0]).toMatchObject({ state: 'failed', code: null });
  });

  it('w-05 reclaims an abandoned event with the same request id, and refuses the late holder', async () => {
    const target = await db.endpoint();
    await deliver(target, text(user('abandon'), 'work'));
    const first = await claimEvent();
    await expire('whatsapp_events');

    expect(await reapLeases()).toEqual({ events: 1, sends: 0 });

    await due('whatsapp_events');
    const second = await claimEvent();

    expect(second!.requestId).toBe(first!.requestId);
    expect(second!.leaseToken).not.toBe(first!.leaseToken);
    expect(await renewEvent(first!)).toBe(false);
    expect(await settle(first!, ['late'])).toBe(false);
    expect(await settle(second!, ['once'])).toBe(true);
    expect(await deliveries()).toHaveLength(1);
  });

  it('w-05 fails an event after the attempt limit and removes its content', async () => {
    const target = await db.endpoint();
    await deliver(target, text(user('poison'), 'work'));
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      await due('whatsapp_events');

      expect(await claimEvent()).not.toBeNull();

      await expire('whatsapp_events');

      // Nothing is reported while the event can still be retried.
      expect(failures()).toEqual([]);

      await reapLeases();
    }

    expect(await events()).toEqual([expect.objectContaining({ state: 'failed', outcome: 'attempts', attempts: ATTEMPTS, held: false })]);
    expect(failures()).toEqual(['{"event":"whatsapp_event_failed","reason":"attempts","count":1}']);
  });

  it('w-05 reports an event whose last charged release fails it', async () => {
    const target = await db.endpoint();
    await deliver(target, text(user('refused'), 'work'));
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      await due('whatsapp_events');
      const claim = await claimEvent();

      expect(failures()).toEqual([]);

      await releaseEvent(claim!, 0, true);
    }

    expect(await events()).toEqual([expect.objectContaining({ state: 'failed', outcome: 'attempts', attempts: ATTEMPTS, held: false })]);
    expect(failures()).toEqual(['{"event":"whatsapp_event_failed","reason":"attempts","count":1}']);
  });

  it('w-05 never resends a delivery abandoned before or after the call', async () => {
    await answered();
    // Killed after the claim committed, before the request.
    const claim = await claimDelivery();
    await expire('whatsapp_deliveries');

    expect((await reapLeases()).sends).toBe(1);
    expect((await deliveries())[0]).toMatchObject({ state: 'unknown' });
    // A sender that was only paused finds its lease gone: proven unsent, never sent.
    expect(await sendDelivery(claim!, client())).toBe('failed');
    expect(await sendNext()).toBeNull();
    expect(meta.requests).toHaveLength(0);

    // Killed after Meta accepted, before the answer was recorded.
    await answered(['second'], 'after-call');
    const sent = await claimDelivery();
    await client().send({ credentialRef: 'wa-first', phoneNumberId: '1', address: { userId: 'u' }, text: 'second', deliveryId: sent!.deliveryId });
    await expire('whatsapp_deliveries');
    await reapLeases();

    expect(await sendNext()).toBeNull();
    expect(meta.requests).toHaveLength(1);
    expect((await deliveries()).map(row => [row.state, row.held])).toEqual([['failed', false], ['unknown', false]]);
  });

  it('w-05 makes one request when two senders race, and none on a short lease', async () => {
    await answered();
    const claims = await Promise.all([claimDelivery(), claimDelivery()]);

    expect(claims.filter(Boolean)).toHaveLength(1);

    const claim = claims.find(Boolean)!;
    await db.rows('UPDATE whatsapp_deliveries SET lease_until=clock_timestamp() + interval \'10 seconds\'');

    expect(await sendDelivery(claim, client())).toBe('pending');
    expect(meta.requests).toHaveLength(0);
    expect((await deliveries())[0]).toMatchObject({ state: 'pending', attempts: 0 });
  });

  it('w-05 keeps the result of a response that arrives after the lease was reaped', async () => {
    await answered();
    const claim = await claimDelivery();
    await expire('whatsapp_deliveries');
    await reapLeases();

    expect(await recordOutcome(claim!, { kind: 'accepted', messageId: 'wamid.late' })).toBe('accepted');
    expect((await deliveries())[0]).toMatchObject({ state: 'accepted', provider: true });
  });

  it('w-11 sends once to the originating number, in order, and records the provider id', async () => {
    const { customer } = await answered(['first', 'second']);

    expect(await sendNext()).toBe('accepted');
    expect(await sendNext()).toBe('accepted');
    expect(await sendNext()).toBeNull();
    expect(meta.requests.map(request => [request.body.to, request.body.text.body])).toEqual([[customer.waId, 'first'], [customer.waId, 'second']]);
    expect(await deliveries()).toEqual([expect.objectContaining({ state: 'accepted', held: false, provider: true }), expect.objectContaining({ state: 'accepted', held: false, provider: true })]);
  });

  it.each([
    { name: 'codes 1', reply: { status: 500, body: { error: { code: 1 } } }, state: 'unknown' },
    { name: 'code 2', reply: { status: 400, body: { error: { code: 2 } } }, state: 'unknown' },
    { name: 'a redirect', reply: { status: 302, headers: { Location: '/x' } }, state: 'unknown' },
    { name: 'no answer', reply: { hang: true }, state: 'unknown' },
    { name: 'an empty success', reply: { body: {} }, state: 'unknown' },
    { name: 'a refusal', reply: { status: 400, body: { error: { code: 100 } } }, state: 'failed' },
    { name: 'a closed window', reply: { status: 400, body: { error: { code: 131047 } } }, state: 'expired' },
    { name: 'a rate limit', reply: { status: 429, body: { error: { code: 130429 } } }, state: 'pending' },
  ])('w-11 records $name as $state without a second request', async ({ reply, state }) => {
    await answered(['one', 'two']);
    meta.state.reply = () => reply;

    expect(await sendNext()).toBe(state);
    expect(await sendNext()).toBeNull();
    expect(meta.requests).toHaveLength(1);

    const [first, second] = await deliveries();

    expect(first).toMatchObject({ state, held: state === 'pending', lease_token: state === 'unknown' ? expect.any(String) : null });
    // A later part is never sent past a predecessor that did not go.
    expect(second!.state).toBe(state === 'pending' ? 'pending' : 'expired');
  });

  it('w-11 retries an untransmitted send a bounded number of times', async () => {
    await answered();
    const closed = await fakeMeta();
    await closed.close();
    for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
      await due('whatsapp_deliveries');
      const claim = await claimDelivery();

      expect(await sendDelivery(claim!, createMetaClient({ baseUrl: closed.url }))).toBe(attempt === ATTEMPTS ? 'failed' : 'pending');
    }

    expect((await deliveries())[0]).toMatchObject({ state: 'failed', attempts: ATTEMPTS, held: false });
  });

  it('w-11 charges a bounded retry when the content or credential cannot be read', async () => {
    await answered();
    await secrets.keys(['k9', 9]);

    expect(await sendNext()).toBeNull();
    expect((await deliveries())[0]).toMatchObject({ state: 'pending', attempts: 0 });

    await secrets.keys(['k1', 1]);
    await secrets.remove('wa-first');

    expect(await sendNext()).toBe('pending');
    expect((await deliveries())[0]).toMatchObject({ attempts: 1 });
    expect(meta.requests).toHaveLength(0);

    await secrets.write('wa-first', 'EAAaccess0123456789token');
  });

  it.each([false, true])('w-11 applies statuses in any order (callback echo: %s)', async (echo) => {
    const { target } = await answered();
    meta.state.reply = () => ({ body: { messages: [{ id: 'wamid.out' }] } });
    const claim = await claimDelivery();
    const callback = echo ? claim!.deliveryId : undefined;
    // Meta reports delivery before the send response is recorded: matched only by the echo.
    const real = client();
    let early: Awaited<ReturnType<typeof report>> = {};
    const state = await sendDelivery(claim!, {
      ...real,
      send: async (message) => {
        const outcome = await real.send(message);
        early = await report(target, status('wamid.out', 'delivered', callback, 1));
        return outcome;
      },
    });

    expect(early.unmatched).toBe(echo ? undefined : 1);
    expect(state).toBe(echo ? 'delivered' : 'accepted');

    await report(target, status('wamid.out', 'sent', callback), status('wamid.out', 'played', callback, 0.5), status('wamid.out', 'read', callback), status('wamid.out', 'delivered', callback, 2), status('wamid.out', 'failed', callback, 0, 131000));
    const [row] = await deliveries();

    expect(row).toMatchObject({ state: 'read', code: null, held: false, provider: true });
    expect(Date.now() - row!.delivered_at.getTime()).toBeGreaterThan(1.9 * 3_600_000);
    expect(Date.now() - row!.read_at.getTime()).toBeGreaterThan(0.4 * 3_600_000);
  });

  it('w-11 resolves unknown by echo, fails on a failed status, and ignores another endpoint\'s ids', async () => {
    const { target } = await answered();
    const other = await db.endpoint({ org: 2 });
    meta.state.reply = () => ({ status: 500 });

    expect(await sendNext()).toBe('unknown');

    const [{ id }] = await deliveries() as [{ id: string }];
    const foreign = await report(other, status('wamid.x', 'delivered', id));

    expect(foreign.unmatched).toBe(1);
    expect((await deliveries())[0]).toMatchObject({ state: 'unknown', delivered_at: null });

    await report(target, status('wamid.x', 'failed', id, 0, 131026));

    expect((await deliveries())[0]).toMatchObject({ state: 'failed', code: 131026 });
  });

  it('w-07 keeps per-part evidence, leaving an unevidenced part without it', async () => {
    const { target } = await answered(['one', 'two']);
    meta.state.reply = () => ({ body: { messages: [{ id: 'wamid.one' }] } });
    await sendNext();
    meta.state.reply = () => ({ body: { messages: [{ id: 'wamid.two' }] } });
    await sendNext();
    await report(target, status('wamid.one', 'read'), status('wamid.one', 'delivered'), status('wamid.one', 'delivered'));
    const [one, two] = await deliveries();

    expect([one!.state, Boolean(one!.delivered_at), Boolean(one!.read_at)]).toEqual(['read', true, true]);
    expect([two!.state, two!.delivered_at, two!.read_at]).toEqual(['accepted', null, null]);
  });

  // Proposal §2.1: the delivery state table.
  const whole = async () => (await db.rows(`SELECT state, attempts, error_code AS code, content IS NOT NULL AS held, lease_token,
    provider_digest, provider_key_id, accepted_at, delivered_at, read_at, final_at FROM whatsapp_deliveries`))[0]!;
  const metaTime = (item: { timestamp: string }) => new Date(Number(item.timestamp) * 1000);
  const refusal = (code: number, http = 400) => ({ status: http, body: { error: { code } } });
  const accepted = { body: { messages: [{ id: 'wamid.row' }] } };

  // One sent part that ended badly. Later statuses find it by the echoed delivery id.
  async function ended(how: 'a failed status' | 'a refused send' | 'a closed window') {
    const { target } = await answered();
    meta.state.reply = () => how === 'a failed status' ? accepted : refusal(how === 'a refused send' ? 100 : 131047);
    const claim = await claimDelivery();
    await sendDelivery(claim!, client());
    if (how === 'a failed status') {
      await report(target, status('wamid.row', 'failed', claim!.deliveryId, 0, 131026));
    }
    return { target, id: claim!.deliveryId };
  }

  const endings = [
    { how: 'a failed status', state: 'failed', code: 131026 },
    { how: 'a refused send', state: 'failed', code: 100 },
    { how: 'a closed window', state: 'expired', code: 131047 },
  ] as const;

  it.each(endings.flatMap(ending => (['delivered', 'read'] as const).map(next => ({ ...ending, next }))))(
    '§2.1 $state by $how becomes $next, keeping its error code',
    async ({ how, state, code, next }) => {
      const { target, id } = await ended(how);
      const before = await whole();

      expect(before).toMatchObject({ state, code, held: false, delivered_at: null, read_at: null, final_at: expect.any(Date) });

      const evidence = status('wamid.row', next, id, 1);
      await report(target, evidence);

      expect(await whole()).toEqual({ ...before, state: next, [`${next}_at`]: metaTime(evidence) });
    },
  );

  it.each((['delivered', 'read'] as const))('§2.1 a failed status never overrides %s', async (first) => {
    const { target } = await answered();
    meta.state.reply = () => accepted;
    await sendNext();
    const evidence = status('wamid.row', first, undefined, 1);
    await report(target, evidence);
    const before = await whole();

    expect(before).toMatchObject({ state: first, code: null, [`${first}_at`]: metaTime(evidence), final_at: expect.any(Date) });

    await report(target, status('wamid.row', 'failed', undefined, 0, 131026));

    expect(await whole()).toEqual(before);
  });

  const responses = [
    { name: 'a permanent refusal', reply: refusal(100) },
    { name: 'a closed window', reply: refusal(131047) },
    { name: 'a retryable refusal', reply: refusal(130429, 429) },
    { name: 'an unknown outcome', reply: refusal(1, 500) },
  ];

  it.each((['sent', 'delivered', 'read', 'failed'] as const).flatMap(first => responses.map(response => ({ ...response, first }))))(
    '§2.1 $name arriving after a $first status changes nothing',
    async ({ first, reply }) => {
      const { target } = await answered();
      const claim = await claimDelivery();
      let advanced: Record<string, unknown> = {};
      meta.state.reply = async () => {
        await report(target, status('wamid.row', first, claim!.deliveryId, 1, first === 'failed' ? 131026 : undefined));
        advanced = await whole();
        return reply;
      };

      expect(await sendDelivery(claim!, client())).toBe(first);
      expect(advanced).toMatchObject({ state: first, held: false, final_at: expect.any(Date) });
      expect(await whole()).toEqual(advanced);
      expect(await sendNext()).toBeNull();
      expect(meta.requests).toHaveLength(1);
    },
  );

  it.each((['sent', 'delivered', 'read', 'failed'] as const))('§2.1 an acceptance arriving after a %s status records only the provider id and time', async (first) => {
    const { target } = await answered();
    const claim = await claimDelivery();
    let advanced: Record<string, unknown> = {};
    meta.state.reply = async () => {
      await report(target, status('wamid.row', first, claim!.deliveryId, 1));
      advanced = await whole();
      return accepted;
    };

    expect(await sendDelivery(claim!, client())).toBe(first);
    expect(advanced).toMatchObject({ state: first, provider_digest: null, accepted_at: null });
    expect(await whole()).toEqual({ ...advanced, provider_digest: expect.any(String), provider_key_id: 'k1', accepted_at: expect.any(Date) });
  });

  it.each([
    { name: 'permanent refusal', reply: refusal(100), state: 'failed', code: 100 },
    { name: '131047', reply: refusal(131047), state: 'expired', code: 131047 },
  ])('§2.1 a late $name settles an unknown row as $state', async ({ reply, state, code }) => {
    await answered();
    let reaped: Record<string, unknown> = {};
    meta.state.reply = async () => {
      await expire('whatsapp_deliveries');
      await reapLeases();
      reaped = await whole();
      return reply;
    };

    expect(await sendNext()).toBe(state);
    expect(reaped).toMatchObject({ state: 'unknown', held: false, lease_token: expect.any(String), final_at: expect.any(Date) });
    expect(await whole()).toEqual({ ...reaped, state, code, lease_token: null });
    expect(await sendNext()).toBeNull();
    expect(meta.requests).toHaveLength(1);
  });

  it('w-12 expires instead of sending outside the window, and nothing extends it', async () => {
    const { target, customer } = await answered();
    await age('whatsapp_events', 'sent_at', '25 hours');
    await report(target, status('wamid.any', 'read'));

    expect(await sendNext()).toBeNull();
    expect((await deliveries())[0]).toMatchObject({ state: 'expired', held: false });

    // An identity event inside a new request is not a customer message either.
    await answered(['later'], 'window-two');
    const second = user('window-two');
    const secondTarget = (await db.rows('SELECT installation_id AS id, phone_number_id AS phone FROM whatsapp_endpoints WHERE active ORDER BY phone_number_id::int DESC LIMIT 1'))[0];
    await db.rows('UPDATE whatsapp_events SET sent_at=sent_at - interval \'25 hours\' WHERE installation_id=$1', [secondTarget.id]);
    await ingest('main', payload(entry({ ...target, installationId: secondTarget.id, phoneNumberId: secondTarget.phone }, { messages: [change(second, { userId: second.userId, waId: '447700955555' })] })));

    expect(await sendNext()).toBeNull();
    expect(meta.requests).toHaveLength(0);
    expect(customer.waId).toBeDefined();
  });

  it('w-12 expires a retry that crosses the window', async () => {
    await answered();
    meta.state.reply = () => ({ status: 429, body: { error: { code: 130429 } } });

    expect(await sendNext()).toBe('pending');

    await age('whatsapp_events', 'sent_at', '25 hours');
    await due('whatsapp_deliveries');

    expect(await sendNext()).toBeNull();
    expect(meta.requests).toHaveLength(1);
    expect((await deliveries())[0]).toMatchObject({ state: 'expired', held: false });
  });

  it('charges no attempt for releases and gate put-backs', async () => {
    const target = await db.endpoint();
    await deliver(target, text(user('waiting'), 'wait'));
    for (let turn = 0; turn < ATTEMPTS + 2; turn += 1) {
      await due('whatsapp_events');
      await releaseEvent((await claimEvent())!, 60_000);

      expect(await claimEvent()).toBeNull();
    }
    await due('whatsapp_events');
    await settle((await claimEvent())!, ['answer']);
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1');
    for (let turn = 0; turn < ATTEMPTS + 2; turn += 1) {
      await due('whatsapp_deliveries');

      expect(await sendNext()).toBe('pending');
      expect(await sendNext()).toBeNull();
    }

    expect((await events())[0]).toMatchObject({ state: 'done', attempts: 0 });
    expect((await deliveries())[0]).toMatchObject({ state: 'pending', attempts: 0 });
    expect(meta.requests).toHaveLength(0);
  });

  it.each([
    ['unset', undefined, ''],
    ['malformed', 'x', ''],
    ['on', '1', ''],
    ['drain', '', '1'],
  ])('6A obligation: %s assistance lists send nothing', async (_name, on, drain) => {
    await answered();
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', on);
    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', drain);

    expect(await sendNext()).toBe('pending');
    expect(meta.requests).toHaveLength(0);
  });

  it('6A obligation: disable stops a claimed send and reports work in flight', async () => {
    const { target } = await answered();
    const claim = await claimDelivery();
    const revision = async () => (await db.rows('SELECT revision FROM whatsapp_endpoints WHERE installation_id=$1', [target.installationId]))[0].revision;
    const input = async () => ({ organizationId: target.organizationId, installationId: target.installationId, actor: 'operator', revision: await revision() });

    expect(await disableEndpoint(db.operator, await input(), { drainTimeoutMs: 100 })).toMatchObject({ installationDisabled: false, inFlight: { events: 0, deliveries: 1 } });
    expect(await sendDelivery(claim!, client())).toBe('pending');
    expect(meta.requests).toHaveLength(0);
    expect(await disableEndpoint(db.operator, await input(), { drainTimeoutMs: 100 })).toMatchObject({ installationDisabled: true });
  });

  it('6A obligation: disable waits for a claimed event as well as a claimed send', async () => {
    const { target } = await answered();
    await deliver(target, text(user('second'), 'still working'));
    const send = await claimDelivery();
    const event = await claimEvent();
    const disable = async () => {
      const [{ revision }] = await db.rows('SELECT revision FROM whatsapp_endpoints WHERE installation_id=$1', [target.installationId]);
      return disableEndpoint(db.operator, { organizationId: target.organizationId, installationId: target.installationId, actor: 'operator', revision }, { drainTimeoutMs: 100 });
    };

    expect(await disable()).toMatchObject({ installationDisabled: false, inFlight: { events: 1, deliveries: 1 } });
    expect(await sendDelivery(send!, client())).toBe('pending');
    // The claimed event alone still holds the installation enabled.
    expect(await disable()).toMatchObject({ installationDisabled: false, inFlight: { events: 1, deliveries: 0 } });

    await releaseEvent(event!, 0);

    expect(await disable()).toMatchObject({ installationDisabled: true });
    expect(meta.requests).toHaveLength(0);
  });

  it.each([
    ['unset', undefined, ''],
    ['malformed', 'x', ''],
    ['on', '1', ''],
    ['drain', '', '1'],
  ])('6A obligation: %s assistance lists claim no event, at no charge', async (_name, on, drain) => {
    const target = await db.endpoint();
    await deliver(target, text(user('gated'), 'held'));
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', on);
    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', drain);

    expect(await claimEvent()).toBeNull();
    expect((await events())[0]).toMatchObject({ state: 'pending', attempts: 0, held: true });
  });

  it('w-03 claims no event of a disabled endpoint', async () => {
    const target = await db.endpoint();
    await deliver(target, text(user('disabled'), 'held'));
    await db.rows('UPDATE whatsapp_endpoints SET active=false');

    expect(await claimEvent()).toBeNull();
    expect((await events())[0]).toMatchObject({ state: 'pending', attempts: 0 });
  });

  it('§6.5.4 expires a send that returns to pending after its thread was retired', async () => {
    const { target, customer } = await answered();
    const claim = await claimDelivery();
    await deliver(target, change(customer, { userId: customer.userId, waId: '447700933333' }));

    expect((await deliveries())[0]).toMatchObject({ state: 'sending' });
    expect(await recordOutcome(claim!, { kind: 'retry', code: 4 })).toBe('expired');
    expect((await deliveries())[0]).toMatchObject({ state: 'expired', held: false });
    expect(await sendNext()).toBeNull();
    expect(meta.requests).toHaveLength(0);
  });

  it('§6.5.4 never sends a claimed delivery to the old number after a change', async () => {
    const { target, customer } = await answered();
    const claim = await claimDelivery();
    await deliver(target, change(customer, { userId: customer.userId, waId: '447700933333' }));

    expect(await sendDelivery(claim!, client())).toBe('expired');
    expect(meta.requests).toHaveLength(0);
  });

  it('privacy: failed and unknown sends log no token, address, text or message id', async () => {
    const { target, customer } = await answered(['private answer', 'second part']);
    meta.state.reply = () => ({ status: 400, body: { error: { code: 100, message: `${customer.waId} private answer` } } });
    await sendNext();
    await answered(['other private'], 'privacy-two');
    meta.state.reply = () => ({ status: 500, body: 'other private' });
    await sendNext();
    await report(target, status('wamid.private', 'read'));
    await cleanup();
    const logged = lines.join('\n');

    expect(logged).toContain('whatsapp_send_failed');
    expect(logged).toContain('whatsapp_send_unknown');

    for (const secret of ['EAAaccess', 'private', customer.waId, customer.userId, 'wamid']) {
      expect(logged).not.toContain(secret);
    }
  });

  it('6A obligation: the disable command reports work in flight', async () => {
    const { target } = await answered();
    await claimDelivery();
    const [{ revision }] = await db.rows('SELECT revision FROM whatsapp_endpoints WHERE installation_id=$1', [target.installationId]) as [{ revision: string }];
    const reap = setTimeout(() => void expire('whatsapp_deliveries').then(reapLeases), 4000);
    try {
      // The command drains until the send finishes: here, when its lease is reaped.
      const { stdout } = await promisify(execFile)('node_modules/.bin/tsx', ['scripts/whatsapp-endpoint.ts', 'disable', '--organization', String(target.organizationId), '--installation', target.installationId, '--actor', 'operator', '--revision', String(revision)], { env: { ...process.env, NODE_ENV: 'production', DB_USER: process.env.CHAT_FIXTURE_USER }, timeout: 60_000 });

      expect(stdout).toContain('"installationDisabled":true');
    } finally {
      clearTimeout(reap);
    }
  }, 120_000);

  it('6A obligation: the worker sends pending deliveries, and only maintains when not ready', async () => {
    await answered(['one', 'two']);
    const run = async (until: () => Promise<boolean>) => {
      const stop = new AbortController();
      const running = runWorker({ signal: stop.signal, meta: client(), idleMs: 20 });
      try {
        await vi.waitFor(async () => {
          if (!await until()) {
            throw new Error('not yet');
          }
        }, { timeout: 5000 });
      } finally {
        stop.abort();
        await running;
      }
    };
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', undefined);
    await run(async () => lines.some(line => line.includes('whatsapp_maintenance"')));

    expect(lines).toContain('{"event":"whatsapp_transport_not_started"}');
    expect(meta.requests).toHaveLength(0);

    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');
    await run(async () => (await deliveries()).every(row => row.state === 'accepted'));

    expect(meta.requests.map(request => request.body.text.body)).toEqual(['one', 'two']);
  });

  it('w-17 cannot settle, renew or send across tenants', async () => {
    const one = await db.endpoint();
    const two = await db.endpoint({ org: 2 });
    await deliver(one, text(user('tenant'), 'one'));
    const claim = (await claimEvent())!;
    const forged = { ...claim, organizationId: 2, installationId: two.installationId };

    expect(await renewEvent(forged)).toBe(false);
    expect(await settle(forged, ['stolen'])).toBe(false);
    expect(await settle({ ...claim, organizationId: 2 }, ['stolen'])).toBe(false);
    expect(await settle(claim, ['mine'])).toBe(true);

    const send = (await claimDelivery())!;

    expect(await recordOutcome({ ...send, organizationId: 2 }, { kind: 'failed', code: 1 })).toBeNull();
    expect((await deliveries())[0]).toMatchObject({ state: 'sending' });
    await expect(connection.query(`INSERT INTO whatsapp_deliveries(organization_id,installation_id,id,event_id,thread_id,part)
      VALUES(2,$1,gen_random_uuid(),$2,$3,0)`, [two.installationId, claim.eventId, claim.threadId])).rejects.toMatchObject({ code: '23503' });
    await expect(connection.query('TRUNCATE whatsapp_events')).rejects.toMatchObject({ code: '42501' });
    await expect(connection.query('DELETE FROM whatsapp_threads')).rejects.toMatchObject({ code: '42501' });
  });

  it('retention: a stopped or misconfigured worker loses content by age', async () => {
    await answered(['unsent'], 'retain-a');
    const target = await db.endpoint();
    await deliver(target, text(user('retain-b'), 'never claimed'));
    await age('whatsapp_events', 'received_at', '23 hours 1 minute');
    await age('whatsapp_deliveries', 'created_at', '23 hours 1 minute');
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', undefined);
    await secrets.remove('data-keys.json');

    expect(await cleanup()).toMatchObject({ retention: 1, deliveries: 1 });
    expect(lines).toContain('{"event":"whatsapp_key_unavailable"}');
    expect((await events()).map(row => row.held)).toEqual([false, false]);
    expect((await deliveries())[0]).toMatchObject({ state: 'expired', held: false });
  });

  it('retention: claims refuse over-age rows even before any maintenance', async () => {
    await answered(['old'], 'age-a');
    const target = await db.endpoint();
    await deliver(target, text(user('age-b'), 'old'));
    await age('whatsapp_events', 'received_at', '24 hours 1 minute');
    await age('whatsapp_deliveries', 'created_at', '24 hours 1 minute');

    expect(await claimEvent()).toBeNull();
    expect(await claimDelivery()).toBeNull();
  });

  it('w-17 deletes rows after 30 days in any state, and deduplicates until then', async () => {
    const { target, customer } = await answered();
    meta.state.reply = () => ({ status: 500 });
    await sendNext();
    const repeated = text(customer, 'again', 'wamid.dedup');
    await deliver(target, repeated);
    await age('whatsapp_events', 'received_at', '29 days');
    await cleanup();

    expect(await deliver(target, repeated)).toEqual({ duplicate: 1 });

    await age('whatsapp_events', 'received_at', '2 days');

    expect((await cleanup()).deleted).toBeGreaterThanOrEqual(1);
    expect(await deliveries()).toHaveLength(0);
  });

  it('retention: purge refuses while enabled or leased, then leaves no content', async () => {
    await answered(['pending'], 'purge-a');
    const target = await db.endpoint();
    await deliver(target, text(user('purge-b'), 'pending'));
    const claim = await claimDelivery();

    await expect(purge()).rejects.toThrow(/^Refused: 2 enabled endpoints and 1 unexpired leases$/u);

    await db.rows('UPDATE whatsapp_endpoints SET active=false');

    await expect(purge()).rejects.toThrow('Refused: 0 enabled endpoints and 1 unexpired leases');

    await recordOutcome(claim!, { kind: 'put_back', delayMs: 0 });

    expect(await purge()).toEqual({ remaining: 0 });
    expect((await events()).map(row => row.held)).toEqual([false, false]);
    expect((await db.rows('SELECT 1 FROM whatsapp_threads WHERE address IS NOT NULL')).length).toBe(2);
  });

  it('rotation: rekey moves live threads, and the check refuses while an old key is in use', async () => {
    const { target, customer } = await answered();
    await secrets.keys(['k2', 2], ['k1', 1]);

    expect(await rekeyCheck()).toEqual({ threads: 1, events: 1, deliveries: 1 });
    expect(await rekey()).toEqual({ found: 1, failed: 0, left: { threads: 0, events: 1, deliveries: 1 } });

    expect(await sendNext()).toBe('accepted');

    await secrets.keys(['k2', 2]);
    await deliver(target, text(customer, 'after removal'));

    expect(await db.rows('SELECT 1 FROM whatsapp_threads')).toHaveLength(1);
  });

  it.each(['rekey', 'change'] as const)('rotation: concurrent rekey and identity change, %s locking first', async (first) => {
    const target = await db.endpoint();
    const a = user(`race-${first}`);
    await deliver(target, text(a, 'x'));
    await secrets.keys(['k2', 2], ['k1', 1]);
    const holder = await db.holder();
    const operations = {
      rekey: () => rekey(),
      change: () => deliver(target, change(a, { userId: a.userId, waId: '447700944444' })),
    };
    const running: Promise<unknown>[] = [];
    try {
      await holder.query('SELECT 1 FROM whatsapp_threads FOR UPDATE');
      running.push(operations[first]());
      await db.waiting();
      running.push(operations[first === 'rekey' ? 'change' : 'rekey']());
      await vi.waitFor(async () => {
        expect(await db.rows('SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type=\'Lock\'')).toHaveLength(2);
      });
    } finally {
      await holder.end();
    }
    await Promise.all(running);

    expect(await db.rows('SELECT 1 FROM whatsapp_threads WHERE retired_at IS NULL')).toHaveLength(1);

    await deliver(target, text(a, 'y'));

    expect(await db.rows('SELECT 1 FROM whatsapp_threads WHERE retired_at IS NULL')).toHaveLength(1);
  });

  it('runs the one-shot maintenance modes from the command line', async () => {
    const { target } = await answered();
    const run = async (...args: string[]) => {
      try {
        const { stdout, stderr } = await promisify(execFile)('node_modules/.bin/tsx', ['scripts/whatsapp-worker.ts', ...args], { env: { ...process.env, NODE_ENV: 'production' }, timeout: 60_000 });
        return { code: 0, output: `${stdout}${stderr}` };
      } catch (error) {
        const failed = error as { code: number; stdout: string; stderr: string };
        return { code: failed.code, output: `${failed.stdout}${failed.stderr}` };
      }
    };

    expect(await run('--cleanup')).toMatchObject({ code: 0, output: expect.stringContaining('"retention":0') });
    expect(await run('--rekey', '--check')).toMatchObject({ code: 0, output: expect.stringContaining('"threads":0') });
    expect(await run('--purge')).toMatchObject({ code: 1, output: expect.stringContaining('Refused: 1 enabled endpoints') });
    expect(await run('--check')).toMatchObject({ code: 1, output: expect.stringContaining('Usage') });

    await secrets.keys(['k2', 2], ['k1', 1]);

    expect(await run('--rekey', '--check')).toMatchObject({ code: 1, output: expect.stringContaining('"threads":1') });

    await db.rows('UPDATE whatsapp_endpoints SET active=false WHERE installation_id=$1', [target.installationId]);

    expect(await run('--purge')).toMatchObject({ code: 0, output: expect.stringContaining('"remaining":0') });
  }, 120_000);

  describe('6C-2P claim hardening', () => {
    const image = (name: string) => ({ ...text(user(name), 'x'), type: 'image', text: undefined });
    const withoutOldKey = () => secrets.keys(['k2', 2]);
    const rotated = () => secrets.keys(['k2', 2], ['k1', 1]);

    // The reply is sealed under k2; the thread's address stays under k1.
    async function settleUnderNewKey(claim: EventClaim, parts = ['answer']) {
      await rotated();

      expect(await settle(claim, parts)).toBe(true);

      await secrets.keys(['k1', 1]);
    }

    async function whileCapacityIsHeld(work: () => Promise<unknown>) {
      const held = await db.holder();
      let timer: NodeJS.Timeout | undefined;
      try {
        await held.query('SELECT pg_advisory_xact_lock(hashtextextended(\'whatsapp:claim-capacity\', 0))');
        const stillWaiting = new Promise((resolve) => {
          timer = setTimeout(resolve, 9000, 'still waiting');
        });

        await expect(Promise.race([work(), stillWaiting])).rejects.toMatchObject({ code: '55P03' });
      } finally {
        clearTimeout(timer);
        await held.query('ROLLBACK');
        await held.end();
      }
    }

    it('renews a live lease and not a lapsed one', async () => {
      await deliver(await db.endpoint(), text(user('renew'), 'x'));
      const claim = (await claimEvent())!;

      expect(await renewEvent(claim)).toBe(true);

      await expire('whatsapp_events');
      const lease = () => db.rows('SELECT lease_until FROM whatsapp_events');
      const lapsed = await lease();

      expect(await renewEvent(claim)).toBe(false);
      expect(await lease()).toEqual(lapsed);
    });

    it('gives up a claim of an event when the capacity lock is not released', async () => {
      await deliver(await db.endpoint(), text(user('locked'), 'x'));

      await whileCapacityIsHeld(claimEvent);

      expect((await events())[0]).toMatchObject({ state: 'pending', attempts: 0 });
      expect(await claimEvent()).not.toBeNull();
    }, 30_000);

    it('gives up a claim of a delivery when the capacity lock is not released', async () => {
      await answered();

      await whileCapacityIsHeld(claimDelivery);

      expect((await deliveries())[0]).toMatchObject({ state: 'pending', attempts: 0 });
      expect(await claimDelivery()).not.toBeNull();
    }, 30_000);

    it('leaves events on an unconfigured key unclaimed, uncharged and out of the candidate page', async () => {
      const target = await db.endpoint();
      await deliver(target, ...Array.from({ length: 25 }, (_, n) => text(user(`old-key-${n}`), 'x')));
      await withoutOldKey();
      await deliver(target, text(user('new-key'), 'open'));

      expect((await claimEvent())!.content).toEqual({ type: 'text', text: 'open' });
      expect(await claimEvent()).toBeNull();
      expect((await events()).slice(0, 25)).toEqual(Array.from({ length: 25 }, () => expect.objectContaining({ state: 'pending', attempts: 0, held: true })));
    });

    it('still claims events without a key and events under the previous key', async () => {
      const target = await db.endpoint();
      await deliver(target, image('no-content'), text(user('previous'), 'old'));
      await rotated();

      expect((await claimEvent())!.content).toEqual({ type: 'unsupported' });
      expect((await claimEvent())!.content).toEqual({ type: 'text', text: 'old' });
    });

    it('holds a thread behind its sealed event and resumes in order when the key returns', async () => {
      const target = await db.endpoint();
      const customer = user('held-thread');
      await deliver(target, text(customer, 'first'));
      await rotated(); // the previous digest key still finds the thread; the content is sealed under k2
      await deliver(target, text(customer, 'second'));
      await withoutOldKey();

      expect(await claimEvent()).toBeNull();
      expect((await events()).map(row => row.attempts)).toEqual([0, 0]);

      await rotated();
      const first = (await claimEvent())!;

      expect(first.content).toEqual({ type: 'text', text: 'first' });
      expect(await settle(first, [])).toBe(true);
      expect((await claimEvent())!.content).toEqual({ type: 'text', text: 'second' });
    });

    it('leaves a delivery with an unconfigured content key, and its thread, waiting in order', async () => {
      const target = await db.endpoint();
      const customer = user('sealed-reply');
      await deliver(target, text(customer, 'a'), text(customer, 'b'));
      await settleUnderNewKey((await claimEvent())!, ['first']);

      expect(await settle((await claimEvent())!, ['second'])).toBe(true);

      await answered(['other'], 'other-thread');

      expect((await claimDelivery())).not.toBeNull();
      expect(await claimDelivery()).toBeNull();
      expect((await deliveries()).map(row => row.attempts)).toEqual([0, 0, 0]);
      expect((await deliveries()).map(row => row.state)).toEqual(['pending', 'pending', 'sending']);

      await rotated();

      expect(await sendNext()).toBe('accepted');
      expect(await sendNext()).toBe('accepted');
      expect(meta.requests.map(request => request.body.text.body)).toEqual(['first', 'second']);
    });

    it('leaves a delivery whose thread address key is unconfigured unclaimed and uncharged', async () => {
      await deliver(await db.endpoint(), text(user('sealed-address'), 'x'));
      await settleUnderNewKey((await claimEvent())!);
      await withoutOldKey();

      expect(await claimDelivery()).toBeNull();
      expect((await deliveries())[0]).toMatchObject({ state: 'pending', attempts: 0 });

      await rotated();

      expect(await claimDelivery()).not.toBeNull();
    });

    it('does not let sealed deliveries fill the candidate page', async () => {
      const target = await db.endpoint();
      await deliver(target, ...Array.from({ length: 25 }, (_, n) => text(user(`sealed-send-${n}`), 'x')));
      for (let n = 0; n < 25; n += 1) {
        await settleUnderNewKey((await claimEvent())!);
      }
      await deliver(target, text(user('readable-send'), 'x'));

      expect(await settle((await claimEvent())!, ['answer'])).toBe(true);
      expect(await claimDelivery()).not.toBeNull();
      expect(await claimDelivery()).toBeNull();
    }, 30_000);

    it('reports what is waiting for a key from cleanup', async () => {
      const target = await db.endpoint();
      await deliver(target, text(user('waiting-send'), 'x'));
      await settleUnderNewKey((await claimEvent())!);
      await withoutOldKey();
      await cleanup();

      expect(lines).toContain('{"event":"whatsapp_key_unconfigured","events":0,"deliveries":1}');

      await secrets.keys(['k1', 1]);
      await deliver(target, text(user('waiting-event'), 'x'));
      await withoutOldKey();
      await cleanup();

      expect(lines).toContain('{"event":"whatsapp_key_unconfigured","events":1,"deliveries":1}');
    });

    it('charges a bounded retry for a corrupted reply under a configured key', async () => {
      await answered();
      await db.rows('UPDATE whatsapp_deliveries SET content=content || decode(\'00\', \'hex\')');

      expect(await sendNext()).toBe('pending');
      expect((await deliveries())[0]).toMatchObject({ state: 'pending', attempts: 1 });
      expect(lines).toContain('{"event":"whatsapp_send_unreadable"}');
      expect(meta.requests).toHaveLength(0);
    });
  });
});
