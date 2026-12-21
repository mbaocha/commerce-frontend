import { expect, it, vi } from 'vitest';

import { connection } from '@/libs/DB';

import { emailPreference, setOperator } from './chatOperators';

const { auth, list } = vi.hoisted(() => ({ auth: vi.fn(), list: vi.fn() }));
vi.mock('@clerk/nextjs/server', () => ({ auth, clerkClient: async () => ({ organizations: { getOrganizationMembershipList: list } }) }));
const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1' && process.env.DB_NAME === 'dialogcart_test_chat' && process.env.DB_HOST?.startsWith('/');

it.skipIf(!isolated || !!process.env.CHAT_RESTART)('binds email opt-in to the current grant without rotating conversation access', async () => {
  const orgId = 'one';
  const actor = 'owner';
  const user = 'staff';
  const admin = { orgId, userId: actor, orgRole: 'org:admin' };
  const operator = { orgId, userId: user, orgRole: 'org:member' };
  const member = (userId: string, id: string, role = 'org:member') => ({ id, organization: { id: orgId }, role, publicUserData: { userId, firstName: userId, identifier: 'private-marker' } });
  const owner = member(actor, 'a', 'org:admin');
  const staff = member(user, 's');
  let current = [owner, staff];
  function read({ organizationId, userId, offset }: { organizationId: string;userId?: string[];offset: number }) {
    expect(organizationId).toBe(orgId);

    const data = current.filter(item => !userId || userId.includes(item.publicUserData.userId));
    return { data: data.slice(offset, offset + 1), totalCount: data.length };
  }
  list.mockImplementation(read);
  await connection.query('UPDATE organizations SET clerk_org_id=CASE WHEN id=1 THEN \'one\' ELSE \'two\' END');
  await connection.query('INSERT INTO organization_members(organization_id,clerk_user_id,role) VALUES(1,\'owner\',\'owner\')');
  const none = { reply: false, triage: false, history: false, reassign: false, customer_identity: false };
  const cmd = { orgId, actor, user, membership: 's', revision: null, rights: { ...none, reply: true } };
  const self = { user, org: orgId };
  auth.mockResolvedValue(admin);
  const grant = await setOperator(cmd);

  expect(grant).toBeTruthy();

  auth.mockResolvedValue(operator);
  const initial = await emailPreference(self);

  expect(initial).toEqual({ grant, enabled: false, version: expect.any(String) });

  const enable = { ...self, ...initial!, enabled: true };

  expect(await emailPreference({ ...enable, user: actor })).toBeNull();
  expect(await emailPreference({ ...enable, org: 'two' })).toBeNull();
  expect(await emailPreference({ ...enable, recipient: 'private-marker' } as typeof enable)).toBeNull();

  current = [member(user, 'replacement')];

  expect(await emailPreference(enable)).toBeNull();

  current = [staff];
  list.mockImplementationOnce(read).mockResolvedValueOnce({ data: [], totalCount: 0 });

  expect(await emailPreference(enable)).toBeNull();
  expect(await emailPreference(self)).toEqual(initial);

  const results = await Promise.all([emailPreference(enable), emailPreference(enable)]);

  expect(results.filter(Boolean)).toHaveLength(1);

  const on = await emailPreference(self);

  expect(on).toMatchObject({ grant, enabled: true });
  expect(on!.version).not.toBe(initial!.version);
  expect(await emailPreference(enable)).toBeNull();

  const previous = 'UPDATE chat_operator_access SET membership_id=$3,reply=$4,triage=$5,history=$6,reassign=$7,revision=gen_random_uuid() WHERE organization_id=$1 AND user_id=$2 RETURNING revision';
  await connection.query(previous, [1, user, 's', false, false, true, false]);

  expect(await emailPreference(self)).toBeNull();

  const next = (await connection.query(previous, [1, user, 's', false, true, true, false])).rows[0].revision;

  expect(await emailPreference(enable)).toBeNull();

  const reset = await emailPreference(self);

  expect(reset).toMatchObject({ grant: next, enabled: false });

  const triage = await emailPreference({ ...self, ...reset!, enabled: true });

  expect(triage?.enabled).toBe(true);

  current = [owner, staff];
  auth.mockResolvedValue(admin);
  const updated = await setOperator({ ...cmd, revision: next });

  expect(updated).toBeTruthy();

  auth.mockResolvedValue(operator);

  expect(await emailPreference({ ...self, ...triage!, enabled: false })).toBeNull();
  expect(await emailPreference(self)).toMatchObject({ grant: updated, enabled: false });
});
