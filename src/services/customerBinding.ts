import { Buffer } from 'node:buffer';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import type { PoolClient } from 'pg';
import { z } from 'zod';

import { connection } from '@/libs/DB';

import { withOperator } from './chatOperators';

// ADR-011 D05-A: provider-independent, tenant-scoped binding of a trusted (issuer, subject) to a customer.
// Nothing here knows which identity provider produced the issuer/subject pair.
const CLAIM_MINUTES = 30;
const MAX_ATTEMPTS = 5;
const TENANT_FAILURES = 20;
const SUBJECT_FAILURES = 5;
const WINDOW_MS = 10 * 60_000;

const label = z.string().regex(/^[\w.:-]{1,64}$/u);
const text = z.string().min(1).max(512);
const code = z.string().regex(/^[\w-]{22}$/u);

// Per-process failure windows. The customer host is single-process by design (D05-A); the per-claim lock below is persisted.
const failures = new Map<string, number[]>();
function recent(name: string) {
  const live = (failures.get(name) ?? []).filter(at => at > Date.now() - WINDOW_MS);
  failures.set(name, live);
  return live;
}
const blocked = (org: number, who: string) => recent(`t:${org}`).length >= TENANT_FAILURES || recent(`s:${org}:${who}`).length >= SUBJECT_FAILURES;
function record(org: number, who: string) {
  for (const name of [`t:${org}`, `s:${org}:${who}`]) {
    failures.set(name, [...recent(name), Date.now()]);
  }
}

type Key = { id: string; secret: Buffer };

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

export function subjectDigest(key: Key, issuer: string, subject: string) {
  return createHmac('sha256', key.secret).update(`${issuer.length}:${issuer}${subject}`).digest('hex');
}

const claimDigest = (value: string) => createHash('sha256').update(value).digest('hex');
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

async function audit(client: Pick<PoolClient, 'query'>, org: number, action: string, user: string, metadata: Record<string, unknown>) {
  await client.query(`INSERT INTO audit_logs(organization_id,entity_type,entity_id,action,user_id,metadata,created_at)
    VALUES($1,'organization',$1,$2,$3,$4,clock_timestamp() AT TIME ZONE 'UTC')`, [org, action, user, metadata]);
}

export type IssuedClaim = { claimId: string; code: string; expiresAt: Date; customer: { id: number; name: string; email: string | null; phone: string | null } };

// The operator attests the recorded contact details; they are shown, never matched or used for delivery.
export function issueClaim(customerId: number) {
  return withOperator('customer_identity', async ({ client, id, actor }, grant) => {
    const customer = (await client.query<{ id: number; name: string; email: string | null; phone: string | null }>(
      'SELECT id,name,email,phone FROM customers WHERE organization_id=$1 AND id=$2 FOR SHARE',
      [id, customerId],
    )).rows[0];
    if (!customer) {
      throw new Error('Customer unavailable');
    }
    const value = randomBytes(16).toString('base64url');
    const row = (await client.query<{ id: string; expires_at: Date }>(`INSERT INTO customer_identity_claims
      (organization_id,customer_id,claim_digest,issued_by,issued_revision,expires_at)
      VALUES($1,$2,$3,$4,$5,clock_timestamp()+make_interval(mins=>$6)) RETURNING id,expires_at`, [id, customerId, claimDigest(value), actor, grant.revision, CLAIM_MINUTES])).rows[0]!;
    await audit(client, id, 'customer_identity_claim_issued', actor, { customer: customerId, claim: row.id });
    return { claimId: row.id, code: value, expiresAt: row.expires_at, customer } satisfies IssuedClaim;
  });
}

export function cancelClaim(claimId: string) {
  return withOperator('customer_identity', async ({ client, id, actor }) => {
    const done = await client.query(`UPDATE customer_identity_claims SET cancelled_at=clock_timestamp(),cancelled_by=$3
      WHERE organization_id=$1 AND id=$2 AND consumed_at IS NULL AND cancelled_at IS NULL RETURNING customer_id`, [id, claimId, actor]);
    if (done.rowCount !== 1) {
      throw new Error('Claim unavailable');
    }
    await audit(client, id, 'customer_identity_claim_cancelled', actor, { claim: claimId, customer: done.rows[0].customer_id });
    return true;
  });
}

