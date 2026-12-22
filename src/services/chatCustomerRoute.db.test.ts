import { Buffer } from 'node:buffer';
import { createSign, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';

import { NextRequest } from 'next/server';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { POST } from '@/app/api/chat/route';
import { connection } from '@/libs/DB';

import { setOperator } from './chatOperators';
import { eraseCustomerIdentity, establishBinding, findBinding, lockAccount, revokeBinding } from './customerBinding';

// ADR-011 D05-A.1 / A02 runtime: /api/chat customer actions against isolated Commerce and Core. Every Clerk
// Backend call is a stub: no provider request is made.
const { auth, orgList, userList, updateUser } = vi.hoisted(() => ({ auth: vi.fn(), orgList: vi.fn(), userList: vi.fn(), updateUser: vi.fn() }));
vi.mock('@clerk/nextjs/server', async original => ({
  ...await original<typeof import('@clerk/nextjs/server')>(),
  auth,
  clerkClient: async () => ({ organizations: { getOrganizationMembershipList: orgList }, users: { getOrganizationMembershipList: userList, updateUser } }),
}));

const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1' && process.env.DB_NAME === 'dialogcart_test_chat'
  && process.env.DB_HOST?.startsWith('/') && process.env.CHAT_FIXTURE_USER
  && /^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.CORE_BASE_URL ?? '') && process.env.DIALOGCART_LOCAL_CHAT_ORG === '1' && process.env.DIALOGCART_LOCAL_DEVELOPMENT === '1';
const fixture = { host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.CHAT_FIXTURE_USER };
const core = new Client({ ...fixture, database: 'dialogcart_core' });
const observer = new Client({ ...fixture, database: 'dialogcart_test_chat' });

const own = 'https://chat.example.org';
const origin = 'https://shop.example.net';
const site = { installation: randomUUID(), origin };
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
const none = { reply: false, triage: false, history: false, reassign: false, customer_identity: false };

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
function jwt(sub: string, sid: string, change: Record<string, unknown> = {}, key = keys.privateKey) {
  const now = Math.floor(Date.now() / 1000);
  const body = `${encode({ alg: 'RS256', typ: 'JWT', kid: 'ins_test' })}.${encode({ sub, sid, azp: own, iss: 'https://clerk.example.org', iat: now - 1, nbf: now - 1, exp: now + 60, ...change })}`;
  return `${body}.${createSign('RSA-SHA256').update(body).sign(key).toString('base64url')}`;
}

const name = (slot: string) => `__Host-dc-${site.installation}-${slot}`;
function post(body: object, options: { slot?: string; token?: string; bearer?: string; from?: string } = {}, route = POST) {
  const cookie = options.slot && options.token ? `${name(options.slot)}=${options.token}` : '';
  return route(new NextRequest(`${own}/api/chat`, {
    method: 'POST',
    body: JSON.stringify({ ...site, ...(options.slot ? { slot: options.slot } : {}), ...body }),
    headers: {
      'content-type': 'application/json',
      'sec-fetch-site': 'same-origin',
      'origin': options.from ?? own,
      cookie,
      ...(options.bearer ? { authorization: `Bearer ${options.bearer}` } : {}),
    },
  }));
}
const issued = (response: Response) => /^[^=]+=([0-9a-f]{64});/.exec(response.headers.get('set-cookie') ?? '')?.[1];

async function visitor(seed = true) {
  const slot = randomUUID();
  const response = await post({ action: 'issue', consent: true }, { slot });

  expect(response.status).toBe(200);

  const token = issued(response)!;
  const grant = (await observer.query('SELECT conversation_id,actor_id FROM chat_visitor_grants WHERE installation_id=$1 ORDER BY issued_at DESC LIMIT 1', [site.installation])).rows[0];
  const ids = [grant.conversation_id, grant.actor_id];
  if (!seed) {
    // An empty chat: Core creates the conversation with the first message.
    return { slot, token, actor: grant.actor_id as string, ids };
  }
  await core.query('INSERT INTO core_state.conversations(organization_id,conversation_id,last_ordinal,ownership_revision) VALUES(1,$1,1,3)', [ids[0]]);
  await core.query(`INSERT INTO core_state.conversation_actors(organization_id,conversation_id,actor_id,kind,expires_at)
    VALUES (1,$1,$2,'visitor',now()+interval '1 hour')`, ids);
  await core.query(`INSERT INTO core_state.conversation_messages
    (organization_id,conversation_id,actor_id,retry_id,ordinal,body,request_digest,expires_at)
    VALUES (1,$1,$2,$2,1,'ordinary',decode(repeat('00',32),'hex'),now()+interval '1 day')`, ids);
  return { slot, token, actor: grant.actor_id as string };
}

// Sign-in identification needs only the site: no slot, cookie or conversation.
const identify = (bearer?: string) => post({ action: 'customer-identify' }, { bearer });
const fresh = () => `user_${randomBytes(6).toString('hex')}`;
const calls = () => ({ memberships: userList.mock.calls.length, restricted: updateUser.mock.calls.length });

async function boundSubject() {
  const subject = fresh();

  expect((await identify(jwt(subject, `sess_${randomUUID()}`))).status).toBe(200);

  return { subject, bindingId: (await findBinding(1, 'clerk', subject))! };
}

const revoked = async (actor: string) => (await observer.query('SELECT revoked_at IS NOT NULL AS r FROM chat_visitor_grants WHERE actor_id=$1', [actor])).rows[0].r;

beforeAll(async () => {
  await core.connect();
  await observer.connect();
  vi.stubEnv('CHAT_COMMERCE_ORIGIN', own);
  vi.stubEnv('CHAT_INSTALL_ORIGINS', origin);
  vi.stubEnv('CLERK_JWT_KEY', keys.publicKey.export({ type: 'spki', format: 'pem' }).toString());
  vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1');
  vi.stubEnv('CUSTOMER_IDENTITY_KEY_ID', 'k1');
  vi.stubEnv('CUSTOMER_IDENTITY_DIGEST_KEY', randomBytes(32).toString('base64url'));
  // An installation verified earlier. verified_at=now() would race the wall clock: a host time
  // step back makes clock_timestamp() < verified_at and every issue is denied until it catches up.
  await observer.query('INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at) VALUES (1,$1,$2,true,now()-interval \'1 hour\')', [site.installation, origin]);
  await observer.query('UPDATE organizations SET clerk_org_id=CASE WHEN id=1 THEN \'one\' ELSE \'two\' END');
  await observer.query('INSERT INTO organization_members(organization_id,clerk_user_id,role) VALUES(1,\'owner\',\'owner\')');
  const current = [
    { id: 'a', organization: { id: 'one' }, role: 'org:admin', publicUserData: { userId: 'owner' } },
    { id: 's', organization: { id: 'one' }, role: 'org:member', publicUserData: { userId: 'staff' } },
  ];
  orgList.mockImplementation(({ userId, offset }: { userId?: string[]; offset: number }) => {
    const data = current.filter(item => !userId || userId.includes(item.publicUserData.userId));
    return { data: data.slice(offset, offset + 1), totalCount: data.length };
  });
  userList.mockImplementation(({ userId }: { userId: string }) => userId.startsWith('clerkstaff_')
    ? { data: [{ organization: { id: 'one' } }], totalCount: 1 }
    : { data: [], totalCount: 0 });
  auth.mockResolvedValue({ orgId: 'one', userId: 'owner', orgRole: 'org:admin' });
  await setOperator({ orgId: 'one', actor: 'owner', user: 'staff', membership: 's', revision: null, rights: { ...none, customer_identity: true } });
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await observer.query('DELETE FROM chat_operator_access WHERE organization_id=1');
  await observer.query('DELETE FROM organization_members WHERE organization_id=1 AND clerk_user_id=\'owner\'');
  await core.end();
  await observer.end();
});

