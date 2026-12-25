import { clerkClient } from '@clerk/nextjs/server';
import type { z } from 'zod';

import { connection } from '@/libs/DB';

import { associateCustomer, type AudioInput, authorizeVisitor, ChatLimit, findAssociation, verifiedDigest, type visitorControl, withdrawAssociation } from './chatAdmission';
import { assistanceState } from './chatAssistance';
import { businessAccount, customerAccount, establishBinding, findBinding, lockAccount, sessionDigests, unlinkCustomer } from './customerBinding';
import { type CustomerIdentity, customerModeConfigured as configured, verifyCustomerToken } from './customerSession';

// ADR-011 D05-A / D05-A.1 runtime host, ADR-012 continuity. Imported only by /api/chat.
// No customer authority lives in this module: each request verifies its token and finds the association
// stored on the grant, so restarts, deploys and replicas keep conversations. Admission revalidates the
// binding and provider session under lock. Throttles are per process.

const ISSUER = 'clerk';
const WINDOW_MS = 10 * 60_000;
const GRANT_MS = 60 * 60_000;

// Deny-only: the earliest monotonic deadline seen for one verified token. It can only shorten that
// token's life in this process, never admit anything; authority is the stored grant.
const deadlines = new Map<string, number>();
const attempts = new Map<string, number[]>();

// The tenant of the site's enabled, verified installation. Sign-in, history, ordinary sends and unlinking do
// not depend on the assistance setting; only human controls do.
async function siteTenant(site: Site) {
  const found = await connection.query<{ organization_id: number }>(`SELECT organization_id FROM chat_installations
    WHERE id=$1 AND origin=$2 AND enabled AND verified_at<=clock_timestamp()`, [site.installation, site.origin]);
  const tenant = found.rows[0]?.organization_id;
  if (found.rowCount !== 1 || !tenant) {
    return null;
  }
  return { tenant };
}

// Token liveness runs on monotonic time. The JWT's wall-clock exp is converted to a monotonic deadline
// when it is read (the instant Clerk also judged it); the minimum is kept so a later wall step back
// (e.g. host time sync) cannot revive a lapsed token. Entries outlive every grant they could reach.
function tokenDeadline({ subject, session, expiresAt }: CustomerIdentity) {
  const now = performance.now();
  for (const [key, until] of deadlines) {
    if (until + GRANT_MS <= now) {
      deadlines.delete(key);
    }
  }
  const key = JSON.stringify([subject, session, expiresAt]);
  const until = Math.min(deadlines.get(key) ?? Number.POSITIVE_INFINITY, now + (expiresAt - Date.now()));
  deadlines.set(key, until);
  return until;
}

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

export type VerifiedCustomer = CustomerIdentity & { until: number };

// Verify the Bearer JWT without network access.
export async function verifiedCustomer(authorization: string | null): Promise<VerifiedCustomer | null> {
  const match = /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/.exec(authorization ?? '');
  if (!match) {
    return null;
  }
  const identity = await verifyCustomerToken(match[1]);
  if (!identity || await business(identity.subject)) {
    return null;
  }
  return { ...identity, until: tokenDeadline(identity) };
}

