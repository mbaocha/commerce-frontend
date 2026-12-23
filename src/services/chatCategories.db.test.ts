import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';

import { loadAssistance, loadCategories, saveCategory } from '@/app/[locale]/(auth)/business-dashboard/conversations/actions';
import { connection } from '@/libs/DB';

const { auth, list } = vi.hoisted(() => ({ auth: vi.fn(), list: vi.fn() }));
vi.mock('@clerk/nextjs/server', () => ({ auth, clerkClient: async () => ({ organizations: { getOrganizationMembershipList: list } }) }));
const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1' && process.env.DB_NAME === 'dialogcart_test_chat' && process.env.DB_HOST?.startsWith('/') && process.env.CHAT_FIXTURE_USER;
// The application role may append audit rows but never read them.
const observer = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.CHAT_FIXTURE_USER, database: 'dialogcart_test_chat' });

it.skipIf(!isolated)('versioned tenant categories require an active admin and current reply members', async () => {
  await observer.connect();
  onTestFinished(() => observer.end());
  const orgId = 'shop';
  const actor = 'owner';
  const identity = { orgId, userId: actor, orgRole: 'org:admin' };
  auth.mockResolvedValue(identity);
  let membership = 'm';
  const live = (role = 'org:admin') => ({ totalCount: 2, data: [
    { id: 'a', role, organization: { id: orgId }, publicUserData: { userId: actor } },
    { id: membership, role: 'org:member', organization: { id: orgId }, publicUserData: { userId: 'responder' } },
  ] });
  list.mockImplementation(async () => live());
  const item = { name: 'Delivery', description: 'private-marker', members: ['m'], id: null };
  const create = { action: 'save' as const, item, actor, orgId, revision: null };
  await connection.query('UPDATE organizations SET clerk_org_id=\'shop\' WHERE id=1');

  expect(await loadCategories()).toBeNull();
  expect(await saveCategory(create)).toBeNull();

  await connection.query('INSERT INTO organization_members(organization_id,clerk_user_id,role) VALUES(1,\'owner\',\'admin\')');
  await connection.query('INSERT INTO chat_operator_access(organization_id,user_id,membership_id,triage) VALUES(1,\'responder\',\'m\',true)');

  // Category administration is closed for an off tenant (ADR-012 5A).
  expect(await loadCategories()).toBeNull();

  // The dashboard flags follow the tenant lists (ADR-011): off, malformed, listed, draining.
  for (const [on, drain, enabled] of [['', '', false], ['2', '', false], ['1,x', '', false], ['1', '0', false], ['1', '', true], ['', '1', true]] as const) {
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', on);
    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', drain);

    expect(await loadAssistance()).toBe(enabled);

    if (enabled) {
      expect(await loadCategories()).toMatchObject({ items: [], responders: [], routing: true });
    } else {
      expect(await loadCategories()).toBeNull();
    }
  }
  // Only a listed tenant edits categories: not an unlisted one, and not while draining.
  await connection.query('UPDATE chat_operator_access SET reply=true');
  for (const [on, drain] of [['', ''], ['2', ''], ['', '1'], ['1', '1']] as const) {
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', on);
    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', drain);

    expect(await saveCategory(create)).toBeNull();
    expect(await saveCategory({ action: 'retire', actor, orgId, id: randomUUID(), revision: null })).toBeNull();
  }
  vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1');
  vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '');
  await connection.query('UPDATE chat_operator_access SET reply=false');

  expect(await saveCategory(create)).toBeNull();

  await connection.query('UPDATE chat_operator_access SET reply=true');

  expect(await saveCategory({ ...create, orgId: 'foreign' })).toBeNull();
  expect(await saveCategory({ ...create, actor: 'foreign' })).toBeNull();

  list.mockRejectedValueOnce(new Error('offline'));

  expect(await loadCategories()).toBeNull();

  for (const invalid of [{ members: ['foreign'] }, { members: ['m', 'm'] }, { name: '  ' }, { name: 'x'.repeat(61) }, { description: 'x'.repeat(241) }, { description: 'a\nb' }, { id: randomUUID() }, { extra: true }]) {
    expect(await saveCategory({ ...create, item: { ...item, ...invalid } })).toBeNull();
  }
  list.mockResolvedValueOnce(live()).mockResolvedValueOnce(live('org:member'));

  expect(await saveCategory(create)).toBeNull();
  expect(await loadCategories()).toMatchObject({ revision: null, items: [] });

  const race = await Promise.all([saveCategory(create), saveCategory(create)]);

  expect(race.filter(Boolean)).toHaveLength(1);

  const current = (await loadCategories())!;
  const id = current.items[0]!.id;

  expect(current.items).toEqual([{ ...item, id }]);
  expect(current.responders).toHaveLength(1);

  const edit = { ...create, revision: current.revision };

  expect(await saveCategory({ ...edit, item: { ...item, name: ' DELIVERY ' } })).toBeNull();

  membership = 'replacement';

  expect(await loadCategories()).toMatchObject({ responders: [] });
  expect(await saveCategory({ ...edit, item: { ...item, id } })).toBeNull();

  const updated = await saveCategory({ ...edit, item: { ...item, id, name: 'Collection', members: [] } });

  expect(updated).toBeTruthy();

  // Audit: one row per committed change, none for refused attempts.
  const audit = () => observer.query('SELECT organization_id,entity_type,entity_id,user_id,metadata FROM audit_logs WHERE action=\'chat_category_changed\' ORDER BY id').then(r => r.rows);
  const row = (metadata: object) => ({ organization_id: 1, entity_type: 'organization', entity_id: 1, user_id: actor, metadata });

  expect(await audit()).toEqual([
    row({ target: id, action: 'save', prior: null, revision: current.revision, added: ['m'], removed: [] }),
    row({ target: id, action: 'save', prior: current.revision, revision: updated, added: [], removed: ['m'] }),
  ]);
  expect((await loadCategories())?.items).toEqual([{ ...item, id, name: 'Collection', members: [] }]);

  const retire = { action: 'retire' as const, actor, orgId, id, revision: current.revision };

  expect(await saveCategory(retire)).toBeNull();

  const removed = await saveCategory({ ...retire, revision: updated });

  expect(removed).toBeTruthy();

  const rows = await audit();

  expect(rows).toHaveLength(3);
  expect(rows[2]).toEqual(row({ target: id, action: 'retire', prior: updated, revision: removed, added: [], removed: [] }));
  expect((await loadCategories())?.items).toEqual([]);
  expect(await saveCategory({ ...edit, revision: removed, item: { ...item, id, members: [] } })).toBeNull();
  expect(await saveCategory({ ...edit, revision: removed, item: { ...item, members: [] } })).toBeTruthy();
  expect((await loadCategories())?.items[0]?.id).not.toBe(id);

  const street = { ...item, name: 'Straße', members: [] };
  const revision = await saveCategory({ ...create, item: street, revision: (await loadCategories())!.revision });

  expect(revision).toBeTruthy();
  expect(await saveCategory({ ...create, revision, item: { ...street, name: 'Strasse' } })).toBeNull();

  const legacy = [{ ...street, id: randomUUID() }, { ...street, name: 'Strasse', id: randomUUID() }];
  await connection.query('UPDATE chat_categories SET categories=$1 WHERE organization_id=1', [JSON.stringify(legacy)]);

  expect((await loadCategories())?.items).toEqual(legacy);

  const changed = await saveCategory({ ...create, revision, item: { ...legacy[0]!, description: 'Changed' } });

  expect(changed).toBeTruthy();
  expect(await saveCategory({ ...retire, revision: changed, id: legacy[1]!.id })).toBeTruthy();
});