it.skipIf(!isolated)('opens on first issue, identifies without a chat, upgrades on explicit use, reads verified history, shares the slot and ends', async () => {
  expect((await observer.query('SELECT 1 FROM chat_visitor_grants WHERE organization_id=1')).rowCount).toBe(0);

  const fetcher = vi.spyOn(globalThis, 'fetch');
  const v = await visitor();
  const subject = `user_${randomBytes(6).toString('hex')}`;
  const session = `sess_${randomUUID()}`;
  const bearer = jwt(subject, session);

  // Signed in but not identified for this business: the chat stays anonymous.
  expect(await (await post({ action: 'customer-start' }, { ...v, bearer })).json()).toEqual({ customer: false });

  const before = calls();
  const operatorCalls = orgList.mock.calls.length;
  const customers = (await observer.query('SELECT count(*)::int AS n FROM customers')).rows[0].n;

  // Identification needs no conversation and no Commerce customer: one membership read and one restriction.
  expect((await identify(bearer)).status).toBe(200);
  expect(calls()).toEqual({ memberships: before.memberships + 1, restricted: before.restricted + 1 });
  expect(updateUser).toHaveBeenLastCalledWith(subject, { createOrganizationEnabled: false, publicMetadata: { dialogcartAccount: 'customer' } });
  expect(orgList.mock.calls.length).toBe(operatorCalls);
  expect((await observer.query('SELECT count(*)::int AS n FROM customers')).rows[0].n).toBe(customers);
  expect(await revoked(v.actor)).toBe(false);

  // Identifying again with a binding costs no Clerk call.
  expect((await identify(jwt(subject, `sess_${randomUUID()}`))).status).toBe(200);
  expect(calls()).toEqual({ memberships: before.memberships + 1, restricted: before.restricted + 1 });

  const started = await post({ action: 'customer-start' }, { ...v, bearer });

  expect(await started.json()).toEqual({ customer: true });
  // Explicit use for this chat re-checks memberships: one counted call.
  expect(calls()).toEqual({ memberships: before.memberships + 2, restricted: before.restricted + 1 });
  expect(fetcher).not.toHaveBeenCalled();

  fetcher.mockRestore();
  const successor = issued(started)!;

  expect(successor).not.toBe(v.token);
  // Old-token replay is denied on both history paths; the successor is not an anonymous credential.
  expect((await post({ action: 'history', revision: null, after: 0, read: null }, v)).status).toBe(403);
  expect((await post({ action: 'customer-history', revision: null, after: 0 }, { ...v, bearer })).status).toBe(403);
  expect((await post({ action: 'history', revision: null, after: 0, read: null }, { slot: v.slot, token: successor })).status).toBe(403);

  const page = await post({ action: 'customer-history', revision: null, after: 0 }, { slot: v.slot, token: successor, bearer: jwt(subject, session) });

  expect(page.status).toBe(200);
  expect(await page.json()).toMatchObject({ revision: 3, messages: [{ ordinal: 1, kind: 'visitor', body: 'ordinary' }] });

  // A second tab on the same slot and session shares the generation without another upgrade.
  const shared = await post({ action: 'customer-start' }, { slot: v.slot, token: successor, bearer });

  expect(await shared.json()).toEqual({ customer: true });
  expect(shared.headers.get('set-cookie')).toBeNull();
  // Another session of the same account cannot take over the slot.
  expect((await post({ action: 'customer-start' }, { slot: v.slot, token: successor, bearer: jwt(subject, `sess_${randomUUID()}`) })).status).toBe(403);
  expect((await post({ action: 'customer-history', revision: null, after: 0 }, { slot: v.slot, token: successor, bearer: jwt(subject, `sess_${randomUUID()}`) })).status).toBe(403);

  const ended = await post({ action: 'customer-end' }, { slot: v.slot, token: successor });

  expect(ended.status).toBe(200);
  expect(ended.headers.get('set-cookie')?.toLowerCase()).toContain('max-age=0');
  expect(await revoked(v.actor)).toBe(true);
  expect((await post({ action: 'customer-history', revision: null, after: 0 }, { slot: v.slot, token: successor, bearer })).status).toBe(403);
  expect((await observer.query('SELECT action FROM audit_logs WHERE metadata->>\'actor\'=$1 ORDER BY id', [v.actor])).rows.map(r => r.action))
    .toEqual(['chat_issued', 'chat_upgraded', 'chat_revoked']);
});

it.skipIf(!isolated)('denies missing cookie, foreign origin, missing, stale, foreign-party, forged and staff JWTs, and an unset key', async () => {
  const { subject } = await boundSubject();
  const v = await visitor();
  const session = `sess_${randomUUID()}`;
  const start = (bearer?: string, extra: { from?: string; token?: string } = {}) => post({ action: 'customer-start' }, { ...v, ...extra, bearer });

  expect((await post({ action: 'customer-start' }, { slot: v.slot, bearer: jwt(subject, session) })).status).toBe(403);
  expect((await start(jwt(subject, session), { from: 'https://evil.example.com' })).status).toBe(403);
  expect((await start()).status).toBe(403);
  expect((await start(jwt(subject, session, { exp: Math.floor(Date.now() / 1000) - 120 }))).status).toBe(403);
  expect((await start(jwt(subject, session, { azp: 'https://evil.example.com' }))).status).toBe(403);
  expect((await start(jwt(subject, session, {}, other.privateKey))).status).toBe(403);
  // Active tenant organization in the token, or tenant membership in the database, is staff.
  expect((await start(jwt(subject, session, { o: { id: 'one', rol: 'member' } }))).status).toBe(403);
  expect((await start(jwt('owner', session))).status).toBe(403);

  vi.stubEnv('CLERK_JWT_KEY', '');

  expect((await start(jwt(subject, session))).status).toBe(403);

  vi.stubEnv('CLERK_JWT_KEY', keys.publicKey.export({ type: 'spki', format: 'pem' }).toString());

  // Nothing above upgraded or revoked the grant.
  expect(await revoked(v.actor)).toBe(false);
  expect((await post({ action: 'check' }, v)).status).toBe(200);
});

