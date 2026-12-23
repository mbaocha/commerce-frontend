import { createHash, randomUUID } from 'node:crypto';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { browseInbox, handleEnquiry } from '@/app/[locale]/(auth)/business-dashboard/conversations/actions';
import { connection } from '@/libs/DB';

import { issueVisitor, visitorHistory } from './chatAdmission';
import { staffActor } from './chatInbox';

// P3-7 Stage A: pins the Phase 2 boundary between `history` and operational rights. No src change.
// Setup and mocks are copied from chatInbox.db.test.ts and chatWork.db.test.ts.
const { auth, list } = vi.hoisted(() => ({ auth: vi.fn(), list: vi.fn() }));
vi.mock('@clerk/nextjs/server', () => ({ auth, clerkClient: async () => ({ organizations: { getOrganizationMembershipList: list } }) }));
const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1' && process.env.DB_NAME === 'dialogcart_test_chat' && process.env.DB_HOST?.startsWith('/');
const org = 'boundary';

beforeEach(async () => {
  if (!isolated) {
    return;
  }
  await connection.query('UPDATE organizations SET clerk_org_id=$1 WHERE id=1', [org]);
  vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
  vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
  vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function members(ids: string[]) {
  list.mockImplementation(async ({ userId }) => {
    const names = ids.filter(id => !userId || userId.includes(id));
    return { totalCount: names.length, data: names.map(id => ({ id: `m${id}`, role: 'org:member', organization: { id: org }, publicUserData: { userId: id, firstName: id } })) };
  });
}

function as(user: string) {
  auth.mockResolvedValue({ orgId: org, userId: user, orgRole: 'org:member' });
}

async function insert(user: string, revision: string, rights: Partial<Record<'reply' | 'triage' | 'history' | 'reassign', boolean>>) {
  await connection.query('INSERT INTO chat_operator_access(organization_id,user_id,membership_id,revision,reply,triage,history,reassign) VALUES(1,$1,$2,$3,$4,$5,$6,$7)', [user, `m${user}`, revision, !!rights.reply, !!rights.triage, !!rights.history, !!rights.reassign]);
}

// Stands in for Core on the history inbox endpoint.
function inboxCore() {
  return vi.fn(async (_url: string, init: RequestInit) => {
    const data = JSON.parse(String(init.body));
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

function controls(user: string, grant: string, conversation = randomUUID()) {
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
    transfer: { ...base, action: 'transfer' as const, seen: 2, retry: retry(), recipient: randomUUID() },
  };
}

// Phase 2 characterization (expected to change in Stage B): every staffInbox action requires history.
it.skipIf(!isolated)('Phase 2 characterization (expected to change in Stage B): history=false denies every staffInbox action even with triage, reply and reassign', async () => {
  const grant = randomUUID();
  members(['u1', 'v1']);
  as('u1');
  await insert('u1', grant, { triage: true, reply: true, reassign: true });
  await insert('v1', randomUUID(), { reply: true, history: true });
  const send = inboxCore();
  vi.stubGlobal('fetch', send);
  const all = controls('u1', grant);

  for (const [name, command] of Object.entries(all)) {
    expect(await browseInbox(command), name).toBeNull();
  }

  expect(Object.keys(all)).toHaveLength(10);
  expect(send).not.toHaveBeenCalled();

  // control: the same actions are reachable once history is granted, so the denial above is the history gate
  await connection.query('UPDATE chat_operator_access SET history=true WHERE user_id=\'u1\'');

  expect(await browseInbox(all.open)).toBeTruthy();
  expect(send).toHaveBeenCalledTimes(1);
});

it.skipIf(!isolated)('the same grant without history uses the staffWork queue, claim and reassign with a projection-only contract', async () => {
  const grant = randomUUID();
  const recipient = randomUUID();
  const responder = randomUUID();
  const catalogue = randomUUID();
  const category = randomUUID();
  members(['u2', 'v2', 'r2']);
  await insert('u2', grant, { triage: true, reply: true, reassign: true });
  await insert('v2', recipient, { reply: true });
  await insert('r2', responder, { reply: true });
  await connection.query('INSERT INTO chat_categories VALUES(1,$1,$2)', [catalogue, JSON.stringify([{ id: category, name: 'Access', description: 'Access questions', members: ['mu2', 'mv2', 'mr2'] }])]);
  const row = { conversation: randomUUID(), enquiry: randomUUID(), revision: 1, version: 0, seen: 2, stamp: 1, category, question: 'Width?', assigned: false, mine: false, claimable: true, receipt: null };
  const restricted = { ...row, enquiry: randomUUID(), stamp: 2, category: null, claimable: false, restricted: true as const };
  let rows: Record<string, unknown>[] = [row, restricted];
  const send = vi.fn(async (_url: string, init: RequestInit) => {
    const { work } = JSON.parse(String(init.body));
    return work.command.action === 'queue' ? Response.json({ rows, more: false }) : Response.json({ version: 1, ordinal: null });
  });
  vi.stubGlobal('fetch', send);
  const queue = (user: string) => {
    as(user);
    return handleEnquiry({ action: 'queue', user, org });
  };
  const base = { org, user: 'u2', grant, catalogue, conversation: row.conversation, enquiry: row.enquiry, revision: 1, seen: 2, version: 0 };
  const projection = 'assigned category claimable conversation enquiry label mine question receipt recipients revision seen stamp version withheld';

  const page = await queue('u2');

  expect(page?.page?.rows).toHaveLength(2);
  expect(Object.keys(page!.page!.rows[0]!).sort()).toEqual(projection.split(' '));
  expect(Object.keys(page!.page!.rows[1]!).sort()).toEqual([...projection.split(' '), 'restricted'].sort());

  for (const key of ['body', 'preview', 'messages', 'text']) {
    expect(page!.page!.rows.every(r => !(key in r))).toBe(true);
  }

  expect(page?.page?.rows[0]?.recipients.map(r => r.name).sort()).toEqual(['r2', 'u2', 'v2']);

  as('u2');

  expect(await handleEnquiry({ ...base, action: 'claim', retry: randomUUID() })).toEqual({ page: null });
  expect(await handleEnquiry({ ...base, action: 'assign', recipient, retry: randomUUID() })).toEqual({ page: null });
  expect(send.mock.calls.map(([, init]) => JSON.parse(String(init.body)).work.command.action)).toEqual(['queue', 'claim', 'assign']);

  // restricted rows are visible to triage only
  as('r2');
  const sent = send.mock.calls.length;

  expect(await handleEnquiry({ action: 'queue', user: 'r2', org })).toBeNull();

  rows = [row];

  expect((await queue('r2'))?.page?.rows.map(r => r.enquiry)).toEqual([row.enquiry]);
  expect(send).toHaveBeenCalledTimes(sent + 2);

  // a stub row with an extra body or preview key is rejected
  for (const extra of [{ preview: 'secret preview' }, { body: 'secret body' }, { messages: [] }]) {
    rows = [{ ...row, ...extra }];

    expect(await queue('u2')).toBeNull();
  }
});

it.skipIf(!isolated)('history only can open and detail but is denied claim, return, reply, transfer and archive before dispatch', async () => {
  const grant = randomUUID();
  members(['h3']);
  as('h3');
  await insert('h3', grant, { history: true });
  const send = inboxCore();
  vi.stubGlobal('fetch', send);
  const all = controls('h3', grant);

  expect(await browseInbox(all.open)).toMatchObject({ grant, result: { rows: [{ preview: 'hello' }] } });
  expect(await browseInbox(all.detail)).toMatchObject({ result: { messages: [{ body: 'hello' }] } });
  expect(send).toHaveBeenCalledTimes(2);

  for (const name of ['claim', 'takeover', 'return', 'reply', 'transfer', 'archive'] as const) {
    expect(await browseInbox(all[name]), name).toBeNull();
  }

  expect(send).toHaveBeenCalledTimes(2);
});

it.skipIf(!isolated)('a transfer target without history is not offered as a recipient', async () => {
  const grant = randomUUID();
  const withHistory = randomUUID();
  const without = randomUUID();
  members(['u4', 'a4', 'b4']);
  as('u4');
  await insert('u4', grant, { triage: true, reassign: true, history: true });
  await insert('a4', withHistory, { reply: true, history: true });
  await insert('b4', without, { reply: true });
  const conversation = randomUUID();
  const send = vi.fn(async (_url: string, init: RequestInit) => {
    const data = JSON.parse(String(init.body));
    if (data.control) {
      return Response.json({ revision: data.revision + 1, ordinal: data.control.seen + 1 });
    }
    const exclude = createHash('sha256').update([staffActor(org, 'u4', 'mu4'), grant].join(':')).digest('hex');
    return Response.json({ revision: 1, owner: 'human', control: 'joined', exclude, more: false, archive: { closed: false, version: 0 }, messages: [{ ordinal: 1, stamp: 1, body: 'hello', kind: 'visitor' }] });
  });
  vi.stubGlobal('fetch', send);
  const all = controls('u4', grant, conversation);

  expect((await browseInbox(all.detail))?.result).toMatchObject({ recipients: [{ name: 'a4', revision: withHistory }], withheld: false });
  expect(send).toHaveBeenCalledTimes(1);
  expect(await browseInbox({ ...all.transfer, recipient: without })).toBeNull();
  expect(send).toHaveBeenCalledTimes(1);
  expect(await browseInbox({ ...all.transfer, recipient: withHistory })).toMatchObject({ result: { ordinal: 3 } });
  expect(send).toHaveBeenCalledTimes(2);
});

it.skipIf(!isolated)('ADR-012 5A: an off tenant keeps customer history', async () => {
  const site = { installation: randomUUID(), origin: `https://${randomUUID()}.example.org` };
  await connection.query('INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at) VALUES (1,$1,$2,true,now())', [site.installation, site.origin]);
  const token = (await issueVisitor(site, true))!.token;
  const messages = [{ ordinal: 1, kind: 'visitor', body: 'Hello' }, { ordinal: 2, kind: 'ai', body: 'Hi' }];
  const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ revision: 1, read: 0, unread: false, messages }));
  vi.stubGlobal('fetch', send);
  vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');

  expect(await visitorHistory({ ...site, token }, { revision: null, read: null, after: 0 })).toMatchObject({ messages });
  expect(send).toHaveBeenCalledTimes(1);
});
