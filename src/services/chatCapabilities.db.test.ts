import { Client } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';

import { connection } from '@/libs/DB';
import { capabilityHints, editCategory, listCategories, lockedChatCategories, setCapabilities } from '@/services/chatOperators';

const { auth, list } = vi.hoisted(() => ({ auth: vi.fn(), list: vi.fn() }));
vi.mock('@clerk/nextjs/server', () => ({ auth, clerkClient: async () => ({ organizations: { getOrganizationMembershipList: list } }) }));
const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1' && process.env.DB_NAME === 'dialogcart_test_chat' && process.env.DB_HOST?.startsWith('/') && process.env.CHAT_FIXTURE_USER;
// The application role may append audit rows but never read them.
const observer = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.CHAT_FIXTURE_USER, database: 'dialogcart_test_chat' });

const offLists = [['', ''], ['3', ''], ['1,x', ''], ['1,2', '0']] as const;

// ADR-012 Phase 1 (1E): business-wide capability flags on the revisioned chat assistance row.
it.skipIf(!isolated)('capability flags are admin-written, revisioned, audited, tenant-scoped and default disabled', async () => {
  await observer.connect();
  onTestFinished(() => observer.end());
  const orgId = 'shop';
  const actor = 'owner';
  auth.mockResolvedValue({ orgId, userId: actor, orgRole: 'org:admin' });
  const live = (role = 'org:admin') => ({ totalCount: 1, data: [{ id: 'a', role, organization: { id: orgId }, publicUserData: { userId: actor } }] });
  list.mockImplementation(async () => live());
  await connection.query('UPDATE organizations SET clerk_org_id=\'shop\' WHERE id=1');
  await connection.query('UPDATE organizations SET clerk_org_id=\'other\' WHERE id=2');
  // ADR-012 5A: capability administration needs a listed tenant.
  vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1,2');
  const off = { enquiry_enabled: false, takeover_enabled: false };
  const on = { enquiry_enabled: true, takeover_enabled: true };
  const cmd = { orgId, actor, revision: null as string | null, ...on };

  // No admin membership row yet: refused.
  expect(await setCapabilities(cmd)).toBeNull();

  await connection.query('INSERT INTO organization_members(organization_id,clerk_user_id,role) VALUES(1,\'owner\',\'admin\')');

  // Absent row: both disabled, for the dashboard and for admission.
  expect(await listCategories()).toMatchObject({ revision: null, items: [], capabilities: off });

  const client = await connection.connect();
  try {
    await client.query('BEGIN');

    expect(await lockedChatCategories(client, 1)).toEqual({ categories: [], capabilities: off });

    await client.query('ROLLBACK');
  } finally {
    client.release();
  }

  // Off, malformed and other-tenant lists deny the read and the write, leaving no row and no audit.
  for (const [on, drain] of offLists) {
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', on);
    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', drain);

    expect(await listCategories()).toBeNull();
    expect(await setCapabilities(cmd)).toBeNull();
  }

  expect((await observer.query('SELECT 1 FROM chat_categories')).rowCount).toBe(0);

  vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1,2');
  vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '');

  // Shape, binding and role checks.
  for (const invalid of [{ enquiry_enabled: 'yes' }, { takeover_enabled: null }, { extra: true }, { orgId: 'other' }, { actor: 'intruder' }]) {
    expect(await setCapabilities({ ...cmd, ...invalid } as typeof cmd)).toBeNull();
  }
  auth.mockResolvedValueOnce({ orgId, userId: actor, orgRole: 'org:member' });

  expect(await setCapabilities(cmd)).toBeNull();

  // Membership revoked between the session check and the commit: refused (recheck after write).
  list.mockResolvedValueOnce(live()).mockResolvedValueOnce(live('org:member'));

  expect(await setCapabilities(cmd)).toBeNull();

  list.mockRejectedValueOnce(new Error('offline'));

  expect(await setCapabilities(cmd)).toBeNull();
  expect(await listCategories()).toMatchObject({ revision: null, capabilities: off });

  // Insert-if-absent with an empty catalog; concurrent first writes: exactly one wins.
  const race = await Promise.all([setCapabilities(cmd), setCapabilities({ ...cmd, enquiry_enabled: false })]);

  expect(race.filter(Boolean)).toHaveLength(1);

  const first = (await listCategories())!;

  expect(first.items).toEqual([]);
  expect(first.revision).toBe(race.find(Boolean));

  const stored = await observer.query('SELECT categories FROM chat_categories WHERE organization_id=1');

  expect(stored.rows[0].categories).toEqual([]);

  // Stale revision refused; current revision rotates it.
  expect(await setCapabilities({ ...cmd, revision: null, ...off })).toBeNull();

  const second = await setCapabilities({ ...cmd, revision: first.revision, enquiry_enabled: true, takeover_enabled: false });

  expect(second).toBeTruthy();
  expect(second).not.toBe(first.revision);
  expect(await listCategories()).toMatchObject({ revision: second, capabilities: { enquiry_enabled: true, takeover_enabled: false } });

  // Shared revision with categories: a category edit made against the old revision conflicts, and vice versa.
  const category = { action: 'save' as const, actor, orgId, item: { id: null, name: 'Access', description: 'Entry', members: [] } };

  expect(await editCategory({ ...category, revision: first.revision })).toBeNull();

  const third = await editCategory({ ...category, revision: second });

  expect(third).toBeTruthy();
  expect(await setCapabilities({ ...cmd, revision: second, ...off })).toBeNull();

  const fourth = await setCapabilities({ ...cmd, revision: third, ...off });

  expect(fourth).toBeTruthy();

  // Flags are written without touching the catalog; categories keep the flags.
  const current = (await listCategories())!;

  expect(current.items.map(item => item.name)).toEqual(['Access']);
  expect(current.capabilities).toEqual(off);

  // Turning the tenant off keeps the stored flags and revision.
  const kept = () => observer.query('SELECT revision,enquiry_enabled,takeover_enabled FROM chat_categories WHERE organization_id=1').then(r => r.rows);
  const before = await kept();
  vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '2');

  expect(await setCapabilities({ ...cmd, revision: fourth, ...on })).toBeNull();
  expect(await kept()).toEqual(before);

  vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1,2');

  // Audit: one row per committed capability change, none for refused attempts; never mixed with category audit.
  const audit = await observer.query('SELECT organization_id,entity_type,entity_id,user_id,metadata FROM audit_logs WHERE action=\'chat_capabilities_changed\' ORDER BY id');
  const winner = race.find(Boolean)!;
  const firstAfter = first.capabilities;

  expect(audit.rows).toHaveLength(3);
  expect(audit.rows.map(r => [r.organization_id, r.entity_type, r.entity_id, r.user_id])).toEqual(Array(3).fill([1, 'organization', 1, actor]));
  expect(audit.rows[0].metadata).toEqual({ prior: null, revision: winner, before: off, after: firstAfter });
  expect(audit.rows[1].metadata).toEqual({ prior: first.revision, revision: second, before: firstAfter, after: { enquiry_enabled: true, takeover_enabled: false } });
  expect(audit.rows[2].metadata).toEqual({ prior: third, revision: fourth, before: { enquiry_enabled: true, takeover_enabled: false }, after: off });

  // Tenant isolation: another organisation's row is untouched and reads disabled.
  auth.mockResolvedValue({ orgId: 'other', userId: actor, orgRole: 'org:admin' });
  list.mockImplementation(async () => ({ totalCount: 1, data: [{ id: 'b', role: 'org:admin', organization: { id: 'other' }, publicUserData: { userId: actor } }] }));
  await connection.query('INSERT INTO organization_members(organization_id,clerk_user_id,role) VALUES(2,\'owner\',\'admin\')');

  expect(await listCategories()).toMatchObject({ revision: null, items: [], capabilities: off });
  expect(await setCapabilities({ ...cmd, orgId: 'other', revision: fourth })).toBeNull();

  const foreign = await setCapabilities({ ...cmd, orgId: 'other', revision: null });

  expect(foreign).toBeTruthy();
  expect((await observer.query('SELECT organization_id,enquiry_enabled,takeover_enabled FROM chat_categories ORDER BY 1')).rows).toEqual([
    { organization_id: 1, enquiry_enabled: false, takeover_enabled: false },
    { organization_id: 2, enquiry_enabled: true, takeover_enabled: true },
  ]);
});

it.skipIf(!isolated)('ADR-012 5A: page hints follow the tenant state and both business flags', async () => {
  const client = await connection.connect();
  const hidden = { enquiry: false, takeover: false, return: false };
  const hints = async (on: string, drain: string) => {
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', on);
    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', drain);
    return capabilityHints(client, 1);
  };
  try {
    for (const [enquiry, takeover, onHints] of [
      [false, false, { enquiry: false, takeover: false }],
      [true, false, { takeover: false }],
      [false, true, { enquiry: false }],
      [true, true, {}],
    ] as const) {
      await connection.query('INSERT INTO chat_categories(organization_id,categories,enquiry_enabled,takeover_enabled) VALUES(1,\'[]\',$1,$2) ON CONFLICT (organization_id) DO UPDATE SET enquiry_enabled=$1,takeover_enabled=$2', [enquiry, takeover]);

      expect(await hints('1', '')).toEqual(onHints);
      expect(await hints('', '1')).toEqual(hidden);
      expect(await hints('1', '1')).toEqual(hidden);

      for (const [on, drain] of offLists) {
        expect(await hints(on, drain)).toEqual(hidden);
      }
    }
  } finally {
    client.release();
    vi.unstubAllEnvs();
  }
});