it.skipIf(!isolated)('denies business accounts of any tenant and leaves no customer identity behind', async () => {
  const session = () => `sess_${randomUUID()}`;
  const markers = (await observer.query('SELECT count(*)::int AS n FROM customer_accounts')).rows[0].n;
  const nothing = async (who: string) => {
    expect(await findBinding(1, 'clerk', who)).toBeNull();
    expect((await observer.query('SELECT count(*)::int AS n FROM customer_accounts')).rows[0].n).toBe(markers);
  };
  const before = calls();

  // A token carrying any active organization; a database membership in another tenant; an operator record;
  // a legacy business owner; the tenant owner. None reaches Clerk.
  const foreign = fresh();
  await observer.query('INSERT INTO organization_members(organization_id,clerk_user_id,role) VALUES(2,$1,\'member\')', [foreign]);
  const legacy = fresh();
  await observer.query('INSERT INTO organizations(id,user_id,business_name) VALUES(10,$1,\'legacy\')', [legacy]);
  const token = fresh();
  for (const [who, bearer] of [
    [token, jwt(token, session(), { o: { id: 'two', rol: 'member' } })],
    [token, jwt(token, session(), { org_id: 'two' })],
    [foreign, jwt(foreign, session())],
    ['staff', jwt('staff', session())],
    [legacy, jwt(legacy, session())],
    ['owner', jwt('owner', session())],
  ] as const) {
    expect((await identify(bearer)).status, who).toBe(403);

    await nothing(who);
  }

  expect(calls()).toEqual(before);

  // A live membership the database does not know: one read, no restriction.
  expect((await identify(jwt('clerkstaff_2', session()))).status).toBe(403);
  expect(calls()).toEqual({ memberships: before.memberships + 1, restricted: before.restricted });

  await nothing('clerkstaff_2');

  // A failed provider restriction leaves no marker and no binding.
  const failing = fresh();
  updateUser.mockRejectedValueOnce(new Error('unavailable'));

  expect((await identify(jwt(failing, session()))).status).toBe(403);

  await nothing(failing);

  expect((await identify(jwt(failing, session()))).status).toBe(200);

  await observer.query('DELETE FROM organization_members WHERE organization_id=2 AND clerk_user_id=$1', [foreign]);
  await observer.query('DELETE FROM organizations WHERE user_id=$1', [legacy]);
});

