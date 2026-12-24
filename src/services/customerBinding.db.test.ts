import { randomBytes } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { saveOrganization } from '@/app/actions/organization';
import { connection } from '@/libs/DB';

import { setOperator } from './chatOperators';
import { businessAccount, customerAccount, eraseCustomerIdentity, establishBinding, findBinding, isCustomerAccount, listBindings, lockAccount, purgeCustomerIdentity, revokeBinding, unlinkCustomer } from './customerBinding';

// ADR-011 D05-A.1: tenant-scoped customer identity established by a verified sign-in, without claims.
const { auth, list, getUser } = vi.hoisted(() => ({ auth: vi.fn(), list: vi.fn(), getUser: vi.fn() }));
vi.mock('@clerk/nextjs/server', () => ({ auth, clerkClient: async () => ({ organizations: { getOrganizationMembershipList: list }, users: { getUser } }) }));

const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1' && process.env.DB_NAME === 'dialogcart_test_chat'
  && process.env.DB_HOST?.startsWith('/') && process.env.CHAT_FIXTURE_USER;
const observer = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.CHAT_FIXTURE_USER, database: 'dialogcart_test_chat' });

const orgId = 'one';
const none = { reply: false, triage: false, history: false, reassign: false, customer_identity: false, documents: false };
const key = () => randomBytes(32).toString('base64url');

let counter = 0;
const subject = () => `user_${++counter}_${randomBytes(4).toString('hex')}`;

