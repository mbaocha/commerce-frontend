import { randomBytes, randomUUID } from 'node:crypto';

import type { PoolClient } from 'pg';

import { connection } from '@/libs/DB';

import { authorizeVisitor, findAssociation, verifiedDigest } from './chatAdmission';
import { conversationAllows, lockConversation, recordConversationBinding } from './chatConversationBinding';
import { establishCustomer, throttle, type VerifiedCustomer } from './chatCustomerHost';
import { authorizeLinkedActor, confirmLink, conversationHeld, coreConfig, findLink, issueLink, type Link, LINK_MINUTES, linkDigest, type LinkPurpose, sealSession, useLink } from './chatLinks';
import { recentVerification, sessionLiveness } from './chatSession';
import { auditInsert, auditTime, findBinding, grantTarget, lockAccount, sessionDigests } from './customerBinding';
import { LIVENESS_MS } from './whatsappLinks';

// ADR-012 6E-b web side of channel linking. Imported only by /api/chat, which refuses every one of these
// while CHAT_CHANNEL_LINKING is off. A link secret alone grants nothing: each redemption also needs a
// recently verified, live sign-in of the account the conversation belongs to.

const ISSUER = 'clerk';
// Core refuses a grant that expires more than an hour after its own clock reads; as on WhatsApp, the
// margin covers a database clock that runs ahead of Core's.
const GRANT_MS = 59 * 60_000;

type Visitor = { installation: string; origin: string; token: string };
// 'unavailable' is the provider not answering: the link is kept and the customer tries again.
export type Unproven = { status: 'reverify' | 'sign-in-again' | 'unavailable' };

const failed = { status: 'failed' } as const;
const unavailable = { status: 'unavailable' } as const;