it.skipIf(!isolated)('identification racing a legacy business creation re-checks under the account lock', async () => {
  const subject = fresh();
  const holder = await connection.connect();
  try {
    // Legacy creation holds the account lock with its business row not yet committed.
    await holder.query('BEGIN');
    await lockAccount(holder, 'clerk', subject);
    await holder.query('INSERT INTO organizations(id,user_id,business_name) VALUES(11,$1,\'racing\')', [subject]);
    const before = calls();
    const pending = identify(jwt(subject, `sess_${randomUUID()}`));
    await vi.waitFor(async () => {
      const waits = await observer.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
        AND wait_event_type='Lock' AND query LIKE 'SELECT pg_advisory_xact_lock%'`);

      expect(waits.rowCount).toBe(1);
    });
    await holder.query('COMMIT');

    expect((await pending).status).toBe(403);
    expect(calls()).toEqual({ memberships: before.memberships + 1, restricted: before.restricted });
    expect(await findBinding(1, 'clerk', subject)).toBeNull();
  } finally {
    holder.release();
    await observer.query('DELETE FROM organizations WHERE id=11');
  }
});

it.skipIf(!isolated)('a second tenant costs one membership read; a membership gained after sign-in blocks explicit use', async () => {
  // Already a customer elsewhere: the account marker exists, so no second restriction.
  const subject = fresh();
  const client = await connection.connect();
  try {
    await client.query('BEGIN');
    await lockAccount(client, 'clerk', subject);
    await establishBinding(client, 2, 'clerk', subject);
    await client.query('COMMIT');
  } finally {
    client.release();
  }
  const before = calls();

  expect((await identify(jwt(subject, `sess_${randomUUID()}`))).status).toBe(200);
  expect(calls()).toEqual({ memberships: before.memberships + 1, restricted: before.restricted });

  // An invitation accepted after sign-in: the next explicit use is refused and nothing is upgraded.
  const v = await visitor();
  userList.mockResolvedValueOnce({ data: [{ organization: { id: 'one' } }], totalCount: 1 });

  expect((await post({ action: 'customer-start' }, { ...v, bearer: jwt(subject, `sess_${randomUUID()}`) })).status).toBe(403);
  expect(await revoked(v.actor)).toBe(false);
  expect((await post({ action: 'check' }, v)).status).toBe(200);
});

it.skipIf(!isolated)('operator revocation ends a live generation; signing in again inherits nothing', async () => {
  const { subject, bindingId } = await boundSubject();
  const v = await visitor();
  const session = `sess_${randomUUID()}`;
  const started = await post({ action: 'customer-start' }, { ...v, bearer: jwt(subject, session) });

  expect(await started.json()).toEqual({ customer: true });

  const successor = issued(started)!;
  auth.mockResolvedValue({ orgId: 'one', userId: 'staff', orgRole: 'org:member' });

  expect(await revokeBinding(bindingId)).toBe(true);
  expect((await post({ action: 'customer-history', revision: null, after: 0 }, { slot: v.slot, token: successor, bearer: jwt(subject, session) })).status).toBe(403);
  expect(await revoked(v.actor)).toBe(false);

  // A new chat before signing in again stays anonymous.
  const w = await visitor();

  expect(await (await post({ action: 'customer-start' }, { ...w, bearer: jwt(subject, `sess_${randomUUID()}`) })).json()).toEqual({ customer: false });
  expect((await identify(jwt(subject, `sess_${randomUUID()}`))).status).toBe(200);

  const renewed = await findBinding(1, 'clerk', subject);

  expect(renewed).not.toBeNull();
  expect(renewed).not.toBe(bindingId);
  expect(await (await post({ action: 'customer-start' }, { ...w, bearer: jwt(subject, `sess_${randomUUID()}`) })).json()).toEqual({ customer: true });
});

it.skipIf(!isolated)('rate-limits identification per subject', async () => {
  // Only establishment attempts count; a refused live-membership read is one.
  const statuses = [];
  for (let i = 0; i < 6; i++) {
    statuses.push((await identify(jwt('clerkstaff_3', `sess_${randomUUID()}`))).status);
  }

  expect(statuses).toEqual([403, 403, 403, 403, 403, 429]);
});

it.skipIf(!isolated)('ends a live generation on erasure, denies unlink by a non-bound subject and unlinks the bound one', async () => {
  const erased = await boundSubject();
  const v = await visitor();
  const session = `sess_${randomUUID()}`;
  const started = await post({ action: 'customer-start' }, { ...v, bearer: jwt(erased.subject, session) });

  expect(await started.json()).toEqual({ customer: true });

  const successor = issued(started)!;

  expect(await eraseCustomerIdentity(1, erased.bindingId, 'test')).toBe(true);
  expect((await post({ action: 'customer-history', revision: null, after: 0 }, { slot: v.slot, token: successor, bearer: jwt(erased.subject, session) })).status).toBe(403);
  expect(await revoked(v.actor)).toBe(true);

  const w = await visitor();

  expect((await post({ action: 'customer-unlink' }, { ...w, bearer: jwt(fresh(), `sess_${randomUUID()}`) })).status).toBe(403);

  const linked = await boundSubject();
  const unlinked = await post({ action: 'customer-unlink' }, { ...w, bearer: jwt(linked.subject, `sess_${randomUUID()}`) });

  expect(unlinked.status).toBe(200);
  expect(unlinked.headers.get('set-cookie')).toBeNull();
  expect(await findBinding(1, 'clerk', linked.subject)).toBeNull();
  expect((await post({ action: 'check' }, w)).status).toBe(200);
});

it.skipIf(!isolated)('sessions and slots of one account are independent and a lapsed one never locks the account out', async () => {
  const { subject } = await boundSubject();
  const first = await visitor();
  const earlier = `sess_${randomUUID()}`;
  const lapsing = await post({ action: 'customer-start' }, { ...first, bearer: jwt(subject, earlier, { exp: Math.floor(Date.now() / 1000) + 2 }) });

  expect([lapsing.status, await lapsing.json()], 'lapsing').toEqual([200, { customer: true }]);

  const firstSuccessor = issued(lapsing)!;
  const beside = await visitor();
  const later = `sess_${randomUUID()}`;
  const alongside = await post({ action: 'customer-start' }, { ...beside, bearer: jwt(subject, later) });

  expect([alongside.status, await alongside.json()], 'alongside').toEqual([200, { customer: true }]);
  expect([await revoked(first.actor), await revoked(beside.actor)]).toEqual([false, false]);

  const read = (slot: string, token: string, session: string) => post({ action: 'customer-history', revision: null, after: 0 }, { slot, token, bearer: jwt(subject, session) });

  // Each session reads its own chat while both are live, and neither reads the other's.
  expect((await read(first.slot, firstSuccessor, earlier)).status).toBe(200);
  expect((await read(beside.slot, issued(alongside)!, later)).status).toBe(200);
  expect((await read(first.slot, firstSuccessor, later)).status).toBe(403);
  expect((await read(beside.slot, issued(alongside)!, earlier)).status).toBe(403);

  await new Promise(resolve => setTimeout(resolve, 3000));
  const session = `sess_${randomUUID()}`;
  const blocked = await visitor();
  const second = await post({ action: 'customer-start' }, { ...blocked, bearer: jwt(subject, session) });

  expect([second.status, await second.json()], 'second').toEqual([200, { customer: true }]);
  expect(await revoked(first.actor)).toBe(false);
  expect((await read(first.slot, firstSuccessor, session)).status).toBe(403);

  // The same Clerk session moving to a new chat leaves its earlier chat in place.
  const third = await visitor();
  const moved = await post({ action: 'customer-start' }, { ...third, bearer: jwt(subject, session) });

  expect([moved.status, await moved.json()], 'moved').toEqual([200, { customer: true }]);
  expect(await revoked(blocked.actor)).toBe(false);

  // Ending needs this generation's own credential, not just the slot name.
  expect((await post({ action: 'customer-end' }, { slot: third.slot, token: randomBytes(32).toString('hex') })).status).toBe(200);
  expect(await revoked(third.actor)).toBe(false);

  // Unlinking from a live slot withdraws it and clears the cookie.
  const unlinked = await post({ action: 'customer-unlink' }, { slot: third.slot, token: issued(moved)!, bearer: jwt(subject, session) });

  expect(unlinked.status).toBe(200);
  expect(unlinked.headers.get('set-cookie')?.toLowerCase()).toContain('max-age=0');
  expect(await revoked(third.actor)).toBe(true);
});

it.skipIf(!isolated)('a wall clock stepping backwards never revives a lapsed token', async () => {
  const { subject } = await boundSubject();
  const first = await visitor();
  const session = `sess_${randomUUID()}`;
  const bearer = jwt(subject, session, { exp: Math.floor(Date.now() / 1000) + 10 });
  const lapsing = await post({ action: 'customer-start' }, { ...first, bearer });

  expect([lapsing.status, await lapsing.json()]).toEqual([200, { customer: true }]);

  const read = () => post({ action: 'customer-history', revision: null, after: 0 }, { slot: first.slot, token: issued(lapsing)!, bearer });

  expect((await read()).status).toBe(200);

  // 12 s of monotonic time pass while the wall clock does not advance (it stepped back).
  const real = performance.now.bind(performance);
  const monotonic = vi.spyOn(performance, 'now').mockImplementation(() => real() + 12_000);
  try {
    expect((await read()).status).toBe(403);

    const next = await visitor();
    const started = await post({ action: 'customer-start' }, { ...next, bearer: jwt(subject, `sess_${randomUUID()}`) });

    expect([started.status, await started.json()]).toEqual([200, { customer: true }]);
    expect(await revoked(first.actor)).toBe(false);
  } finally {
    monotonic.mockRestore();
  }
});

it.skipIf(!isolated)('a transient forward wall step never leaves fresh sessions looking stale', async () => {
  // The wall clock jumps 120 s ahead for one request, then corrects. Expiry is judged on
  // monotonic deadlines taken when each token is read, so later sessions stay usable.
  const real = Date.now.bind(Date);
  const ahead = vi.spyOn(Date, 'now').mockImplementation(() => real() + 120_000);
  try {
    const stranger = await visitor();

    expect((await post({ action: 'customer-unlink' }, { ...stranger, bearer: jwt(`user_${randomBytes(6).toString('hex')}`, `sess_${randomUUID()}`, { exp: Math.floor(real() / 1000) + 600 }) })).status).toBe(403);
  } finally {
    ahead.mockRestore();
  }
  const { subject } = await boundSubject();
  const next = await visitor();
  const started = await post({ action: 'customer-start' }, { ...next, bearer: jwt(subject, `sess_${randomUUID()}`) });

  expect([started.status, await started.json()]).toEqual([200, { customer: true }]);
});

it.skipIf(!isolated)('a failed upgrade whose withdrawal is pending is recoverable by end, same-slot start or a new chat', async () => {
  // Fail the rotation, then the retirement's grant read, so upgrade's own withdrawal rejects ('Customer withdrawal pending').
  let failing = false;
  const patched = new WeakSet<object>();
  const wrap = (client: { query: (...args: unknown[]) => unknown }) => {
    if (patched.has(client)) {
      return;
    }
    patched.add(client);
    const original = client.query;
    client.query = function (this: unknown, ...args: unknown[]) {
      const text = typeof args[0] === 'string' ? args[0] : '';
      if (failing && (/SET token_digest=\$5/.test(text) || /SELECT token_digest, revoked_at FROM chat_visitor_grants/.test(text))) {
        return Promise.reject(new Error('injected'));
      }
      return Reflect.apply(original, this, args);
    };
  };
  connection.on('acquire', wrap);
  try {
    const { subject } = await boundSubject();
    const session = `sess_${randomUUID()}`;
    const pending = async () => {
      const v = await visitor();
      failing = true;
      const response = await post({ action: 'customer-start' }, { ...v, bearer: jwt(subject, session) });
      failing = false;

      expect(response.status).toBe(503);
      expect(response.headers.get('set-cookie')).toBeNull();
      expect(await revoked(v.actor)).toBe(false);

      return v;
    };

    // 1. The same slot's next start clears the leftover and upgrades.
    const a = await pending();
    const retried = await post({ action: 'customer-start' }, { ...a, bearer: jwt(subject, session) });

    expect(await retried.json()).toEqual({ customer: true });
    expect((await post({ action: 'customer-end' }, { slot: a.slot, token: issued(retried)! })).status).toBe(200);
    expect(await revoked(a.actor)).toBe(true);

    // 2. customer-end with the still-original cookie withdraws it; the rotation never committed, so the grant is unchanged.
    const b = await pending();
    const ended = await post({ action: 'customer-end' }, b);

    expect(ended.status).toBe(200);
    expect(ended.headers.get('set-cookie')?.toLowerCase()).toContain('max-age=0');
    expect(await revoked(b.actor)).toBe(false);

    // 3. A leftover on another slot never locks the account out of a new chat.
    await pending();
    const c = await visitor();
    const fresh = await post({ action: 'customer-start' }, { ...c, bearer: jwt(subject, `sess_${randomUUID()}`) });

    expect(fresh.status).toBe(200);
    expect(await fresh.json()).toEqual({ customer: true });
  } finally {
    failing = false;
    connection.off('acquire', wrap);
  }
});

it.skipIf(!isolated)('rate-limits customer-start per subject', async () => {
  const v = await visitor();
  const subject = `user_${randomBytes(6).toString('hex')}`;
  const statuses = [];
  for (let i = 0; i < 11; i++) {
    statuses.push((await post({ action: 'customer-start' }, { ...v, bearer: jwt(subject, `sess_${randomUUID()}`) })).status);
  }

  expect(statuses).toEqual([...Array.from({ length: 10 }, () => 200), 429]);
});

it.skipIf(!isolated)('an empty verified chat reads as the exact empty page; the first message makes revision 1 (D1 R1, R2)', async () => {
  const { subject } = await boundSubject();
  const v = await visitor(false);
  const session = `sess_${randomUUID()}`;
  const started = await post({ action: 'customer-start' }, { ...v, bearer: jwt(subject, session) });

  expect(await started.json()).toEqual({ customer: true });

  const successor = issued(started)!;
  const read = (revision: number | null = null) => post({ action: 'customer-history', revision, after: 0 }, { slot: v.slot, token: successor, bearer: jwt(subject, session) });
  const empty = await read();

  expect(empty.status).toBe(200);
  expect(await empty.json()).toEqual({ revision: null, read: 0, unread: false, messages: [] });
  expect((await read(3)).status).toBe(403);

  await core.query('INSERT INTO core_state.conversations(organization_id,conversation_id,last_ordinal,ownership_revision) VALUES(1,$1,1,1)', [v.ids![0]]);
  await core.query(`INSERT INTO core_state.conversation_actors(organization_id,conversation_id,actor_id,kind,expires_at)
    VALUES (1,$1,$2,'visitor',now()+interval '1 hour')`, v.ids!);
  await core.query(`INSERT INTO core_state.conversation_messages
    (organization_id,conversation_id,actor_id,retry_id,ordinal,body,request_digest,expires_at)
    VALUES (1,$1,$2,$2,1,'first',decode(repeat('00',32),'hex'),now()+interval '1 day')`, v.ids!);

  const first = await read();

  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({ revision: 1, messages: [{ ordinal: 1, kind: 'visitor', body: 'first' }] });
  expect((await read(3)).status).toBe(403);
  expect((await read(1)).status).toBe(200);
});

it.skipIf(!isolated)('an empty chat is still denied for another session, a business account, the anonymous token, an ended generation and a revoked binding (D1 R3)', async () => {
  const { subject, bindingId } = await boundSubject();
  const v = await visitor(false);
  const session = `sess_${randomUUID()}`;
  const started = await post({ action: 'customer-start' }, { ...v, bearer: jwt(subject, session) });

  expect(await started.json()).toEqual({ customer: true });

  const successor = issued(started)!;
  const read = (bearer: string, token = successor) => post({ action: 'customer-history', revision: null, after: 0 }, { slot: v.slot, token, bearer });

  expect((await read(jwt(subject, session))).status).toBe(200);
  expect((await read(jwt(subject, `sess_${randomUUID()}`))).status).toBe(403);
  expect((await read(jwt(subject, session, { o: { id: 'one', rol: 'member' } }))).status).toBe(403);
  expect((await read(jwt('owner', session))).status).toBe(403);
  expect((await read(jwt(subject, session), v.token)).status).toBe(403);

  // The failed attempts above did not disturb the live generation.
  expect((await read(jwt(subject, session))).status).toBe(200);

  const other = await boundSubject();
  const w = await visitor(false);
  const again = `sess_${randomUUID()}`;
  const next = await post({ action: 'customer-start' }, { ...w, bearer: jwt(other.subject, again) });
  const token = issued(next)!;
  const reread = () => post({ action: 'customer-history', revision: null, after: 0 }, { slot: w.slot, token, bearer: jwt(other.subject, again) });

  expect((await reread()).status).toBe(200);
  expect((await post({ action: 'customer-end' }, { slot: w.slot, token })).status).toBe(200);
  expect((await reread()).status).toBe(403);

  // Revoked binding.
  auth.mockResolvedValue({ orgId: 'one', userId: 'staff', orgRole: 'org:member' });

  expect(await revokeBinding(bindingId)).toBe(true);
  expect((await read(jwt(subject, session))).status).toBe(403);
});

// ADR-012 B1: associations are durable. A reloaded module serves them and revokes nothing.
it.skipIf(!isolated)('a reloaded module serves existing associations, revokes nothing and keeps anonymous chat', async () => {
  const { subject } = await boundSubject();
  const v = await visitor();
  const session = `sess_${randomUUID()}`;
  const started = await post({ action: 'customer-start' }, { ...v, bearer: jwt(subject, session) });

  expect(await started.json()).toEqual({ customer: true });

  const generation = issued(started)!;
  const read = (send: typeof post) => send({ action: 'customer-history', revision: null, after: 0 }, { slot: v.slot, token: generation, bearer: jwt(subject, session) });

  expect((await read(post)).status).toBe(200);

  vi.resetModules();
  const reloaded = (await import('@/app/api/chat/route')).POST;
  const call = (body: object, options: { slot?: string; token?: string; bearer?: string } = {}) => reloaded(new NextRequest(`${own}/api/chat`, {
    method: 'POST',
    body: JSON.stringify({ ...site, ...body, ...(options.slot ? { slot: options.slot } : {}) }),
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'origin': own, 'cookie': options.slot && options.token ? `${name(options.slot)}=${options.token}` : '', ...(options.bearer ? { authorization: `Bearer ${options.bearer}` } : {}) },
  }));
  const anonymous = randomUUID();
  const kept = await call({ action: 'issue', consent: true }, { slot: anonymous });
  const slot = randomUUID();
  const response = await call({ action: 'issue', consent: true }, { slot });

  expect(kept.status).toBe(200);
  expect(response.status).toBe(200);
  expect((await call({ action: 'customer-start' }, { slot, token: issued(response)!, bearer: jwt(subject, `sess_${randomUUID()}`) })).status).toBe(200);
  expect((await call({ action: 'check' }, { slot: anonymous, token: issued(kept)! })).status).toBe(200);
  expect((await read(post)).status).toBe(200);
  expect((await read(call)).status).toBe(200);
  expect(await revoked(v.actor)).toBe(false);
  expect((await observer.query(`SELECT 1 FROM audit_logs WHERE action='chat_revoked' AND metadata->>'actor'=$1`, [v.actor])).rows)
    .toEqual([]);
});

// ADR-011 Phase 3: customer generations follow the tenant that owns the request site.
const second = { installation: randomUUID(), origin: 'https://other-shop.example.net' };

async function secondSite() {
  vi.stubEnv('CHAT_INSTALL_ORIGINS', `${origin},${second.origin}`);
  await observer.query(`INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at)
    VALUES (2,$1,$2,true,now()-interval '1 hour') ON CONFLICT DO NOTHING`, [second.installation, second.origin]);
}

// A signed-in customer's live generation on an empty chat of one site.
async function upgraded(at: typeof site, subject: string, session: string) {
  const slot = randomUUID();
  const cookieName = `__Host-dc-${at.installation}-${slot}`;
  const call = (body: object, token?: string) => POST(new NextRequest(`${own}/api/chat`, {
    method: 'POST',
    body: JSON.stringify({ ...at, slot, ...body }),
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'origin': own, 'cookie': token ? `${cookieName}=${token}` : '', 'authorization': `Bearer ${jwt(subject, session)}` },
  }));
  const visitorToken = issued(await call({ action: 'issue', consent: true }))!;
  const started = await call({ action: 'customer-start' }, visitorToken);

  expect([started.status, await started.json()]).toEqual([200, { customer: true }]);

  const token = issued(started)!;
  return {
    call: (body: object) => call(body, token),
    read: async () => (await call({ action: 'customer-history', revision: null, after: 0 }, token)).status,
  };
}

async function identified(at: typeof site, subject: string) {
  expect((await post({ action: 'customer-identify', ...at }, { bearer: jwt(subject, `sess_${randomUUID()}`) })).status).toBe(200);
}

it.skipIf(!isolated)('keeps the customer generations and bindings of two listed tenants independent', async () => {
  vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1,2');
  await secondSite();
  try {
    const subject = fresh();
    const session = `sess_${randomUUID()}`;
    await identified(site, subject);
    await identified(second, subject);
    const one = await upgraded(site, subject, session);
    const two = await upgraded(second, subject, session);

    // The same account and Clerk session on another tenant replaces nothing.
    expect([await one.read(), await two.read()]).toEqual([200, 200]);

    expect((await two.call({ action: 'customer-end' })).status).toBe(200);
    expect([await one.read(), await two.read()]).toEqual([200, 403]);

    const again = await upgraded(second, subject, session);

    // Unlinking from the ended second-tenant chat withdraws that tenant's other chat only.
    expect((await two.call({ action: 'customer-unlink' })).status).toBe(200);
    expect([await one.read(), await again.read()]).toEqual([200, 403]);
    expect(await findBinding(2, 'clerk', subject)).toBeNull();
    expect(await findBinding(1, 'clerk', subject)).not.toBeNull();
    expect((await one.call({ action: 'customer-end' })).status).toBe(200);
  } finally {
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1');
  }
});

it.skipIf(!isolated)('a draining tenant reads, ends and unlinks but starts nothing; an unlisted tenant is denied', async () => {
  const subject = fresh();
  const session = `sess_${randomUUID()}`;
  await identified(site, subject);
  const current = await upgraded(site, subject, session);
  const leaving = await upgraded(site, subject, `sess_${randomUUID()}`);
  const waiting = await visitor(false);
  const start = () => post({ action: 'customer-start' }, { ...waiting, bearer: jwt(subject, `sess_${randomUUID()}`) });
  const unlink = () => post({ action: 'customer-unlink' }, { ...waiting, bearer: jwt(subject, `sess_${randomUUID()}`) });
  const signIn = () => identify(jwt(subject, `sess_${randomUUID()}`));
  try {
    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '1');

    expect(await current.read()).toBe(200);
    expect((await signIn()).status).toBe(503);
    expect((await start()).status).toBe(503);
    expect(await current.read()).toBe(200);
    expect((await leaving.call({ action: 'customer-end' })).status).toBe(200);
    expect(await leaving.read()).toBe(403);

    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '');
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');

    expect(await current.read()).toBe(403);
    expect((await signIn()).status).toBe(403);
    expect((await start()).status).toBe(403);
    expect((await unlink()).status).toBe(403);
    expect(await findBinding(1, 'clerk', subject)).not.toBeNull();

    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '1');

    expect((await unlink()).status).toBe(200);
    expect(await findBinding(1, 'clerk', subject)).toBeNull();
    expect(await current.read()).toBe(403);
  } finally {
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1');
    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '');
  }
});

// ADR-011 Phase 3: signed-in customers hand their own chat to staff and back.
// These need a Core that runs assistance for the tenant; a runner without it skips them.
const assisted = isolated && !!process.env.CHAT_CORE_ASSISTANCE;
const owned = async (actor: string) => (await core.query(`SELECT c.ownership_revision::int AS revision,c.last_ordinal::int AS ordinal
  FROM core_state.conversations c JOIN core_state.conversation_actors a USING (organization_id,conversation_id) WHERE a.actor_id=$1`, [actor])).rows[0];

// The seeded chat as a widget send leaves it: its first message was leased and answered. Core transfers
// ownership only for such a chat.
const answered = (actor: string) => core.query(`INSERT INTO core_state.conversation_turns
  (organization_id,conversation_id,actor_id,retry_id,request_digest,ownership_revision,input_ordinal,reply_ordinal,publication_cutoff,trial_revision)
  SELECT organization_id,conversation_id,actor_id,actor_id,decode(repeat('00',32),'hex'),3,1,2,now(),0
  FROM core_state.conversation_actors WHERE actor_id=$1`, [actor]);

async function signedIn(before?: (v: Awaited<ReturnType<typeof visitor>>) => Promise<void>) {
  // Issue and referral limits are per installation and minute; earlier cases must not count against this one.
  await observer.query('DELETE FROM chat_usage WHERE organization_id=1 AND installation_id=$1', [site.installation]);
  const { subject, bindingId } = await boundSubject();
  const v = await visitor();
  await answered(v.actor);
  await before?.(v);
  const session = `sess_${randomUUID()}`;
  const bearer = () => jwt(subject, session);
  const started = await post({ action: 'customer-start' }, { ...v, bearer: bearer() });

  expect(started.status).toBe(200);

  const chat = { slot: v.slot, token: issued(started)! };
  return {
    subject,
    bindingId,
    session,
    actor: v.actor,
    anonymous: v,
    chat,
    call: (body: object, change: { bearer?: string } = { bearer: bearer() }) => post(body, { ...chat, ...change }),
    control: (command: object) => post({ action: 'customer-control', command }, { ...chat, bearer: bearer() }),
    history: async () => (await post({ action: 'customer-history', revision: null, after: 0 }, { ...chat, bearer: bearer() })).json(),
  };
}

const takeover = (revision: number, seen: number) => ({ action: 'takeover', revision, seen, retry: randomUUID() });
const handBack = (revision: number, seen: number) => ({ action: 'return', revision, seen, retry: randomUUID() });

it.skipIf(!assisted)('a signed-in customer asks for staff and hands the chat back, and may send or discard nothing', async () => {
  const c = await signedIn();
  const first = await c.history();

  expect(first).toMatchObject({ revision: 3, control: 'ai' });
  expect(first).not.toHaveProperty('discard');
  expect(first).not.toHaveProperty('pending');

  // Only takeover and return exist for a customer; neither the customer nor the visitor path accepts anything else.
  for (const command of [
    { action: 'message', revision: 3, seen: 1, retry: randomUUID(), text: 'hello' },
    { action: 'discard', revision: 3, seen: 1, retry: randomUUID() },
    { ...takeover(3, 1), text: 'hello' },
  ]) {
    expect((await c.control(command)).status).toBe(403);
    expect((await c.call({ action: 'control', command }, {})).status).toBe(403);
  }

  expect(await owned(c.actor)).toEqual({ revision: 3, ordinal: 1 });

  const ask = takeover(3, 1);
  const asked = await c.control(ask);

  expect([asked.status, await asked.json()]).toEqual([200, { revision: 4, ordinal: 2 }]);

  // A lost acknowledgement is retried with the same identity and changes nothing more.
  const again = await c.control(ask);

  expect([again.status, await again.json()]).toEqual([200, { revision: 4, ordinal: 2 }]);
  expect(await c.history()).toMatchObject({ revision: 4, control: 'waiting' });
  // A second request against the old revision is told the chat changed.
  expect((await c.control(takeover(3, 1))).status).toBe(409);

  const release = handBack(4, 2);

  // The command needs this session's own live token and chat generation.
  expect((await c.call({ action: 'customer-control', command: release }, {})).status).toBe(403);
  expect((await c.call({ action: 'customer-control', command: release }, { bearer: jwt(c.subject, `sess_${randomUUID()}`) })).status).toBe(403);
  expect((await c.call({ action: 'customer-control', command: release }, { bearer: jwt(c.subject, c.session, { o: { id: 'one', rol: 'member' } }) })).status).toBe(403);
  expect((await post({ action: 'customer-control', command: release }, { ...c.anonymous, bearer: jwt(c.subject, c.session) })).status).toBe(403);
  expect(await owned(c.actor)).toEqual({ revision: 4, ordinal: 2 });

  const released = await c.control(release);

  expect([released.status, await released.json()]).toEqual([200, { revision: 5, ordinal: 3 }]);
  expect(await c.history()).toMatchObject({ revision: 5, control: 'ai' });
});

it.skipIf(!assisted)('returns a takeover that the same chat opened before sign-in', async () => {
  const c = await signedIn(async (v) => {
    expect((await post({ action: 'control', command: takeover(3, 1) }, v)).status).toBe(200);
  });

  expect(await c.history()).toMatchObject({ revision: 4, control: 'waiting' });
  expect((await c.control(handBack(4, 2))).status).toBe(200);
  expect(await c.history()).toMatchObject({ revision: 5, control: 'ai' });
});

it.skipIf(!assisted)('charges a takeover to the referral limit', async () => {
  const c = await signedIn();
  try {
    await observer.query(`INSERT INTO chat_usage (organization_id,installation_id,capability,window_start,consumed)
      SELECT 1,$1,'referral',date_trunc('minute',clock_timestamp())+n*interval '1 minute',10 FROM generate_series(0,1) n
      ON CONFLICT (organization_id,installation_id,capability,window_start) DO UPDATE SET consumed=10`, [site.installation]);

    expect((await c.control(takeover(3, 1))).status).toBe(429);
    expect(await owned(c.actor)).toEqual({ revision: 3, ordinal: 1 });
  } finally {
    await observer.query('DELETE FROM chat_usage WHERE organization_id=1 AND installation_id=$1 AND capability=\'referral\'', [site.installation]);
  }
});

it.skipIf(!assisted)('a draining tenant changes no ownership for a signed-in customer', async () => {
  const c = await signedIn();
  try {
    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '1');

    expect((await c.control(takeover(3, 1))).status).toBe(403);
    expect(await owned(c.actor)).toEqual({ revision: 3, ordinal: 1 });
  } finally {
    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '');
  }
});

// Runs `during` after Core has answered and before Commerce sees the answer.
async function whileDispatched(during: () => Promise<void> | void, action: () => Promise<Response>) {
  const real = globalThis.fetch;
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (...args) => {
    const response = await real(...args);
    await during();
    return response;
  });
  try {
    return await action();
  } finally {
    fetcher.mockRestore();
  }
}

it.skipIf(!assisted)('a customer token that lapses during dispatch reports an unknown outcome, not success or failure', async () => {
  const c = await signedIn();
  const real = performance.now.bind(performance);
  let clock: { mockRestore: () => void } | undefined;
  try {
    const response = await whileDispatched(() => {
      clock = vi.spyOn(performance, 'now').mockImplementation(() => real() + 120_000);
    }, () => c.control(takeover(3, 1)));

    expect(response.status).toBe(503);
  } finally {
    clock?.mockRestore();
  }

  expect(await owned(c.actor)).toEqual({ revision: 4, ordinal: 2 });
});

it.skipIf(!assisted)('unlinking waits for an in-flight control and ends all later ones', async () => {
  const c = await signedIn();
  let unlinked: Promise<Response> | undefined;
  let settled = false;
  let waited = false;

  const response = await whileDispatched(async () => {
    unlinked = c.call({ action: 'customer-unlink' }).finally(() => {
      settled = true;
    });
    await new Promise(resolve => setTimeout(resolve, 300));
    waited = !settled;
  }, () => c.control(takeover(3, 1)));

  expect([response.status, (await unlinked!).status]).toEqual([200, 200]);
  expect(waited).toBe(true);
  expect(await owned(c.actor)).toEqual({ revision: 4, ordinal: 2 });
  expect(await revoked(c.actor)).toBe(true);
  expect(await findBinding(1, 'clerk', c.subject)).toBeNull();
  expect((await c.control(handBack(4, 2))).status).toBe(403);
});

it.skipIf(!assisted)('a customer controls no other customer\'s chat', async () => {
  const [one, two] = [await signedIn(), await signedIn()];
  const command = takeover(3, 1);
  const bearer = (c: typeof one) => jwt(c.subject, c.session);

  // Another customer's own valid sign-in on this chat, and their credential in this chat's slot. The slot
  // name itself only selects the cookie and is not authority (V7 line 135).
  for (const options of [
    { ...one.chat, bearer: bearer(two) },
    { slot: one.chat.slot, token: two.chat.token, bearer: bearer(one) },
  ]) {
    expect((await post({ action: 'customer-control', command }, options)).status).toBe(403);
  }

  expect([await owned(one.actor), await owned(two.actor)]).toEqual([{ revision: 3, ordinal: 1 }, { revision: 3, ordinal: 1 }]);
  // Both chats are still usable by their own customer.
  expect((await one.control(command)).status).toBe(200);
  expect((await two.control(takeover(3, 1))).status).toBe(200);
});

it.skipIf(!assisted)('a binding revoked between the ownership read and admission reaches no dispatch', async () => {
  const c = await signedIn();
  const real = globalThis.fetch;
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation((...args) => real(...args));
  const blocker = new Client({ ...fixture, database: 'dialogcart_test_chat' });
  await blocker.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT 1 FROM chat_installations WHERE id=$1 FOR UPDATE', [site.installation]);
    const control = c.control(takeover(3, 1));
    // Admission is waiting on the installation, so the binding has already been read as live.
    await vi.waitFor(async () => {
      const waiting = await observer.query('SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type=\'Lock\' AND query LIKE \'%FOR NO KEY UPDATE%\'');

      expect(waiting.rowCount).toBe(1);
    }, { timeout: 900, interval: 10 });

    expect(await revokeBinding(c.bindingId)).toBe(true);

    await blocker.query('COMMIT');

    expect((await control).status).not.toBe(200);
    expect(fetcher.mock.calls.filter(([url]) => String(url).startsWith(process.env.CORE_BASE_URL!))).toEqual([]);
    expect(await owned(c.actor)).toEqual({ revision: 3, ordinal: 1 });
  } finally {
    await blocker.end();
    fetcher.mockRestore();
  }
});

it.skipIf(!assisted)('two customers of one installation hand over at the same time', async () => {
  const [one, two] = [await signedIn(), await signedIn()];
  const responses = await Promise.all([one.control(takeover(3, 1)), two.control(takeover(3, 1))]);

  expect(responses.map(response => response.status)).toEqual([200, 200]);
  expect([await owned(one.actor), await owned(two.actor)]).toEqual([{ revision: 4, ordinal: 2 }, { revision: 4, ordinal: 2 }]);
});

it.skipIf(!assisted)('never hands a signed-in customer a draft discard or a pending retry', async () => {
  const c = await signedIn();
  const real = globalThis.fetch;
  let offered: object | undefined;
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (...args) => {
    const answer = await (await real(...args)).json();
    // What Core offers a chat with an unsent draft, after the last message the reader has.
    offered = { ...answer, control: 'ai', discard: { marker: 'a'.repeat(64), seen: 1 } };
    return Response.json(offered);
  });
  try {
    const page = await (await post({ action: 'customer-history', revision: 3, after: 1 }, { ...c.chat, bearer: jwt(c.subject, c.session) })).json();

    expect(offered).toHaveProperty('discard');
    expect(page).toMatchObject({ revision: 3, control: 'ai', messages: [] });
    expect(page).not.toHaveProperty('discard');
  } finally {
    fetcher.mockRestore();
  }
});

// Another process or replica: its own module state, the same database.
async function replica() {
  vi.resetModules();
  const route = (await import('@/app/api/chat/route')).POST;
  return (body: object, options: Parameters<typeof post>[1] = {}) => post(body, options, route);
}

// Holds the next `count` membership checks, the last step of a start before its upgrade.
function holdStarts(count: number) {
  let release = () => {};
  const held = new Promise<void>(resolve => release = resolve);
  const before = userList.mock.calls.length;
  for (let index = 0; index < count; index++) {
    userList.mockImplementationOnce(() => held.then(() => ({ data: [], totalCount: 0 })));
  }
  return {
    arrived: () => vi.waitFor(() => expect(userList.mock.calls.length).toBe(before + count)),
    release,
  };
}

it.skipIf(!isolated)('two processes starting on one grant: exactly one wins and keeps its association', async () => {
  const { subject } = await boundSubject();
  const v = await visitor(false);
  const session = `sess_${randomUUID()}`;
  const [one, two] = [await replica(), await replica()];
  const hold = holdStarts(2);
  const starts = [one, two].map(send => send({ action: 'customer-start' }, { ...v, bearer: jwt(subject, session) }));
  await hold.arrived();
  hold.release();
  const responses = await Promise.all(starts);

  expect(responses.map(response => response.status).sort()).toEqual([200, 403]);

  const winner = responses.find(response => response.status === 200)!;

  expect(responses.find(response => response !== winner)!.headers.get('set-cookie')).toBeNull();
  expect((await post({ action: 'customer-history', revision: null, after: 0 }, { slot: v.slot, token: issued(winner)!, bearer: jwt(subject, session) })).status).toBe(200);
  expect(await revoked(v.actor)).toBe(false);
  expect((await observer.query('SELECT 1 FROM audit_logs WHERE action=\'chat_revoked\' AND metadata->>\'actor\'=$1', [v.actor])).rows)
    .toEqual([]);
});

it.skipIf(!isolated).each(['CUSTOMER_IDENTITY_KEY_ID', 'CUSTOMER_IDENTITY_DIGEST_KEY'])('without %s a start is unavailable and leaves the grant unchanged', async (key) => {
  const { subject } = await boundSubject();
  const v = await visitor(false);
  const grant = async () => (await observer.query('SELECT token_digest,revoked_at,customer_binding_id,provider_session_digest FROM chat_visitor_grants WHERE actor_id=$1', [v.actor])).rows;
  const before = await grant();
  const configured = process.env[key]!;
  try {
    vi.stubEnv(key, '');
    const response = await post({ action: 'customer-start' }, { ...v, bearer: jwt(subject, `sess_${randomUUID()}`) });

    expect(response.status).toBe(503);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(await grant()).toEqual(before);
  } finally {
    vi.stubEnv(key, configured);
  }
});

// Recorded disposition: End holds only the pre-upgrade credential, so it cannot cancel a first
// start already in flight. The page offers Sign out only after an association exists.
it.skipIf(!isolated)('ending while a first start is in flight does not cancel that start', async () => {
  // Read limits are per installation and minute; earlier cases must not count against this one.
  await observer.query('DELETE FROM chat_usage WHERE organization_id=1 AND installation_id=$1', [site.installation]);
  const { subject } = await boundSubject();
  const v = await visitor(false);
  const session = `sess_${randomUUID()}`;
  const hold = holdStarts(1);
  const starting = post({ action: 'customer-start' }, { ...v, bearer: jwt(subject, session) });
  await hold.arrived();
  const ended = await post({ action: 'customer-end' }, v);

  expect(ended.status).toBe(200);
  expect(ended.headers.get('set-cookie')?.toLowerCase()).toContain('max-age=0');

  hold.release();
  const started = await starting;

  expect(started.status).toBe(200);
  expect((await post({ action: 'customer-history', revision: null, after: 0 }, { slot: v.slot, token: issued(started)!, bearer: jwt(subject, session) })).status).toBe(200);
});

it.skipIf(!assisted)('a second process serves a control on an association it did not start', async () => {
  const c = await signedIn();
  const send = await replica();
  const response = await send({ action: 'customer-control', command: takeover(3, 1) }, { ...c.chat, bearer: jwt(c.subject, c.session) });

  expect(response.status).toBe(200);
  expect(await owned(c.actor)).toEqual({ revision: 4, ordinal: 2 });
});
