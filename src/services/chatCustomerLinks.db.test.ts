import { Buffer } from 'node:buffer';
import { createHash, createSign, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';

import { NextRequest } from 'next/server';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { POST as attachmentPost } from '@/app/api/chat/attachments/route';
import { POST } from '@/app/api/chat/route';
import { connection } from '@/libs/DB';

import contract from '../../tests/contracts/linking/boundary-responses.json';
import { changeVisitorBinding } from './chatAdmission';
import { attachmentContent } from './chatAttachments';
import { frame } from './chatFrame';
import { issueLink, linkDigest, type LinkPurpose } from './chatLinks';
import { projectRecipients } from './chatOperators';
import { eraseCustomerIdentity, findBinding, unlinkCustomer } from './customerBinding';

// ADR-012 6E-b, web side: channel links against isolated Commerce. Core and every Clerk call are stubs.
const { userList, updateUser, getSession, revokeSession } = vi.hoisted(() => ({
  userList: vi.fn(),
  updateUser: vi.fn(),
  getSession: vi.fn(),
  revokeSession: vi.fn(),
}));
vi.mock('@clerk/nextjs/server', async original => ({
  ...await original<typeof import('@clerk/nextjs/server')>(),
  clerkClient: async () => ({ users: { getOrganizationMembershipList: userList, updateUser }, sessions: { getSession, revokeSession } }),
}));
// Only the data-key file is replaced.
vi.mock('./chatLinks', async original => ({
  ...await original<typeof import('./chatLinks')>(),
  sealSession: async () => 'k:sealed',
}));
vi.mock('@/utils/storage', async original => ({
  ...await original<typeof import('@/utils/storage')>(),
  attachmentObject: (await import('../../tests/support/attachmentStore')).memory.object,
}));

const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1' && process.env.DB_NAME === 'dialogcart_test_chat'
  && process.env.DB_HOST?.startsWith('/') && process.env.CHAT_FIXTURE_USER
  && process.env.DIALOGCART_LOCAL_CHAT_ORG === '1' && process.env.DIALOGCART_LOCAL_DEVELOPMENT === '1';
const observer = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.CHAT_FIXTURE_USER, database: 'dialogcart_test_chat' });

const own = 'https://chat.example.org';
const origin = 'https://shop.example.net';
const site = { installation: randomUUID(), origin };
const whatsapp = randomUUID();
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const sessions = new Map<string, { userId: string }>();

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
function jwt(who: { subject: string; session: string }, change: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const body = `${encode({ alg: 'RS256', typ: 'JWT', kid: 'ins_test' })}.${encode({ sub: who.subject, sid: who.session, azp: own, iss: 'https://clerk.example.org', iat: now - 1, nbf: now - 1, exp: now + 60, fva: [0, -1], ...change })}`;
  return `${body}.${createSign('RSA-SHA256').update(body).sign(keys.privateKey).toString('base64url')}`;
}

const name = (slot: string) => `__Host-dc-${site.installation}-${slot}`;
type Chat = { slot: string; token: string };
const request = (body: object, headers: Record<string, string>) => POST(new NextRequest(`${own}/api/chat`, {
  method: 'POST',
  body: JSON.stringify(body),
  headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'origin': own, ...headers },
}));
// Account commands name no site.
const account = (body: object, bearer?: string) => request(body, bearer ? { authorization: `Bearer ${bearer}` } : {});
const post = (body: object, chat: Partial<Chat> & { bearer?: string }) => request({ ...site, slot: chat.slot, ...body }, {
  cookie: chat.token ? `${name(chat.slot!)}=${chat.token}` : '',
  ...(chat.bearer ? { authorization: `Bearer ${chat.bearer}` } : {}),
});
const cookieToken = (response: Response) => /^[^=]+=([0-9a-f]{64});/.exec(response.headers.get('set-cookie') ?? '')?.[1];
const grants = async (conversation: string) => (await observer.query('SELECT * FROM chat_visitor_grants WHERE conversation_id=$1', [conversation])).rows;
const linkRow = async (id: string) => (await observer.query('SELECT * FROM chat_channel_links WHERE id=$1', [id])).rows[0];

async function bound() {
  const who = { subject: `user_${randomBytes(6).toString('hex')}`, session: `sess_${randomUUID()}` };
  sessions.set(who.session, { userId: who.subject });

  expect((await post({ action: 'customer-identify' }, { bearer: jwt(who) })).status).toBe(200);

  return { ...who, binding: (await findBinding(1, 'clerk', who.subject))! };
}

