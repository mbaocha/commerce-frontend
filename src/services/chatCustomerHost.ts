import { createHash } from 'node:crypto';

import { clerkClient } from '@clerk/nextjs/server';
import type { z } from 'zod';

import { connection } from '@/libs/DB';

import { authorizeVisitor, ChatLimit, type customerCommand, openCustomerAssociations } from './chatAdmission';
import { assistanceState } from './chatAssistance';
import { businessAccount, customerAccount, establishBinding, findBinding, lockAccount, unlinkCustomer } from './customerBinding';
import { type CustomerIdentity, customerModeConfigured, verifyCustomerToken } from './customerSession';

// ADR-011 D05-A / D05-A.1 runtime host. Imported only by /api/chat.
// Generations live in this module only. Restart, deploy and module reload are supported: the
// first open revokes, with audit, the tenant's customer-upgraded grants left by an earlier
// instance (those chats end; anonymous chat continues). A second concurrent server against the
// same tenant is unsupported and fails closed: each open ends the other's live generations.
// Each tenant has its own generations; the tenant is always the one that owns the request site.
type Associate = NonNullable<Awaited<ReturnType<typeof openCustomerAssociations>>>;
type Handle = NonNullable<ReturnType<Associate>>;
// tokens: digests of the slot credentials this generation may be ended with (original, then successor).
type Live = { handle: Handle; tenant: number; subject: string; session: string; bindingId: string; until: number; fresh: () => boolean; tokens: Set<string>; upgraded: boolean; inflight: boolean };
const digest = (token: string) => createHash('sha256').update(token).digest('hex');

const ISSUER = 'clerk';
const WINDOW_MS = 10 * 60_000;

const associates = new Map<number, Associate>();
const opening = new Map<number, Promise<Associate | null>>();
// Session facts, written only from a verified Clerk JWT on an incoming request.
const facts = new Map<string, { subject: string; freshUntil: number; until: number }>();
// One live generation per visitor slot cookie.
const live = new Map<string, Live>();
const attempts = new Map<string, number[]>();

function configured() {
  return customerModeConfigured() && !!process.env.CUSTOMER_IDENTITY_KEY_ID && !!process.env.CUSTOMER_IDENTITY_DIGEST_KEY;
}

// The tenant of the site's enabled, verified installation, and only while it is listed.
async function siteTenant(site: Site) {
  const found = await connection.query<{ organization_id: number }>(`SELECT organization_id FROM chat_installations
    WHERE id=$1 AND origin=$2 AND enabled AND verified_at<=clock_timestamp()`, [site.installation, site.origin]);
  const tenant = found.rows[0]?.organization_id;
  if (found.rowCount !== 1 || !tenant) {
    return null;
  }
  const state = assistanceState(tenant);
  return state === 'off' ? null : { tenant, state };
}

// Memoize only a successful open. Concurrent first callers share one attempt.
export async function ensureOpen(site: Site): Promise<Associate | null> {
  const found = await siteTenant(site);
  if (found?.state !== 'on' || !configured()) {
    return null;
  }
  const { tenant } = found;
  const existing = associates.get(tenant);
  if (existing) {
    return existing;
  }
  let attempt = opening.get(tenant);
  if (!attempt) {
    attempt = openCustomerAssociations(tenant).finally(() => {
      opening.delete(tenant);
    });
    opening.set(tenant, attempt);
  }
  const opened = await attempt;
  if (opened) {
    associates.set(tenant, opened);
  }
  return opened;
}

// Host liveness runs on monotonic time. A wall-clock expiry (JWT exp, grant expires_at) is
// converted to a monotonic deadline once, when it is read (the instant Clerk also judged it),
// so a later wall step (e.g. host time sync) can neither revive a lapsed fact or generation
// nor, unlike a process-wide offset, keep fresh sessions looking stale until restart.
const deadline = (wallMs: number) => performance.now() + (wallMs - Date.now());

export function throttle(name: string, limit: number) {
  const now = performance.now();
  for (const [key, list] of attempts) {
    if (!list.some(at => at > now - WINDOW_MS)) {
      attempts.delete(key);
    }
  }
  const recent = (attempts.get(name) ?? []).filter(at => at > now - WINDOW_MS);
  if (recent.length >= limit) {
    throw new ChatLimit();
  }
  attempts.set(name, [...recent, now]);
}

// Business-account exclusion on every refresh, in any tenant (D05-A.1). An invitation grants nothing,
// so a pending invitation is not a membership.
async function business(subject: string) {
  return businessAccount(connection, subject);
}

