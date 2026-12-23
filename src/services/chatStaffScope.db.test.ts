import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, type Mock, vi } from 'vitest';

import { browseInbox, handleEnquiry, loadAssistance, loadCategories, saveCategory } from '@/app/[locale]/(auth)/business-dashboard/conversations/actions';

import { staffActor } from './chatInbox';
import { setCapabilities } from './chatOperators';

// W10a: SEC-10 and SEC-16 deterministic counterparts with mocked authentication.
// A dual-membership actor, per-organization roles and grants, and zero dispatch on every denial.
const { auth, list } = vi.hoisted(() => ({ auth: vi.fn(), list: vi.fn() }));
vi.mock('@clerk/nextjs/server', () => ({ auth, clerkClient: async () => ({ organizations: { getOrganizationMembershipList: list } }) }));
const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1' && process.env.DB_NAME === 'dialogcart_test_chat' && process.env.DB_HOST?.startsWith('/') && process.env.CHAT_FIXTURE_USER;
// Fixture owner: resets tables the application role may not delete, and reads audit rows.
const observer = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.CHAT_FIXTURE_USER, database: 'dialogcart_test_chat' });

const A = { id: 1, org: 'alpha' };
const B = { id: 2, org: 'beta' };
type Rights = Partial<Record<'reply' | 'triage' | 'history' | 'reassign', boolean>>;
type Member = { user: string; id: string; role: string };
const all: Rights = { reply: true, triage: true, history: true, reassign: true };
let clerk: Record<string, Member[]> = {};
const catalogues: Record<string, string> = {};
const fixture = { dualA: '', dualB: '', solo: '', peerA: '', peerB: '' };

beforeAll(async () => {
  if (isolated) {
    await observer.connect();
  }
});

