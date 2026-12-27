import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';

import { NextRequest } from 'next/server';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { browseInbox, handleEnquiry } from '@/app/[locale]/(auth)/business-dashboard/conversations/actions';
import { POST } from '@/app/api/chat/route';
import { connection } from '@/libs/DB';

import { staffActor } from './chatInbox';

// ADR-011 Phase 3 W10b (SEC-16 G5, SEC-10 S3): staff server actions through mocked Clerk auth against a real Core.
// Every Core-owned write is checked against its authoritative Core row, not the dispatch payload.
// Runs only under a02run-assist.py, whose Core substitutions are: lifespan off and TenantAssistance installed by
// hand. ADR-012 D03: return review reads no configuration, so the former assistance_policy._controls stub is gone. Setup is copied from chatCustomerRoute.db.test.ts and chatHistoryBoundary.db.test.ts.
const { auth, list } = vi.hoisted(() => ({ auth: vi.fn(), list: vi.fn() }));
vi.mock('@clerk/nextjs/server', () => ({ auth, clerkClient: async () => ({ organizations: { getOrganizationMembershipList: list } }) }));

const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1' && process.env.DB_NAME === 'dialogcart_test_chat'
  && process.env.DB_HOST?.startsWith('/') && process.env.CHAT_FIXTURE_USER
  && /^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.CORE_BASE_URL ?? '') && process.env.DIALOGCART_LOCAL_DEVELOPMENT === '1';
const assisted = isolated && !!process.env.CHAT_CORE_ASSISTANCE;
const fixture = { host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.CHAT_FIXTURE_USER };
const core = new Client({ ...fixture, database: 'dialogcart_core' });
// The application role cannot read audit_logs; the fixture role observes Commerce rows.
const observer = new Client({ ...fixture, database: 'dialogcart_test_chat' });

// Clerk organizations alpha (tenant 1) and beta (tenant 2). `dual` is a member of both with distinct memberships.
const directory: Record<string, { user: string; membership: string; name: string }[]> = {
  alpha: [{ user: 'staff', membership: 'ms', name: 'Sam' }, { user: 'peer', membership: 'mp', name: 'Pat' }, { user: 'dual', membership: 'ma', name: 'Dee' }],
  beta: [{ user: 'dual', membership: 'mb', name: 'Dee' }],
};
const grants = { staff: randomUUID(), peer: randomUUID(), dualA: randomUUID(), dualB: randomUUID() };
const catalogue = randomUUID();
// Beta has a capability row and no categories; its staff commands quote that row's revision.
const betaCatalogue = randomUUID();
const categories = [randomUUID(), randomUUID()] as const;
const actors = {
  staff: staffActor('alpha', 'staff', 'ms'),
  peer: staffActor('alpha', 'peer', 'mp'),
  dualB: staffActor('beta', 'dual', 'mb'),
};

function as(user: string, org: string) {
  auth.mockResolvedValue({ orgId: org, userId: user, orgRole: 'org:member' });
}

// A chat as a widget send leaves it: visitor message 1 was leased and answered (chatCustomerRoute `visitor` and `answered`).
// `human` seeds a chat that waits for staff with no assignee.
async function seed(organization: number, owner: 'ai' | 'human' = 'ai') {
  const conversation = randomUUID();
  const visitor = randomUUID();
  await core.query('INSERT INTO core_state.conversations(organization_id,conversation_id,last_ordinal,ownership_revision,response_owner) VALUES($1,$2,1,3,$3)', [organization, conversation, owner]);
  await core.query(`INSERT INTO core_state.conversation_actors(organization_id,conversation_id,actor_id,kind,expires_at)
    VALUES ($1,$2,$3,'visitor',now()+interval '1 hour')`, [organization, conversation, visitor]);
  await core.query(`INSERT INTO core_state.conversation_messages
    (organization_id,conversation_id,actor_id,retry_id,ordinal,body,request_digest,expires_at)
    VALUES ($1,$2,$3,$3,1,'Ask about the width and check the lift',decode(repeat('00',32),'hex'),now()+interval '1 day')`, [organization, conversation, visitor]);
  await core.query(`INSERT INTO core_state.conversation_turns
    (organization_id,conversation_id,actor_id,retry_id,request_digest,ownership_revision,input_ordinal,reply_ordinal,publication_cutoff,trial_revision)
    VALUES ($1,$2,$3,$3,decode(repeat('00',32),'hex'),3,1,2,now(),0)`, [organization, conversation, visitor]);
  return conversation;
}

