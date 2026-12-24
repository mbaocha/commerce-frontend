import { Client } from 'pg';
import { expect, it, vi } from 'vitest';

import { connection } from '@/libs/DB';

import { operatorDirectory, setOperator, withOperator } from './chatOperators';

const { auth, list } = vi.hoisted(() => ({ auth: vi.fn(), list: vi.fn() }));
vi.mock('@clerk/nextjs/server', () => ({ auth, clerkClient: async () => ({ organizations: { getOrganizationMembershipList: list } }) }));
const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1' && process.env.DB_NAME === 'dialogcart_test_chat' && process.env.DB_HOST?.startsWith('/');
// The application role may append audit rows but never read them.
async function auditCount(action: string) {
  const observer = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.CHAT_FIXTURE_USER, database: 'dialogcart_test_chat' });
  await observer.connect();
  try {
    return (await observer.query('SELECT 1 FROM audit_logs WHERE action=$1', [action])).rowCount;
  } finally {
    await observer.end();
  }
}

it.skipIf(!isolated || !!process.env.CHAT_RESTART)('binds grants to live membership under lock, with atomic audit and revocation', async () => {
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
  vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1');
  await connection.query('UPDATE organizations SET clerk_org_id=CASE WHEN id=1 THEN \'one\' ELSE \'two\' END');
  await connection.query('INSERT INTO organization_members(organization_id,clerk_user_id,role) VALUES(1,\'owner\',\'owner\')');
  const none = { reply: false, triage: false, history: false, reassign: false, customer_identity: false, documents: false };
  const cmd = { orgId, actor, user, membership: 's', revision: null, rights: { ...none, reply: true } };
  const allowed = vi.fn(async () => true);
  auth.mockResolvedValue(operator);

  expect(await withOperator('reply', allowed)).toBeNull();
  expect(await operatorDirectory()).toBeNull();

  auth.mockResolvedValue({ ...admin, orgId: 'two' });

  expect(await setOperator(cmd)).toBeNull();

  auth.mockResolvedValue({ ...admin, orgRole: 'org:member' });

  expect(await setOperator(cmd)).toBeNull();
  expect(list).not.toHaveBeenCalled();

  auth.mockResolvedValue(admin);
  current = [member(actor, 'a'), staff];

  expect(await operatorDirectory()).toBeNull();

  current = [owner];

  expect(await setOperator(cmd)).toBeNull();

  current = [owner, staff];
  list.mockRejectedValueOnce(new Error('offline'));

  expect(await operatorDirectory()).toBeNull();

  const rows = await operatorDirectory();

  expect(rows).toHaveLength(2);
  expect(JSON.stringify(rows)).not.toContain('private-marker');
  expect(await setOperator({ ...cmd, orgId: 'two' })).toBeNull();
  expect(await setOperator({ ...cmd, rights: { ...cmd.rights, admin: true } } as typeof cmd)).toBeNull();

  await expect(connection.query('SELECT 1 FROM audit_logs')).rejects.toMatchObject({ code: '42501' });

  const attempts = await Promise.all([setOperator(cmd), setOperator(cmd)]);

  expect(attempts.filter(Boolean)).toHaveLength(1);

  const revision = attempts.find(Boolean)!;

  auth.mockResolvedValue(operator);
  for (const right of ['history', 'triage', 'reassign'] as const) {
    expect(await withOperator(right, allowed)).toBeNull();
  }

  expect(allowed).not.toHaveBeenCalled();
  expect(await withOperator('reply', allowed)).toBe(true);
  expect(await withOperator('reply', async ({ client }) => {
    await client.query('UPDATE chat_operator_access SET history=true WHERE user_id=\'staff\'');
    current = [owner];
    return true;
  })).toBeNull();
  expect(await withOperator('reply', allowed)).toBeNull();

  current = [owner, member(user, 'new')];

  expect(await withOperator('reply', allowed)).toBeNull();
  expect(allowed).toHaveBeenCalledTimes(1);

  auth.mockResolvedValue(admin);

  expect((await operatorDirectory())?.[1]).toMatchObject({ active: false, revision, rights: cmd.rights });
  expect(await setOperator({ ...cmd, membership: 'new', revision })).toBeNull();

  current = [owner];
  const cleared = await setOperator({ ...cmd, revision, rights: none });

  expect(cleared).toBeTruthy();
  expect(await operatorDirectory()).toHaveLength(1);

  current = [owner, member(user, 'new')];
  const fresh = { ...cmd, membership: 'new', revision: cleared };
  list.mockImplementationOnce(read).mockImplementationOnce(read).mockRejectedValueOnce(new Error('changed'));

  expect(await setOperator(fresh)).toBeNull();
  expect((await operatorDirectory())?.[1]).toMatchObject({ active: true, revision: cleared, rights: none });

  const next = await setOperator(fresh);

  expect(next).toBeTruthy();
  expect(await setOperator({ ...fresh, revision: next, rights: none })).toBeTruthy();

  auth.mockResolvedValue(operator);

  expect(await withOperator('reply', allowed)).toBeNull();
});

