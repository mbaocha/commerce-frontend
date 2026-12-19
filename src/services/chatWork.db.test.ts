import { createHash, randomUUID } from 'node:crypto';

import { expect, it, vi } from 'vitest';

import { handleEnquiry } from '@/app/[locale]/(auth)/business-dashboard/conversations/actions';
import { connection } from '@/libs/DB';

const { auth, list } = vi.hoisted(() => ({ auth: vi.fn(), list: vi.fn() }));
vi.mock('@clerk/nextjs/server', () => ({ auth, clerkClient: async () => ({ organizations: { getOrganizationMembershipList: list } }) }));
const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1' && process.env.DB_NAME === 'dialogcart_test_chat' && process.env.DB_HOST?.startsWith('/');

it.skipIf(!isolated)('uses current operator and recipient membership, grant and catalogue through dispatch', async () => {
  const org = 'shop';
  const user = 'u';
  const grant = randomUUID();
  const recipient = randomUUID();
  const catalogue = randomUUID();
  const category = randomUUID();
  auth.mockResolvedValue({ orgId: org, userId: user, orgRole: 'org:member' });
  const labels = new Map<string, string>();
  let users = ['u', 'v'];
  list.mockImplementation(async ({ userId }) => {
    const names = users.filter(id => !userId || userId.includes(id));
    return { totalCount: names.length, data: names.map(id => ({ id: `m${id}`, role: 'org:member', organization: { id: org }, publicUserData: { userId: id, firstName: labels.get(id) ?? id } })) };
  });
  await connection.query('UPDATE organizations SET clerk_org_id=\'shop\' WHERE id=1');
  await connection.query('INSERT INTO chat_operator_access(organization_id,user_id,membership_id,revision,triage,reassign,reply) VALUES(1,\'u\',\'mu\',$1,true,true,false),(1,\'v\',\'mv\',$2,false,false,true)', [grant, recipient]);
  await connection.query('INSERT INTO chat_categories VALUES(1,$1,$2)', [catalogue, JSON.stringify([{ id: category, name: 'Access', description: 'Access questions', members: ['mv'] }])]);
  vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
  vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
  vi.stubEnv('DIALOGCART_LOCAL_CHAT_ORG', '1');
  const open = { action: 'queue' as const, user, org };
  const row = { conversation: randomUUID(), enquiry: randomUUID(), revision: 1, version: 0, seen: 2, stamp: 1, category, question: 'Width?', assigned: false, mine: false, claimable: false, receipt: null };
  const assign = { action: 'assign' as const, user, org, grant, catalogue, recipient, conversation: row.conversation, enquiry: row.enquiry, revision: 1, seen: 2, version: 0, retry: randomUUID() };
  let assigned: typeof row & { exclude?: string } | undefined;
  let revoke = false;
  const send = vi.fn(async (_url: string, init: RequestInit) => {
    const { work } = JSON.parse(String(init.body));
    if (work.command.action === 'queue') {
      return Response.json({ rows: [assigned ?? row], more: false });
    }
    if (revoke) {
      users = ['u'];
    }
    return Response.json({ version: 1, ordinal: null });
  });
  vi.stubGlobal('fetch', send);

  expect(await handleEnquiry(open)).toBeNull();

  vi.stubEnv('DIALOGCART_LOCAL_DEVELOPMENT', '1');
  for (const change of [{ org: 'other' }, { grant: randomUUID() }, { recipient: randomUUID() }, { catalogue: null }, { actor: user }]) {
    expect(await handleEnquiry({ ...assign, ...change })).toBeNull();
  }

  expect(send).not.toHaveBeenCalled();
  expect((await handleEnquiry(open))?.page?.rows[0]?.recipients).toEqual([{ name: 'v', revision: recipient }]);
  expect(await handleEnquiry(assign)).toEqual({ page: null });
  expect(JSON.parse(String(send.mock.calls.at(-1)![1].body)).work.command.target.eligible).toEqual([category]);

  revoke = true;

  expect(await handleEnquiry(assign)).toBeNull();
  expect(await handleEnquiry(assign)).toBeNull();
  expect(send).toHaveBeenCalledTimes(3);

  users = ['u', 'v', 'w'];
  const other = randomUUID();
  await connection.query('INSERT INTO chat_operator_access(organization_id,user_id,membership_id,revision,reply) VALUES(1,\'w\',\'mw\',$1,true)', [other]);
  await connection.query('UPDATE chat_categories SET categories=jsonb_set(categories,\'{0,members}\',$1::jsonb) WHERE organization_id=1', [JSON.stringify(['mv', 'mw'])]);
  assigned = { ...row, assigned: true, version: 1 };

  expect(await handleEnquiry(open)).toBeNull();

  assigned.exclude = 'invalid';

  expect(await handleEnquiry(open)).toBeNull();

  const actor = JSON.parse(String(send.mock.calls[1]![1].body)).work.command.target.actor;
  assigned.exclude = createHash('sha256').update([actor, recipient].join(':')).digest('hex');
  const filtered = (await handleEnquiry(open))?.page?.rows[0];

  expect(filtered?.recipients).toEqual([{ name: 'w', revision: other }]);
  expect(filtered).not.toHaveProperty('exclude');

  const renewed = randomUUID();
  await connection.query('UPDATE chat_operator_access SET revision=$1 WHERE user_id=\'v\'', [renewed]);

  expect((await handleEnquiry(open))?.page?.rows[0]?.recipients).toContainEqual({ name: 'v', revision: renewed });

  labels.set('w', ' Ｖ ');
  const collision = (await handleEnquiry(open))?.page?.rows[0];

  expect(collision?.recipients).toEqual([]);
  expect(collision?.withheld).toBe(true);
  expect(await handleEnquiry({ ...assign, recipient: renewed })).toBeNull();

  labels.set('w', '');
  const unnamed = (await handleEnquiry(open))?.page?.rows[0];

  expect(unnamed?.recipients).toEqual([{ name: 'v', revision: renewed }]);
  expect(unnamed?.withheld).toBe(true);

  await connection.query('UPDATE chat_operator_access SET reassign=false WHERE user_id=\'u\'');
  assigned = undefined;
  const restricted = (await handleEnquiry(open))?.page?.rows[0];

  expect(restricted?.recipients).toEqual([]);
  expect(restricted?.withheld).toBe(false);

  const focused = { ...open, conversation: row.conversation };

  expect((await handleEnquiry(focused))?.page?.rows).toHaveLength(1);
  expect(JSON.parse(String(send.mock.calls.at(-1)![1].body)).work.command.conversation).toBe(row.conversation);
  expect(await handleEnquiry({ ...focused, conversation: randomUUID() })).toBeNull();
  expect(await handleEnquiry({ ...focused, conversation: 'bad' })).toBeNull();

  users = [];

  expect(await handleEnquiry(focused)).toBeNull();

  expect(await handleEnquiry(open)).toBeNull();

  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
