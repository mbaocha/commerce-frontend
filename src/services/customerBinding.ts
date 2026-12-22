import { Buffer } from 'node:buffer';
import { createHmac } from 'node:crypto';

import type { SQL } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import type { PoolClient } from 'pg';
import { z } from 'zod';

import { connection } from '@/libs/DB';

import { withOperator } from './chatOperators';

// ADR-011 D05-A.1: provider-independent, tenant-scoped customer identity created by a verified
// passwordless sign-in. Never references a Commerce customer. Nothing here knows which identity
// provider produced the issuer/subject pair.
const label = z.string().regex(/^[\w.:-]{1,64}$/u);
const text = z.string().min(1).max(512);

type Key = { id: string; secret: Buffer };
type Query = Pick<PoolClient, 'query'>;

function keys(): Key[] {
  const read = (id: string | undefined, secret: string | undefined) => {
    if (!id || !secret) {
      return null;
    }
    const raw = Buffer.from(secret, 'base64url');
    if (raw.length < 32 || !/^\w{1,32}$/u.test(id)) {
      throw new Error('Customer identity digest key is invalid');
    }
    return { id, secret: raw };
  };
  const current = read(process.env.CUSTOMER_IDENTITY_KEY_ID, process.env.CUSTOMER_IDENTITY_DIGEST_KEY);
  if (!current) {
    throw new Error('Customer identity digest key is not configured');
  }
  const previous = read(process.env.CUSTOMER_IDENTITY_PREVIOUS_KEY_ID, process.env.CUSTOMER_IDENTITY_PREVIOUS_DIGEST_KEY);
  return previous && previous.id !== current.id ? [current, previous] : [current];
}

// Tenant-keyed: the same account yields unrelated digests in different tenants.
export function subjectDigest(key: Key, org: number, issuer: string, subject: string) {
  return createHmac('sha256', key.secret).update(`binding-v2:${org}:${issuer.length}:${issuer}${subject}`).digest('hex');
}

// Account-level, no tenant: only marks a customer account restricted at the provider.
function accountDigest(key: Key, issuer: string, subject: string) {
  return createHmac('sha256', key.secret).update(`account-v1:${issuer.length}:${issuer}${subject}`).digest('hex');
}

const valid = (issuer: unknown, subject: unknown) => label.safeParse(issuer).success && text.safeParse(subject).success;

async function audit(client: Query, org: number, action: string, user: string, metadata: Record<string, unknown>) {
  await client.query(`INSERT INTO audit_logs(organization_id,entity_type,entity_id,action,user_id,metadata,created_at)
    VALUES($1,'organization',$1,$2,$3,$4,clock_timestamp() AT TIME ZONE 'UTC')`, [org, action, user, metadata]);
}

// Serializes customer-account establishment with legacy business creation for one account (transaction-scoped).
export async function lockAccount(client: Query, issuer: string, subject: string) {
  const [current] = keys();
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`customer-account:${accountDigest(current!, issuer, subject)}`]);
}