// Two enquiries in visitor message 1, both in the first category.
async function enquiries(organization: number, conversation: string) {
  const ids = [randomUUID(), randomUUID()];
  await core.query(`INSERT INTO core_state.conversation_enquiries
    (organization_id,conversation_id,ordinal,goal,enquiry_id,span_start,span_end,category_id,uses_primary_context,proposal_digest)
    VALUES ($1,$2,1,1,$3,0,19,$5,false,decode(repeat('01',32),'hex')),($1,$2,1,2,$4,24,38,$5,false,decode(repeat('02',32),'hex'))`, [organization, conversation, ...ids, categories[0]]);
  return ids as [string, string];
}

const row = async (sql: string, params: unknown[]) => (await core.query(sql, params)).rows;
const conversationRow = async (conversation: string) => (await row(`SELECT organization_id::int AS org,response_owner AS owner,ownership_revision::int AS revision,last_ordinal::int AS last
  FROM core_state.conversations WHERE conversation_id=$1`, [conversation]))[0];
const handover = async (conversation: string, revision: number) => (await row(`SELECT action,principal,actor_id,actor_grant,assignee,grant_revision,retry_id,seen::int,notice::int
  FROM core_state.handovers WHERE conversation_id=$1 AND revision=$2`, [conversation, revision]))[0];
const message = async (conversation: string, ordinal: number) => (await row(`SELECT m.actor_id,m.retry_id,m.body,a.kind FROM core_state.conversation_messages m
  JOIN core_state.conversation_actors a USING (organization_id,conversation_id,actor_id) WHERE m.conversation_id=$1 AND m.ordinal=$2`, [conversation, ordinal]))[0];
const work = async (conversation: string, enquiry: string) => row(`SELECT version::int,action,actor_id,actor_revision,reason,category_id,assignee,grant_revision,
  ownership_revision::int AS revision,seen::int,reply_ordinal::int AS reply,retry_id FROM core_state.enquiry_work
  WHERE conversation_id=$1 AND enquiry_id=$2 ORDER BY version`, [conversation, enquiry]);

const coreTables = ['conversations', 'conversation_actors', 'conversation_messages', 'conversation_turns', 'conversation_archive', 'handovers', 'conversation_enquiries', 'enquiry_work', 'enquiry_changes', 'notice_sources'];
async function coreState() {
  const state: Record<string, string[]> = {};
  for (const table of coreTables) {
    state[table] = (await core.query(`SELECT to_jsonb(t)::text AS r FROM core_state.${table} t ORDER BY 1`)).rows.map(r => r.r);
  }
  return state;
}
async function commerceState() {
  const state: Record<string, string[]> = {};
  for (const table of ['chat_operator_access', 'chat_categories', 'audit_logs', 'organizations']) {
    state[table] = (await observer.query(`SELECT to_jsonb(t)::text AS r FROM ${table} t ORDER BY 1`)).rows.map(r => r.r);
  }
  return state;
}

// Every request this file sends to Core, as sent.
function dispatched(spy: { mock: { calls: Parameters<typeof fetch>[] } }) {
  return spy.mock.calls.filter(([url]) => String(url).endsWith('/api/conversations/inbox')).map(([, init]) => JSON.parse(String(init?.body)));
}

beforeAll(async () => {
  if (!assisted) {
    return;
  }
  await core.connect();
  await observer.connect();
  vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1,2');
  vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '');
  list.mockImplementation(async ({ organizationId, userId, offset }: { organizationId: string; userId?: string[]; offset: number }) => {
    const items = (directory[organizationId] ?? []).filter(m => !userId || userId.includes(m.user));
    return { totalCount: items.length, data: items.slice(offset).map(m => ({ id: m.membership, role: 'org:member', organization: { id: organizationId }, publicUserData: { userId: m.user, firstName: m.name } })) };
  });
  await connection.query('UPDATE organizations SET clerk_org_id=CASE WHEN id=1 THEN \'alpha\' ELSE \'beta\' END WHERE id IN (1,2)');
  await connection.query(`INSERT INTO chat_operator_access(organization_id,user_id,membership_id,revision,reply,triage,history,reassign) VALUES
    (1,'staff','ms',$1,true,true,true,true),(1,'peer','mp',$2,true,false,true,false),(1,'dual','ma',$3,true,true,true,true),(2,'dual','mb',$4,true,true,true,true)`, [grants.staff, grants.peer, grants.dualA, grants.dualB]);
  // ADR-012: staff takeover needs the business capability.
  await connection.query('INSERT INTO chat_categories(organization_id,revision,categories,takeover_enabled) VALUES(2,$1,\'[]\',true)', [betaCatalogue]);
  await connection.query('INSERT INTO chat_categories(organization_id,revision,categories,takeover_enabled) VALUES(1,$1,$2,true)', [catalogue, JSON.stringify([
    { id: categories[0], name: 'Access', description: 'Access questions', members: ['ms', 'mp'] },
    { id: categories[1], name: 'Billing', description: 'Billing questions', members: ['ms', 'mp'] },
  ])]);
});