async function link(purpose: LinkPurpose, change: { binding?: string | null; web?: string } = {}) {
  const revision = async (id: string) => (await observer.query('SELECT revision FROM chat_installations WHERE id=$1', [id])).rows[0].revision;
  const conversation = randomUUID();
  const actor = randomUUID();
  const issued = await issueLink(connection, {
    organizationId: 1,
    purpose,
    conversationId: conversation,
    actorId: actor,
    bindingId: change.binding ?? null,
    endpoint: { id: whatsapp, revision: await revision(whatsapp) },
    web: { installationId: site.installation, revision: change.web ?? await revision(site.installation) },
  });
  return { ...issued, conversation, actor };
}

// Core is a stub. `refuse` answers one path with a recorded contract response.
type Sent = { path: string; body: Record<string, any> };
const sent: Sent[] = [];
let refuse: { path: string; status: number; body: unknown } | null = null;
const found = (row: string) => (contract.cases.find(item => item.name === row) as unknown as { response: { status: number; body: unknown } }).response;
function core(url: string, init?: { body?: unknown }) {
  const path = url.split('/').pop()!;
  sent.push({ path, body: typeof init?.body === 'string' ? JSON.parse(init.body) : {} });
  if (refuse?.path === path) {
    return Response.json(refuse.body, { status: refuse.status });
  }
  return Response.json(path === 'authorize' ? { revision: 2 } : path === 'history' ? { revision: 1 } : { deleted: true });
}

beforeAll(async () => {
  if (!isolated) {
    return;
  }
  await observer.connect();
  vi.stubEnv('CHAT_CHANNEL_LINKING', '1');
  vi.stubEnv('CHAT_COMMERCE_ORIGIN', own);
  vi.stubEnv('CHAT_INSTALL_ORIGINS', origin);
  vi.stubEnv('CLERK_JWT_KEY', keys.publicKey.export({ type: 'spki', format: 'pem' }).toString());
  vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1');
  vi.stubEnv('CUSTOMER_IDENTITY_KEY_ID', 'k1');
  vi.stubEnv('CUSTOMER_IDENTITY_DIGEST_KEY', randomBytes(32).toString('base64url'));
  vi.stubEnv('WHATSAPP_RESTRICTED_POLICY', JSON.stringify({ version: 1, fields: ['allergies'] }));
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { body?: unknown }) => core(String(url), init)));
  getSession.mockImplementation(async (id: string) => {
    const session = sessions.get(id);
    if (!session) {
      throw Object.assign(new Error('not found'), { status: 404 });
    }
    return { status: 'active', ...session, createdAt: Date.now(), expireAt: Date.now() + 3600000, abandonAt: Date.now() + 3600000 };
  });
  revokeSession.mockResolvedValue({});
  userList.mockResolvedValue({ data: [], totalCount: 0 });
  await observer.query('INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at) VALUES (1,$1,$2,true,now()-interval \'1 hour\')', [site.installation, origin]);
  await observer.query('INSERT INTO chat_installations (organization_id,id,channel,revision,enabled,verified_at) VALUES (1,$1,\'whatsapp\',gen_random_uuid(),true,now()-interval \'1 hour\')', [whatsapp]);
  await observer.query(`INSERT INTO whatsapp_endpoints (organization_id,installation_id,phone_number_id,waba_id,app_ref,credential_ref,display_name,display_phone_number,active,revision,web_installation_id)
    VALUES (1,$1,'900100','900','main','wa-fixture','Fixture','+447700900123',true,gen_random_uuid(),$2)`, [whatsapp, site.installation]);
  await observer.query('UPDATE organizations SET clerk_org_id=CASE WHEN id=1 THEN \'one\' ELSE \'two\' END');
});