// Legacy business creation without a provider organization (D05-A.1 strict separation): true when the
// account is a marked customer, so the caller must refuse. Takes the lockAccount lock in the caller's
// transaction, serializing with establishment. Without a configured digest key, any existing marker
// fails closed.
export async function customerAccountForBusiness(tx: { execute: (query: SQL) => Promise<{ rows: unknown[] }> }, issuer: string, subject: string) {
  let configured: Key[];
  try {
    configured = keys();
  } catch {
    return (await tx.execute(sql`SELECT 1 FROM customer_accounts LIMIT 1`)).rows.length !== 0;
  }
  const digests = configured.map(key => accountDigest(key, issuer, subject));
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`customer-account:${digests[0]}`},0))`);
  const found = await tx.execute(sql`SELECT 1 FROM customer_accounts WHERE issuer=${issuer}
    AND subject_digest IN (${sql.join(digests.map(digest => sql`${digest}`), sql`,`)})`);
  return found.rows.length !== 0;
}

// A business account holds any membership, operator record or legacy business, in any tenant (D05-A.1).
export async function businessAccount(client: Query, subject: string) {
  const found = await client.query(`
    SELECT 1 FROM organization_members WHERE clerk_user_id=$1
    UNION ALL SELECT 1 FROM chat_operator_access WHERE user_id=$1
    UNION ALL SELECT 1 FROM organizations WHERE user_id=$1 LIMIT 1`, [subject]);
  return found.rowCount !== 0;
}

// True when the account is a marked customer account. A marker found only under the previous key is
// re-keyed to the current key, so a later key rotation cannot silently drop it.
export async function customerAccount(client: Query, issuer: string, subject: string) {
  if (!valid(issuer, subject)) {
    return false;
  }
  const configured = keys();
  const digests = configured.map(key => accountDigest(key, issuer, subject));
  const rows = (await client.query<{ subject_digest: string }>(
    'SELECT subject_digest FROM customer_accounts WHERE issuer=$1 AND subject_digest = ANY($2::text[])',
    [issuer, digests],
  )).rows;
  if (rows.length === 0) {
    return false;
  }
  if (!rows.some(row => row.subject_digest === digests[0])) {
    await client.query('INSERT INTO customer_accounts(issuer,subject_digest,key_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [issuer, digests[0], configured[0]!.id]);
    await client.query('DELETE FROM customer_accounts WHERE issuer=$1 AND subject_digest = ANY($2::text[])', [issuer, digests.slice(1)]);
  }
  return true;
}

// ADR-011 D-P4: strictly read-only marker check for page routing (no re-key, no lock, no write).
// Throws when no digest key is configured; callers that only route must fail open.
export async function isCustomerAccount(issuer: string, subject: string, client: Query = connection) {
  if (!valid(issuer, subject)) {
    return false;
  }
  const digests = keys().map(key => accountDigest(key, issuer, subject));
  const found = await client.query('SELECT 1 FROM customer_accounts WHERE issuer=$1 AND subject_digest = ANY($2::text[]) LIMIT 1', [issuer, digests]);
  return found.rowCount !== 0;
}

// Customer path, in the caller's transaction after lockAccount and the provider restriction.
// Marks the account and finds or creates the tenant binding. Never reassigns; idempotent.
export async function establishBinding(client: Query, org: number, issuer: string, subject: string): Promise<string | null> {
  if (!valid(issuer, subject)) {
    return null;
  }
  const configured = keys();
  const [current] = configured;
  if (!await customerAccount(client, issuer, subject)) {
    await client.query('INSERT INTO customer_accounts(issuer,subject_digest,key_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [issuer, accountDigest(current!, issuer, subject), current!.id]);
  }
  // The unique index sees only one key's digest. Across a key rotation, also find a binding under any configured key.
  const known = configured.map(key => subjectDigest(key, org, issuer, subject));
  const bound = (await client.query<{ id: string }>(`SELECT id FROM customer_identity_bindings
    WHERE organization_id=$1 AND issuer=$2 AND state='active' AND subject_digest = ANY($3::text[]) FOR SHARE`, [org, issuer, known])).rows;
  if (bound.length > 1) {
    return null;
  }
  if (bound.length === 1) {
    return bound[0]!.id;
  }
  const who = known[0]!;
  const id = (await client.query<{ id: string }>(`INSERT INTO customer_identity_bindings(organization_id,issuer,subject_digest,key_id)
    VALUES($1,$2,$3,$4) RETURNING id`, [org, issuer, who, current!.id])).rows[0]!.id;
  await audit(client, org, 'customer_identity_bound', 'customer', { binding: id, subject: who.slice(0, 16), issuer });
  return id;
}

// Trusted lookup from a host-verified identity. Tries the current then the previous digest key.
export async function findBinding(org: number, issuer: string, subject: string): Promise<string | null> {
  if (!valid(issuer, subject)) {
    return null;
  }
  const digests = keys().map(key => subjectDigest(key, org, issuer, subject));
  const rows = (await connection.query<{ id: string }>(
    `SELECT id FROM customer_identity_bindings WHERE organization_id=$1 AND issuer=$2 AND state='active' AND subject_digest = ANY($3::text[])`,
    [org, issuer, digests],
  )).rows;
  // Ambiguity is never resolved by picking a row.
  return rows.length === 1 ? rows[0]!.id : null;
}

// Operator surface: no subject data. Revocation ends access but is not a ban (a later sign-in creates a fresh binding).
export function listBindings() {
  return withOperator('customer_identity', async ({ client, id }) => (await client.query(
    `SELECT id,issuer,state,created_at,revoked_at FROM customer_identity_bindings WHERE organization_id=$1 ORDER BY created_at DESC LIMIT 200`,
    [id],
  )).rows);
}

export function revokeBinding(bindingId: string) {
  return withOperator('customer_identity', async ({ client, id, actor }) => {
    const done = await client.query(`UPDATE customer_identity_bindings SET state='revoked',revoked_at=clock_timestamp(),revoked_by=$3,revoked_reason='operator'
      WHERE organization_id=$1 AND id=$2 AND state='active' RETURNING id`, [id, bindingId, actor]);
    if (done.rowCount !== 1) {
      throw new Error('Binding unavailable');
    }
    await audit(client, id, 'customer_identity_revoked', actor, { binding: bindingId, by: 'operator' });
    return true;
  });
}

// Customer unlink: the caller must already hold a fresh verified session of the bound subject.
export async function unlinkCustomer(org: number, issuer: string, subject: string) {
  if (!valid(issuer, subject)) {
    return false;
  }
  const digests = keys().map(key => subjectDigest(key, org, issuer, subject));
  const client = await connection.connect();
  try {
    await client.query('BEGIN');
    const done = await client.query(`UPDATE customer_identity_bindings SET state='revoked',revoked_at=clock_timestamp(),revoked_by='customer',revoked_reason='customer'
      WHERE organization_id=$1 AND issuer=$2 AND state='active' AND subject_digest = ANY($3::text[]) RETURNING id`, [org, issuer, digests]);
    if (done.rowCount !== 1) {
      await client.query('ROLLBACK');
      return false;
    }
    await audit(client, org, 'customer_identity_revoked', 'customer', { binding: done.rows[0].id, by: 'customer' });
    await client.query('COMMIT');
    return true;
  } catch {
    await client.query('ROLLBACK').catch(() => {});
    return false;
  } finally {
    client.release();
  }
}

// Application-level erasure of one tenant binding: revoke, then delete in one transaction. Live upgraded
// generations die on their next host lookup, which no longer finds the binding. The account-level marker
// stays: it records the provider restriction, not tenant data.
export async function eraseCustomerIdentity(org: number, bindingId: string, actor: string) {
  const client = await connection.connect();
  try {
    await client.query('BEGIN');
    const bound = await client.query(`UPDATE customer_identity_bindings SET state='revoked',revoked_at=clock_timestamp(),revoked_by=$3,revoked_reason='erasure'
      WHERE organization_id=$1 AND id=$2 AND state='active' RETURNING id`, [org, bindingId, actor]);
    const removed = await client.query('DELETE FROM customer_identity_bindings WHERE organization_id=$1 AND id=$2', [org, bindingId]);
    await audit(client, org, 'customer_identity_erased', actor, { binding: bindingId, revoked: bound.rowCount, deleted: removed.rowCount });
    await client.query('COMMIT');
    return removed.rowCount === 1;
  } catch {
    await client.query('ROLLBACK').catch(() => {});
    return false;
  } finally {
    client.release();
  }
}

// Retention: erase revoked digests after 30 days. Safe to call opportunistically.
export async function purgeCustomerIdentity() {
  await connection.query(`UPDATE customer_identity_bindings SET subject_digest=NULL WHERE state='revoked' AND subject_digest IS NOT NULL AND revoked_at < clock_timestamp() - interval '30 days'`);
}