afterAll(async () => {
  vi.unstubAllEnvs();
  if (assisted) {
    await core.end();
    await observer.end();
  }
});

it.skipIf(!assisted)('E1 inbox read, archive, takeover, reply, transfer and return reach the authoritative Core records', async () => {
  const conversation = await seed(1);
  as('staff', 'alpha');
  const base = { org: 'alpha', user: 'staff', grant: grants.staff, conversation };

  // read-only detail, so the write cases below start from a confirmed Core state
  expect((await browseInbox({ ...base, action: 'detail', revision: 3, after: 0 }))?.result).toMatchObject({ revision: 3, owner: 'ai', control: 'ai', archive: { closed: false, version: 0 } });

  // read progress
  expect((await browseInbox({ ...base, action: 'read', revision: 3, read: 1 }))?.result).toEqual({ read: 1 });
  expect(await row('SELECT kind,read_ordinal::int AS read FROM core_state.conversation_actors WHERE conversation_id=$1 AND actor_id=$2', [conversation, actors.staff])).toEqual([{ kind: 'staff', read: 1 }]);

  // archive: close then reopen
  const close = randomUUID();
  const reopen = randomUUID();

  expect((await browseInbox({ ...base, action: 'archive', revision: 3, version: 0, closed: true, ordinal: 1, retry: close }))?.result).toEqual({ closed: true, version: 1 });
  expect((await browseInbox({ ...base, action: 'archive', revision: 3, version: 1, closed: false, ordinal: 1, retry: reopen }))?.result).toEqual({ closed: false, version: 2 });
  expect(await row(`SELECT ordinal::int,ownership_revision::int AS revision,version::int,actor_id,retry_id,closed FROM core_state.conversation_archive
    WHERE conversation_id=$1 ORDER BY version`, [conversation])).toEqual([
    { ordinal: 1, revision: 3, version: 1, actor_id: actors.staff, retry_id: close, closed: true },
    { ordinal: 1, revision: 3, version: 2, actor_id: actors.staff, retry_id: reopen, closed: false },
  ]);

  // takeover
  const takeover = randomUUID();

  expect((await browseInbox({ ...base, action: 'takeover', revision: 3, seen: 1, retry: takeover }))?.result).toEqual({ revision: 4, ordinal: 2 });
  expect(await conversationRow(conversation)).toEqual({ org: 1, owner: 'human', revision: 4, last: 2 });
  expect(await handover(conversation, 4)).toEqual({ action: 'join', principal: 'staff', actor_id: actors.staff, actor_grant: grants.staff, assignee: actors.staff, grant_revision: grants.staff, retry_id: takeover, seen: 1, notice: 2 });

  // reply
  const reply = randomUUID();

  expect((await browseInbox({ ...base, action: 'reply', revision: 4, seen: 2, retry: reply, text: 'The doorway is 90 cm wide.' }))?.result).toEqual({ revision: 4, ordinal: 3 });
  expect(await message(conversation, 3)).toEqual({ actor_id: actors.staff, retry_id: reply, body: 'The doorway is 90 cm wide.', kind: 'staff' });
  expect(await conversationRow(conversation)).toEqual({ org: 1, owner: 'human', revision: 4, last: 3 });

  // transfer to a current, named responder
  const transfer = randomUUID();

  expect((await browseInbox({ ...base, action: 'transfer', revision: 4, seen: 3, retry: transfer, recipient: grants.peer }))?.result).toEqual({ revision: 5, ordinal: 4 });
  expect(await handover(conversation, 5)).toEqual({ action: 'assign', principal: 'staff', actor_id: actors.staff, actor_grant: grants.staff, assignee: actors.peer, grant_revision: grants.peer, retry_id: transfer, seen: 3, notice: 4 });
  expect(await conversationRow(conversation)).toEqual({ org: 1, owner: 'human', revision: 5, last: 4 });

  // return (policy-stub scope only: Core return review is stubbed by the runner)
  const back = randomUUID();

  expect((await browseInbox({ ...base, action: 'return', revision: 5, seen: 4, retry: back }))?.result).toEqual({ revision: 6, ordinal: 5 });
  expect(await handover(conversation, 6)).toEqual({ action: 'return', principal: 'staff', actor_id: actors.staff, actor_grant: grants.staff, assignee: null, grant_revision: null, retry_id: back, seen: 4, notice: 5 });
  expect(await conversationRow(conversation)).toEqual({ org: 1, owner: 'ai', revision: 6, last: 5 });
}, 30000);

