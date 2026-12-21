import { randomBytes } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { connection } from '@/libs/DB';

import { setOperator } from './chatOperators';
import { cancelClaim, eraseCustomerIdentity, findCustomer, issueClaim, listBindings, purgeCustomerIdentity, redeemClaim, revokeBinding, unlinkCustomer } from './customerBinding';

const { auth, list } = vi.hoisted(() => ({ auth: vi.fn(), list: vi.fn() }));
vi.mock('@clerk/nextjs/server', () => ({ auth, clerkClient: async () => ({ organizations: { getOrganizationMembershipList: list } }) }));

const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1' && process.env.DB_NAME === 'dialogcart_test_chat'
  && process.env.DB_HOST?.startsWith('/') && process.env.CHAT_FIXTURE_USER;
const observer = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.CHAT_FIXTURE_USER, database: 'dialogcart_test_chat' });

const orgId = 'one';
const none = { reply: false, triage: false, history: false, reassign: false, customer_identity: false };
const key = () => randomBytes(32).toString('base64url');
const yes = async () => true;
const no = async () => false;

let counter = 0;
const subject = () => `user_${++counter}_${randomBytes(4).toString('hex')}`;

async function customer(org = 1) {
  const row = await observer.query('INSERT INTO customers(organization_id,name,email) VALUES($1,$2,$3) RETURNING id', [org, `c${++counter}`, `c${counter}@example.org`]);
  return row.rows[0].id as number;
}

const member = (userId: string, id: string, role = 'org:member') => ({ id, organization: { id: orgId }, role, publicUserData: { userId } });
let revision: string | null = null;

beforeAll(async () => {
  await observer.connect();
  process.env.CUSTOMER_IDENTITY_KEY_ID = 'k1';
  process.env.CUSTOMER_IDENTITY_DIGEST_KEY = key();
  await connection.query('UPDATE organizations SET clerk_org_id=CASE WHEN id=1 THEN \'one\' ELSE \'two\' END');
  await connection.query('INSERT INTO organization_members(organization_id,clerk_user_id,role) VALUES(1,\'owner\',\'owner\')');
  const current = [member('owner', 'a', 'org:admin'), member('staff', 's')];
  list.mockImplementation(({ userId, offset }: { userId?: string[]; offset: number }) => {
    const data = current.filter(item => !userId || userId.includes(item.publicUserData.userId));
    return { data: data.slice(offset, offset + 1), totalCount: data.length };
  });
  auth.mockResolvedValue({ orgId, userId: 'owner', orgRole: 'org:admin' });
  revision = await setOperator({ orgId, actor: 'owner', user: 'staff', membership: 's', revision: null, rights: { ...none, customer_identity: true } });
});

afterAll(async () => {
  // The suite shares one database with other chat tests: leave no operator, membership or tenant naming behind.
  await observer.query('DELETE FROM chat_operator_access WHERE organization_id=1');
  await observer.query('DELETE FROM organization_members WHERE organization_id=1 AND clerk_user_id=\'owner\'');
  await observer.query('UPDATE organizations SET clerk_org_id=NULL');
  await observer.end();
});

const asStaff = () => auth.mockResolvedValue({ orgId, userId: 'staff', orgRole: 'org:member' });

it.skipIf(!isolated)('redeems a claim once, binds tenant-scoped, and never reassigns or reuses', async () => {
  const c1 = await customer();
  const c2 = await customer();
  asStaff();
  const claim = (await issueClaim(c1))!;

  expect(claim.code).toHaveLength(22);
  // Only the digest is stored.
  expect(JSON.stringify((await observer.query('SELECT * FROM customer_identity_claims WHERE id=$1', [claim.claimId])).rows)).not.toContain(claim.code);

  const who = subject();

  expect(await redeemClaim({ organizationId: 1, issuer: 'clerk', subject: who, code: claim.code, notStaff: yes })).toBe(c1);
  expect(await findCustomer(1, 'clerk', who)).toBe(c1);
  // Single-use.
  expect(await redeemClaim({ organizationId: 1, issuer: 'clerk', subject: subject(), code: claim.code, notStaff: yes })).toBeNull();
  // Foreign tenant sees nothing.
  expect(await findCustomer(2, 'clerk', who)).toBeNull();
  expect(await findCustomer(1, 'other', who)).toBeNull();

  // A second claim for another customer cannot rebind the same subject.
  const again = (await issueClaim(c2))!;

  expect(await redeemClaim({ organizationId: 1, issuer: 'clerk', subject: who, code: again.code, notStaff: yes })).toBeNull();
  expect(await findCustomer(1, 'clerk', who)).toBe(c1);

  // Nor can a second subject bind the same customer.
  const third = (await issueClaim(c1))!;

  expect(await redeemClaim({ organizationId: 1, issuer: 'clerk', subject: subject(), code: third.code, notStaff: yes })).toBeNull();

  // The raw subject is never stored.
  const stored = JSON.stringify((await observer.query('SELECT * FROM customer_identity_bindings')).rows);

  expect(stored).not.toContain(who);
  expect((await listBindings(c1))).toHaveLength(1);
});