// Verify the Bearer JWT without network access and refresh the session facts.
export async function verifiedCustomer(authorization: string | null): Promise<CustomerIdentity | null> {
  const match = /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/.exec(authorization ?? '');
  if (!match) {
    return null;
  }
  const identity = await verifyCustomerToken(match[1]);
  if (!identity || await business(identity.subject)) {
    if (identity) {
      facts.delete(identity.session);
    }
    return null;
  }
  const now = performance.now();
  for (const [session, fact] of facts) {
    if (fact.until <= now) {
      facts.delete(session);
    }
  }
  const prior = facts.get(identity.session);
  if (prior && prior.subject !== identity.subject) {
    facts.delete(identity.session);
    return null;
  }
  facts.set(identity.session, { subject: identity.subject, freshUntil: identity.expiresAt, until: deadline(identity.expiresAt) });
  return identity;
}

function currentSession(tenant: number, subject: string, session: string) {
  return () => {
    const fact = facts.get(session);
    return fact && fact.subject === subject && fact.until > performance.now()
      ? { issuer: ISSUER, subject, session, organizationId: tenant, active: true, staff: false, freshUntil: fact.freshUntil }
      : null;
  };
}

// Counted Clerk Backend call: live membership check. Any organization membership makes a business account.
async function noMemberships(subject: string) {
  try {
    const clerk = await clerkClient();
    const memberships = await clerk.users.getOrganizationMembershipList({ userId: subject, limit: 1 });
    return memberships.totalCount === 0 && memberships.data.length === 0;
  } catch {
    return false;
  }
}

type Site = { installation: string; origin: string };
type Visitor = Site & { token: string };

// Authentication independent of any conversation (D05-A.1): needs a verified, enabled installation of the
// tenant and a verified customer token only. An existing active binding costs no Clerk call. Establishing one
// costs a membership read and, once per account, the provider restriction (organization creation off).
export async function identifyCustomer(identity: CustomerIdentity, site: Site) {
  const found = await siteTenant(site);
  if (!found) {
    return null;
  }
  // A draining tenant establishes and starts nothing.
  if (found.state !== 'on' || !configured()) {
    return 'closed' as const;
  }
  const { tenant } = found;
  if (await business(identity.subject)) {
    return null;
  }
  if (await findBinding(tenant, ISSUER, identity.subject)) {
    return true;
  }
  throttle(`identify:${identity.subject}`, 5);
  if (!await noMemberships(identity.subject)) {
    return null;
  }
  const client = await connection.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL lock_timeout=\'4s\'');
    // Serialized with legacy business creation for this account; re-check under the lock.
    await lockAccount(client, ISSUER, identity.subject);
    if (await businessAccount(client, identity.subject)) {
      await client.query('ROLLBACK');
      return null;
    }
    if (!await customerAccount(client, ISSUER, identity.subject)) {
      // Provider restriction before any marker or binding: a failure leaves no customer identity.
      const clerk = await clerkClient();
      await clerk.users.updateUser(identity.subject, { createOrganizationEnabled: false, publicMetadata: { dialogcartAccount: 'customer' } });
    }
    const id = await establishBinding(client, tenant, ISSUER, identity.subject);
    if (!id) {
      await client.query('ROLLBACK');
      return null;
    }
    await client.query('COMMIT');
    return true;
  } catch {
    await client.query('ROLLBACK').catch(() => {});
    return null;
  } finally {
    client.release();
  }
}

export type Started = { customer: true; token: string; expires: number } | { customer: true; reused: true } | { customer: false };