it.skipIf(!assisted)('E1 claim of a waiting chat records the claiming staff actor and grant in Core', async () => {
  const conversation = await seed(1, 'human');
  as('staff', 'alpha');
  const retry = randomUUID();

  expect((await browseInbox({ org: 'alpha', user: 'staff', grant: grants.staff, conversation, action: 'claim', revision: 3, seen: 1, retry }))?.result).toEqual({ revision: 4, ordinal: 2 });
  expect(await handover(conversation, 4)).toEqual({ action: 'join', principal: 'staff', actor_id: actors.staff, actor_grant: grants.staff, assignee: actors.staff, grant_revision: grants.staff, retry_id: retry, seen: 1, notice: 2 });
  expect(await conversationRow(conversation)).toEqual({ org: 1, owner: 'human', revision: 4, last: 2 });
}, 30000);

it.skipIf(!assisted)('a dual member acting in beta writes to beta\'s chat as the beta membership', async () => {
  const conversation = await seed(2);
  as('dual', 'beta');
  const base = { org: 'beta', user: 'dual', grant: grants.dualB, conversation };
  const takeover = randomUUID();
  const reply = randomUUID();

  expect((await browseInbox({ ...base, action: 'takeover', revision: 3, seen: 1, retry: takeover }))?.result).toEqual({ revision: 4, ordinal: 2 });
  expect(await handover(conversation, 4)).toEqual({ action: 'join', principal: 'staff', actor_id: actors.dualB, actor_grant: grants.dualB, assignee: actors.dualB, grant_revision: grants.dualB, retry_id: takeover, seen: 1, notice: 2 });
  expect((await browseInbox({ ...base, action: 'reply', revision: 4, seen: 2, retry: reply, text: 'Beta here.' }))?.result).toEqual({ revision: 4, ordinal: 3 });
  expect(await message(conversation, 3)).toEqual({ actor_id: actors.dualB, retry_id: reply, body: 'Beta here.', kind: 'staff' });
  expect(await conversationRow(conversation)).toEqual({ org: 2, owner: 'human', revision: 4, last: 3 });
}, 30000);

it.skipIf(!assisted)('E2 claim, reply, resolve, assign and reclassify reach the authoritative Core enquiry records', async () => {
  const conversation = await seed(1);
  const [first, second] = await enquiries(1, conversation);
  as('staff', 'alpha');
  const base = { org: 'alpha', user: 'staff', grant: grants.staff, catalogue, conversation, revision: 3 };

  const queue = await handleEnquiry({ action: 'queue', org: 'alpha', user: 'staff', conversation });

  expect(queue?.page?.rows.map(r => [r.enquiry, r.question, r.claimable, r.assigned])).toEqual([[first, 'Ask about the width', true, false], [second, 'check the lift', true, false]]);

  const claim = randomUUID();
  const reply = randomUUID();
  const resolve = randomUUID();

  expect(await handleEnquiry({ ...base, action: 'claim', enquiry: first, seen: 1, version: 0, retry: claim })).toEqual({ page: null });
  expect(await handleEnquiry({ ...base, action: 'reply', enquiry: first, seen: 1, version: 1, retry: reply, text: 'It is 90 cm wide.' })).toEqual({ page: null });
  expect(await handleEnquiry({ ...base, action: 'resolve', enquiry: first, seen: 2, version: 2, retry: resolve })).toEqual({ page: null });

  const own = { actor_id: actors.staff, actor_revision: grants.staff, reason: null, category_id: categories[0], assignee: actors.staff, grant_revision: grants.staff, revision: 3 };

  expect(await work(conversation, first)).toEqual([
    { ...own, version: 1, action: 'claim', seen: 1, reply: null, retry_id: claim },
    { ...own, version: 2, action: 'reply', seen: 1, reply: 2, retry_id: reply },
    { ...own, version: 3, action: 'resolve', seen: 2, reply: null, retry_id: resolve },
  ]);
  expect(await message(conversation, 2)).toEqual({ actor_id: actors.staff, retry_id: reply, body: 'It is 90 cm wide.', kind: 'staff' });
  expect(await conversationRow(conversation)).toEqual({ org: 1, owner: 'ai', revision: 3, last: 2 });

  const assign = randomUUID();
  const reclassify = randomUUID();

  expect(await handleEnquiry({ ...base, action: 'assign', enquiry: second, seen: 2, version: 0, retry: assign, recipient: grants.peer })).toEqual({ page: null });
  expect(await handleEnquiry({ ...base, action: 'reclassify', enquiry: second, seen: 2, version: 1, retry: reclassify, category: categories[1], reason: 'routing' })).toEqual({ page: null });
  expect(await work(conversation, second)).toEqual([
    { version: 1, action: 'assign', actor_id: actors.staff, actor_revision: grants.staff, reason: null, category_id: categories[0], assignee: actors.peer, grant_revision: grants.peer, revision: 3, seen: 2, reply: null, retry_id: assign },
    { version: 2, action: 'reclassify', actor_id: actors.staff, actor_revision: grants.staff, reason: 'routing', category_id: categories[1], assignee: null, grant_revision: null, revision: 3, seen: 2, reply: null, retry_id: reclassify },
  ]);
}, 30000);