it.skipIf(!isolated)('denies staff subjects, foreign-tenant codes, cancelled and expired claims, and locks after five bad attempts', async () => {
  const c = await customer();
  asStaff();
  const staffClaim = (await issueClaim(c))!;

  expect(await redeemClaim({ organizationId: 1, issuer: 'clerk', subject: subject(), code: staffClaim.code, notStaff: no })).toBeNull();
  // The claim survives a refused staff attempt only until it is spent; the refusal itself is not a consume.
  expect((await observer.query('SELECT consumed_at FROM customer_identity_claims WHERE id=$1', [staffClaim.claimId])).rows[0].consumed_at).toBeNull();
  // Foreign tenant.
  expect(await redeemClaim({ organizationId: 2, issuer: 'clerk', subject: subject(), code: staffClaim.code, notStaff: yes })).toBeNull();
  // Cancelled.
  expect(await cancelClaim(staffClaim.claimId)).toBe(true);
  expect(await redeemClaim({ organizationId: 1, issuer: 'clerk', subject: subject(), code: staffClaim.code, notStaff: yes })).toBeNull();

  // Expired.
  const old = (await issueClaim(c))!;
  await observer.query('ALTER TABLE customer_identity_claims DISABLE TRIGGER USER');
  await observer.query('UPDATE customer_identity_claims SET expires_at=clock_timestamp()-interval \'1 second\' WHERE id=$1', [old.claimId]);
  await observer.query('ALTER TABLE customer_identity_claims ENABLE TRIGGER USER');

  expect(await redeemClaim({ organizationId: 1, issuer: 'clerk', subject: subject(), code: old.code, notStaff: yes })).toBeNull();

  // Lock: failures against a live claim by guessing, then the right code is refused.
  const live = (await issueClaim(c))!;
  await observer.query('UPDATE customer_identity_claims SET failed_attempts=5 WHERE id=$1', [live.claimId]);

  expect(await redeemClaim({ organizationId: 1, issuer: 'clerk', subject: subject(), code: live.code, notStaff: yes })).toBeNull();
  // Malformed codes never reach the database.
  expect(await redeemClaim({ organizationId: 1, issuer: 'clerk', subject: subject(), code: 'short', notStaff: yes })).toBeNull();
  expect(await findCustomer(1, 'clerk', 'nobody')).toBeNull();
});

it.skipIf(!isolated)('rate-limits one subject after five failures', async () => {
  const who = subject();
  for (let i = 0; i < 5; i++) {
    expect(await redeemClaim({ organizationId: 1, issuer: 'clerk', subject: who, code: randomBytes(16).toString('base64url'), notStaff: yes })).toBeNull();
  }
  const c = await customer();
  asStaff();
  const claim = (await issueClaim(c))!;

  expect(await redeemClaim({ organizationId: 1, issuer: 'clerk', subject: who, code: claim.code, notStaff: yes })).toBeNull();
  expect(await findCustomer(1, 'clerk', who)).toBeNull();
});

it.skipIf(!isolated)('refuses operators without the right or with a stale revision', async () => {
  const c = await customer();
  auth.mockResolvedValue({ orgId, userId: 'owner', orgRole: 'org:admin' });

  expect(await issueClaim(c)).toBeNull();

  asStaff();
  const claim = (await issueClaim(c))!;
  auth.mockResolvedValue({ orgId, userId: 'owner', orgRole: 'org:admin' });
  const next = await setOperator({ orgId, actor: 'owner', user: 'staff', membership: 's', revision, rights: { ...none, customer_identity: true, reply: true } });

  expect(next).toBeTruthy();

  revision = next;

  // Operator revision changed after issue: the outstanding claim is dead.
  expect(await redeemClaim({ organizationId: 1, issuer: 'clerk', subject: subject(), code: claim.code, notStaff: yes })).toBeNull();

  // Foreign customer id is unavailable.
  asStaff();

  expect(await issueClaim(await customer(2))).toBeNull();
});

