import { Buffer } from 'node:buffer';
import { createHmac } from 'node:crypto';

import type { SQL } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import type { PoolClient } from 'pg';
import { z } from 'zod';

import { connection } from '@/libs/DB';

import { closeConversations } from './chatConversationBinding';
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

// Shared audit SQL for writes that change visitor grants through a `changed` CTE.
export const auditInsert = `
  INSERT INTO public.audit_logs (organization_id,entity_type,entity_id,action,user_id,metadata,created_at)
  SELECT organization_id,'organization',organization_id`;
export const grantTarget = `
  'installation',installation_id,'revision',installation_revision,'conversation',conversation_id,'actor',actor_id`;
export const auditTime = 'clock_timestamp() AT TIME ZONE \'UTC\' FROM changed';

// Keyed digests of one provider session, current key first. A grant stores the current one only.
export function sessionDigests(org: number, issuer: string, subject: string, session: string) {
  return keys().map(key => createHmac('sha256', key.secret).update(JSON.stringify(['session-v1', org, issuer, subject, session])).digest('hex'));
}

// Ends every grant of one binding and forgets the association. The caller holds the binding FOR UPDATE.
async function releaseGrants(client: Query, org: number, bindingId: string, actor: string | null, principal: 'erasure' | 'retention') {
  const owned = 'organization_id=$1 AND customer_binding_id=$2';
  const { rows: held } = await client.query<{ conversation_id: string }>(`SELECT conversation_id FROM chat_visitor_grants WHERE ${owned} ORDER BY organization_id, conversation_id, actor_id FOR UPDATE`, [org, bindingId]);
  // A record can name this binding after its grant rows stopped carrying it.
  const { rows: recorded } = await client.query<{ conversation_id: string }>('SELECT conversation_id FROM chat_conversation_bindings WHERE organization_id=$1 AND binding_id=$2', [org, bindingId]);
  const closed = Array.from(new Set([...held, ...recorded].map(row => row.conversation_id)));
  await closeConversations(client, org, closed);
  await client.query(`
    WITH changed AS (UPDATE chat_visitor_grants SET revoked_at=clock_timestamp()
    WHERE ${owned} AND revoked_at IS NULL
    RETURNING organization_id,installation_id,installation_revision,conversation_id,actor_id)
    ${auditInsert},'chat_revoked',$3,jsonb_build_object('principal',$4::text,${grantTarget}),${auditTime}`, [org, bindingId, actor, principal]);
  await client.query(`UPDATE chat_visitor_grants SET customer_binding_id=NULL, provider_session_digest=NULL, link_id=NULL, session_ciphertext=NULL WHERE ${owned}`, [org, bindingId]);
  await client.query('DELETE FROM chat_channel_links WHERE organization_id=$1 AND (binding_id=$2 OR conversation_id=ANY($3::uuid[]))', [org, bindingId, closed]);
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

// New-business creation (D05-A.1 strict separation): true when the account is a customer, so the caller
// must refuse. Takes the lockAccount lock in the caller's transaction, serializing with establishment.
// A provider-marked account without a local marker (restored database) gets its marker back, which the
// caller must commit. Missing keys and provider failure never admit a business.
export async function customerAccountForBusiness(
  tx: { execute: (query: SQL) => Promise<{ rows: unknown[] }> },
  issuer: string,
  subject: string,
  providerCustomer: () => Promise<boolean>,
) {
  let configured: Key[];
  try {
    configured = keys();
  } catch {
    return true;
  }
  const digests = configured.map(key => accountDigest(key, issuer, subject));
  await tx.execute(sql`SET LOCAL lock_timeout = '4s'`);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`customer-account:${digests[0]}`},0))`);
  const found = await tx.execute(sql`SELECT 1 FROM customer_accounts WHERE issuer=${issuer}
    AND subject_digest IN (${sql.join(digests.map(digest => sql`${digest}`), sql`,`)})`);
  if (found.rows.length !== 0) {
    return true;
  }
  if (!await providerCustomer()) {
    return false;
  }
  await tx.execute(sql`INSERT INTO customer_accounts(issuer,subject_digest,key_id)
    VALUES(${issuer},${digests[0]},${configured[0]!.id}) ON CONFLICT DO NOTHING`);
  return true;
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

// Application-level erasure of one tenant binding: revoke, end its grants and delete, in one transaction.
// Lock order is binding, then grants. The account-level marker
// stays: it records the provider restriction, not tenant data.
export async function eraseCustomerIdentity(org: number, bindingId: string, actor: string) {
  const client = await connection.connect();
  try {
    await client.query('BEGIN');
    // An already revoked binding is not locked by the update below.
    await client.query('SELECT 1 FROM customer_identity_bindings WHERE organization_id=$1 AND id=$2 FOR UPDATE', [org, bindingId]);
    const bound = await client.query(`UPDATE customer_identity_bindings SET state='revoked',revoked_at=clock_timestamp(),revoked_by=$3,revoked_reason='erasure'
      WHERE organization_id=$1 AND id=$2 AND state='active' RETURNING id`, [org, bindingId, actor]);
    await releaseGrants(client, org, bindingId, actor, 'erasure');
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

// Retention: erase revoked digests and grant associations after 30 days, one binding per transaction.
// Safe to call opportunistically.
export async function purgeCustomerIdentity() {
  const due = `state='revoked' AND subject_digest IS NOT NULL AND revoked_at < clock_timestamp() - interval '30 days'`;
  const rows = (await connection.query<{ organization_id: number; id: string }>(
    `SELECT organization_id, id FROM customer_identity_bindings WHERE ${due} ORDER BY id`,
  )).rows;
  for (const { organization_id: org, id } of rows) {
    const client = await connection.connect();
    try {
      await client.query('BEGIN');
      const locked = await client.query(`SELECT 1 FROM customer_identity_bindings WHERE organization_id=$1 AND id=$2 AND ${due} FOR UPDATE`, [org, id]);
      if (locked.rowCount === 1) {
        await releaseGrants(client, org, id, null, 'retention');
        await client.query('UPDATE customer_identity_bindings SET subject_digest=NULL WHERE organization_id=$1 AND id=$2', [org, id]);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
}