it.skipIf(!assisted)('S3: a dual member active in beta reaches no alpha chat; Core denies and no row changes', async () => {
  const conversation = await seed(1);
  const [enquiry] = await enquiries(1, conversation);
  as('dual', 'beta');
  const spy = vi.spyOn(globalThis, 'fetch');
  const coreBefore = await coreState();
  const commerceBefore = await commerceState();
  const base = { org: 'beta', user: 'dual', grant: grants.dualB, conversation };
  const work = { org: 'beta', user: 'dual', grant: grants.dualB, catalogue: betaCatalogue, conversation, enquiry, revision: 3, seen: 1, version: 0 };
  const commands = {
    detail: { ...base, action: 'detail' as const, revision: 3, after: 0 },
    read: { ...base, action: 'read' as const, revision: 3, read: 1 },
    archive: { ...base, action: 'archive' as const, revision: 3, version: 0, closed: true, ordinal: 1, retry: randomUUID() },
    takeover: { ...base, action: 'takeover' as const, revision: 3, seen: 1, retry: randomUUID() },
    claim: { ...base, action: 'claim' as const, revision: 3, seen: 1, retry: randomUUID() },
    reply: { ...base, action: 'reply' as const, revision: 3, seen: 1, retry: randomUUID(), text: 'Hello' },
    return: { ...base, action: 'return' as const, revision: 3, seen: 1, retry: randomUUID() },
    transfer: { ...base, action: 'transfer' as const, revision: 3, seen: 1, retry: randomUUID(), recipient: grants.dualB },
  };

  try {
    for (const [name, command] of Object.entries(commands)) {
      expect(await browseInbox(command), name).toBeNull();
    }
    for (const command of [{ action: 'claim' as const }, { action: 'resolve' as const }, { action: 'reply' as const, text: 'Hello' }]) {
      expect(await handleEnquiry({ ...work, ...command, retry: randomUUID() }), command.action).toBeNull();
    }

    // Commerce reached Core for every command, as beta and as the beta membership only.
    const sent = dispatched(spy);

    expect(sent).toHaveLength(11);
    expect(sent.every(body => body.organization === 2 && body.actor === actors.dualB)).toBe(true);
    expect(sent.filter(body => body.work).every(body => body.work.operator.actor === actors.dualB)).toBe(true);
    expect(await coreState()).toEqual(coreBefore);
    expect(await commerceState()).toEqual(commerceBefore);
  } finally {
    spy.mockRestore();
  }
}, 60000);