export function revokeBinding(bindingId: string) {
  return withOperator('customer_identity', async ({ client, id, actor }) => {
    const done = await client.query(`UPDATE customer_identity_bindings SET state='revoked',revoked_at=clock_timestamp(),revoked_by=$3,revoked_reason='operator'
      WHERE organization_id=$1 AND id=$2 AND state='active' RETURNING customer_id`, [id, bindingId, actor]);
    if (done.rowCount !== 1) {
      throw new Error('Binding unavailable');
    }
    await audit(client, id, 'customer_identity_revoked', actor, { binding: bindingId, customer: done.rows[0].customer_id, by: 'operator' });
    return true;
  });
}

export function listBindings(customerId: number) {
  return withOperator('customer_identity', async ({ client, id }) => (await client.query(
    `SELECT id,issuer,state,created_by,created_at,revoked_at FROM customer_identity_bindings WHERE organization_id=$1 AND customer_id=$2 ORDER BY created_at`,
    [id, customerId],
  )).rows);
}

const redeemInput = z.object({ organizationId: z.number().int().positive(), issuer: label, subject: text, code }).strict();
export type Redeem = z.infer<typeof redeemInput> & { notStaff: () => Promise<boolean> };

// Customer path. issuer/subject come only from the trusted host's verified session.
export async function redeemClaim(input: Redeem): Promise<number | null> {
  const parsed = redeemInput.safeParse({ organizationId: input.organizationId, issuer: input.issuer, subject: input.subject, code: input.code });
  if (!parsed.success) {
    return null;
  }
  const { organizationId: org, issuer, subject, code: value } = parsed.data;
  const configured = keys();
  const [current] = configured;
  const who = subjectDigest(current!, issuer, subject);
  const known = configured.map(key => subjectDigest(key, issuer, subject));
  const fail = async (claim: string | null) => {
    record(org, who);
    await connection.query(`INSERT INTO audit_logs(organization_id,entity_type,entity_id,action,user_id,metadata,created_at)
      VALUES($1,'organization',$1,'customer_identity_claim_failed','customer',$2,clock_timestamp() AT TIME ZONE 'UTC')`, [org, { subject: who.slice(0, 16), claim }]);
    if (claim) {
      await connection.query('UPDATE customer_identity_claims SET failed_attempts=failed_attempts+1 WHERE id=$1', [claim]);
    }
    return null;
  };
  if (blocked(org, who)) {
    return null;
  }
  if (!(await input.notStaff())) {
    return fail(null);
  }
  const client = await connection.connect();
  let claimId: string | null = null;
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL lock_timeout=\'1s\'');
    const claim = (await client.query<{ id: string; customer_id: number; issued_by: string; issued_revision: string; failed_attempts: number; consumed_at: Date | null; cancelled_at: Date | null; live: boolean; claim_digest: string }>(
      `SELECT *,expires_at > clock_timestamp() AS live FROM customer_identity_claims WHERE organization_id=$1 AND claim_digest=$2 FOR UPDATE`,
      [org, claimDigest(value)],
    )).rows[0];
    if (!claim || !same(claim.claim_digest, claimDigest(value))) {
      await client.query('ROLLBACK');
      return fail(null);
    }
    claimId = claim.id;
    const operator = (await client.query<{ revision: string }>(
      'SELECT revision FROM chat_operator_access WHERE organization_id=$1 AND user_id=$2 AND customer_identity FOR SHARE',
      [org, claim.issued_by],
    )).rows[0];
    if (claim.consumed_at || claim.cancelled_at || !claim.live || claim.failed_attempts >= MAX_ATTEMPTS || operator?.revision !== claim.issued_revision) {
      await client.query('ROLLBACK');
      return fail(claimId);
    }
    const consumed = await client.query(`UPDATE customer_identity_claims SET consumed_at=clock_timestamp()
      WHERE id=$1 AND consumed_at IS NULL AND cancelled_at IS NULL AND expires_at > clock_timestamp() RETURNING id`, [claim.id]);
    if (consumed.rowCount !== 1) {
      await client.query('ROLLBACK');
      return fail(claimId);
    }
    // The unique index sees only the current key's digest. Across a key rotation, also refuse a
    // subject that is still bound under any configured key: a subject is never bound twice.
    const bound = await client.query(`SELECT 1 FROM customer_identity_bindings
      WHERE organization_id=$1 AND issuer=$2 AND state='active' AND subject_digest = ANY($3::text[]) FOR SHARE`, [org, issuer, known]);
    if (bound.rowCount !== 0) {
      await client.query('ROLLBACK');
      return fail(claimId);
    }
    try {
      await client.query(`INSERT INTO customer_identity_bindings(organization_id,customer_id,issuer,subject_digest,key_id,created_by,claim_id)
        VALUES($1,$2,$3,$4,$5,$6,$7)`, [org, claim.customer_id, issuer, who, current!.id, claim.issued_by, claim.id]);
    } catch {
      // Subject or customer already bound: never reassign.
      await client.query('ROLLBACK');
      return fail(claimId);
    }
    await audit(client, org, 'customer_identity_bound', claim.issued_by, { customer: claim.customer_id, claim: claim.id, subject: who.slice(0, 16), issuer });
    await client.query('COMMIT');
    return claim.customer_id;
  } catch {
    await client.query('ROLLBACK').catch(() => {});
    return null;
  } finally {
    client.release();
  }
}