it.skipIf(!isolated)('revokes, unlinks only by the bound subject, and rebinding needs a new claim', async () => {
  const c = await customer();
  asStaff();
  const who = subject();
  const claim = (await issueClaim(c))!;

  expect(await redeemClaim({ organizationId: 1, issuer: 'clerk', subject: who, code: claim.code, notStaff: yes })).toBe(c);
  // Another subject cannot unlink.
  expect(await unlinkCustomer(1, 'clerk', subject())).toBe(false);
  expect(await findCustomer(1, 'clerk', who)).toBe(c);
  // The bound subject can; nothing is inherited afterwards.
  expect(await unlinkCustomer(1, 'clerk', who)).toBe(true);
  expect(await findCustomer(1, 'clerk', who)).toBeNull();
  expect(await unlinkCustomer(1, 'clerk', who)).toBe(false);

  const next = (await issueClaim(c))!;

  expect(await redeemClaim({ organizationId: 1, issuer: 'clerk', subject: who, code: next.code, notStaff: yes })).toBe(c);

  const [binding] = (await listBindings(c))!.filter((b: { state: string }) => b.state === 'active');

  expect(await revokeBinding(binding.id)).toBe(true);
  expect(await findCustomer(1, 'clerk', who)).toBeNull();
  expect(await revokeBinding(binding.id)).toBeNull();
});

it.skipIf(!isolated)('enforces immutability, retention, DELETE and cascade at the database', async () => {
  const c = await customer();
  asStaff();
  const claim = (await issueClaim(c))!;
  const who = subject();
  await redeemClaim({ organizationId: 1, issuer: 'clerk', subject: who, code: claim.code, notStaff: yes });
  const id = (await connection.query('SELECT id FROM customer_identity_bindings WHERE customer_id=$1', [c])).rows[0].id;

  await expect(connection.query('UPDATE customer_identity_bindings SET customer_id=customer_id+1 WHERE id=$1', [id])).rejects.toThrow();
  await expect(connection.query('UPDATE customer_identity_bindings SET subject_digest=\'x\' WHERE id=$1', [id])).rejects.toThrow();
  await expect(connection.query('UPDATE customer_identity_bindings SET issuer=\'x\' WHERE id=$1', [id])).rejects.toThrow();

  // Digest erasure is only allowed 30 days after revocation.
  await connection.query('UPDATE customer_identity_bindings SET state=\'revoked\',revoked_at=now(),revoked_by=\'t\',revoked_reason=\'operator\' WHERE id=$1', [id]);

  await expect(connection.query('UPDATE customer_identity_bindings SET state=\'active\' WHERE id=$1', [id])).rejects.toThrow();
  await expect(connection.query('UPDATE customer_identity_bindings SET subject_digest=NULL WHERE id=$1', [id])).rejects.toThrow();

  await observer.query('ALTER TABLE customer_identity_bindings DISABLE TRIGGER USER');
  await observer.query('UPDATE customer_identity_bindings SET revoked_at=now()-interval \'31 days\' WHERE id=$1', [id]);
  await observer.query('ALTER TABLE customer_identity_bindings ENABLE TRIGGER USER');
  await purgeCustomerIdentity();

  expect((await observer.query('SELECT subject_digest FROM customer_identity_bindings WHERE id=$1', [id])).rows[0].subject_digest).toBeNull();
  // Claim columns are immutable and consumption is one-way.
  await expect(connection.query('UPDATE customer_identity_claims SET customer_id=customer_id+1 WHERE id=$1', [claim.claimId])).rejects.toThrow();
  await expect(connection.query('UPDATE customer_identity_claims SET consumed_at=NULL WHERE id=$1', [claim.claimId])).rejects.toThrow();

  // DELETE works and customer deletion cascades.
  await connection.query('DELETE FROM customer_identity_bindings WHERE id=$1', [id]);
  const d = await customer();
  const spare = (await issueClaim(d))!;
  await observer.query('DELETE FROM customers WHERE id=$1', [d]);

  expect((await observer.query('SELECT 1 FROM customer_identity_claims WHERE id=$1', [spare.claimId])).rowCount).toBe(0);
});