afterAll(async () => {
  if (isolated) {
    await observer.end();
  }
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.skipIf(!isolated)('confirms a WhatsApp chat once and returns only the return message', async () => {
  const who = await bound();
  const issued = await link('whatsapp_verify');
  const opened = await (await account({ action: 'link-open', secret: issued.secret })).json();

  expect(opened).toMatchObject({ purpose: 'whatsapp_verify' });
  expect(await (await account({ action: 'link-verify', secret: issued.secret }, jwt(who, { fva: [11, -1] }))).json()).toEqual({ status: 'reverify' });

  const result = await (await account({ action: 'link-verify', secret: issued.secret }, jwt(who))).json();

  expect(result.status).toBe('return');
  expect(result.url).toMatch(/^https:\/\/wa\.me\/447700900123\?text=DCLINK1%20[\w-]+$/);

  const returned = decodeURIComponent(result.url.split('text=')[1]).slice('DCLINK1 '.length);

  expect(await linkRow(issued.id)).toMatchObject({ secret_digest: linkDigest(returned), binding_id: who.binding, session_ciphertext: 'k:sealed', used_at: null });
  expect(await (await account({ action: 'link-verify', secret: issued.secret }, jwt(who))).json()).toEqual({ status: 'failed' });
});

it.skipIf(!isolated)('refuses a web continuation with one neutral answer and no grant', async () => {
  const who = await bound();
  const stranger = await bound();
  const cases: { secret: string; conversation?: string; as?: typeof who; core?: typeof refuse }[] = [];
  cases.push({ secret: randomBytes(32).toString('base64url') });
  cases.push(await link('join_whatsapp', { binding: who.binding }));
  const expired = await link('join_web', { binding: who.binding });
  await observer.query('UPDATE chat_channel_links SET issued_at=issued_at-interval \'1 hour\',expires_at=expires_at-interval \'1 hour\' WHERE id=$1', [expired.id]);
  cases.push(expired);
  cases.push({ ...await link('join_web', { binding: who.binding }), as: stranger });
  cases.push({ ...await link('join_web', { binding: who.binding, web: randomUUID() }) });
  for (const row of ['authorize_boundary', 'authorize_stale_revision']) {
    cases.push({ ...await link('join_web', { binding: who.binding }), core: { path: 'authorize', ...found(row) } });
  }
  const gone = await bound();
  const revoked = await link('join_web', { binding: gone.binding });
  await observer.query('UPDATE customer_identity_bindings SET state=\'revoked\',revoked_at=clock_timestamp(),revoked_by=\'operator\',revoked_reason=\'operator\' WHERE id=$1', [gone.binding]);
  cases.push({ ...revoked, as: gone });

  for (const item of cases) {
    refuse = item.core ?? null;
    const response = await account({ action: 'link-join', secret: item.secret }, jwt(item.as ?? who));

    expect([response.status, await response.json()]).toEqual([200, { status: 'failed' }]);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(item.conversation ? await grants(item.conversation) : []).toEqual([]);
  }
  refuse = null;
});

it.skipIf(!isolated)('joins only while the number the link names still leads to that web chat', async () => {
  const who = await bound();
  const issued = await link('join_web', { binding: who.binding });
  const reference = (web: string | null) => observer.query('UPDATE whatsapp_endpoints SET web_installation_id=$2 WHERE installation_id=$1', [whatsapp, web]);
  const join = async () => (await account({ action: 'link-join', secret: issued.secret }, jwt(who))).json();
  await reference(null);
  try {
    expect(await join()).toEqual({ status: 'failed' });
    expect(await grants(issued.conversation)).toEqual([]);
  } finally {
    await reference(site.installation);
  }

  expect(await join()).toMatchObject({ status: 'joined' });
});

it.skipIf(!isolated)('asks to try again while the sign-in provider is unavailable, and keeps the link', async () => {
  const who = await bound();
  const issued = await link('join_web', { binding: who.binding });
  const join = async (change: Record<string, unknown> = {}) => (await account({ action: 'link-join', secret: issued.secret }, jwt(who, change))).json();
  const down = () => getSession.mockRejectedValueOnce(Object.assign(new Error('unavailable'), { status: 500 }));

  // Without a factor age the provider is asked for recent verification, then with one for liveness only.
  for (const change of [{ fva: undefined }, {}]) {
    down();

    expect(await join(change)).toEqual({ status: 'unavailable' });
    expect((await linkRow(issued.id)).used_at).toBeNull();
  }

  expect(await join()).toMatchObject({ status: 'joined' });
});

it.skipIf(!isolated)('asks to try again while Core is unavailable, keeps the link, and fails a refusal', async () => {
  const who = await bound();
  const issued = await link('join_web', { binding: who.binding });
  const join = async () => (await account({ action: 'link-join', secret: issued.secret }, jwt(who))).json();

  for (const [path, status, answer] of [['history', 500, 'unavailable'], ['authorize', 503, 'unavailable'], ['authorize', 403, 'failed']] as const) {
    refuse = { path, status, body: {} };

    expect([path, status, await join()]).toEqual([path, status, { status: answer }]);
    expect((await linkRow(issued.id)).used_at).toBeNull();
    expect(await grants(issued.conversation)).toEqual([]);
  }
  refuse = null;

  expect(await join()).toMatchObject({ status: 'joined' });
});

async function joined() {
  const who = await bound();
  const issued = await link('join_web', { binding: who.binding });
  const response = await account({ action: 'link-join', secret: issued.secret }, jwt(who));
  const body = await response.json();

  expect(body).toMatchObject({ status: 'joined', installation: site.installation, origin });
  expect(body.token).toBeUndefined();

  const chat = { slot: body.slot as string, token: cookieToken(response)! };
  return { who, issued, chat, bearer: () => jwt(who), cookie: response.headers.get('set-cookie')! };
}

// Ages a joined chat's grant: issued then, and expired an hour later.
async function age(conversation: string, by: string) {
  await observer.query(`UPDATE chat_visitor_grants SET issued_at=issued_at-$2::interval, expires_at=expires_at-$2::interval,
    customer_upgraded_at=customer_upgraded_at-$2::interval WHERE conversation_id=$1 AND customer_binding_id IS NOT NULL`, [conversation, by]);
}

it.skipIf(!isolated)('returns an expired chat for 30 days only under a new live sign-in, restoring nothing', async () => {
  const { who, issued, chat, bearer, cookie } = await joined();

  expect(cookie).toContain('Max-Age=2592000');

  await observer.query(`UPDATE chat_visitor_grants SET mailbox_id=gen_random_uuid(), binding_digest=token_digest, binding_verified_at=clock_timestamp(),
    binding_until=clock_timestamp()+interval '1 day', email_alerts=true, allow_recovery=true, alert_activated_at=clock_timestamp()
    WHERE conversation_id=$1`, [issued.conversation]);
  await age(issued.conversation, '29 days');
  const [before] = await grants(issued.conversation);
  const issues = async () => (await observer.query('SELECT 1 FROM audit_logs WHERE action=\'chat_issued\' AND metadata->>\'conversation\'=$1', [issued.conversation])).rowCount;
  const audited = (await issues())!;

  // The cookie alone, or an expired grant before the return, answers nothing.
  for (const [command, signedIn] of [
    [{ action: 'check' }, undefined],
    [{ action: 'history', revision: null, after: 0, read: null }, undefined],
    [{ action: 'customer-start' }, undefined],
    [{ action: 'customer-history', revision: null, after: 0, read: null }, bearer()],
    [{ action: 'customer-send', retry: randomUUID(), revision: 1, text: 'Book me in.' }, bearer()],
  ] as const) {
    const response = await post(command, { ...chat, bearer: signedIn });

    expect([command.action, response.status, response.headers.get('set-cookie')]).toEqual([command.action, 403, null]);
  }

  expect(await grants(issued.conversation)).toEqual([before]);

  const again = { subject: who.subject, session: `sess_${randomUUID()}` };
  sessions.delete(who.session);
  sessions.set(again.session, { userId: again.subject });
  sent.length = 0;
  const response = await post({ action: 'customer-start' }, { ...chat, bearer: jwt(again) });

  expect([response.status, await response.json()]).toEqual([200, { customer: true }]);
  expect(cookieToken(response)).toBe(chat.token);
  expect(response.headers.get('set-cookie')).toContain('Max-Age=2592000');

  const [after] = await grants(issued.conversation);

  expect(sent.find(item => item.path === 'authorize')!.body).toMatchObject({ actor: before.actor_id, channel: 'web', binding: who.binding, expires: after.expires_at.getTime() });
  expect(after.provider_session_digest).not.toBe(before.provider_session_digest);
  expect(after.binding_revision).not.toBe(before.binding_revision);
  expect(after.issued_at.getTime()).toBeGreaterThan(before.expires_at.getTime());
  // Short of Core's one-hour maximum, so a database clock ahead of Core's is still accepted.
  expect(after.expires_at.getTime() - after.issued_at.getTime()).toBeLessThanOrEqual(59 * 60_000);
  expect(after.expires_at.getTime() - after.issued_at.getTime()).toBeGreaterThan(58 * 60_000);
  expect(after.customer_upgraded_at.getTime()).toBeGreaterThan(before.expires_at.getTime());
  expect(after).toMatchObject({ revoked_at: null, binding_digest: null, binding_verified_at: null, binding_until: null, email_alerts: false, allow_recovery: false, alert_activated_at: null });
  expect(await issues()).toBe(audited + 1);
});

it.skipIf(!isolated)('asks to try again, changing nothing, while an expired chat cannot be checked', async () => {
  const { who, issued, chat, bearer } = await joined();
  await age(issued.conversation, '2 hours');
  const before = await grants(issued.conversation);
  const down = Object.assign(new Error('unavailable'), { status: 500 });
  const outages: Record<string, () => void> = {
    'liveness unavailable': () => getSession.mockRejectedValueOnce(down),
    'liveness throttled': () => getSession.mockRejectedValueOnce(Object.assign(new Error('slow down'), { status: 429 })),
    'membership read failed': () => userList.mockRejectedValueOnce(down),
    'Core history failed': () => {
      refuse = { path: 'history', status: 500, body: {} };
    },
    'Core authorize failed': () => {
      refuse = { path: 'authorize', status: 500, body: {} };
    },
  };
  for (const [label, outage] of Object.entries(outages)) {
    outage();
    const response = await post({ action: 'customer-start' }, { ...chat, bearer: bearer() });

    expect([label, response.status, response.headers.get('set-cookie')]).toEqual([label, 503, null]);
    expect([label, await grants(issued.conversation)]).toEqual([label, before]);

    refuse = null;
  }

  expect(sessions.has(who.session)).toBe(true);
  expect((await post({ action: 'customer-start' }, { ...chat, bearer: bearer() })).status).toBe(200);
});

it.skipIf(!isolated)('leaves a grant expired for more than 30 days to nobody, not even withdrawal', async () => {
  const { issued, chat } = await joined();
  await age(issued.conversation, '31 days');
  await post({ action: 'customer-end' }, chat);

  expect((await grants(issued.conversation))[0].revoked_at).toBeNull();
});

it.skipIf(!isolated)('refuses an expired chat in every other case, changing nothing', async () => {
  type Joined = Awaited<ReturnType<typeof joined>>;
  const sql = (text: string) => async (item: Joined) => {
    await observer.query(text, [item.issued.conversation]);
  };
  const cases: Record<string, { then?: (item: Joined) => Promise<unknown>; as?: (item: Joined) => Promise<string>; token?: string; age?: string }> = {
    'past retention': { age: '31 days' },
    'revoked grant': { then: sql('UPDATE chat_visitor_grants SET revoked_at=clock_timestamp() WHERE conversation_id=$1') },
    'customer ended': { then: item => post({ action: 'customer-end' }, item.chat) },
    'unlinked': { then: item => unlinkCustomer(1, 'clerk', item.who.subject) },
    'erased': { then: item => eraseCustomerIdentity(1, item.who.binding, 'operator') },
    'other subject': { as: async () => jwt(await bound()) },
    'other browser credential': { token: 'a'.repeat(64) },
    'other binding record': { then: async item => observer.query('UPDATE chat_conversation_bindings SET binding_id=$2 WHERE conversation_id=$1', [item.issued.conversation, (await bound()).binding]) },
    'closed conversation': { then: sql('UPDATE chat_conversation_bindings SET binding_id=NULL WHERE conversation_id=$1') },
    'session no longer live': { then: async item => sessions.delete(item.who.session) },
  };
  for (const [label, scenario] of Object.entries(cases)) {
    const item = await joined();
    await age(item.issued.conversation, scenario.age ?? '2 hours');
    await scenario.then?.(item);
    const before = await grants(item.issued.conversation);
    sent.length = 0;
    const bearer = scenario.as ? await scenario.as(item) : item.bearer();
    const response = await post({ action: 'customer-start' }, { ...item.chat, token: scenario.token ?? item.chat.token, bearer });

    expect([label, response.status, response.headers.get('set-cookie')]).toEqual([label, 403, null]);
    expect([label, sent.filter(call => call.path === 'authorize')]).toEqual([label, []]);
    expect([label, await grants(item.issued.conversation)]).toEqual([label, before]);
  }
  // An anonymous chat that expired is not brought back by signing in.
  const slot = randomUUID();
  const token = cookieToken(await post({ action: 'issue', consent: true }, { slot }))!;
  await observer.query(`UPDATE chat_visitor_grants SET issued_at=issued_at-interval '2 hours', expires_at=expires_at-interval '2 hours'
    WHERE customer_binding_id IS NULL AND thread_id IS NULL`);

  expect((await post({ action: 'customer-start' }, { slot, token, bearer: jwt(await bound()) })).status).toBe(403);
});

it.skipIf(!isolated)('joins once, sends web and restricted fields, and shows a Core boundary as 403', async () => {
  const { who, issued, chat, bearer } = await joined();
  const [grant] = await grants(issued.conversation);

  expect(grant).toMatchObject({ customer_binding_id: who.binding, thread_id: null, revoked_at: null });
  expect(grant.provider_session_digest).toBeTruthy();
  expect(await (await account({ action: 'link-join', secret: issued.secret }, bearer())).json()).toEqual({ status: 'failed' });

  for (const row of ['web_boundary_send', 'no_channel_boundary_history', 'web_without_restricted']) {
    const sending = row !== 'no_channel_boundary_history';
    refuse = { path: sending ? 'send' : 'history', ...found(row) };
    sent.length = 0;
    const response = await post(sending
      ? { action: 'customer-send', retry: randomUUID(), revision: 1, text: 'Can you move it to Friday?' }
      : { action: 'customer-history', revision: 1, after: 0, read: null }, { ...chat, bearer: bearer() });

    expect(response.status).toBeGreaterThanOrEqual(400);

    const call = sent.find(item => item.path === refuse!.path)!;

    expect(call.body).toMatchObject({ channel: 'web', binding: who.binding });
    expect(call.body.restricted).toEqual(sending ? { version: 1, fields: ['allergies'] } : undefined);
  }
  refuse = null;

  expect((await grants(issued.conversation))[0].revoked_at).toBeNull();
});

it.skipIf(!isolated)('signs out only the session of the token and keeps the Commerce grant', async () => {
  const { who, issued, bearer } = await joined();
  revokeSession.mockClear();

  expect((await account({ action: 'sign-out', session: 'sess_other' }, bearer())).status).toBe(403);
  expect((await account({ action: 'sign-out' })).status).toBe(403);
  expect(revokeSession).not.toHaveBeenCalled();
  expect(await (await account({ action: 'sign-out' }, bearer())).json()).toEqual({ confirmed: true });
  expect(revokeSession.mock.calls).toEqual([[who.session]]);
  expect((await grants(issued.conversation))[0].revoked_at).toBeNull();
});

it.skipIf(!isolated)('returns a lapsed bound chat only when Core authorizes the later expiry', async () => {
  const { who, issued, chat } = await joined();
  // The join itself also asks for less than Core's one-hour maximum.
  const [made] = await grants(issued.conversation);

  expect(made.expires_at.getTime() - made.issued_at.getTime()).toBeLessThanOrEqual(59 * 60_000);
  expect(made.expires_at.getTime() - made.issued_at.getTime()).toBeGreaterThan(58 * 60_000);

  await observer.query('UPDATE chat_visitor_grants SET expires_at=clock_timestamp()+interval \'5 minutes\' WHERE conversation_id=$1', [issued.conversation]);
  const [before] = await grants(issued.conversation);
  const again = { subject: who.subject, session: `sess_${randomUUID()}` };
  sessions.delete(who.session);
  sessions.set(again.session, { userId: again.subject });
  const start = () => post({ action: 'customer-start' }, { ...chat, bearer: jwt(again) });

  for (const [core, status] of [[{ status: 403, body: {} }, 403], [found('authorize_stale_revision'), 503], [{ status: 502, body: {} }, 503]] as const) {
    refuse = { path: 'authorize', ...core };
    const response = await start();

    expect(response.status).toBe(status);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(await grants(issued.conversation)).toEqual([before]);
  }
  refuse = null;
  sent.length = 0;
  const response = await start();

  expect([response.status, await response.json()]).toEqual([200, { customer: true }]);
  expect(cookieToken(response)).toBe(chat.token);

  const [after] = await grants(issued.conversation);
  const authorized = sent.find(item => item.path === 'authorize')!.body;

  expect(after.provider_session_digest).not.toBe(before.provider_session_digest);
  expect(after.expires_at.getTime()).toBeGreaterThan(before.expires_at.getTime() + 50 * 60_000);
  expect(authorized).toMatchObject({ actor: before.actor_id, channel: 'web', binding: who.binding, expires: after.expires_at.getTime() });
});

it.skipIf(!isolated)('issues and redeems no link while linking is off', async () => {
  const issued = await link('whatsapp_verify');
  vi.stubEnv('CHAT_CHANNEL_LINKING', '');
  try {
    for (const action of ['link-open', 'link-verify', 'link-join']) {
      expect((await account({ action, secret: issued.secret })).status).toBe(403);
    }

    expect((await account({ action: 'sign-out' })).status).toBe(403);

    const slot = randomUUID();
    const token = cookieToken(await post({ action: 'issue', consent: true }, { slot }));

    expect((await post({ action: 'link-whatsapp' }, { slot, token })).status).toBe(403);
  } finally {
    vi.stubEnv('CHAT_CHANNEL_LINKING', '1');
  }
});

it.skipIf(!isolated)('offers WhatsApp only with exactly one number, with no binding for an anonymous chat', async () => {
  const slot = randomUUID();
  const token = cookieToken(await post({ action: 'issue', consent: true }, { slot }))!;
  const chat = { slot, token };

  expect(await (await post({ action: 'link-status' }, chat)).json()).toEqual({ joined: false, offered: true });

  const result = await (await post({ action: 'link-whatsapp' }, chat)).json();
  const secret = decodeURIComponent(result.url.split('text=')[1]).slice('DCLINK1 '.length);
  const digest = createHash('sha256').update(secret).digest('hex');

  expect((await observer.query('SELECT purpose,binding_id FROM chat_channel_links WHERE secret_digest=$1', [digest])).rows).toEqual([{ purpose: 'join_whatsapp', binding_id: null }]);

  await observer.query('UPDATE whatsapp_endpoints SET active=false WHERE installation_id=$1', [whatsapp]);
  try {
    expect(await (await post({ action: 'link-status' }, chat)).json()).toEqual({ joined: false, offered: false });
    expect(await (await post({ action: 'link-whatsapp' }, chat)).json()).toEqual({ status: 'failed' });
  } finally {
    await observer.query('UPDATE whatsapp_endpoints SET active=true WHERE installation_id=$1', [whatsapp]);
  }
});

it.skipIf(!isolated)('keeps a joined actor’s files from the other actor of the conversation', async () => {
  vi.stubEnv('DIALOGCART_CUSTOMER_ATTACHMENTS', '1');
  vi.stubEnv('DIALOGCART_ATTACHMENT_POLICY', JSON.stringify({ unsent_seconds: 600, retention_seconds: 86400, anonymous: { enabled: false, files: 1, bytes: 1_000_000 } }));
  for (const [key, value] of Object.entries({ ENDPOINT: 'http://127.0.0.1:9', REGION: 'r', BUCKET: 'files', ENVIRONMENT: 'test', ACCESS_KEY_ID: 'run', SECRET_ACCESS_KEY: 's', CLEANUP_ACCESS_KEY_ID: 'clean', CLEANUP_SECRET_ACCESS_KEY: 's' })) {
    vi.stubEnv(`ATTACHMENT_S3_${key}`, value);
  }
  await observer.query('INSERT INTO chat_attachment_storage (bucket, environment) VALUES (\'files\',\'test\') ON CONFLICT (singleton) DO NOTHING');
  await observer.query('INSERT INTO organization_speech_settings (organization_id,attachments) VALUES (1,true) ON CONFLICT (organization_id) DO UPDATE SET attachments=true');
  const sharp = (await import('sharp')).default;
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).png().toBuffer();
  const first = await joined();
  const second = await joined();
  // Files stay closed while assistance governs the tenant.
  vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');
  // Two web actors of one conversation.
  await observer.query('UPDATE chat_visitor_grants SET conversation_id=$1 WHERE conversation_id=$2', [first.issued.conversation, second.issued.conversation]);
  const [a, b] = [first, second].map(async item => (await observer.query('SELECT actor_id FROM chat_visitor_grants WHERE customer_binding_id=$1', [item.who.binding])).rows[0].actor_id as string);
  const response = await attachmentPost(new NextRequest(`${own}/api/chat/attachments`, {
    method: 'POST',
    body: frame({ ...site, slot: first.chat.slot, mode: 'customer', upload: randomUUID(), declared_type: 'image/png' }, png),
    headers: { 'content-type': 'application/octet-stream', 'sec-fetch-site': 'same-origin', 'origin': own, 'cookie': `${name(first.chat.slot)}=${first.chat.token}`, 'authorization': `Bearer ${first.bearer()}` },
  }));
  const uploaded = await response.json();

  expect([response.status, uploaded]).toMatchObject([200, { type: 'png' }]);

  const file = uploaded.id as string;
  const stored = (await observer.query('SELECT content_revision FROM chat_attachments WHERE id=$1', [file])).rows[0];
  const read = async (actor: string) => attachmentContent({ organization: 1, conversation: first.issued.conversation, actor, attachment: file, revision: Number(stored.content_revision), representation: 'image', purpose: 'send' });

  expect(await read(await a!)).toBeTruthy();
  expect(await read(await b!)).toBeNull();
});

it.skipIf(!isolated)('offers staff and customer notices to every web grant of one binding only', async () => {
  const who = await bound();
  const slot = randomUUID();
  const token = cookieToken(await post({ action: 'issue', consent: true }, { slot }))!;
  const chat = { slot, token };
  const digest = createHash('sha256').update(`ordinary-v1:${token}`).digest('hex');
  const first = (await observer.query('SELECT * FROM chat_visitor_grants WHERE token_digest=$1', [digest])).rows[0];
  const issued = { conversation: first.conversation_id as string };
  const revision = first.installation_revision as string;
  const mailbox = randomUUID();
  const verified = Date.now() - 30000;
  const identity = () => ({ installation: site.installation, origin, organizationId: 1, conversationId: issued.conversation, actorId: first.actor_id, revision, digest: first.token_digest, generation: first.binding_revision, mailbox, alerts: true, recovery: false, consent: true, ordinary: true, protected: false, erased: false, purpose: 'enroll' as const, verified, until: verified + 3600000 });

  expect(await changeVisitorBinding(site, { action: 'enroll', generation: first.binding_revision, mailbox, token: chat.token, alerts: true, recovery: false }, identity)).toBeTruthy();

  await observer.query('UPDATE chat_visitor_grants SET customer_upgraded_at=clock_timestamp(),customer_binding_id=$2,provider_session_digest=repeat(\'a\',64) WHERE token_digest=$1', [first.token_digest, who.binding]);

  const actor = randomUUID();
  const other = randomUUID();
  await observer.query(`INSERT INTO chat_visitor_grants SELECT (jsonb_populate_record(g, jsonb_build_object(
    'token_digest', repeat('b',64), 'binding_digest', repeat('b',64), 'actor_id', $2::text, 'mailbox_id', $3::text))).* FROM chat_visitor_grants g WHERE token_digest=$1`, [first.token_digest, actor, other]);

  const preference = (await grants(issued.conversation)).find(row => row.actor_id === first.actor_id)!.binding_revision as string;
  const project = (customer: boolean, capture: (target: unknown) => void = () => {}) => {
    const event = randomUUID();
    return projectRecipients({ organization: 1, conversation: issued.conversation, installation: site.installation, origin, event, customer, after: null }, (asked) => {
      const row = asked === actor ? actor : first.actor_id;
      return { organization: 1, installation: site.installation, revision, conversation: issued.conversation, event, actor: row, grant: revision, preference, customer, binding: asked === actor ? other : mailbox, member: null, user: null, org: null, ordinary: true, verified: true, current: true, since: verified, expires: verified + 3600000 };
    }, capture);
  };
  const targets: unknown[] = [];

  expect(await project(false)).toEqual({ next: null });
  expect(await project(true, target => targets.push(target))).toEqual({ next: null });
  // A grant first seen by this scan is observed now and offered by the next one.
  expect(targets).toHaveLength(1);

  targets.length = 0;

  expect(await project(true, target => targets.push(target))).toEqual({ next: null });
  expect(targets.map(target => (target as { actor: string }).actor).sort()).toEqual([first.actor_id, actor].sort());

  await observer.query('UPDATE chat_visitor_grants SET customer_binding_id=$2 WHERE actor_id=$1', [actor, (await bound()).binding]);

  expect(await project(false)).toBeNull();
});