beforeEach(async () => {
  if (!isolated) {
    return;
  }
  vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
  vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
  vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1,2');
  vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '');
  await observer.query('DELETE FROM chat_operator_access; DELETE FROM chat_categories; DELETE FROM organization_members');
  await observer.query('UPDATE organizations SET clerk_org_id=CASE id WHEN 1 THEN $1 ELSE $2 END WHERE id IN (1,2)', [A.org, B.org]);
  // dual: admin in alpha, plain member in beta. inv: the inverse. solo: member of both, grant in alpha only.
  clerk = {
    [A.org]: [{ user: 'dual', id: 'ma', role: 'org:admin' }, { user: 'solo', id: 'sa', role: 'org:member' }, { user: 'peer', id: 'pa', role: 'org:member' }, { user: 'inv', id: 'ia', role: 'org:member' }],
    [B.org]: [{ user: 'dual', id: 'mb', role: 'org:member' }, { user: 'solo', id: 'sb', role: 'org:member' }, { user: 'peer', id: 'pb', role: 'org:member' }, { user: 'inv', id: 'ib', role: 'org:admin' }],
  };
  await observer.query(`INSERT INTO organization_members(organization_id,clerk_user_id,role) VALUES
    (1,'dual','admin'),(2,'dual','member'),(1,'solo','member'),(2,'solo','member'),(1,'peer','member'),(2,'peer','member'),(1,'inv','member'),(2,'inv','admin')`);
  // ADR-012: staff takeover needs the business capability; on here so the takeover denials below test authority.
  const rows = (await observer.query('INSERT INTO chat_categories(organization_id,categories,takeover_enabled) VALUES(1,\'[]\',true),(2,\'[]\',true) RETURNING organization_id,revision')).rows;
  for (const row of rows) {
    catalogues[row.organization_id === A.id ? A.org : B.org] = row.revision;
  }
  fixture.dualA = await grant(A.id, 'dual', 'ma', all);
  fixture.dualB = await grant(B.id, 'dual', 'mb', all);
  fixture.solo = await grant(A.id, 'solo', 'sa', all);
  fixture.peerA = await grant(A.id, 'peer', 'pa', { reply: true, history: true });
  fixture.peerB = await grant(B.id, 'peer', 'pb', { reply: true, history: true });
  list.mockImplementation(async ({ organizationId, userId, offset = 0 }: { organizationId: string; userId?: string[]; offset?: number }) => {
    const rows = (clerk[organizationId] ?? []).filter(m => !userId || userId.includes(m.user));
    return { totalCount: rows.length, data: rows.slice(offset).map(m => ({ id: m.id, role: m.role, organization: { id: organizationId }, publicUserData: { userId: m.user, firstName: m.user } })) };
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

afterAll(async () => {
  if (isolated) {
    await observer.end();
  }
});

async function grant(organization: number, user: string, membership: string, rights: Rights) {
  const revision = randomUUID();
  await observer.query('INSERT INTO chat_operator_access(organization_id,user_id,membership_id,revision,reply,triage,history,reassign) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [organization, user, membership, revision, !!rights.reply, !!rights.triage, !!rights.history, !!rights.reassign]);
  return revision;
}

function as(userId: string, orgId: string | null, orgRole = 'org:member') {
  auth.mockResolvedValue({ userId, orgId, orgRole });
}

// Every Commerce record a staff action could touch, read by the fixture owner.
async function records() {
  const read = (sql: string) => observer.query(sql).then(r => r.rows);
  return JSON.stringify([
    await read('SELECT * FROM chat_operator_access ORDER BY organization_id,user_id'),
    await read('SELECT * FROM chat_categories ORDER BY organization_id'),
    await read('SELECT * FROM organization_members ORDER BY id'),
    await read('SELECT * FROM audit_logs ORDER BY id'),
  ]);
}

const body = (send: Mock, call = -1) => JSON.parse(String(send.mock.calls.at(call)![1].body));

// Stands in for Core on the inbox endpoint (copied from chatHistoryBoundary.db.test.ts, plus staffWork).
function inboxCore(override?: (data: any) => Response | undefined) {
  return vi.fn(async (_url: string, init: RequestInit) => {
    const data = JSON.parse(String(init.body));
    const custom = override?.(data);
    if (custom) {
      return custom;
    }
    if (data.work) {
      const command = data.work.command;
      return Response.json(command.action === 'queue' ? { rows: [], more: false } : { version: command.version + 1, ordinal: command.action === 'reply' ? command.seen + 1 : null });
    }
    if (data.control) {
      return Response.json(data.control.action === 'return' ? { blocked: true } : { revision: data.revision + (data.control.action === 'reply' ? 0 : 1), ordinal: data.control.seen + 1 });
    }
    if (data.archive && data.closed !== undefined) {
      return Response.json({ closed: data.closed, version: data.version + 1 });
    }
    if (data.read) {
      return Response.json({ read: data.read });
    }
    const archive = { closed: false, version: 0 };
    return Response.json(data.conversation
      ? { revision: data.revision, owner: 'ai', more: false, archive, messages: [{ ordinal: 1, stamp: 1, body: 'hello', kind: 'visitor' }] }
      : { rows: [{ conversation: randomUUID(), revision: 1, owner: 'ai', stamp: 1, preview: 'hello', kind: 'visitor', unread: true, archive, ...(data.attention ? { attention: { alerts: { unknown: false, pending: false, failed: false, skipped: false }, open: 1, unassigned: 1 } } : {}) }], more: false });
  });
}

// All 10 E1 operations (copied from chatHistoryBoundary.db.test.ts, with the organization and recipient as parameters).
function controls(org: string, user: string, grant: string, recipient: string, conversation = randomUUID()) {
  const base = { org, user, grant, conversation, revision: 1 };
  const retry = () => randomUUID();
  return {
    open: { action: 'open' as const, org, user },
    next: { action: 'next' as const, org, user, grant, before: 10, cursor: conversation },
    detail: { ...base, action: 'detail' as const, after: 0 },
    read: { ...base, action: 'read' as const, read: 1 },
    archive: { ...base, action: 'archive' as const, version: 0, closed: true, ordinal: 2, retry: retry() },
    claim: { ...base, action: 'claim' as const, seen: 2, retry: retry() },
    takeover: { ...base, action: 'takeover' as const, seen: 2, retry: retry() },
    return: { ...base, action: 'return' as const, seen: 2, retry: retry() },
    reply: { ...base, action: 'reply' as const, seen: 2, retry: retry(), text: 'Hello' },
    transfer: { ...base, action: 'transfer' as const, seen: 2, retry: retry(), recipient },
  };
}

// All 7 E2 operations.
function work(org: string, user: string, grant: string, recipient: string, conversation = randomUUID()) {
  const catalogue = catalogues[org]!;
  const base = { org, user, grant, catalogue, conversation, enquiry: randomUUID(), revision: 1, version: 0, seen: 2 };
  return {
    queue: { action: 'queue' as const, org, user },
    next: { action: 'next' as const, org, user, grant, catalogue, stamp: 5, cursor: randomUUID() },
    claim: { ...base, action: 'claim' as const, retry: randomUUID() },
    assign: { ...base, action: 'assign' as const, recipient, retry: randomUUID() },
    reclassify: { ...base, action: 'reclassify' as const, category: randomUUID(), reason: 'routing' as const, retry: randomUUID() },
    resolve: { ...base, action: 'resolve' as const, retry: randomUUID() },
    reply: { ...base, action: 'reply' as const, text: 'Hello', retry: randomUUID() },
  };
}

// Denied before dispatch: null, no Core request and no Commerce record changed.
async function denied(send: Mock, label: string, run: () => Promise<unknown>) {
  const before = await records();
  const calls = send.mock.calls.length;

  expect(await run(), label).toBeNull();
  expect(send.mock.calls.length, label).toBe(calls);
  expect(await records(), label).toBe(before);
}

// Exactly one Core request, scoped to the given tenant and staff actor.
async function dispatched(send: Mock, label: string, organization: number, actor: string, run: () => Promise<unknown>) {
  const calls = send.mock.calls.length;
  const result = await run();

  expect(result, label).not.toBeNull();
  expect(send.mock.calls.length, label).toBe(calls + 1);
  expect(body(send), label).toMatchObject({ organization, actor });

  return result;
}

it.skipIf(!isolated)('S1/S5/G2: one dual member succeeds in each active organization with that tenant and its own membership actor', async () => {
  const send = inboxCore();
  vi.stubGlobal('fetch', send);

  for (const [scope, membership, revision, peer] of [[A, 'ma', fixture.dualA, fixture.peerA], [B, 'mb', fixture.dualB, fixture.peerB]] as const) {
    as('dual', scope.org);
    const actor = staffActor(scope.org, 'dual', membership);
    const inbox = controls(scope.org, 'dual', revision, peer);
    for (const [name, command] of Object.entries(inbox)) {
      await dispatched(send, `${scope.org} E1 ${name}`, scope.id, actor, () => browseInbox(command));
    }
    const enquiries = work(scope.org, 'dual', revision, peer);
    for (const [name, command] of Object.entries(enquiries)) {
      await dispatched(send, `${scope.org} E2 ${name}`, scope.id, actor, () => handleEnquiry(command));
    }

    expect(Object.keys(inbox)).toHaveLength(10);
    expect(Object.keys(enquiries)).toHaveLength(7);
  }

  // G2: claim, takeover and reply succeed through the server action with Core's result.
  as('dual', B.org);
  const inbox = controls(B.org, 'dual', fixture.dualB, fixture.peerB);

  expect(await browseInbox(inbox.claim)).toMatchObject({ result: { revision: 2, ordinal: 3 } });
  expect(await browseInbox(inbox.takeover)).toMatchObject({ result: { revision: 2, ordinal: 3 } });
  expect(await browseInbox(inbox.reply)).toMatchObject({ result: { revision: 1, ordinal: 3 } });
  expect(body(send).control).toMatchObject({ action: 'reply', grant: fixture.dualB, text: 'Hello' });
});

it.skipIf(!isolated)('S2: a dual member whose active organization differs from the request is denied every read and write before dispatch', async () => {
  const send = inboxCore();
  vi.stubGlobal('fetch', send);

  for (const [active, requested] of [[B, A], [A, B]] as const) {
    as('dual', active.org);
    const own = active === A ? fixture.dualA : fixture.dualB;
    const other = active === A ? fixture.dualB : fixture.dualA;
    // The requested organization with its own grant, and with the active organization's grant.
    for (const revision of [other, own]) {
      for (const [name, command] of Object.entries(controls(requested.org, 'dual', revision, fixture.peerA))) {
        await denied(send, `active ${active.org} E1 ${name} for ${requested.org}`, () => browseInbox(command));
      }
      for (const [name, command] of Object.entries(work(requested.org, 'dual', revision, fixture.peerB))) {
        await denied(send, `active ${active.org} E2 ${name} for ${requested.org}`, () => handleEnquiry(command));
      }
    }
  }

  expect(send).not.toHaveBeenCalled();
});

it.skipIf(!isolated)('S3: active beta on a conversation of alpha dispatches only beta and the beta membership; the Core denial leaves records unchanged', async () => {
  const foreign = randomUUID();
  // Core owns the conversation in alpha and refuses it to any other tenant.
  const send = inboxCore(data => (data.conversation === foreign || data.work?.command.conversation === foreign) && data.organization !== A.id ? new Response(null, { status: 404 }) : undefined);
  vi.stubGlobal('fetch', send);
  as('dual', B.org);
  const actor = staffActor(B.org, 'dual', 'mb');
  const inbox = controls(B.org, 'dual', fixture.dualB, fixture.peerB, foreign);
  const enquiries = work(B.org, 'dual', fixture.dualB, fixture.peerB, foreign);

  for (const [name, run] of [['detail', () => browseInbox(inbox.detail)], ['claim', () => browseInbox(inbox.claim)], ['work resolve', () => handleEnquiry(enquiries.resolve)]] as const) {
    const before = await records();
    const calls = send.mock.calls.length;

    expect(await run(), name).toBeNull();
    expect(send.mock.calls.length, name).toBe(calls + 1);
    expect(body(send), name).toMatchObject({ organization: B.id, actor });
    expect(await records(), name).toBe(before);
  }
});

it.skipIf(!isolated)('S4: a grant held only in alpha gives nothing while beta is active, even for a member of both', async () => {
  const send = inboxCore();
  vi.stubGlobal('fetch', send);
  as('solo', B.org);

  // The alpha grant revision with the beta payload passes every payload check, so only the grant scope denies.
  for (const [name, command] of Object.entries(controls(B.org, 'solo', fixture.solo, fixture.peerB))) {
    await denied(send, `E1 ${name}`, () => browseInbox(command));
  }
  for (const [name, command] of Object.entries(work(B.org, 'solo', fixture.solo, fixture.peerB))) {
    await denied(send, `E2 ${name}`, () => handleEnquiry(command));
  }

  // control: the same grant works in its own organization
  as('solo', A.org);
  await dispatched(send, 'alpha open', A.id, staffActor(A.org, 'solo', 'sa'), () => browseInbox(controls(A.org, 'solo', fixture.solo, fixture.peerA).open));
});

it.skipIf(!isolated)('G4: a removed or replaced Clerk membership denies every E1 and E2 read and write before dispatch', async () => {
  const send = inboxCore();
  vi.stubGlobal('fetch', send);
  as('dual', B.org);
  const live = clerk[B.org]!;

  for (const [change, members] of [
    ['removed', live.filter(m => m.user !== 'dual')],
    ['replaced', live.map(m => m.user === 'dual' ? { ...m, id: 'mb2' } : m)],
  ] as const) {
    clerk[B.org] = members;
    for (const [name, command] of Object.entries(controls(B.org, 'dual', fixture.dualB, fixture.peerB))) {
      await denied(send, `${change} E1 ${name}`, () => browseInbox(command));
    }
    for (const [name, command] of Object.entries(work(B.org, 'dual', fixture.dualB, fixture.peerB))) {
      await denied(send, `${change} E2 ${name}`, () => handleEnquiry(command));
    }
  }

  // control: the live membership is admitted again
  clerk[B.org] = live;
  await dispatched(send, 'restored', B.id, staffActor(B.org, 'dual', 'mb'), () => handleEnquiry(work(B.org, 'dual', fixture.dualB, fixture.peerB).claim));
});

it.skipIf(!isolated)('G3: the inbox and enquiry permission matrix holds through the server actions', async () => {
  const send = inboxCore();
  vi.stubGlobal('fetch', send);
  const reads = ['open', 'next', 'detail', 'read'];
  const cases = [
    { user: 'ro', rights: { reply: true, history: true }, inbox: [...reads, 'reply'], work: ['queue', 'next', 'claim', 'resolve', 'reply'] },
    { user: 'to', rights: { triage: true, history: true }, inbox: [...reads, 'return', 'archive'], work: ['queue', 'next', 'reclassify'] },
    { user: 'tr', rights: { triage: true, reassign: true, history: true }, inbox: [...reads, 'return', 'archive', 'transfer'], work: ['queue', 'next', 'reclassify', 'assign'] },
    { user: 'tn', rights: { triage: true, reply: true, history: true }, inbox: [...reads, 'claim', 'takeover', 'reply', 'return', 'archive'], work: ['queue', 'next', 'claim', 'resolve', 'reply', 'reclassify'] },
  ];
  const revisions = new Map<string, string>();
  for (const { user, rights } of cases) {
    clerk[B.org]!.push({ user, id: `m${user}`, role: 'org:member' });
    revisions.set(user, await grant(B.id, user, `m${user}`, rights));
  }

  for (const { user, inbox, work: allowed } of cases) {
    as(user, B.org);
    const actor = staffActor(B.org, user, `m${user}`);
    for (const [name, command] of Object.entries(controls(B.org, user, revisions.get(user)!, fixture.peerB))) {
      const label = `${user} E1 ${name}`;
      await (inbox.includes(name) ? dispatched(send, label, B.id, actor, () => browseInbox(command)) : denied(send, label, () => browseInbox(command)));
    }
    for (const [name, command] of Object.entries(work(B.org, user, revisions.get(user)!, fixture.peerB))) {
      const label = `${user} E2 ${name}`;
      await (allowed.includes(name) ? dispatched(send, label, B.id, actor, () => handleEnquiry(command)) : denied(send, label, () => handleEnquiry(command)));
    }
  }
});

it.skipIf(!isolated)('a Core control result with the wrong seen ordinal or revision is rejected', async () => {
  let wrong: object = {};
  const send = inboxCore(data => data.control ? Response.json(wrong) : undefined);
  vi.stubGlobal('fetch', send);
  as('dual', B.org);
  const inbox = controls(B.org, 'dual', fixture.dualB, fixture.peerB);

  for (const [name, result] of [
    ['claim', { revision: 2, ordinal: 4 }],
    ['takeover', { revision: 1, ordinal: 3 }],
    ['reply', { revision: 2, ordinal: 3 }],
  ] as const) {
    wrong = result;
    const before = await records();

    expect(await browseInbox(inbox[name]), name).toBeNull();
    expect(body(send).control.action, name).toBe(name);
    expect(await records(), name).toBe(before);
  }
}, 30000);

it.skipIf(!isolated)('E3: category administration follows the role and membership of the active organization only', async () => {
  const send = inboxCore();
  vi.stubGlobal('fetch', send);
  const item = { id: null, name: 'Delivery', description: 'Delivery questions', members: [] };
  const create = (orgId: string, actor: string) => ({ action: 'save' as const, item, actor, orgId, revision: null });
  await observer.query('DELETE FROM chat_categories');
  const stored = async (organization: number) => (await observer.query('SELECT revision FROM chat_categories WHERE organization_id=$1', [organization])).rows.length;

  // dual: admin in alpha
  as('dual', A.org, 'org:admin');

  expect(await loadCategories()).toMatchObject({ orgId: A.org, actor: 'dual', revision: null });

  await denied(send, 'alpha admin saves for beta', () => saveCategory(create(B.org, 'dual')));

  expect(await saveCategory(create(A.org, 'dual'))).toBeTruthy();
  expect([await stored(A.id), await stored(B.id)]).toEqual([1, 0]);

  // dual: plain member in beta, whatever the session role claims
  for (const role of ['org:member', 'org:admin']) {
    as('dual', B.org, role);
    await denied(send, `beta ${role} load`, () => loadCategories());
    await denied(send, `beta ${role} save beta`, () => saveCategory(create(B.org, 'dual')));
    await denied(send, `beta ${role} save alpha`, () => saveCategory(create(A.org, 'dual')));
  }

  // inv: the inverse
  for (const role of ['org:member', 'org:admin']) {
    as('inv', A.org, role);
    await denied(send, `inv alpha ${role} load`, () => loadCategories());
    await denied(send, `inv alpha ${role} save`, () => saveCategory(create(A.org, 'inv')));
  }
  as('inv', B.org, 'org:admin');

  expect(await loadCategories()).toMatchObject({ orgId: B.org, actor: 'inv', revision: null, items: [] });

  await denied(send, 'beta admin saves for alpha', () => saveCategory(create(A.org, 'inv')));

  expect(await saveCategory(create(B.org, 'inv'))).toBeTruthy();
  expect([await stored(A.id), await stored(B.id)]).toEqual([1, 1]);
  expect(send).not.toHaveBeenCalled();
});

it.skipIf(!isolated)('G6: assistance is reported for the active organization only, and not without one', async () => {
  vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1');
  as('dual', A.org);

  expect(await loadAssistance()).toBe(true);

  as('dual', B.org);

  expect(await loadAssistance()).toBe(false);

  for (const [userId, orgId] of [['dual', null], ['dual', 'gamma'], ['', A.org]] as const) {
    as(userId, orgId);

    expect(await loadAssistance(), `${userId}/${orgId}`).toBeNull();
  }
});

it.skipIf(!isolated)('ADR-012: disabling takeover refuses only new staff takeovers and waits for one in flight', async () => {
  const send = inboxCore();
  const core = send.getMockImplementation()!;
  let during: (() => Promise<void>) | undefined;
  send.mockImplementation(async (url: string, init: RequestInit) => {
    await during?.();
    return core(url, init);
  });
  vi.stubGlobal('fetch', send);
  as('dual', A.org, 'org:admin');
  const actor = staffActor(A.org, 'dual', 'ma');
  const inbox = controls(A.org, 'dual', fixture.dualA, fixture.peerA);
  const wait = () => new Promise(resolve => setTimeout(resolve, 150));

  // Takeover first: the admin's disable waits for its commit, then applies.
  let disable: Promise<unknown> | undefined;
  let settled = false;
  let waited = false;
  during = async () => {
    disable = setCapabilities({ orgId: A.org, actor: 'dual', revision: catalogues[A.org]!, enquiry_enabled: false, takeover_enabled: false })
      .finally(() => {
        settled = true;
      });
    await wait();
    waited = !settled;
  };
  await dispatched(send, 'takeover in flight', A.id, actor, () => browseInbox(inbox.takeover));
  during = undefined;

  expect(await disable).toEqual(expect.any(String));
  expect(waited).toBe(true);

  await denied(send, 'takeover after disable', () => browseInbox({ ...inbox.takeover, retry: randomUUID() }));
  for (const name of ['claim', 'reply', 'return', 'transfer'] as const) {
    await dispatched(send, `${name} after disable`, A.id, actor, () => browseInbox(inbox[name]));
  }

  expect(await browseInbox(inbox.detail)).toMatchObject({ result: { takeover: false, enquiry: false } });

  // Disable first: the takeover waits for it to commit, then is refused.
  await observer.query('UPDATE chat_categories SET takeover_enabled=true WHERE organization_id=$1', [A.id]);
  await dispatched(send, 'enabled again', A.id, actor, () => browseInbox({ ...inbox.takeover, retry: randomUUID() }));
  const calls = send.mock.calls.length;
  await observer.query('BEGIN');
  await observer.query('SELECT pg_advisory_xact_lock(11007, $1)', [A.id]);
  await observer.query('UPDATE chat_categories SET takeover_enabled=false WHERE organization_id=$1', [A.id]);
  const pending = browseInbox({ ...inbox.takeover, retry: randomUUID() });
  await wait();
  await observer.query('COMMIT');

  expect(await pending).toBeNull();
  expect(send.mock.calls).toHaveLength(calls);
});

it.skipIf(!isolated)('ADR-012 3E: with both capabilities off, existing threads and enquiries can still be worked', async () => {
  const send = inboxCore();
  vi.stubGlobal('fetch', send);
  as('dual', A.org, 'org:admin');
  const actor = staffActor(A.org, 'dual', 'ma');
  const catalogue = await setCapabilities({ orgId: A.org, actor: 'dual', revision: catalogues[A.org]!, enquiry_enabled: false, takeover_enabled: false });

  expect(catalogue).toEqual(expect.any(String));

  const inbox = controls(A.org, 'dual', fixture.dualA, fixture.peerA);
  const enquiries = work(A.org, 'dual', fixture.dualA, fixture.peerA);
  await dispatched(send, 'close', A.id, actor, () => browseInbox(inbox.archive));
  await dispatched(send, 'reopen', A.id, actor, () => browseInbox({ ...inbox.archive, version: 1, closed: false, retry: randomUUID() }));
  for (const name of ['reply', 'resolve'] as const) {
    await dispatched(send, `enquiry ${name}`, A.id, actor, () => handleEnquiry({ ...enquiries[name], catalogue: catalogue! }));
  }
});