it.skipIf(!isolated || !process.env.CHAT_RESTART)('rechecks the same stored permission after a process restart', async () => {
  const orgId = 'one';
  const actor = 'owner';
  const user = 'staff';
  let membership = 'new';
  list.mockImplementation(async ({ userId }: { userId: string[] }) => ({ totalCount: userId.length, data: userId.map(userId => ({ id: userId === user ? membership : 'a', organization: { id: orgId }, role: userId === user ? 'org:member' : 'org:admin', publicUserData: { userId } })) }));
  if (process.env.CHAT_RESTART === 'seed') {
    auth.mockResolvedValue({ userId: actor, orgId, orgRole: 'org:admin' });
    const { revision } = (await connection.query('SELECT revision FROM chat_operator_access WHERE organization_id=1 AND user_id=$1', [user])).rows[0];

    expect(await setOperator({ orgId, actor, user, membership, revision, rights: { reply: true, history: false, triage: false, reassign: false, customer_identity: false, documents: false } })).toBeTruthy();

    return;
  }
  auth.mockResolvedValue({ userId: user, orgId, orgRole: 'org:member' });
  const run = vi.fn(async () => true);

  expect(await withOperator('reply', run)).toBe(true);

  for (const right of ['history', 'triage', 'reassign'] as const) {
    expect(await withOperator(right, run)).toBeNull();
  }
  membership = 'replacement';

  expect(await withOperator('reply', run)).toBeNull();
  expect(run).toHaveBeenCalledTimes(1);
});

it.skipIf(!isolated || !!process.env.CHAT_RESTART)('ADR-012 5A: an off tenant grants no new conversation right, and still revokes and grants customer identity', async () => {
  const orgId = 'one';
  const actor = 'owner';
  const user = 'offstaff';
  list.mockImplementation(async ({ userId }: { userId?: string[] }) => {
    const data = [{ id: 'a', role: 'org:admin', organization: { id: orgId }, publicUserData: { userId: actor } }, { id: 'o', role: 'org:member', organization: { id: orgId }, publicUserData: { userId: user } }].filter(item => !userId || userId.includes(item.publicUserData.userId));
    return { data, totalCount: data.length };
  });
  await connection.query('UPDATE organizations SET clerk_org_id=CASE WHEN id=1 THEN \'one\' ELSE \'two\' END');
  await connection.query('INSERT INTO organization_members(organization_id,clerk_user_id,role) VALUES(1,\'owner\',\'owner\') ON CONFLICT DO NOTHING');
  auth.mockResolvedValue({ orgId, userId: actor, orgRole: 'org:admin' });
  const none = { reply: false, triage: false, history: false, reassign: false, customer_identity: false, documents: false };
  const cmd = { orgId, actor, user, membership: 'o', revision: null as string | null, rights: none };
  const stored = async () => (await connection.query('SELECT reply,triage,history,reassign,customer_identity,documents,revision FROM chat_operator_access WHERE organization_id=1 AND user_id=$1', [user])).rows[0];
  const lists = (on: string, drain = '') => {
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', on);
    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', drain);
  };
  const off = [['', ''], ['2', ''], ['1,x', ''], ['1', '0']] as const;
  const assisting = ['reply', 'triage', 'history', 'reassign'] as const;

  const audited = await auditCount('chat_access_changed');
  for (const [on, drain] of off) {
    lists(on, drain);
    for (const right of assisting) {
      expect(await setOperator({ ...cmd, rights: { ...none, [right]: true } }), `${on}/${drain} ${right}`).toBeNull();
    }
  }

  expect(await stored()).toBeUndefined();
  expect(await auditCount('chat_access_changed')).toBe(audited);
  expect(await operatorDirectory()).toBeTruthy();

  // Existing rights may be kept or removed, never extended.
  lists('', '1');
  const granted = await setOperator({ ...cmd, rights: { ...none, reply: true, history: true } });

  expect(granted).toBeTruthy();

  lists('');
  const before = await stored();
  const kept = await auditCount('chat_access_changed');

  expect(await setOperator({ ...cmd, revision: granted, rights: { ...none, reply: true, history: true, triage: true } })).toBeNull();
  expect(await stored()).toEqual(before);
  expect(await auditCount('chat_access_changed')).toBe(kept);

  const identity = await setOperator({ ...cmd, revision: granted, rights: { ...none, reply: true, history: true, customer_identity: true, documents: false } });

  expect(identity).toBeTruthy();

  const narrowed = await setOperator({ ...cmd, revision: identity, rights: { ...none, customer_identity: true, documents: false } });

  expect(narrowed).toBeTruthy();
  expect(await setOperator({ ...cmd, revision: narrowed, rights: none })).toBeTruthy();
  expect(await stored()).toMatchObject(none);

  vi.unstubAllEnvs();
});