it.skipIf(!isolated)('erases a customer identity completely and audits it', async () => {
  const c = await customer();
  asStaff();
  const who = subject();
  const claim = (await issueClaim(c))!;
  await redeemClaim({ organizationId: 1, issuer: 'clerk', subject: who, code: claim.code, notStaff: yes });
  await issueClaim(c);

  expect(await eraseCustomerIdentity(1, c, 'erasure-job')).toBe(true);
  expect(await findCustomer(1, 'clerk', who)).toBeNull();
  expect((await observer.query('SELECT count(*)::int AS n FROM customer_identity_bindings WHERE customer_id=$1', [c])).rows[0].n).toBe(0);
  expect((await observer.query('SELECT count(*)::int AS n FROM customer_identity_claims WHERE customer_id=$1', [c])).rows[0].n).toBe(0);
  expect((await observer.query('SELECT 1 FROM audit_logs WHERE action=\'customer_identity_erased\' AND metadata->>\'customer\'=$1', [String(c)])).rowCount).toBe(1);
});

it.skipIf(!isolated)('finds bindings across a digest key rotation', async () => {
  const c = await customer();
  asStaff();
  const who = subject();
  const claim = (await issueClaim(c))!;

  expect(await redeemClaim({ organizationId: 1, issuer: 'clerk', subject: who, code: claim.code, notStaff: yes })).toBe(c);

  const previous = { id: process.env.CUSTOMER_IDENTITY_KEY_ID!, secret: process.env.CUSTOMER_IDENTITY_DIGEST_KEY! };
  process.env.CUSTOMER_IDENTITY_PREVIOUS_KEY_ID = previous.id;
  process.env.CUSTOMER_IDENTITY_PREVIOUS_DIGEST_KEY = previous.secret;
  process.env.CUSTOMER_IDENTITY_KEY_ID = 'k2';
  process.env.CUSTOMER_IDENTITY_DIGEST_KEY = key();

  expect(await findCustomer(1, 'clerk', who)).toBe(c);

  // A subject bound under the previous key is never bound to a second customer after rotation.
  const other = await customer();
  const second = (await issueClaim(other))!;

  expect(await redeemClaim({ organizationId: 1, issuer: 'clerk', subject: who, code: second.code, notStaff: yes })).toBeNull();
  expect((await observer.query('SELECT 1 FROM customer_identity_bindings WHERE customer_id=$1', [other])).rowCount).toBe(0);
  expect(await findCustomer(1, 'clerk', who)).toBe(c);

  delete process.env.CUSTOMER_IDENTITY_PREVIOUS_KEY_ID;
  delete process.env.CUSTOMER_IDENTITY_PREVIOUS_DIGEST_KEY;

  expect(await findCustomer(1, 'clerk', who)).toBeNull();
});

it.skipIf(!isolated)('deleting an organization cascades to its customers, bindings and claims', async () => {
  await observer.query('INSERT INTO organizations(id,user_id,business_name) VALUES(3,\'c\',\'three\')');
  const c = await customer(3);
  const claim = (await observer.query(`INSERT INTO customer_identity_claims(organization_id,customer_id,claim_digest,issued_by,issued_revision,expires_at,consumed_at)
    VALUES(3,$1,$2,'fixture',gen_random_uuid(),now()+interval '30 minutes',now()) RETURNING id`, [c, randomBytes(32).toString('hex')])).rows[0].id;
  const spare = (await observer.query(`INSERT INTO customer_identity_claims(organization_id,customer_id,claim_digest,issued_by,issued_revision,expires_at)
    VALUES(3,$1,$2,'fixture',gen_random_uuid(),now()+interval '30 minutes') RETURNING id`, [c, randomBytes(32).toString('hex')])).rows[0].id;
  const binding = (await observer.query(`INSERT INTO customer_identity_bindings(organization_id,customer_id,issuer,subject_digest,key_id,created_by,claim_id)
    VALUES(3,$1,'clerk',$2,'k1','fixture',$3) RETURNING id`, [c, randomBytes(32).toString('hex'), claim])).rows[0].id;

  await observer.query('DELETE FROM organizations WHERE id=3');

  expect((await observer.query('SELECT 1 FROM customer_identity_bindings WHERE id=$1', [binding])).rowCount).toBe(0);
  expect((await observer.query('SELECT 1 FROM customer_identity_claims WHERE id = ANY($1::uuid[])', [[claim, spare]])).rowCount).toBe(0);
  expect((await observer.query('SELECT 1 FROM customers WHERE id=$1', [c])).rowCount).toBe(0);
});
