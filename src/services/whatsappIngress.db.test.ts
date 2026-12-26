import { Buffer } from 'node:buffer';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { connection } from '@/libs/DB';

import { ACCESS_TOKEN, APP_SECRET, captureConsole, change, database, entry, isolated, payload, post, secretDirectory, status, text, user, VERIFY_TOKEN } from './whatsapp.fixtures';
import { ingest, LIMITS } from './whatsappIngress';
import { claimDelivery, claimEvent, releaseEvent, renewEvent, settleEvent } from './whatsappQueue';
import * as whatsappSecrets from './whatsappSecrets';

const { addressAad, dataKeys, decrypt, digests } = whatsappSecrets;

describe.skipIf(!isolated)('whatsApp ingress on PostgreSQL', () => {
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
    await secrets.keys(['k1', 1]);
    await db.clear();
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db?.operator.end();
  });

  type Target = Awaited<ReturnType<ReturnType<typeof database>['endpoint']>>;
  const deliver = (target: Target, ...messages: unknown[]) => ingest(target.appRef, payload(entry(target, { messages })));
  const events = (target: Target) => db.rows(`SELECT e.id, e.thread_id AS thread, e.kind, e.state, e.outcome, e.content IS NOT NULL AS held, e.seq::int
    FROM whatsapp_events e WHERE installation_id=$1 ORDER BY seq`, [target.installationId]);
  const threads = (target: Target) => db.rows('SELECT * FROM whatsapp_threads WHERE installation_id=$1 ORDER BY created_at, id', [target.installationId]);
  // The live thread of a user, under any configured key, with its decrypted address.
  async function live(target: Target, userId: string) {
    const keys = await dataKeys();
    const found = await db.rows('SELECT * FROM whatsapp_threads WHERE installation_id=$1 AND user_digest=ANY($2) AND retired_at IS NULL', [target.installationId, digests(keys, target, 'user', userId)]);

    expect(found.length).toBeLessThanOrEqual(1);

    const row = found[0];
    return row && { ...row, address: JSON.parse(decrypt(keys.content, row.address_key_id, addressAad(target, row.user_digest), row.address)) };
  }
  const states = async (target: Target) => (await events(target)).map(event => `${event.kind === 'message' ? 'm' : 'c'}:${event.state}${event.outcome ? `:${event.outcome}` : ''}`);
  async function settle(claim: NonNullable<Awaited<ReturnType<typeof claimEvent>>>, parts: string[]) {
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

  it('W-03 keeps rows inside the endpoint resolved by app, account and number', async () => {
    const one = await db.endpoint({ org: 1 });
    const two = await db.endpoint({ org: 2 });
    const disabled = await db.endpoint({ org: 2, active: false });
    const foreignApp = await db.endpoint({ org: 2, app: 'other' });
    const same = user('same');

    expect(await post(payload(
      entry(one, { messages: [text(same, 'for one')] }),
      entry(two, { messages: [text(same, 'for two')] }),
      entry({ ...one, wabaId: '901' }, { messages: [text(same, 'wrong account')] }),
      entry(disabled, { messages: [text(same, 'disabled')] }),
      entry(foreignApp, { messages: [text(same, 'other app')] }),
    ))).toBe(200);

    expect((await db.rows('SELECT organization_id AS org, installation_id AS id FROM whatsapp_events ORDER BY 1'))).toEqual([
      { org: 1, id: one.installationId },
      { org: 2, id: two.installationId },
    ]);
    expect(new Set((await db.rows('SELECT user_digest FROM whatsapp_threads')).map(row => row.user_digest)).size).toBe(2);
    expect(lines).toContain('{"event":"whatsapp_ingress","discarded":3}');
  });

  it('W-04 stores one event for duplicate and concurrent requests', async () => {
    const target = await db.endpoint();
    const body = payload(entry(target, { messages: [text(user('dup'), 'once', 'wamid.dup')] }));

    expect(await Promise.all([post(body), post(body), post(body), post(body)])).toEqual([200, 200, 200, 200]);
    expect(await post(body)).toBe(200);
    expect(await events(target)).toHaveLength(1);
    expect(await threads(target)).toHaveLength(1);
  });

  it('W-04 never answers 200 before the commit', async () => {
    const target = await db.endpoint();
    const body = payload(entry(target, { messages: [text(user('commit'), 'kept')] }));
    await db.rows(`CREATE FUNCTION public.refuse_commit() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''refused at commit''; END'`);
    await db.rows('CREATE CONSTRAINT TRIGGER refuse_commit AFTER INSERT ON whatsapp_events DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.refuse_commit()');
    try {
      expect(await post(body)).toBe(500);
      expect(await events(target)).toHaveLength(0);
      expect(await threads(target)).toHaveLength(0);
      expect(lines).toContain('{"event":"whatsapp_webhook_failed","code":"P0001"}');
    } finally {
      await db.rows('DROP TRIGGER refuse_commit ON whatsapp_events');
      await db.rows('DROP FUNCTION public.refuse_commit()');
    }

    expect(await post(body)).toBe(200);
    expect(await events(target)).toHaveLength(1);
  });

  it('W-04 accepts a message while a worker holds the thread lock', async () => {
    const target = await db.endpoint();
    const a = user('held');
    await deliver(target, text(a, 'first'));
    const holder = await db.holder();
    try {
      await holder.query('SELECT 1 FROM whatsapp_threads WHERE installation_id=$1 FOR NO KEY UPDATE', [target.installationId]);
      await deliver(target, text(a, 'second'));

      expect(await states(target)).toEqual(['m:pending', 'm:pending']);
    } finally {
      await holder.end();
    }
  });

  it('stores unsupported and over-length messages without content and applies limits', async () => {
    const target = await db.endpoint();
    const a = user('limits');
    await deliver(target, { ...text(a, 'x'), type: 'image', text: undefined }, text(a, 'y'.repeat(LIMITS.text + 1)), text(a, 'old', 'wamid.old', 25));

    expect((await events(target)).map(event => [event.state, event.outcome, event.held])).toEqual([
      ['pending', null, false],
      ['pending', null, false],
      ['expired', 'window_closed', false],
    ]);

    await deliver(target, ...Array.from({ length: LIMITS.perThread }, (_, index) => text(a, `n${index}`)));

    expect((await events(target)).at(-1)).toMatchObject({ state: 'expired', outcome: 'rate_limited', held: false });
    expect(await deliver(target, { id: 'wamid.anonymous', timestamp: '1', type: 'text', text: { body: 'x' } })).toEqual({ no_user_id: 1 });
  });

  it('§6.5.4 applies A to B to A, leaving one live thread per user', async () => {
    const target = await db.endpoint();
    const a = user('chain-a');
    const b = user('chain-b');
    await deliver(target, text(a, 'one'));
    await deliver(target, change(a, b));
    await deliver(target, text(b, 'two'));
    await deliver(target, change(b, a));
    await deliver(target, text(a, 'three'));

    expect(await states(target)).toEqual(['m:expired:thread_retired', 'c:done', 'm:expired:thread_retired', 'c:done', 'm:pending']);

    const all = await threads(target);

    expect(all).toHaveLength(3);
    expect(all.filter(row => !row.retired_at)).toHaveLength(1);
    expect(all.filter(row => row.retired_at).map(row => [row.address, row.address_key_id])).toEqual([[null, null], [null, null]]);
    expect((await live(target, a.userId))!.address).toEqual({ userId: a.userId, waId: a.waId });
    expect(await live(target, b.userId)).toBeUndefined();
  });

  it.each([false, true])('§6.5.4 handles B to C received before A to B (B thread: %s)', async (withB) => {
    const target = await db.endpoint();
    const [a, b, c] = [user(`o-a${withB}`), user(`o-b${withB}`), user(`o-c${withB}`)];
    await deliver(target, text(a, 'from a'));
    if (withB) {
      await deliver(target, text(b, 'from b'));
    }
    await deliver(target, change(b, c));

    expect(Boolean(await live(target, c.userId))).toBe(withB);

    await deliver(target, change(a, b));

    expect(await live(target, a.userId)).toBeUndefined();
    expect(await live(target, b.userId)).toBeDefined();

    await deliver(target, text(c, 'from c'));

    expect(await live(target, c.userId)).toBeDefined();
    expect((await threads(target)).filter(row => !row.retired_at)).toHaveLength(2);
  });

  it('§6.5.4 applies a number change even over every limit and more than a day old', async () => {
    const target = await db.endpoint();
    const a = user('number');
    const moved = { userId: a.userId, waId: '447700911111' };
    await deliver(target, text(a, 'seed'));
    await deliver(target, ...Array.from({ length: LIMITS.perThread }, (_, index) => text(a, `n${index}`)));
    const [before] = await threads(target);
    await db.rows(`INSERT INTO whatsapp_events(organization_id,installation_id,id,thread_id,message_digest,digest_key_id,kind,content_type,sent_at,state)
      SELECT organization_id,installation_id,gen_random_uuid(),id,'filler'||n,'k1','message','unsupported',now(),'pending'
      FROM whatsapp_threads, generate_series(1,$2) n WHERE installation_id=$1`, [target.installationId, LIMITS.endpointBacklog]);
    await deliver(target, change(a, moved, 'wamid.move', 30));
    const after = await live(target, a.userId);

    expect(after!.id).not.toBe(before!.id);
    expect([after!.user_digest, after!.digest_key_id]).toEqual([before!.user_digest, before!.digest_key_id]);
    expect(after!.address).toEqual(moved);
    expect(await db.rows('SELECT DISTINCT state FROM whatsapp_events WHERE thread_id=$1 AND kind=\'message\'', [before!.id])).toEqual([{ state: 'expired' }]);
    expect(await db.rows('SELECT state FROM whatsapp_events WHERE thread_id=$1 AND kind=\'identity_change\'', [before!.id])).toEqual([{ state: 'done' }]);
  });

  it('§6.5.4 never reapplies a redelivered change: duplicate, concurrent or stale', async () => {
    const target = await db.endpoint();
    const [a, b] = [user('re-a'), user('re-b')];
    await deliver(target, text(a, 'hello'));
    const first = change(a, b, 'wamid.change-1');
    const body = payload(entry(target, { messages: [first] }));

    expect(await Promise.all([post(body), post(body), post(body)])).toEqual([200, 200, 200]);
    expect((await events(target)).filter(event => event.kind === 'identity_change')).toHaveLength(1);
    expect(await threads(target)).toHaveLength(2);

    await deliver(target, change(b, a, 'wamid.change-2'));
    const current = await live(target, a.userId);
    await deliver(target, first);

    expect((await live(target, a.userId))!.id).toBe(current!.id);
    expect(await threads(target)).toHaveLength(3);
  });

  it('§6.5.4 processes one request in payload order', async () => {
    const target = await db.endpoint();
    const a = user('batch-a');
    const b = user('batch-b');
    const moved = { userId: a.userId, waId: '447700922222' };
    await deliver(target, text(a, 'before'), change(a, moved), text(moved, 'after'));

    expect(await states(target)).toEqual(['m:expired:thread_retired', 'c:done', 'm:pending']);
    expect((await events(target))[2]!.thread).toBe((await live(target, a.userId))!.id);

    await deliver(target, text(moved, 'still before'), change(moved, b), text(b, 'on b'));

    expect((await events(target)).at(-1)!.thread).toBe((await live(target, b.userId))!.id);
    expect((await states(target)).slice(2)).toEqual(['m:expired:thread_retired', 'm:expired:thread_retired', 'c:done', 'm:pending']);
  });

  it('§6.5.4 stores nothing of a request that fails after the retire', async () => {
    const target = await db.endpoint();
    const [a, b] = [user('fail-a'), user('fail-b')];
    await deliver(target, text(a, 'kept'));
    const before = { events: await events(target), threads: await threads(target) };
    await db.rows(`CREATE FUNCTION public.refuse_change() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN IF NEW.kind=''identity_change'' THEN RAISE EXCEPTION ''injected''; END IF; RETURN NEW; END'`);
    await db.rows('CREATE TRIGGER refuse_change BEFORE INSERT ON whatsapp_events FOR EACH ROW EXECUTE FUNCTION public.refuse_change()');
    try {
      await expect(deliver(target, text(a, 'same request'), change(a, b), text(b, 'later'))).rejects.toThrow('injected');
      expect({ events: await events(target), threads: await threads(target) }).toEqual(before);
    } finally {
      await db.rows('DROP TRIGGER refuse_change ON whatsapp_events');
      await db.rows('DROP FUNCTION public.refuse_change()');
    }
  });

  it('§6.5.4 gives up after lock_timeout, and the redelivery expires what committed meanwhile', async () => {
    const target = await db.endpoint();
    const [a, b] = [user('lock-a'), user('lock-b')];
    await deliver(target, text(a, 'first'));
    const request = payload(entry(target, { messages: [change(a, b, 'wamid.locked')] }));
    const holder = await db.holder();
    try {
      await holder.query('SELECT 1 FROM whatsapp_threads WHERE installation_id=$1 FOR NO KEY UPDATE', [target.installationId]);

      expect(await post(request)).toBe(500);
      expect(lines).toContain('{"event":"whatsapp_identity_change_deferred"}');
      expect(await states(target)).toEqual(['m:pending']);
      expect(await threads(target)).toHaveLength(1);

      await deliver(target, text(a, 'meanwhile'));
    } finally {
      await holder.end();
    }

    expect(await post(request)).toBe(200);
    expect(await states(target)).toEqual(['m:expired:thread_retired', 'm:expired:thread_retired', 'c:done']);
  });

  it('§6.5.4 signals no deferred change for a lock timeout without one', async () => {
    const target = await db.endpoint();
    const holder = await db.holder();
    try {
      await holder.query('LOCK TABLE whatsapp_events IN ACCESS EXCLUSIVE MODE');

      await expect(ingest('main', payload(entry(target, { messages: [text(user('plain'), 'x')] })), { lockTimeoutMs: 100 })).rejects.toMatchObject({ code: '55P03' });
    } finally {
      await holder.end();
    }

    expect(lines.join('\n')).not.toContain('identity_change_deferred');
  });

  it('§6.5.4 bounds the wait for a user\'s advisory lock by lock_timeout', async () => {
    const target = await db.endpoint();
    const customer = user('advisory');
    const [userDigest] = digests(await dataKeys(), target, 'user', customer.userId);
    const holder = await db.holder();
    try {
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`whatsapp:${userDigest}`]);

      await expect(ingest('main', payload(entry(target, { messages: [text(customer, 'x')] })), { lockTimeoutMs: 100 })).rejects.toMatchObject({ code: '55P03' });
    } finally {
      await holder.end();
    }

    expect(await events(target)).toEqual([]);
  });

  it('§6.5.4 reads the data keys once for a request of many items', async () => {
    const target = await db.endpoint();
    const [a, b] = [user('once-a'), user('once-b')];
    await deliver(target, text(a, 'first'));
    const read = vi.spyOn(whatsappSecrets, 'dataKeys');
    try {
      await ingest(target.appRef, payload(entry(target, { messages: [text(a, 'second'), change(a, b), text(b, 'third')], statuses: [status('wamid.none', 'read')] })));

      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      read.mockRestore();
    }
  });

  it('§6.5.4 retires a claimed event: no renew, no settle, no return to pending', async () => {
    const target = await db.endpoint();
    const [a, b] = [user('claim-a'), user('claim-b')];
    await deliver(target, text(a, 'claimed'));
    const claim = await claimEvent();

    expect(claim!.content).toEqual({ type: 'text', text: 'claimed' });

    await deliver(target, change(a, b));

    expect(await renewEvent(claim!)).toBe(false);
    expect(await settle(claim!, ['reply'])).toBe(false);

    await releaseEvent(claim!, 0);

    expect(await states(target)).toEqual(['m:expired:thread_retired', 'c:done']);
    expect(await db.rows('SELECT 1 FROM whatsapp_deliveries')).toHaveLength(0);
  });

  it('§6.5.4 cannot interleave a change with a settlement holding the thread lock', async () => {
    const target = await db.endpoint();
    const [a, b] = [user('turn-a'), user('turn-b')];
    await deliver(target, text(a, 'turn'));
    const claim = await claimEvent();
    const tx = await connection.connect();
    try {
      await tx.query('BEGIN');

      expect(await settleEvent(tx, claim!, { parts: ['answer'], outcome: 'replied' })).toBe(true);

      const changing = deliver(target, change(a, b));
      await db.waiting();
      await tx.query('COMMIT');
      await changing;
    } finally {
      tx.release();
    }

    expect(await db.rows('SELECT state, content IS NULL AS gone FROM whatsapp_deliveries')).toEqual([{ state: 'expired', gone: true }]);
    expect(await claimDelivery()).toBeNull();
  });

  it('w-17 leaves no token, secret, address, text or message id in clear columns or logs', async () => {
    const target = await db.endpoint();
    const a = user('privacy');
    await deliver(target, text(a, 'private words', 'wamid.private'));
    const claim = await claimEvent();
    await settle(claim!, ['private answer']);
    await ingest('main', payload(entry(target, { statuses: [status('wamid.foreign', 'read')] })));
    await post(payload(entry(target, { messages: [text(a, 'private words', 'wamid.private')] })), { secret: 'forged' });
    const stored = JSON.stringify(await db.rows(`SELECT (SELECT json_agg(t::text) FROM whatsapp_threads t) AS t,
      (SELECT json_agg(e::text) FROM whatsapp_events e) AS e, (SELECT json_agg(d::text) FROM whatsapp_deliveries d) AS d`));
    const everything = `${stored}\n${lines.join('\n')}`;

    for (const secret of [ACCESS_TOKEN, APP_SECRET, VERIFY_TOKEN, a.userId, a.waId!, 'private words', 'private answer', 'wamid.private']) {
      expect(everything).not.toContain(secret);
      expect(everything).not.toContain(Buffer.from(secret).toString('hex'));
    }
  });

  it('rotation: mixed-key processes keep one thread and no duplicate', async () => {
    const target = await db.endpoint();
    const a = user('mixed');
    await deliver(target, text(a, 'on k1', 'wamid.k1'));
    // Phase A: the new key is readable everywhere; some processes still write with k1.
    await secrets.keys(['k1', 1], ['k2', 2]);
    await deliver(target, text(a, 'on k1', 'wamid.k1'), text(a, 'phase a', 'wamid.a'));
    // Phase B: k2 is current.
    await secrets.keys(['k2', 2], ['k1', 1]);
    await deliver(target, text(a, 'on k1', 'wamid.k1'), text(a, 'phase a', 'wamid.a'), text(a, 'phase b', 'wamid.b'));

    expect(await events(target)).toHaveLength(3);
    expect(await threads(target)).toHaveLength(1);
  });

  it('rotation: a same-id successor keeps the old digest and is found with the other key current', async () => {
    const target = await db.endpoint();
    const [a, b] = [user('succ-a'), user('succ-b')];
    await deliver(target, text(a, 'x'));
    await secrets.keys(['k2', 2], ['k1', 1]);
    await deliver(target, change(a, { userId: a.userId, waId: '447700933333' }), text(a, 'y'));

    expect((await live(target, a.userId))!.digest_key_id).toBe('k1');
    expect(await threads(target)).toHaveLength(2);

    // B's thread is under the other key than the one current when the change arrives.
    await secrets.keys(['k1', 1], ['k2', 2]);
    await deliver(target, text(b, 'on k1'));
    await secrets.keys(['k2', 2], ['k1', 1]);
    const existing = await live(target, b.userId);
    await deliver(target, change(a, b));

    expect((await live(target, b.userId))!.id).toBe(existing!.id);
    expect((await threads(target)).filter(row => !row.retired_at)).toHaveLength(1);
  });

  it('6C-2 starts a successor when a later message of the same user carries another number', async () => {
    const target = await db.endpoint();
    const a = user('renumbered');
    const moved = { userId: a.userId, waId: '447700900999' };
    await deliver(target, text(a, 'first', 'wamid.n1', 2));
    const before = (await live(target, a.userId))!;

    // Absent, or older than the stored address: never a change.
    await deliver(target, text({ userId: a.userId }, 'no number', 'wamid.n2'), text(moved, 'late', 'wamid.n3', 3));

    expect((await live(target, a.userId))!.id).toBe(before.id);

    await deliver(target, text(moved, 'from the new number', 'wamid.n4'));
    const after = (await live(target, a.userId))!;

    expect(after.id).not.toBe(before.id);
    expect(after.address).toEqual(moved);
    expect((await threads(target)).filter(row => !row.retired_at)).toHaveLength(1);

    // A redelivery, and a late message from the old number, change nothing.
    await deliver(target, text(moved, 'from the new number', 'wamid.n4'), text(a, 'late old number', 'wamid.n5', 1));

    expect((await live(target, a.userId))!.id).toBe(after.id);
    expect((await events(target)).filter(event => event.thread === after.id)).toHaveLength(2);
  });

  it('6C-2 refuses the request when the stored address cannot be read, and takes it on redelivery', async () => {
    const target = await db.endpoint();
    const a = user('unreadable');
    await deliver(target, text(a, 'first', 'wamid.u1', 2));
    const { address } = (await live(target, a.userId))! as unknown as { address: unknown };
    const [row] = await db.rows('SELECT address FROM whatsapp_threads WHERE installation_id=$1', [target.installationId]);
    await db.rows('UPDATE whatsapp_threads SET address=$2 WHERE installation_id=$1', [target.installationId, Buffer.alloc(40)]);
    const next = text({ userId: a.userId, waId: '447700900998' }, 'second', 'wamid.u2');

    await expect(deliver(target, next)).rejects.toThrow();
    expect(lines.join('\n')).toContain('whatsapp_address_unreadable');
    expect(await events(target)).toHaveLength(1);

    await db.rows('UPDATE whatsapp_threads SET address=$2 WHERE installation_id=$1', [target.installationId, row!.address]);
    await deliver(target, next);

    expect(await events(target)).toHaveLength(2);
    expect((await live(target, a.userId))!.address).not.toEqual(address);
  });

  it('6C-2 counts an unrecognised system message and stores nothing', async () => {
    const target = await db.endpoint();
    await deliver(target, { ...text(user('system'), 'x'), type: 'system', text: undefined, system: { type: 'something_new' } });

    expect(await events(target)).toEqual([]);
    expect(await threads(target)).toEqual([]);
    expect(lines.join('\n')).toContain('system_unrecognized');
  });
});
