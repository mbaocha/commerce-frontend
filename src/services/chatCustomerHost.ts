import { clerkClient } from '@clerk/nextjs/server';
import type { z } from 'zod';

import { connection } from '@/libs/DB';

import { associateCustomer, type AudioInput, authorizeVisitor, ChatLimit, findAssociation, verifiedDigest, type visitorControl, withdrawAssociation } from './chatAdmission';
import { assistanceState } from './chatAssistance';
import { conversationOpenSql } from './chatConversationBinding';
import { authorizeLinkedActor, coreConfig, linkingEnabled } from './chatLinks';
import { sessionLiveness } from './chatSession';
import { auditInsert, auditTime, businessAccount, customerAccount, establishBinding, findBinding, grantTarget, lockAccount, sessionDigests, unlinkCustomer } from './customerBinding';
import { type CustomerIdentity, customerModeConfigured as configured, verifyCustomerToken } from './customerSession';

// ADR-011 D05-A / D05-A.1 runtime host, ADR-012 continuity. Imported only by /api/chat.
// No customer authority lives in this module: each request verifies its token and finds the association
// stored on the grant, so restarts, deploys and replicas keep conversations. Admission revalidates the
// binding and provider session under lock. Throttles are per process.

const ISSUER = 'clerk';
const WINDOW_MS = 10 * 60_000;
const GRANT_MS = 60 * 60_000;
// Core refuses a grant that expires more than an hour after its own clock reads; as on WhatsApp, the
// margin covers a database clock that runs ahead of Core's.
const RETURN_MS = 59 * 60_000;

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
// null: the memberships could not be read, which proves neither.
async function noMemberships(subject: string) {
  try {
    const clerk = await clerkClient();
    const memberships = await clerk.users.getOrganizationMembershipList({ userId: subject, limit: 1 });
    return memberships.totalCount === 0 && memberships.data.length === 0;
  } catch {
    return null;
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
  return await establishCustomer(identity, found.tenant) ? true : null;
}

// The account's binding in this business, made now if it has none. Also the step a WhatsApp link's
// web confirmation takes, where no web installation is involved.
export async function establishCustomer(identity: CustomerIdentity, tenant: number): Promise<string | null> {
  if (await business(identity.subject)) {
    return null;
  }
  const existing = await findBinding(tenant, ISSUER, identity.subject);
  if (existing) {
    return existing;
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
    return id;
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

// ADR-012 6E §6/§7: a bound chat whose sign-in ended returns under a new session of the same account,
// with the same browser credential. The return writes a later grant expiry, so Core is asked to authorize
// the same actor until then, with no Commerce lock held; nothing changes unless Core agrees.
// A grant that already expired returns for as long as the browser keeps its cookie (§11.2). It is then
// issued again from this sign-in alone: no verification or alert state of the old one is kept.
// false: not such a return. null: refused. 'closed': ask again, which is the answer to any outage.
async function returnLapsed(tenant: number, identity: VerifiedCustomer, visitor: Visitor) {
  const bindingId = await findBinding(tenant, ISSUER, identity.subject);
  const core = coreConfig();
  if (!bindingId || !core || identity.until <= performance.now()) {
    return false;
  }
  const match = [tenant, visitor.installation, verifiedDigest(visitor.token, { organizationId: tenant, bindingId }), bindingId];
  const where = `g.organization_id=$1 AND g.installation_id=$2 AND g.token_digest=$3 AND g.customer_binding_id=$4
    AND g.thread_id IS NULL AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp() - interval '30 days'
    AND g.installation_revision=(SELECT revision FROM chat_installations i WHERE i.organization_id=$1 AND i.id=$2)
    AND ${conversationOpenSql}`;
  const grant = (await connection.query<{ conversation_id: string; actor_id: string; expires: number; expired: boolean }>(`
    SELECT conversation_id,actor_id,floor(extract(epoch FROM clock_timestamp())*1000)::float8 + ${RETURN_MS} AS expires,
      expires_at <= clock_timestamp() AS expired
    FROM chat_visitor_grants g WHERE ${where}`, match)).rows[0];
  // Asked before any lock, and never inferred from the token alone.
  if (!grant) {
    return false;
  }
  const live = await sessionLiveness(identity.session, identity.subject);
  if (live !== 'live') {
    return live === 'unavailable' ? 'closed' as const : false;
  }
  const alone = await noMemberships(identity.subject);
  if (!alone) {
    return alone === null ? 'closed' as const : false;
  }
  const actor = { actorId: grant.actor_id, channel: 'web' as const, binding: bindingId };
  const authorized = await authorizeLinkedActor(core, {
    organizationId: tenant,
    conversationId: grant.conversation_id,
    ...actor,
    member: actor,
    expires: grant.expires,
    returning: true,
  });
  if (!authorized.ok) {
    return authorized.reason === 'stale' || authorized.reason === 'unavailable' ? 'closed' as const : null;
  }
  if (identity.until <= performance.now()) {
    return null;
  }
  const reissued = grant.expired
    ? `, issued_at=clock_timestamp(), customer_upgraded_at=clock_timestamp(), binding_revision=gen_random_uuid(),
      mailbox_id=NULL, binding_digest=NULL, binding_verified_at=NULL, binding_until=NULL, email_alerts=false,
      allow_recovery=false, alert_activated_at=NULL, alert_observed_at=NULL`
    : '';
  const update = `UPDATE chat_visitor_grants g SET provider_session_digest=$5, expires_at=to_timestamp($6::float8/1000)${reissued}
    WHERE ${where}`;
  // Issuing an expired grant again is audited; extending a current one is not.
  await connection.query(grant.expired
    ? `WITH changed AS (${update}
        RETURNING g.organization_id,g.installation_id,g.installation_revision,g.conversation_id,g.actor_id)
      ${auditInsert},'chat_issued',NULL,jsonb_build_object('principal','system',${grantTarget}),${auditTime}`
    : update, [...match, sessionDigests(tenant, ISSUER, identity.subject, identity.session)[0], grant.expires]);
  return await associated(tenant, identity, visitor) ? { token: visitor.token, expires: grant.expires } : null;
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
  const returned = linkingEnabled() && await returnLapsed(tenant, identity, visitor);
  if (returned === 'closed' || returned === null) {
    return returned;
  }
  if (returned) {
    return { customer: true, ...returned };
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
  const alone = await noMemberships(identity.subject);
  if (!alone) {
    return alone === null ? 'closed' : null;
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
    holder: { kind: 'token' as const, digest: verifiedDigest(visitor.token, { organizationId: found.tenant, bindingId: current.bindingId }) },
    expires: current.expires,
    signedIn: true,
  };
}

export async function customerSend(identity: VerifiedCustomer, visitor: Visitor, input: { contact_phone?: string; retry: string; text: string; revision: number | null; attachments?: string[]; supersedes?: string; displayed?: number; composed_at_ordinal?: number; continuous?: boolean; others?: string }) {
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