function currentSession(tenant: number, { subject, session, expiresAt, until }: VerifiedCustomer) {
  return () => until > performance.now()
    ? { issuer: ISSUER, subject, session, organizationId: tenant, active: true, staff: false, freshUntil: expiresAt }
    : null;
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
  if (!configured()) {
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

export type Started = { customer: true; token: string; expires: number } | { customer: boolean };

type Association = NonNullable<Awaited<ReturnType<typeof findAssociation>>>;

// A handle for this request only, built from what the grant row and this token name.
function handleFor(identity: VerifiedCustomer, site: Site, bindingId: string, { scope, expires }: Association) {
  const { subject, session } = identity;
  const tenant = scope.organizationId;
  return associateCustomer({
    identity: { issuer: ISSUER, subject, session, organizationId: tenant },
    scope: {
      ...scope,
      audience: 'dialogcart-web',
      purpose: 'ordinary-history',
      installation: site.installation,
      origin: site.origin,
      bindingId,
      expires,
      providerSessions: sessionDigests(tenant, ISSUER, subject, session),
      account: { issuer: ISSUER, subject },
    },
  }, currentSession(tenant, identity));
}

// The association this session's binding already holds for the presented credential.
async function associated(tenant: number, identity: VerifiedCustomer, visitor: Visitor) {
  const bindingId = await findBinding(tenant, ISSUER, identity.subject);
  if (!bindingId) {
    return null;
  }
  const found = await findAssociation(visitor, tenant, bindingId, sessionDigests(tenant, ISSUER, identity.subject, identity.session));
  return found && { bindingId, ...found };
}

export async function startCustomer(identity: VerifiedCustomer, visitor: Visitor): Promise<Started | 'closed' | null> {
  const found = await siteTenant(visitor);
  if (!found) {
    return null;
  }
  if (!configured()) {
    return 'closed';
  }
  const { tenant } = found;
  // A repeat start, e.g. a second tab of the same session.
  if (identity.until > performance.now() && await associated(tenant, identity, visitor)) {
    return { customer: true };
  }
  throttle(`start:${identity.subject}`, 10);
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
      AND thread_id IS NULL AND revoked_at IS NULL AND expires_at > clock_timestamp()`, [tenant, visitor.installation, scope.revision, scope.conversationId, scope.actorId])).rows[0];
  if (!grant || !Number.isSafeInteger(grant.expires)) {
    return null;
  }
  const upgraded = await handleFor(identity, visitor, bindingId, { scope, expires: grant.expires })?.upgrade(visitor.token);
  return upgraded ? { customer: true, token: upgraded.token, expires: grant.expires } : null;
}

export async function customerHistory(identity: VerifiedCustomer, visitor: Visitor, input: { revision: number | null; after: number; read: number | null }) {
  const found = await siteTenant(visitor);
  if (!found || !configured()) {
    return null;
  }
  const current = await associated(found.tenant, identity, visitor);
  const handle = current && handleFor(identity, visitor, current.bindingId, current);
  return handle && handle.history(visitor.token, input);
}

// ADR-012 5C.1: the signed-in grant for uploading and removing files, by plain reads only.
export async function customerGrant(identity: VerifiedCustomer, visitor: Visitor) {
  const found = await siteTenant(visitor);
  if (!found || !configured() || identity.until <= performance.now() || !/^[0-9a-f]{64}$/.test(visitor.token)) {
    return null;
  }
  const current = await associated(found.tenant, identity, visitor);
  return current && {
    organizationId: found.tenant,
    conversationId: current.scope.conversationId,
    actorId: current.scope.actorId,
    digest: verifiedDigest(visitor.token, { organizationId: found.tenant, bindingId: current.bindingId }),
    expires: current.expires,
    signedIn: true,
  };
}

export async function customerSend(identity: VerifiedCustomer, visitor: Visitor, input: { contact_phone?: string; retry: string; text: string; revision: number | null; attachments?: string[]; supersedes?: string }) {
  const found = await siteTenant(visitor);
  if (!found || !configured()) {
    return null;
  }
  const current = await associated(found.tenant, identity, visitor);
  const handle = current && handleFor(identity, visitor, current.bindingId, current);
  return handle && handle.send(visitor.token, input);
}

// ADR-012 5B: a recording, or its `resolve`. The caller holds the slot of `claimAudio`.
export async function customerAudio(identity: VerifiedCustomer, visitor: Visitor, input: AudioInput) {
  try {
    const found = await siteTenant(visitor);
    if (!found || !configured()) {
      return null;
    }
    const current = await associated(found.tenant, identity, visitor);
    const handle = current && handleFor(identity, visitor, current.bindingId, current);
    return handle && await handle.audio(visitor.token, input);
  } finally {
    input.audio?.fill(0);
  }
}

export async function customerControl(identity: VerifiedCustomer, visitor: Visitor, command: z.infer<typeof visitorControl>) {
  const found = await siteTenant(visitor);
  const state = found && assistanceState(found.tenant);
  // A draining tenant changes no ownership: only a message on a thread that staff already own.
  if (!found || !configured() || (state !== 'on' && !(state === 'drain' && command.action === 'message'))) {
    return null;
  }
  const current = await associated(found.tenant, identity, visitor);
  const handle = current && handleFor(identity, visitor, current.bindingId, current);
  return handle && handle.control(visitor.token, command);
}

export async function endCustomer(visitor: Visitor) {
  await withdrawAssociation(visitor);
}

// `cleared`: the presented credential was this account's association and is now withdrawn.
export async function unlinkVerified(identity: VerifiedCustomer, visitor: Visitor) {
  const found = await siteTenant(visitor);
  if (!found) {
    return false;
  }
  if (!configured()) {
    return 'closed' as const;
  }
  const { tenant } = found;
  throttle(`unlink:${identity.subject}`, 5);
  const bindingId = await findBinding(tenant, ISSUER, identity.subject);
  const cleared = bindingId ? await withdrawAssociation(visitor, bindingId) : false;
  return await unlinkCustomer(tenant, ISSUER, identity.subject) && { cleared };
}