// ADR-012 Phase 4 case B: a chat opened and filled by genuine widget sends (no seeded Core rows), then worked by staff.
// Needs a scripted NLU and the Commerce internal reads on P4_BRIDGE_PORT.
it.skipIf(!assisted || !process.env.P4_SCRIPT)('genuine visitor enquiries reach staff, are answered out of order and survive takeover, close and reopen', async () => {
  const own = 'https://chat.example.org';
  const site = { installation: randomUUID(), origin: 'https://shop.example.net' };
  vi.stubEnv('CHAT_COMMERCE_ORIGIN', own);
  vi.stubEnv('CHAT_INSTALL_ORIGINS', site.origin);
  const routes: Record<string, (request: Request, context: { params: Promise<{ organizationId: string }> }) => Promise<Response>> = {
    details: (await import('@/app/api/internal/organizations/[organizationId]/details/route')).GET,
    services: (await import('@/app/api/internal/organizations/[organizationId]/services/route')).GET,
  };
  const rejected: string[] = [];
  const bridge = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://127.0.0.1');
    const handler = routes[/^\/api\/internal\/organizations\/1\/(\w+)$/.exec(url.pathname)?.[1] ?? ''];
    if (req.method !== 'GET' || !handler) {
      rejected.push(`${req.method} ${url.pathname}`);
    }
    const response = req.method === 'GET' && handler
      ? await handler(new Request(url, { headers: req.headers as Record<string, string> }), { params: Promise.resolve({ organizationId: '1' }) })
      : new Response(null, { status: 404 });
    res.writeHead(response.status, { 'content-type': 'application/json' });
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>(resolve => bridge.listen(Number(process.env.P4_BRIDGE_PORT), '127.0.0.1', resolve));
  await connection.query('UPDATE organizations SET business_category_id=\'other_services\' WHERE id=1');
  await connection.query('UPDATE chat_categories SET enquiry_enabled=true WHERE organization_id=1');
  await connection.query('INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at) VALUES (1,$1,$2,true,now()-interval \'1 hour\')', [site.installation, site.origin]);

  const questions = ['Is there step-free access to the entrance?', 'Can the invoice go to my company?', 'Where can I leave a bicycle?'] as const;
  const help = { intent: 'REQUEST_ASSISTANCE', response_act: null, secondary_intent: null, has_material_condition: false, has_excess_goals: false };
  writeFileSync(process.env.P4_SCRIPT!, JSON.stringify(Object.fromEntries(questions.map((text, i) => [text, { stage1: help, stage2: { action: 'refer', quote: text, category: ['c1', 'c2', 'c1'][i], target: null } }]))));
  const captured: Record<string, unknown> = {};

  try {
    const slot = randomUUID();
    let cookie = '';
    const post = async (body: object) => {
      await observer.query('DELETE FROM chat_usage WHERE organization_id=1 AND installation_id=$1', [site.installation]);
      return POST(new NextRequest(`${own}/api/chat`, { method: 'POST', body: JSON.stringify({ ...site, slot, ...body }), headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'origin': own, cookie } }));
    };
    const opened = await post({ action: 'issue', consent: true });

    expect(opened.status).toBe(200);

    cookie = opened.headers.get('set-cookie')!.split(';')[0]!;
    const conversation = (await observer.query('SELECT conversation_id FROM chat_visitor_grants WHERE installation_id=$1', [site.installation])).rows[0].conversation_id as string;
    // a read cursor is accepted only against the current revision
    const history = async (read: number | null = null, revision: number | null = null) => (await post({ action: 'history', revision, after: 0, read })).json();
    const send = async (text: string, revision: number | null, retry = randomUUID()) => {
      const response = await post({ action: 'send', retry, revision, text });
      return { retry, status: response.status, body: await response.json() };
    };
    const count = async (table: string) => (await row(`SELECT count(*)::int AS n FROM core_state.${table} WHERE conversation_id=$1`, [conversation]))[0].n as number;
    const revisionNow = async () => (await conversationRow(conversation)).revision as number;

    // two genuine enquiries, then an identical retry of the second
    const first = await send(questions[0], null);
    const secondRevision = await revisionNow();
    const second = await send(questions[1], secondRevision);
    const rows = async () => row('SELECT enquiry_id,category_id,ordinal::int,goal::int FROM core_state.conversation_enquiries WHERE conversation_id=$1 ORDER BY ordinal,goal', [conversation]);
    const durable = await rows();
    const messagesBefore = await count('conversation_messages');
    const retried = await send(questions[1], await revisionNow(), second.retry);
    const acknowledged = await history();
    captured.sends = { first, second, retried, customer: acknowledged };

    expect([first.status, second.status, retried.status]).toEqual([200, 200, 200]);
    expect(durable.map(r => r.category_id)).toEqual([categories[0], categories[1]]);
    expect(await rows()).toEqual(durable);
    expect(await count('conversation_messages')).toBe(messagesBefore);
    expect((acknowledged as { messages: { ordinal: number; kind: string; body: string }[] }).messages.filter(m => m.kind === 'ai').map(m => [m.ordinal, /with the team/.test(m.body)])).toEqual([[2, true], [4, true]]);

    const [access, billing] = durable.map(r => r.enquiry_id as string);
    if (!access || !billing) {
      throw new Error('Expected both durable enquiry IDs');
    }
    const revision = await revisionNow();

    // inbox shows both waiting in their categories
    as('staff', 'alpha');
    const base = { org: 'alpha', user: 'staff', grant: grants.staff, catalogue, conversation, revision };
    const queue = async () => (await handleEnquiry({ action: 'queue', org: 'alpha', user: 'staff', conversation }))?.page?.rows;
    captured.queue = await queue();

    expect((await queue())?.map(r => [r.enquiry, r.question, r.claimable, r.assigned])).toEqual([[access, questions[0], true, false], [billing, questions[1], true, false]]);

    // independent assignment, replies out of order
    const seen = async () => (await conversationRow(conversation)).last as number;

    expect(await handleEnquiry({ ...base, action: 'claim', enquiry: access, seen: await seen(), version: 0, retry: randomUUID() })).toEqual({ page: null });
    expect(await handleEnquiry({ ...base, action: 'assign', enquiry: billing, seen: await seen(), version: 0, retry: randomUUID(), recipient: grants.peer })).toEqual({ page: null });

    as('peer', 'alpha');

    expect(await handleEnquiry({ ...base, user: 'peer', grant: grants.peer, action: 'reply', enquiry: billing, seen: await seen(), version: 1, retry: randomUUID(), text: 'Yes, add the company name.' })).toEqual({ page: null });

    as('staff', 'alpha');

    expect(await handleEnquiry({ ...base, action: 'reply', enquiry: access, seen: await seen(), version: 1, retry: randomUUID(), text: 'The entrance has a ramp.' })).toEqual({ page: null });

    const linked = await row('SELECT enquiry_id,reply_ordinal::int AS reply,actor_id FROM core_state.enquiry_work WHERE conversation_id=$1 AND action=\'reply\' ORDER BY reply_ordinal', [conversation]);

    expect(linked.map(r => [r.enquiry_id, r.actor_id])).toEqual([[billing, actors.peer], [access, actors.staff]]);

    // attribution and read cursors on both surfaces
    const last = await seen();
    const customer = await history();
    const staffView = (await browseInbox({ org: 'alpha', user: 'staff', grant: grants.staff, conversation, action: 'detail', revision, after: 0 }))?.result;
    captured.replied = { customer, staffView };
    for (const surface of [customer, staffView]) {
      const replies = (surface as unknown as { messages: { ordinal: number; kind: string; question?: { source: number } }[] }).messages.filter(m => m.ordinal === 5 || m.ordinal === 6);

      expect(replies.map(m => [m.ordinal, m.kind, m.question?.source])).toEqual([[5, 'staff', 3], [6, 'staff', 1]]);
    }

    expect((await browseInbox({ org: 'alpha', user: 'staff', grant: grants.staff, conversation, action: 'read', revision, read: last }))?.result).toEqual({ read: last });

    captured.customerRead = await history(last, revision);
    captured.cursors = await row('SELECT kind,read_ordinal::int AS read FROM core_state.conversation_actors WHERE conversation_id=$1 ORDER BY kind', [conversation]);

    expect(captured.cursors).toEqual(expect.arrayContaining([{ kind: 'staff', read: last }, { kind: 'visitor', read: last }]));

    // staff takeover, then close with open work
    const control = { org: 'alpha', user: 'staff', grant: grants.staff, conversation };
    const taken = (await browseInbox({ ...control, action: 'takeover', revision, seen: last, retry: randomUUID() }))?.result;

    expect(taken).toEqual({ revision: revision + 1, ordinal: last + 1 });

    const held = revision + 1;
    const work = async () => row('SELECT enquiry_id,version::int,action,assignee,category_id FROM core_state.enquiry_work WHERE conversation_id=$1 ORDER BY 1,2', [conversation]);
    const archived = async () => row('SELECT version::int,closed,actor_id FROM core_state.conversation_archive WHERE conversation_id=$1 ORDER BY version', [conversation]);
    const beforeClose = await work();
    const ownership = await conversationRow(conversation);

    expect((await browseInbox({ ...control, action: 'archive', revision: held, version: 0, closed: true, ordinal: last + 1, retry: randomUUID() }))?.result).toEqual({ closed: true, version: 1 });
    expect(await work()).toEqual(beforeClose);
    expect(await conversationRow(conversation)).toEqual(ownership);

    // reading and an identical retry do not reopen
    captured.closedDetail = (await browseInbox({ ...control, action: 'detail', revision: held, after: 0 }))?.result;
    await browseInbox({ ...control, action: 'read', revision: held, read: last + 1 });
    const lastClosed = await seen();
    const closedRetry = await send(questions[1], secondRevision, second.retry);
    captured.closedRetry = closedRetry;

    expect([closedRetry.status, closedRetry.body]).toEqual([409, null]);
    expect((await browseInbox({ ...control, action: 'detail', revision: held, after: 0 }))?.result).toMatchObject({ archive: { closed: true, version: 1 } });
    expect(await seen()).toBe(lastClosed);
    expect(await archived()).toHaveLength(1);

    // explicit reopen
    expect((await browseInbox({ ...control, action: 'archive', revision: held, version: 1, closed: false, ordinal: last + 1, retry: randomUUID() }))?.result).toEqual({ closed: false, version: 2 });

    // new customer input reopens a closed chat
    expect((await browseInbox({ ...control, action: 'archive', revision: held, version: 2, closed: true, ordinal: last + 1, retry: randomUUID() }))?.result).toEqual({ closed: true, version: 3 });

    // while staff own the chat a visitor writes through the visitor command, never an AI turn
    const note = await post({ action: 'control', command: { action: 'message', revision: held, seen: await seen(), retry: randomUUID(), text: questions[2] } });
    captured.closedSend = { status: note.status, body: await note.json() };

    expect(note.status).toBe(200);

    captured.afterInput = { archive: await archived(), conversation: await conversationRow(conversation), list: (await browseInbox({ org: 'alpha', user: 'staff', action: 'open', listing: 'open' }))?.result, enquiries: await rows() };

    expect((captured.afterInput as { list: { rows: { conversation: string }[] } }).list.rows.map(r => r.conversation)).toContain(conversation);
    expect((await conversationRow(conversation)).owner).toBe('human');

    // wrong tenant, stale revision, revoked grant and disabled capability change no Core row
    const attempt = { ...control, action: 'reply' as const, revision: held, seen: await seen(), retry: randomUUID(), text: 'Denied' };
    const unchanged = await coreState();
    as('dual', 'beta');

    expect(await browseInbox({ ...attempt, org: 'beta', user: 'dual', grant: grants.dualB })).toBeNull();

    as('staff', 'alpha');

    expect(await browseInbox({ ...attempt, revision: held - 1, retry: randomUUID() })).toBeNull();

    await connection.query('UPDATE chat_operator_access SET reply=false,triage=false WHERE organization_id=1 AND user_id=\'staff\'');

    expect(await browseInbox({ ...attempt, retry: randomUUID() })).toBeNull();

    await connection.query('UPDATE chat_operator_access SET reply=true,triage=true WHERE organization_id=1 AND user_id=\'staff\'');

    expect(await coreState()).toEqual(unchanged);

    expect((await browseInbox({ ...control, action: 'return', revision: held, seen: await seen(), retry: randomUUID() }))?.result).toMatchObject({ revision: held + 1 });

    await connection.query('UPDATE chat_categories SET enquiry_enabled=false,takeover_enabled=false WHERE organization_id=1');
    const enquiriesBefore = await rows();
    captured.disabledSend = await send(questions[2], held + 1);
    const disabledHistory = await history();
    captured.disabledHistory = disabledHistory;
    const refusal = (disabledHistory as { messages: { kind: string; body: string }[] }).messages.at(-1)!;

    expect([refusal.kind, /isn’t available in this chat\. I haven’t sent anything\./.test(refusal.body)]).toEqual(['ai', true]);

    captured.disabledTakeover = (await browseInbox({ ...control, action: 'takeover', revision: held + 1, seen: await seen(), retry: randomUUID() }))?.result ?? null;

    expect(await rows()).toEqual(enquiriesBefore);
    expect(rejected).toEqual([]);
    expect(captured.disabledTakeover).toBeNull();
    expect((await conversationRow(conversation)).owner).toBe('ai');
  } finally {
    bridge.close();
    writeFileSync(process.env.P4_CAPTURE!, JSON.stringify(captured, null, 1));
    await connection.query('UPDATE chat_categories SET categories=$1,enquiry_enabled=false,takeover_enabled=true WHERE organization_id=1', [JSON.stringify([
      { id: categories[0], name: 'Access', description: 'Access questions', members: ['ms', 'mp'] },
      { id: categories[1], name: 'Billing', description: 'Billing questions', members: ['ms', 'mp'] },
    ])]);
  }
}, 120000);