export async function startCustomer(slot: string, identity: CustomerIdentity, visitor: Visitor): Promise<Started | 'closed' | 'busy' | null> {
  const found = await siteTenant(visitor);
  if (!found) {
    return null;
  }
  const { tenant } = found;
  const host = await ensureOpen(visitor);
  if (!host) {
    return 'closed';
  }
  const existing = live.get(slot);
  if (existing?.upgraded) {
    // Second tab of the same session shares the generation; anything else is denied.
    return existing.session === identity.session && existing.subject === identity.subject ? { customer: true, reused: true } : null;
  }
  if (existing?.inflight) {
    return 'busy';
  }
  throttle(`start:${identity.subject}`, 10);
  // Withdrawal only reduces authority. End: a failed upgrade left on this slot, this account's
  // generations that lapsed or belong to the same Clerk session (one generation per account),
  // and any generation whose grant has expired. Throws 'Customer withdrawal pending' (503) to retry.
  const now = performance.now();
  for (const [other, entry] of live) {
    if (entry.inflight) {
      continue;
    }
    // A generation that never upgraded (its withdrawal was pending) can never be used: always end it.
    if (other === slot || (entry.tenant === tenant && entry.subject === identity.subject && (entry.session === identity.session || !entry.fresh() || !entry.upgraded))) {
      await endCustomer(other);
    } else if (entry.until <= now || !entry.upgraded) {
      // Another account's dead generation: best effort, never couple users through its failure.
      await endCustomer(other).catch(() => false);
    }
  }
  const scope = await authorizeVisitor(visitor, 'read', true);
  if (!scope || scope.organizationId !== tenant) {
    return null;
  }
  const bindingId = await findBinding(tenant, ISSUER, identity.subject);
  if (!bindingId) {
    return { customer: false };
  }
  // Explicit association re-checks live membership (one counted call): an invitation accepted after
  // sign-in makes this a business account.
  if (!await noMemberships(identity.subject)) {
    return null;
  }
  const grant = (await connection.query<{ expires: number }>(`
    SELECT floor(extract(epoch FROM expires_at)*1000)::float8 AS expires FROM chat_visitor_grants
    WHERE organization_id=$1 AND installation_id=$2 AND installation_revision=$3 AND conversation_id=$4 AND actor_id=$5
      AND revoked_at IS NULL AND expires_at > clock_timestamp()`, [tenant, visitor.installation, scope.revision, scope.conversationId, scope.actorId])).rows[0];
  if (!grant || !Number.isSafeInteger(grant.expires)) {
    return null;
  }
  const session = currentSession(tenant, identity.subject, identity.session);
  const handle = host({
    identity: { issuer: ISSUER, subject: identity.subject, session: identity.session, organizationId: tenant },
    scope: {
      ...scope,
      audience: 'dialogcart-web',
      purpose: 'ordinary-history',
      installation: visitor.installation,
      origin: visitor.origin,
      bindingId,
      expires: grant.expires,
    },
  }, session);
  if (!handle) {
    // One generation per account and per grant.
    return 'busy';
  }
  // Register before upgrading so a failed withdrawal inside upgrade can be retried by end or start.
  const entry: Live = { handle, tenant, subject: identity.subject, session: identity.session, bindingId, until: deadline(grant.expires), fresh: () => session() !== null, tokens: new Set([digest(visitor.token)]), upgraded: false, inflight: true };
  live.set(slot, entry);
  let upgraded;
  try {
    upgraded = await handle.upgrade(visitor.token);
  } finally {
    entry.inflight = false;
  }
  if (!upgraded) {
    // upgrade already withdrew this generation.
    live.delete(slot);
    return null;
  }
  entry.upgraded = true;
  entry.tokens.add(digest(upgraded.token));
  return { customer: true, token: upgraded.token, expires: grant.expires };
}

// This session's own upgraded generation, while its binding is still the one it was started with.
async function associated(slot: string, identity: CustomerIdentity) {
  const current = live.get(slot);
  if (!current?.upgraded || current.session !== identity.session || current.subject !== identity.subject
    || assistanceState(current.tenant) === 'off') {
    return null;
  }
  // Operator revocation, customer unlink or erasure ends the generation on its next use.
  if (await findBinding(current.tenant, ISSUER, identity.subject) !== current.bindingId) {
    await endCustomer(slot);
    return null;
  }
  return current;
}

export async function customerHistory(slot: string, identity: CustomerIdentity, token: string, input: { revision: number | null; after: number }) {
  const current = await associated(slot, identity);
  return current && current.handle.history(token, { revision: input.revision, after: input.after, read: null });
}

export async function customerControl(slot: string, identity: CustomerIdentity, token: string, command: z.infer<typeof customerCommand>) {
  const current = await associated(slot, identity);
  // A draining tenant changes no ownership for signed-in customers.
  if (!current || assistanceState(current.tenant) !== 'on') {
    return null;
  }
  return current.handle.control(token, command);
}

// Withdrawal only reduces authority, so possession of this generation's slot credential is enough.
// Throws 'Customer withdrawal pending' when retirement could not be confirmed; keep the handle and retry.
export async function endCustomer(slot: string, token?: string) {
  const current = live.get(slot);
  if (!current || (token !== undefined && !current.tokens.has(digest(token)))) {
    return false;
  }
  if (current.inflight) {
    return 'busy' as const;
  }
  await current.handle.withdraw();
  if (live.get(slot) === current) {
    live.delete(slot);
  }
  return true;
}

export function liveCustomer(slot: string) {
  return live.has(slot);
}

export async function unlinkVerified(identity: CustomerIdentity, site: Site) {
  const found = await siteTenant(site);
  if (!found) {
    return false;
  }
  if (!configured()) {
    return 'closed' as const;
  }
  const { tenant } = found;
  throttle(`unlink:${identity.subject}`, 5);
  for (const [slot, current] of live) {
    if (current.tenant === tenant && current.subject === identity.subject) {
      await endCustomer(slot);
    }
  }
  return unlinkCustomer(tenant, ISSUER, identity.subject);
}