// The host's establishment transaction, without the provider calls.
async function establish(org: number, who: string) {
  const client = await connection.connect();
  try {
    await client.query('BEGIN');
    await lockAccount(client, 'clerk', who);
    const id = await establishBinding(client, org, 'clerk', who);
    await client.query('COMMIT');
    return id;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

const marked = async (who: string) => {
  const client = await connection.connect();
  try {
    return await customerAccount(client, 'clerk', who);
  } finally {
    client.release();
  }
};

const member = (userId: string, id: string, role = 'org:member') => ({ id, organization: { id: orgId }, role, publicUserData: { userId } });

beforeAll(async () => {
  await observer.connect();
  process.env.CUSTOMER_IDENTITY_KEY_ID = 'k1';
  process.env.CUSTOMER_IDENTITY_DIGEST_KEY = key();
  await connection.query('UPDATE organizations SET clerk_org_id=CASE WHEN id=1 THEN \'one\' ELSE \'two\' END');
  await connection.query('INSERT INTO organization_members(organization_id,clerk_user_id,role) VALUES(1,\'owner\',\'owner\')');
  // Fixture tenants are inserted with explicit ids; let created businesses take ids clear of them.
  await observer.query('SELECT setval(pg_get_serial_sequence(\'public.organizations\',\'id\'), greatest(100,(SELECT max(id) FROM organizations)))');
  const current = [member('owner', 'a', 'org:admin'), member('staff', 's')];
  list.mockImplementation(({ userId, offset }: { userId?: string[]; offset: number }) => {
    const data = current.filter(item => !userId || userId.includes(item.publicUserData.userId));
    return { data: data.slice(offset, offset + 1), totalCount: data.length };
  });
  auth.mockResolvedValue({ orgId, userId: 'owner', orgRole: 'org:admin' });
  getUser.mockResolvedValue({ publicMetadata: {} });
  await setOperator({ orgId, actor: 'owner', user: 'staff', membership: 's', revision: null, rights: { ...none, customer_identity: true, documents: false } });
});

afterAll(async () => {
  // The suite shares one database with other chat tests: leave no operator, membership or tenant naming behind.
  await observer.query('DELETE FROM chat_operator_access WHERE organization_id=1');
  await observer.query('DELETE FROM organization_members WHERE organization_id=1 AND clerk_user_id=\'owner\'');
  await observer.query('UPDATE organizations SET clerk_org_id=NULL');
  await observer.end();
});

const asStaff = () => auth.mockResolvedValue({ orgId, userId: 'staff', orgRole: 'org:member' });

it.skipIf(!isolated)('establishes idempotently, tenant-scoped, with no Commerce customer and no raw subject', async () => {
  const customers = (await observer.query('SELECT count(*)::int AS n FROM customers')).rows[0].n;
  const who = subject();
  const id = await establish(1, who);

  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  expect(await establish(1, who)).toBe(id);
  expect(await findBinding(1, 'clerk', who)).toBe(id);
  // Another tenant gets its own binding with an unrelated digest; neither sees the other.
  expect(await findBinding(2, 'clerk', who)).toBeNull();

  const there = await establish(2, who);

  expect(there).not.toBe(id);

  const digests = (await observer.query('SELECT subject_digest FROM customer_identity_bindings WHERE id = ANY($1::uuid[])', [[id, there]])).rows;

  expect(new Set(digests.map(row => row.subject_digest)).size).toBe(2);
  expect(await findBinding(1, 'other', who)).toBeNull();
  expect(await marked(who)).toBe(true);
  expect(await marked(subject())).toBe(false);
  // No Commerce customer record is created or needed, and the raw subject is never stored.
  expect((await observer.query('SELECT count(*)::int AS n FROM customers')).rows[0].n).toBe(customers);
  expect(JSON.stringify((await observer.query('SELECT * FROM customer_identity_bindings')).rows)).not.toContain(who);
  expect(JSON.stringify((await observer.query('SELECT * FROM customer_accounts')).rows)).not.toContain(who);
  expect((await observer.query('SELECT 1 FROM audit_logs WHERE action=\'customer_identity_bound\' AND metadata->>\'binding\'=$1', [id])).rowCount).toBe(1);
  // Malformed input never reaches the database.
  expect(await findBinding(1, 'bad issuer!', who)).toBeNull();
});

it.skipIf(!isolated)('operator list carries no subject data; revoke and unlink end the binding, and a new sign-in inherits nothing', async () => {
  const who = subject();
  const first = (await establish(1, who))!;
  // Without the right: nothing.
  auth.mockResolvedValue({ orgId, userId: 'owner', orgRole: 'org:admin' });

  expect(await listBindings()).toBeNull();

  asStaff();
  const listed = (await listBindings())!;

  expect(listed.find((row: { id: string }) => row.id === first)).toEqual(expect.objectContaining({ id: first, issuer: 'clerk', state: 'active' }));
  expect(Object.keys(listed[0])).not.toContain('subject_digest');
  expect(await revokeBinding(first)).toBe(true);
  expect(await findBinding(1, 'clerk', who)).toBeNull();
  expect(await revokeBinding(first)).toBeNull();

  // Revocation is not a ban: a later sign-in creates a fresh binding that inherits nothing.
  const second = (await establish(1, who))!;

  expect(second).not.toBe(first);
  // Another subject cannot unlink; the bound one can, once.
  expect(await unlinkCustomer(1, 'clerk', subject())).toBe(false);
  expect(await unlinkCustomer(1, 'clerk', who)).toBe(true);
  expect(await findBinding(1, 'clerk', who)).toBeNull();
  expect(await unlinkCustomer(1, 'clerk', who)).toBe(false);

  const third = (await establish(1, who))!;

  expect([first, second]).not.toContain(third);
});

it.skipIf(!isolated)('enforces immutability, one-way revocation, retention and cascade at the database', async () => {
  const who = subject();
  const id = (await establish(1, who))!;

  for (const change of ['organization_id=2', 'issuer=\'x\'', 'key_id=\'x\'', 'subject_digest=\'x\'', 'created_at=now()-interval \'1 day\'', 'id=gen_random_uuid()']) {
    await expect(connection.query(`UPDATE customer_identity_bindings SET ${change} WHERE id=$1`, [id]), change).rejects.toThrow();
  }

  // Digest erasure is only allowed 30 days after revocation.
  await connection.query('UPDATE customer_identity_bindings SET state=\'revoked\',revoked_at=now(),revoked_by=\'t\',revoked_reason=\'operator\' WHERE id=$1', [id]);

  await expect(connection.query('UPDATE customer_identity_bindings SET state=\'active\' WHERE id=$1', [id])).rejects.toThrow();
  await expect(connection.query('UPDATE customer_identity_bindings SET subject_digest=NULL WHERE id=$1', [id])).rejects.toThrow();

  await purgeCustomerIdentity();

  expect((await observer.query('SELECT subject_digest FROM customer_identity_bindings WHERE id=$1', [id])).rows[0].subject_digest).not.toBeNull();

  await observer.query('ALTER TABLE customer_identity_bindings DISABLE TRIGGER USER');
  await observer.query('UPDATE customer_identity_bindings SET revoked_at=now()-interval \'31 days\' WHERE id=$1', [id]);
  await observer.query('ALTER TABLE customer_identity_bindings ENABLE TRIGGER USER');
  await purgeCustomerIdentity();

  expect((await observer.query('SELECT subject_digest FROM customer_identity_bindings WHERE id=$1', [id])).rows[0].subject_digest).toBeNull();

  // DELETE works; deleting an organization cascades to its bindings.
  await connection.query('DELETE FROM customer_identity_bindings WHERE id=$1', [id]);
  await observer.query('INSERT INTO organizations(id,user_id,business_name) VALUES(3,\'c\',\'three\')');
  const there = (await establish(3, who))!;
  await observer.query('DELETE FROM organizations WHERE id=3');

  expect((await observer.query('SELECT 1 FROM customer_identity_bindings WHERE id=$1', [there])).rowCount).toBe(0);

  // The application role may read, add and delete markers, never rewrite them; bindings are fully writable.
  const grants = (await observer.query(`SELECT has_table_privilege('dcart_app','customer_accounts','SELECT,INSERT,DELETE') AS marker,
    has_table_privilege('dcart_app','customer_accounts','UPDATE') AS rewrite,
    has_table_privilege('dcart_app','customer_identity_bindings','SELECT,INSERT,UPDATE,DELETE') AS binding`)).rows[0];

  expect(grants).toEqual({ marker: true, rewrite: false, binding: true });
});

it.skipIf(!isolated)('erases one tenant binding completely and audits it, keeping the account marker', async () => {
  const who = subject();
  const id = (await establish(1, who))!;
  const kept = (await establish(2, who))!;

  expect(await eraseCustomerIdentity(1, id, 'erasure-job')).toBe(true);
  expect(await findBinding(1, 'clerk', who)).toBeNull();
  expect((await observer.query('SELECT 1 FROM customer_identity_bindings WHERE id=$1', [id])).rowCount).toBe(0);
  expect(await findBinding(2, 'clerk', who)).toBe(kept);
  expect((await observer.query('SELECT 1 FROM audit_logs WHERE action=\'customer_identity_erased\' AND metadata->>\'binding\'=$1', [id])).rowCount).toBe(1);
  expect(await marked(who)).toBe(true);
  // A foreign tenant cannot erase it.
  expect(await eraseCustomerIdentity(1, kept, 'erasure-job')).toBe(false);
  expect(await findBinding(2, 'clerk', who)).toBe(kept);
});

it.skipIf(!isolated)('finds bindings and re-keys the account marker across a digest key rotation', async () => {
  const who = subject();
  const id = (await establish(1, who))!;

  const previous = { id: process.env.CUSTOMER_IDENTITY_KEY_ID!, secret: process.env.CUSTOMER_IDENTITY_DIGEST_KEY! };
  process.env.CUSTOMER_IDENTITY_PREVIOUS_KEY_ID = previous.id;
  process.env.CUSTOMER_IDENTITY_PREVIOUS_DIGEST_KEY = previous.secret;
  process.env.CUSTOMER_IDENTITY_KEY_ID = 'k2';
  process.env.CUSTOMER_IDENTITY_DIGEST_KEY = key();
  const markers = async () => (await observer.query(`SELECT count(*) FILTER (WHERE key_id='k1')::int AS k1,
    count(*) FILTER (WHERE key_id='k2')::int AS k2 FROM customer_accounts`)).rows[0];
  try {
    const before = await markers();

    expect(await findBinding(1, 'clerk', who)).toBe(id);
    expect(await marked(who)).toBe(true);
    // The marker now lives under the current key alone.
    expect(await markers()).toEqual({ k1: before.k1 - 1, k2: before.k2 + 1 });

    // Never a second binding for a subject bound under the previous key.
    expect(await establish(1, who)).toBe(id);
    expect((await observer.query('SELECT count(*)::int AS n FROM customer_identity_bindings WHERE organization_id=1 AND state=\'active\' AND key_id=\'k2\'')).rows[0].n).toBe(0);

    delete process.env.CUSTOMER_IDENTITY_PREVIOUS_KEY_ID;
    delete process.env.CUSTOMER_IDENTITY_PREVIOUS_DIGEST_KEY;

    expect(await findBinding(1, 'clerk', who)).toBeNull();
    expect(await marked(who)).toBe(true);
  } finally {
    delete process.env.CUSTOMER_IDENTITY_PREVIOUS_KEY_ID;
    delete process.env.CUSTOMER_IDENTITY_PREVIOUS_DIGEST_KEY;
    process.env.CUSTOMER_IDENTITY_KEY_ID = previous.id;
    process.env.CUSTOMER_IDENTITY_DIGEST_KEY = previous.secret;
  }
});

it.skipIf(!isolated)('D-P4: isCustomerAccount is strictly read-only, across a key rotation too', async () => {
  const who = subject();
  await establish(1, who);
  const snapshot = async () => (await observer.query('SELECT issuer, subject_digest, key_id FROM customer_accounts ORDER BY 1,2,3')).rows;
  const before = await snapshot();

  expect(await isCustomerAccount('clerk', who)).toBe(true);
  expect(await isCustomerAccount('clerk', subject())).toBe(false);
  expect(await isCustomerAccount('other', who)).toBe(false);
  expect(await isCustomerAccount('bad issuer!', who)).toBe(false);
  expect(await isCustomerAccount('clerk', '')).toBe(false);
  // A business account (legacy owner fixture 'a', member 'owner') carries no marker.
  expect(await businessAccount(connection, 'owner')).toBe(true);
  expect(await isCustomerAccount('clerk', 'owner')).toBe(false);

  const previous = { id: process.env.CUSTOMER_IDENTITY_KEY_ID!, secret: process.env.CUSTOMER_IDENTITY_DIGEST_KEY! };
  try {
    process.env.CUSTOMER_IDENTITY_PREVIOUS_KEY_ID = previous.id;
    process.env.CUSTOMER_IDENTITY_PREVIOUS_DIGEST_KEY = previous.secret;
    process.env.CUSTOMER_IDENTITY_KEY_ID = 'k9';
    process.env.CUSTOMER_IDENTITY_DIGEST_KEY = key();

    // Found under the previous key, and not re-keyed (customerAccount would rewrite it).
    expect(await isCustomerAccount('clerk', who)).toBe(true);

    delete process.env.CUSTOMER_IDENTITY_KEY_ID;
    delete process.env.CUSTOMER_IDENTITY_DIGEST_KEY;

    await expect(isCustomerAccount('clerk', who)).rejects.toThrow('not configured');
  } finally {
    delete process.env.CUSTOMER_IDENTITY_PREVIOUS_KEY_ID;
    delete process.env.CUSTOMER_IDENTITY_PREVIOUS_DIGEST_KEY;
    process.env.CUSTOMER_IDENTITY_KEY_ID = previous.id;
    process.env.CUSTOMER_IDENTITY_DIGEST_KEY = previous.secret;
  }

  expect(await snapshot()).toEqual(before);
});

function profile() {
  const form = new FormData();
  form.set('businessType', 'company');
  form.set('businessName', 'Shop');
  form.set('businessCategoryId', 'retail');
  return form;
}

it.skipIf(!isolated)('refuses legacy business creation by a customer account, serialized with establishment', async () => {
  const silence = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    // A marked customer account cannot create a business without an organization.
    const customer = subject();
    await establish(1, customer);
    auth.mockResolvedValue({ userId: customer, orgId: null, orgRole: null });

    expect(await saveOrganization(profile())).toMatchObject({ success: false });
    expect((await observer.query('SELECT 1 FROM organizations WHERE user_id=$1', [customer])).rowCount).toBe(0);

    // An unmarked account is unchanged.
    const business = subject();
    auth.mockResolvedValue({ userId: business, orgId: null, orgRole: null });

    expect(await saveOrganization(profile())).toMatchObject({ success: true });
    expect((await observer.query('SELECT 1 FROM organizations WHERE user_id=$1', [business])).rowCount).toBe(1);

    // Race: creation waits on an establishment in progress, then sees the marker.
    const racing = subject();
    const holder = await connection.connect();
    try {
      await holder.query('BEGIN');
      await lockAccount(holder, 'clerk', racing);
      auth.mockResolvedValue({ userId: racing, orgId: null, orgRole: null });
      let settled = false;
      const pending = saveOrganization(profile()).finally(() => {
        settled = true;
      });
      await new Promise(resolve => setTimeout(resolve, 500));

      expect(settled).toBe(false);

      await establishBinding(holder, 1, 'clerk', racing);
      await holder.query('COMMIT');

      expect(await pending).toMatchObject({ success: false });
    } finally {
      holder.release();
    }

    expect((await observer.query('SELECT 1 FROM organizations WHERE user_id=$1', [racing])).rowCount).toBe(0);

    await observer.query('DELETE FROM organizations WHERE user_id=$1', [business]);
  } finally {
    silence.mockRestore();
    auth.mockResolvedValue({ orgId, userId: 'owner', orgRole: 'org:admin' });
  }
});

const owned = async (who: string) => (await observer.query('SELECT 1 FROM organizations WHERE user_id=$1', [who])).rowCount;
const markers = async () => (await observer.query('SELECT count(*)::int AS n FROM customer_accounts')).rows[0].n as number;
const bindings = async () => (await observer.query('SELECT count(*)::int AS n FROM customer_identity_bindings')).rows[0].n as number;
const restricted = { publicMetadata: { dialogcartAccount: 'customer' }, createOrganizationEnabled: false };

// Signs `who` in (optionally with an unlinked provider organization) and submits the business profile.
function submit(who: string, organization: string | null = null) {
  auth.mockResolvedValue({ userId: who, orgId: organization, orgRole: organization ? 'org:admin' : null });
  return saveOrganization(profile());
}

async function creating(run: () => Promise<void>) {
  const silence = vi.spyOn(console, 'error').mockImplementation(() => {});
  getUser.mockClear();
  try {
    await run();
  } finally {
    silence.mockRestore();
    getUser.mockReset();
    getUser.mockResolvedValue({ publicMetadata: {} });
    auth.mockResolvedValue({ orgId, userId: 'owner', orgRole: 'org:admin' });
  }
}

it.skipIf(!isolated)('restores a lost marker from the provider restriction instead of creating a business', () => creating(async () => {
  // createOrganizationEnabled is not consulted, with or without a provider organization.
  for (const [organization, createOrganizationEnabled] of [[null, false], [null, true], ['org_restored', true]] as const) {
    const who = subject();
    const before = { markers: await markers(), bindings: await bindings() };
    getUser.mockResolvedValue({ ...restricted, createOrganizationEnabled });

    expect(await submit(who, organization)).toMatchObject({ success: false });
    expect(getUser).toHaveBeenLastCalledWith(who);
    expect(await owned(who)).toBe(0);
    expect(await marked(who)).toBe(true);
    expect(await markers()).toBe(before.markers + 1);
    expect(await bindings()).toBe(before.bindings);

    // The restored marker answers the next attempt without the provider.
    getUser.mockClear();

    expect(await submit(who, organization)).toMatchObject({ success: false });
    expect(getUser).not.toHaveBeenCalled();
  }
}));

it.skipIf(!isolated)('denies on a local marker under either key without asking the provider', () => creating(async () => {
  const who = subject();
  await establish(1, who);
  const previous = process.env.CUSTOMER_IDENTITY_DIGEST_KEY;
  try {
    expect(await submit(who, 'org_marked')).toMatchObject({ success: false });

    process.env.CUSTOMER_IDENTITY_PREVIOUS_KEY_ID = 'k1';
    process.env.CUSTOMER_IDENTITY_PREVIOUS_DIGEST_KEY = previous;
    process.env.CUSTOMER_IDENTITY_KEY_ID = 'k2';
    process.env.CUSTOMER_IDENTITY_DIGEST_KEY = key();

    expect(await submit(who)).toMatchObject({ success: false });
    expect(getUser).not.toHaveBeenCalled();
    expect(await owned(who)).toBe(0);
  } finally {
    process.env.CUSTOMER_IDENTITY_KEY_ID = 'k1';
    process.env.CUSTOMER_IDENTITY_DIGEST_KEY = previous;
    delete process.env.CUSTOMER_IDENTITY_PREVIOUS_KEY_ID;
    delete process.env.CUSTOMER_IDENTITY_PREVIOUS_DIGEST_KEY;
  }
}));

it.skipIf(!isolated)('creates nothing without a usable digest key', () => creating(async () => {
  const configured = process.env.CUSTOMER_IDENTITY_DIGEST_KEY;
  const before = await markers();
  try {
    for (const secret of [undefined, 'short']) {
      if (secret) {
        process.env.CUSTOMER_IDENTITY_DIGEST_KEY = secret;
      } else {
        delete process.env.CUSTOMER_IDENTITY_DIGEST_KEY;
      }
      const who = subject();

      expect(await submit(who)).toMatchObject({ success: false });
      expect(await owned(who)).toBe(0);
    }

    expect(getUser).not.toHaveBeenCalled();
    expect(await markers()).toBe(before);
  } finally {
    process.env.CUSTOMER_IDENTITY_DIGEST_KEY = configured;
  }
}));

it.skipIf(!isolated)('fails closed on a provider error, a provider timeout and a held account lock', () => creating(async () => {
  const before = await markers();
  for (const answer of [() => Promise.reject(new Error('provider')), () => new Promise(() => {})]) {
    getUser.mockImplementation(answer);
    const who = subject();

    expect(await submit(who)).toMatchObject({ success: false });
    expect(await owned(who)).toBe(0);
  }

  getUser.mockReset();
  getUser.mockResolvedValue({ publicMetadata: {} });
  const who = subject();
  const holder = await connection.connect();
  try {
    await holder.query('BEGIN');
    await lockAccount(holder, 'clerk', who);

    expect(await submit(who)).toMatchObject({ success: false });
    expect(getUser).not.toHaveBeenCalled();
  } finally {
    await holder.query('ROLLBACK');
    holder.release();
  }

  expect(await owned(who)).toBe(0);
  expect(await markers()).toBe(before);
}), 20_000);

it.skipIf(!isolated)('creates and updates an unrestricted business; updates never ask the provider', () => creating(async () => {
  // Organization creation switched off alone does not make a customer.
  getUser.mockResolvedValue({ publicMetadata: {}, createOrganizationEnabled: false });
  const [solo, organized] = [subject(), subject()];
  const before = await markers();
  try {
    expect(await submit(solo)).toMatchObject({ success: true });
    expect(await submit(organized, 'org_new_business')).toMatchObject({ success: true });
    expect(getUser).toHaveBeenCalledTimes(2);

    getUser.mockReset();
    getUser.mockRejectedValue(new Error('provider'));

    expect(await submit(solo)).toMatchObject({ success: true });
    expect(await submit(organized, 'org_new_business')).toMatchObject({ success: true });
    expect(getUser).not.toHaveBeenCalled();
    expect([await owned(solo), await owned(organized), await markers()]).toEqual([1, 1, before]);
  } finally {
    await observer.query('DELETE FROM organizations WHERE user_id = ANY($1::text[])', [[solo, organized]]);
  }
}));

it.skipIf(!isolated)('establishment waits for a business creation in flight and then sees the business', () => creating(async () => {
  const who = subject();
  let answer = (_: unknown) => {};
  getUser.mockImplementation(() => new Promise((resolve) => {
    answer = resolve;
  }));
  const creation = submit(who);
  await vi.waitFor(() => expect(getUser).toHaveBeenCalled());
  const client = await connection.connect();
  try {
    await client.query('BEGIN');
    let locked = false;
    const lock = lockAccount(client, 'clerk', who).then(() => {
      locked = true;
    });
    await new Promise(resolve => setTimeout(resolve, 300));

    expect(locked).toBe(false);

    answer({ publicMetadata: {} });
    await lock;

    expect(await businessAccount(client, who)).toBe(true);
    expect(await creation).toMatchObject({ success: true });
  } finally {
    await client.query('ROLLBACK');
    client.release();
    await observer.query('DELETE FROM organizations WHERE user_id=$1', [who]);
  }
}));