async function transaction<T>(work: (client: PoolClient) => Promise<T | null>) {
  const client = await connection.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL lock_timeout=\'4s\'');
    const result = await work(client);
    await client.query(result === null ? 'ROLLBACK' : 'COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// An endpoint that is enabled now. With a revision, only that exact configuration.
async function endpoints(organizationId: number, where: 'web_installation_id' | 'installation_id', id: string) {
  return (await connection.query<{ id: string; revision: string; number: string }>(`
    SELECT e.installation_id AS id, i.revision, e.display_phone_number AS number FROM whatsapp_endpoints e
    JOIN chat_installations i ON i.organization_id=e.organization_id AND i.id=e.installation_id
    WHERE e.organization_id=$1 AND e.${where}=$2 AND e.active AND e.display_phone_number IS NOT NULL AND i.channel='whatsapp'
      AND i.enabled AND i.verified_at<=clock_timestamp()`, [organizationId, id])).rows;
}

const whatsappUrl = (number: string, secret: string) =>
  `https://wa.me/${number.replace(/\D/g, '')}?text=${encodeURIComponent(`DCLINK1 ${secret}`)}`;

async function usable(secret: string, purposes: LinkPurpose[]) {
  const link = await findLink(connection, linkDigest(secret));
  return link && purposes.includes(link.purpose) ? link : null;
}

// What the continuation page says before anyone signs in: which business, and what the link does.
export async function openLink(secret: string) {
  const link = await usable(secret, ['whatsapp_verify', 'join_web']);
  if (!link) {
    return null;
  }
  const found = await connection.query<{ name: string }>('SELECT business_name AS name FROM organizations WHERE id=$1', [link.organizationId]);
  const name = found.rows[0]?.name;
  return name ? { business: name, purpose: link.purpose as 'whatsapp_verify' | 'join_web' } : null;
}

async function proven(identity: VerifiedCustomer, link: Link): Promise<Unproven | null> {
  throttle(`link:${identity.subject}`, 10);
  const recent = await recentVerification(identity, link.issuedAt.getTime());
  if (recent === 'unavailable') {
    return unavailable;
  }
  if (recent !== 'recent') {
    return { status: recent === 'stale' ? 'reverify' : 'sign-in-again' };
  }
  const live = await sessionLiveness(identity.session, identity.subject);
  if (live !== 'live' || identity.until <= performance.now()) {
    return live === 'unavailable' ? unavailable : { status: 'sign-in-again' };
  }
  return null;
}

// Flow 1: the web confirmation of a WhatsApp customer. Spends the web secret for the return message.
export async function verifyWhatsapp(secret: string, identity: VerifiedCustomer) {
  const link = await usable(secret, ['whatsapp_verify']);
  if (!link?.endpointId) {
    return failed;
  }
  const refused = await proven(identity, link);
  if (refused) {
    return refused;
  }
  const [endpoint] = await endpoints(link.organizationId, 'installation_id', link.endpointId);
  if (!endpoint || String(endpoint.revision) !== String(link.endpointRevision)) {
    return failed;
  }
  const bindingId = await establishCustomer(identity, link.organizationId);
  if (!bindingId || bindingId === 'closed' || (link.bindingId && link.bindingId !== bindingId)) {
    return failed;
  }
  const returned = await confirmLink(connection, linkDigest(secret), {
    bindingId,
    sessionDigest: sessionDigests(link.organizationId, ISSUER, identity.subject, identity.session)[0]!,
    sessionCiphertext: await sealSession(link.organizationId, link.id, identity.session),
  });
  return returned ? { status: 'return' as const, url: whatsappUrl(endpoint.number, returned) } : failed;
}

// Flow 3: a bound WhatsApp conversation continues on the web. Claim, authorize the new actor with no
// Commerce lock held, then recheck and write an ordinary signed-in web grant.
export async function joinWeb(secret: string, identity: VerifiedCustomer) {
  const link = await usable(secret, ['join_web']);
  const core = coreConfig();
  if (!core || !link?.bindingId || !link.webInstallationId) {
    return failed;
  }
  const { organizationId, bindingId, conversationId } = link;
  if (await findBinding(organizationId, ISSUER, identity.subject) !== bindingId) {
    return failed;
  }
  const refused = await proven(identity, link);
  if (refused) {
    return refused;
  }
  const asked = performance.now();
  const digest = linkDigest(secret);
  const claimed = await transaction(async (client) => {
    if (!await findLink(client, digest, true)) {
      return null;
    }
    const clock = await client.query<{ now: number }>('SELECT floor(extract(epoch FROM clock_timestamp())*1000)::float8 AS now');
    return { expires: clock.rows[0]!.now + GRANT_MS };
  });
  if (!claimed) {
    return failed;
  }
  const actorId = randomUUID();
  const authorized = await authorizeLinkedActor(core, {
    organizationId,
    conversationId,
    actorId,
    member: { actorId: link.actorId, channel: 'whatsapp', binding: bindingId },
    channel: 'web',
    binding: bindingId,
    expires: claimed.expires,
    requireHistory: true,
  });
  // An outage is not a refusal: the link stays unused.
  if (!authorized.ok) {
    return authorized.reason === 'unavailable' ? unavailable : failed;
  }
  const token = randomBytes(32).toString('hex');
  const site = await transaction(async (client) => {
    await lockAccount(client, ISSUER, identity.subject);
    // Binding before link, the order erasure and retention take them.
    const active = await client.query(`SELECT 1 FROM customer_identity_bindings
      WHERE organization_id=$1 AND id=$2 AND state='active' FOR SHARE`, [organizationId, bindingId]);
    const locked = await findLink(client, digest, true);
    if (locked?.id !== link.id || identity.until <= performance.now() || performance.now() - asked > LIVENESS_MS) {
      return null;
    }
    const installation = (await client.query<{ origin: string }>(`SELECT origin FROM chat_installations
      WHERE organization_id=$1 AND id=$2 AND revision=$3 AND channel='web' AND enabled AND verified_at<=clock_timestamp()
      FOR SHARE`, [organizationId, link.webInstallationId, link.webRevision])).rows[0];
    // The number the link was sent from must still lead to this web chat. Endpoint changes take its
    // installation's lock first; this role may not lock the endpoint row itself, so read it afterwards.
    await client.query('SELECT 1 FROM chat_installations WHERE organization_id=$1 AND id=$2 FOR SHARE', [organizationId, link.endpointId]);
    const endpoint = await client.query(`SELECT 1 FROM whatsapp_endpoints e
      JOIN chat_installations w ON w.organization_id=e.organization_id AND w.id=e.installation_id
      WHERE e.organization_id=$1 AND e.installation_id=$2 AND e.web_installation_id=$3 AND e.active AND w.revision=$4`, [organizationId, link.endpointId, link.webInstallationId, link.endpointRevision]);
    if (!installation || endpoint.rowCount !== 1 || active.rowCount !== 1) {
      return null;
    }
    await client.query(`
      WITH changed AS (INSERT INTO chat_visitor_grants
        (organization_id,installation_id,installation_revision,token_digest,conversation_id,actor_id,issued_at,expires_at,
         customer_upgraded_at,customer_binding_id,provider_session_digest)
      VALUES ($1,$2,$3,$4,$5,$6,statement_timestamp(),to_timestamp($7::float8/1000),clock_timestamp(),$8,$9)
        RETURNING organization_id,installation_id,installation_revision,conversation_id,actor_id)
      ${auditInsert},'chat_issued',NULL,jsonb_build_object('principal','system',${grantTarget}),${auditTime}`, [
      organizationId,
      link.webInstallationId,
      link.webRevision,
      verifiedDigest(token, { organizationId, bindingId }),
      conversationId,
      actorId,
      claimed.expires,
      bindingId,
      sessionDigests(organizationId, ISSUER, identity.subject, identity.session)[0],
    ]);
    await lockConversation(client, organizationId, conversationId);
    if (!await conversationAllows(client, organizationId, conversationId, bindingId)) {
      return null;
    }
    await recordConversationBinding(client, organizationId, conversationId, bindingId);
    return await useLink(client, link.id, { conversationId, actorId, expiresAt: new Date(claimed.expires) }) ? installation : null;
  });
  return site
    ? { status: 'joined' as const, origin: site.origin, installation: link.webInstallationId, slot: randomUUID(), token }
    : failed;
}

// The conversation behind this browser's grant: the signed-in association, or the anonymous grant.
async function ownConversation(visitor: Visitor, identity: VerifiedCustomer | null) {
  if (!identity) {
    const scope = await authorizeVisitor(visitor, 'read');
    return scope && { ...scope, bindingId: null };
  }
  const found = await connection.query<{ tenant: number }>(`SELECT organization_id AS tenant FROM chat_installations
    WHERE id=$1 AND origin=$2 AND enabled AND verified_at<=clock_timestamp()`, [visitor.installation, visitor.origin]);
  const tenant = found.rows[0]?.tenant;
  const bindingId = tenant ? await findBinding(tenant, ISSUER, identity.subject) : null;
  if (!tenant || !bindingId || identity.until <= performance.now()) {
    return null;
  }
  const association = await findAssociation(visitor, tenant, bindingId, sessionDigests(tenant, ISSUER, identity.subject, identity.session));
  return association && { ...association.scope, bindingId };
}

const joined = 'organization_id=$1 AND conversation_id=$2 AND thread_id IS NOT NULL AND revoked_at IS NULL';

type Own = NonNullable<Awaited<ReturnType<typeof ownConversation>>>;

const isJoined = async (own: Own) => !!(await connection.query(`SELECT 1 FROM chat_visitor_grants WHERE ${joined} LIMIT 1`, [own.organizationId, own.conversationId])).rowCount;

// Until Core holds the conversation, a WhatsApp chat joined to it would speak first and lock both out.
async function held(own: Own) {
  const core = coreConfig();
  return !!core && conversationHeld(core, { organizationId: own.organizationId, conversationId: own.conversationId, actorId: own.actorId, binding: own.bindingId });
}

export async function linkStatus(visitor: Visitor, identity: VerifiedCustomer | null) {
  const own = await ownConversation(visitor, identity);
  if (!own) {
    return null;
  }
  const [already, available] = await Promise.all([
    isJoined(own),
    endpoints(own.organizationId, 'web_installation_id', visitor.installation),
  ]);
  // Offered only when there is exactly one number to continue on, and a conversation to continue.
  return { joined: already, offered: available.length === 1 && (already || await held(own)) };
}

// Flow 2: "Continue on WhatsApp". Nothing is joined until the message is sent from WhatsApp.
export async function joinWhatsapp(visitor: Visitor, identity: VerifiedCustomer | null) {
  const own = await ownConversation(visitor, identity);
  if (!own) {
    return failed;
  }
  const available = await endpoints(own.organizationId, 'web_installation_id', visitor.installation);
  const endpoint = available[0];
  if (available.length !== 1 || !endpoint || (!await isJoined(own) && !await held(own))) {
    return failed;
  }
  const issued = await transaction(client => issueLink(client, {
    organizationId: own.organizationId,
    purpose: 'join_whatsapp',
    conversationId: own.conversationId,
    actorId: own.actorId,
    bindingId: own.bindingId,
    endpoint: { id: endpoint.id, revision: endpoint.revision },
    web: { installationId: visitor.installation, revision: own.revision },
  }));
  return issued ? { status: 'return' as const, url: whatsappUrl(endpoint.number, issued.secret), minutes: LINK_MINUTES } : failed;
}

// Detaching ends the WhatsApp threads' access to this conversation. The next WhatsApp message starts anew.
export async function detachWhatsapp(visitor: Visitor, identity: VerifiedCustomer | null) {
  const own = await ownConversation(visitor, identity);
  if (!own) {
    return null;
  }
  await connection.query(`
    WITH changed AS (UPDATE chat_visitor_grants SET revoked_at=clock_timestamp() WHERE ${joined}
      RETURNING organization_id,installation_id,installation_revision,conversation_id,actor_id)
    ${auditInsert},'chat_revoked',NULL,jsonb_build_object('principal','visitor',${grantTarget}),${auditTime}`, [own.organizationId, own.conversationId]);
  return { joined: false };
}