// Trusted lookup from a host-verified identity. Tries the current then the previous digest key.
export async function findCustomer(org: number, issuer: string, subject: string): Promise<number | null> {
  if (!label.safeParse(issuer).success || !text.safeParse(subject).success) {
    return null;
  }
  const digests = keys().map(key => subjectDigest(key, issuer, subject));
  const rows = (await connection.query<{ customer_id: number }>(
    `SELECT customer_id FROM customer_identity_bindings WHERE organization_id=$1 AND issuer=$2 AND state='active' AND subject_digest = ANY($3::text[])`,
    [org, issuer, digests],
  )).rows;
  // Ambiguity is never resolved by picking a row.
  return rows.length === 1 ? rows[0]!.customer_id : null;
}

// Customer unlink: the caller must already hold a fresh verified session of the bound subject.
export async function unlinkCustomer(org: number, issuer: string, subject: string) {
  const digests = keys().map(key => subjectDigest(key, issuer, subject));
  const client = await connection.connect();
  try {
    await client.query('BEGIN');
    const done = await client.query(`UPDATE customer_identity_bindings SET state='revoked',revoked_at=clock_timestamp(),revoked_by='customer',revoked_reason='customer'
      WHERE organization_id=$1 AND issuer=$2 AND state='active' AND subject_digest = ANY($3::text[]) RETURNING id,customer_id`, [org, issuer, digests]);
    if (done.rowCount !== 1) {
      await client.query('ROLLBACK');
      return false;
    }
    await audit(client, org, 'customer_identity_revoked', 'customer', { binding: done.rows[0].id, customer: done.rows[0].customer_id, by: 'customer' });
    await client.query('COMMIT');
    return true;
  } catch {
    await client.query('ROLLBACK').catch(() => {});
    return false;
  } finally {
    client.release();
  }
}

// Application-level erasure for a customer: revoke, then delete bindings and claims in one transaction.
// Live upgraded generations die on their next host lookup, which no longer finds a binding.
export async function eraseCustomerIdentity(org: number, customerId: number, actor: string) {
  const client = await connection.connect();
  try {
    await client.query('BEGIN');
    const bound = await client.query(`UPDATE customer_identity_bindings SET state='revoked',revoked_at=clock_timestamp(),revoked_by=$3,revoked_reason='erasure'
      WHERE organization_id=$1 AND customer_id=$2 AND state='active' RETURNING id`, [org, customerId, actor]);
    const removed = await client.query('DELETE FROM customer_identity_bindings WHERE organization_id=$1 AND customer_id=$2', [org, customerId]);
    await client.query('DELETE FROM customer_identity_claims WHERE organization_id=$1 AND customer_id=$2', [org, customerId]);
    await audit(client, org, 'customer_identity_erased', actor, { customer: customerId, revoked: bound.rowCount, deleted: removed.rowCount });
    await client.query('COMMIT');
    return true;
  } catch {
    await client.query('ROLLBACK').catch(() => {});
    return false;
  } finally {
    client.release();
  }
}

// Retention: erase revoked digests after 30 days and purge claims 7 days after expiry. Safe to call opportunistically.
export async function purgeCustomerIdentity() {
  await connection.query(`UPDATE customer_identity_bindings SET subject_digest=NULL WHERE state='revoked' AND subject_digest IS NOT NULL AND revoked_at < clock_timestamp() - interval '30 days'`);
  await connection.query(`DELETE FROM customer_identity_claims WHERE expires_at < clock_timestamp() - interval '7 days'`);
}
