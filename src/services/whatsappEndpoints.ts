import { randomUUID } from 'node:crypto';

import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';

import { connection } from '@/libs/DB';

import { assistanceConfigured, assistanceState } from './chatAssistance';

// ADR-012 Phase 6: WhatsApp endpoint routing and operator provisioning. The commands need operator
// database credentials; the resolvers are read-only and safe for the runtime role. Secrets are never
// handled here, only the reference that names them.

type Query = Pick<PoolClient, 'query'>;

export type WhatsappEndpoint = {
  organizationId: number;
  installationId: string;
  installationRevision: string;
  phoneNumberId: string;
  wabaId: string;
  appRef: string;
  credentialRef: string;
  displayName: string;
  consentMode: 'notice' | 'explicit';
  webInstallationId: string | null;
};

// ---- Runtime resolution (no locks, no cache; null is unknown or disabled, errors throw) ----

const routable = `
  SELECT e.organization_id AS "organizationId", e.installation_id AS "installationId",
    i.revision AS "installationRevision", e.phone_number_id AS "phoneNumberId", e.waba_id AS "wabaId",
    e.app_ref AS "appRef", e.credential_ref AS "credentialRef", e.display_name AS "displayName",
    e.consent_mode AS "consentMode", e.web_installation_id AS "webInstallationId"
  FROM whatsapp_endpoints e
  JOIN chat_installations i ON i.organization_id=e.organization_id AND i.id=e.installation_id
  WHERE e.active AND i.channel='whatsapp' AND i.enabled AND i.verified_at<=clock_timestamp()`;

// Webhook ingress only. appRef is the app whose secret verified the signature.
export async function resolveWhatsappEndpoint(key: { appRef: string; wabaId: string; phoneNumberId: string }): Promise<WhatsappEndpoint | null> {
  const { rows } = await connection.query(
    `${routable} AND e.app_ref=$1 AND e.waba_id=$2 AND e.phone_number_id=$3`,
    [key.appRef, key.wabaId, key.phoneNumberId],
  );
  return rows[0] ?? null;
}

// All work on stored events and deliveries: an old identity never resolves to another tenant.
export async function getWhatsappEndpoint(id: { organizationId: number; installationId: string }): Promise<WhatsappEndpoint | null> {
  const { rows } = await connection.query(
    `${routable} AND e.organization_id=$1 AND e.installation_id=$2`,
    [id.organizationId, id.installationId],
  );
  return rows[0] ?? null;
}

// ---- Operator commands ----

export class WhatsappRefusal extends Error {}

export type WhatsappVerifier = {
  verify: (input: { appRef: string; wabaId: string; phoneNumberId: string; credentialRef: string }) =>
  Promise<{ ok: boolean; displayName: string; displayPhoneNumber: string }>;
};

const gates = ['Q1', 'Q2', 'Q3', 'Q4', 'Q5', 'Q6', 'Q7', 'Q8'] as const;
const organization = z.number().int().positive().max(2147483647);
const uuid = z.string().uuid();
const actor = z.string().min(1).max(255);
const metaId = z.string().regex(/^\d{1,32}$/u);
const appRef = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/u);
const credentialRef = z.string().regex(/^wa-[a-z0-9][a-z0-9_-]{0,60}$/u);
const displayName = z.string().min(1).max(128);
const displayPhoneNumber = z.string().regex(/^\+\d{6,15}$/u);
const consentMode = z.enum(['notice', 'explicit']);

const identity = { organizationId: organization, installationId: uuid };
const change = { ...identity, actor, revision: uuid };
const createInput = z.object({
  organizationId: organization,
  actor,
  phoneNumberId: metaId,
  wabaId: metaId,
  appRef,
  credentialRef,
  displayName,
  production: z.boolean(),
  consentMode: consentMode.optional(),
});
const changeInput = z.object(change);
const enableInput = z.object({ ...change, contactVerified: z.string(), consentMode: consentMode.optional() });
const rotateInput = z.object({ ...change, credentialRef });
const webInput = z.object({ ...change, webInstallationId: uuid.nullable() });
const qualifyInput = z.object({ ...change, gate: z.enum(gates), evidence: z.string().min(1).max(512) });

// Names the field only: a rejected value may be a pasted secret.
function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new WhatsappRefusal(`Invalid ${[...new Set(result.error.issues.map(issue => issue.path.join('.')))].join(', ')}`);
  }
  return result.data;
}

const constraintRefusals: Record<string, string> = {
  whatsapp_endpoint_active_number: 'Another active endpoint already holds this phone number',
  whatsapp_endpoint_web_installation: 'The web installation must be a web chat of the same organization',
  chat_installations_organization_id_organizations_id_fk: 'Unknown organization',
};

async function transaction<T>(pool: Pool, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {
      broken = true;
    });
    const refusal = constraintRefusals[(error as { constraint?: string }).constraint ?? ''];
    throw refusal ? new WhatsappRefusal(refusal) : error;
  } finally {
    client.release(broken);
  }
}

async function audit(client: Query, org: number, verb: string, user: string, metadata: Record<string, unknown>) {
  await client.query(`INSERT INTO audit_logs(organization_id,entity_type,entity_id,action,user_id,metadata,created_at)
    VALUES($1,'organization',$1,$2,$3,$4,clock_timestamp() AT TIME ZONE 'UTC')`, [org, `whatsapp_endpoint_${verb}`, user, metadata]);
}

type Row = {
  phoneNumberId: string;
  wabaId: string;
  appRef: string;
  credentialRef: string;
  production: boolean;
  consentMode: 'notice' | 'explicit' | null;
  qualification: Record<string, unknown>;
  webInstallationId: string | null;
  revision: string;
};

async function endpoint(client: Query, target: { organizationId: number; installationId: string; revision: string }, lock: '' | 'FOR UPDATE') {
  const { rows: [row] } = await client.query<Row>(`
    SELECT phone_number_id AS "phoneNumberId", waba_id AS "wabaId", app_ref AS "appRef",
      credential_ref AS "credentialRef", production, consent_mode AS "consentMode", qualification,
      web_installation_id AS "webInstallationId", revision
    FROM whatsapp_endpoints WHERE organization_id=$1 AND installation_id=$2 ${lock}`, [target.organizationId, target.installationId]);
  if (!row || row.revision !== target.revision.toLowerCase()) {
    throw new WhatsappRefusal('Endpoint not found or its revision is stale');
  }
  return row;
}

// Not FOR UPDATE: inserts that only reference the installation stay unblocked.
async function lockInstallation(client: Query, target: { organizationId: number; installationId: string }) {
  await client.query('SELECT 1 FROM chat_installations WHERE organization_id=$1 AND id=$2 FOR NO KEY UPDATE', [target.organizationId, target.installationId]);
}

// Lock order: installation, then endpoint.
async function locked(client: Query, target: { organizationId: number; installationId: string; revision: string }) {
  await lockInstallation(client, target);
  return endpoint(client, target, 'FOR UPDATE');
}

const auditFields = (target: { installationId: string }, row: { phoneNumberId: string; wabaId: string }, revision: string, changed: string[]) => ({
  installationId: target.installationId,
  revision,
  phoneNumberId: row.phoneNumberId,
  wabaId: row.wabaId,
  changed,
});

async function webContinuation(client: Query, org: number, webInstallationId: string | null) {
  const { rowCount } = await client.query(`
    SELECT 1 FROM chat_installations WHERE organization_id=$1 AND id=$2 AND channel='web'
      AND enabled AND verified_at<=clock_timestamp()`, [org, webInstallationId]);
  return rowCount ? 'available' : 'secure web continuation unavailable';
}

async function checkWithMeta(verifier: WhatsappVerifier, row: Row, ref = row.credentialRef) {
  // A verifier error may carry the credential, so it is not propagated.
  const result = await verifier.verify({ appRef: row.appRef, wabaId: row.wabaId, phoneNumberId: row.phoneNumberId, credentialRef: ref })
    .catch(() => null);
  if (result?.ok !== true) {
    throw new WhatsappRefusal('Meta verification failed');
  }
  const details = z.object({ displayName, displayPhoneNumber }).safeParse(result);
  if (!details.success) {
    throw new WhatsappRefusal('Meta verification returned an unusable display name or phone number');
  }
  return details.data;
}

function required(verifier: WhatsappVerifier | undefined) {
  if (!verifier) {
    throw new WhatsappRefusal('Refused: no Meta verifier is available');
  }
  return verifier;
}

export async function createEndpoint(pool: Pool, input: z.input<typeof createInput>) {
  const data = parse(createInput, input);
  const installationId = randomUUID();
  const revision = randomUUID();
  await transaction(pool, async (client) => {
    await client.query(`INSERT INTO chat_installations(organization_id,id,channel) VALUES($1,$2,'whatsapp')`, [data.organizationId, installationId]);
    await client.query(`
      INSERT INTO whatsapp_endpoints(organization_id,installation_id,phone_number_id,waba_id,app_ref,
        credential_ref,display_name,production,consent_mode,revision)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [data.organizationId, installationId, data.phoneNumberId, data.wabaId, data.appRef, data.credentialRef, data.displayName, data.production, data.consentMode ?? null, revision]);
    await audit(client, data.organizationId, 'create', data.actor, {
      ...auditFields({ installationId }, data, revision, ['created']),
      production: data.production,
      consentMode: data.consentMode ?? null,
    });
  });
  return { installationId, revision };
}

export async function verifyEndpoint(pool: Pool, input: z.input<typeof changeInput>, verifier?: WhatsappVerifier) {
  const meta = required(verifier);
  const data = parse(changeInput, input);
  // No lock is held over the Meta call; the revision is rechecked under lock.
  const details = await checkWithMeta(meta, await endpoint(pool, data, ''));
  const revision = randomUUID();
  await transaction(pool, async (client) => {
    const row = await locked(client, data);
    await client.query(`UPDATE whatsapp_endpoints SET display_name=$3, display_phone_number=$4, revision=$5
      WHERE organization_id=$1 AND installation_id=$2`, [data.organizationId, data.installationId, details.displayName, details.displayPhoneNumber, revision]);
    await audit(client, data.organizationId, 'verify', data.actor, auditFields(data, row, revision, ['display_name', 'display_phone_number']));
  });
  return { revision, ...details };
}

export async function enableEndpoint(pool: Pool, input: z.input<typeof enableInput>, verifier?: WhatsappVerifier) {
  const meta = required(verifier);
  const data = parse(enableInput, input);
  // This reads the command's own environment; the runtime checks remain the real boundary.
  if (!assistanceConfigured() || assistanceState(data.organizationId) !== 'off') {
    throw new WhatsappRefusal('Assistance tenant lists must both be defined and well-formed, and must not include this organization');
  }
  const details = await checkWithMeta(meta, await endpoint(pool, data, ''));
  const revision = randomUUID();
  return transaction(pool, async (client) => {
    const row = await locked(client, data);
    const consent = data.consentMode ?? row.consentMode;
    if (!consent) {
      throw new WhatsappRefusal('A consent mode is required');
    }
    const missing = row.production ? gates.filter(gate => !Object.hasOwn(row.qualification, gate)) : [];
    if (missing.length) {
      throw new WhatsappRefusal(`Production endpoint lacks qualification gates ${missing.join(', ')}`);
    }
    // Exact comparison with the stored business contact: no trimming or number normalization.
    const { rows: [business] } = await client.query('SELECT business_phone AS phone FROM organizations WHERE id=$1', [data.organizationId]);
    if (!business?.phone || business.phone !== data.contactVerified) {
      throw new WhatsappRefusal('The verified contact number does not match the business contact number');
    }
    const { rows: [installation] } = await client.query(`
      UPDATE chat_installations SET enabled=true, verified_at=clock_timestamp(), revision=gen_random_uuid()
      WHERE organization_id=$1 AND id=$2 RETURNING revision`, [data.organizationId, data.installationId]);
    await client.query(`UPDATE whatsapp_endpoints SET active=true, consent_mode=$3, display_name=$4,
      display_phone_number=$5, revision=$6 WHERE organization_id=$1 AND installation_id=$2`, [data.organizationId, data.installationId, consent, details.displayName, details.displayPhoneNumber, revision]);
    await audit(client, data.organizationId, 'enable', data.actor, {
      ...auditFields(data, row, revision, ['active', 'enabled', 'verified_at', 'consent_mode', 'display_name', 'display_phone_number']),
      installationRevision: installation.revision,
      consentMode: consent,
      contactMatched: true,
    });
    return {
      revision,
      installationRevision: installation.revision as string,
      secureWebContinuation: await webContinuation(client, data.organizationId, row.webInstallationId),
    };
  });
}

// Claimed turns and sends still running for one endpoint, once the stop flag has stopped new ones.
async function drain(pool: Pool, target: { organizationId: number; installationId: string }, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { rows: [busy] } = await pool.query<{ events: number; deliveries: number }>(`
      SELECT
        (SELECT count(*) FROM whatsapp_events WHERE organization_id=$1 AND installation_id=$2
          AND state='claimed' AND lease_until > clock_timestamp())::int AS events,
        (SELECT count(*) FROM whatsapp_deliveries WHERE organization_id=$1 AND installation_id=$2
          AND state='sending' AND lease_until > clock_timestamp())::int AS deliveries`, [target.organizationId, target.installationId]);
    if (!busy!.events && !busy!.deliveries) {
      return null;
    }
    if (Date.now() >= deadline) {
      return busy!;
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(250, Math.max(deadline - Date.now(), 0))));
  }
}

// Two transactions: the stop flag commits first and takes no installation lock, so a held turn
// cannot block it. Between them, in-flight work gets a bounded time to finish.
export async function disableEndpoint(pool: Pool, input: z.input<typeof changeInput>, options: { lockTimeoutMs?: number; drainTimeoutMs?: number } = {}) {
  const data = parse(changeInput, input);
  const revision = randomUUID();
  const row = await transaction(pool, async (client) => {
    const current = await endpoint(client, data, 'FOR UPDATE');
    await client.query('UPDATE whatsapp_endpoints SET active=false, revision=$3 WHERE organization_id=$1 AND installation_id=$2', [data.organizationId, data.installationId, revision]);
    await audit(client, data.organizationId, 'disable', data.actor, auditFields(data, current, revision, ['active']));
    return current;
  });
  const inFlight = await drain(pool, data, options.drainTimeoutMs ?? 30_000);
  if (inFlight) {
    return {
      revision,
      installationDisabled: false,
      reason: 'The stop flag is set, but work is still in flight and the installation stays enabled; run disable again',
      inFlight,
    };
  }
  try {
    await transaction(pool, async (client) => {
      await client.query('SELECT set_config(\'lock_timeout\', $1, true)', [`${options.lockTimeoutMs ?? 5000}ms`]);
      await locked(client, { ...data, revision });
      const { rows: [installation] } = await client.query(`
        UPDATE chat_installations SET enabled=false, verified_at=NULL, revision=gen_random_uuid()
        WHERE organization_id=$1 AND id=$2 RETURNING revision`, [data.organizationId, data.installationId]);
      await audit(client, data.organizationId, 'disable', data.actor, {
        ...auditFields(data, row, revision, ['enabled', 'verified_at']),
        installationRevision: installation.revision,
      });
    });
  } catch (error) {
    const timedOut = (error as { code?: string }).code === '55P03';
    if (!timedOut && !(error instanceof WhatsappRefusal)) {
      throw error;
    }
    return {
      revision,
      installationDisabled: false,
      reason: timedOut
        ? 'The stop flag is set, but the installation is still locked and stays enabled; run disable again'
        : 'The stop flag was set, but the endpoint changed before the installation was disabled; check it with show',
    };
  }
  return { revision, installationDisabled: true };
}

// The installation revision does not change, so grants bound to it survive a rotation.
export async function rotateEndpoint(pool: Pool, input: z.input<typeof rotateInput>, verifier?: WhatsappVerifier) {
  const meta = required(verifier);
  const data = parse(rotateInput, input);
  await checkWithMeta(meta, await endpoint(pool, data, ''), data.credentialRef);
  const revision = randomUUID();
  await transaction(pool, async (client) => {
    const row = await locked(client, data);
    await client.query('UPDATE whatsapp_endpoints SET credential_ref=$3, revision=$4 WHERE organization_id=$1 AND installation_id=$2', [data.organizationId, data.installationId, data.credentialRef, revision]);
    await audit(client, data.organizationId, 'rotate', data.actor, auditFields(data, row, revision, ['credential_ref']));
  });
  return { revision };
}

export async function setWebInstallation(pool: Pool, input: z.input<typeof webInput>) {
  const data = parse(webInput, input);
  const revision = randomUUID();
  return transaction(pool, async (client) => {
    const row = await locked(client, data);
    await client.query('UPDATE whatsapp_endpoints SET web_installation_id=$3, revision=$4 WHERE organization_id=$1 AND installation_id=$2', [data.organizationId, data.installationId, data.webInstallationId, revision]);
    await audit(client, data.organizationId, 'set_web', data.actor, {
      ...auditFields(data, row, revision, ['web_installation_id']),
      webInstallationId: data.webInstallationId,
    });
    return { revision, secureWebContinuation: await webContinuation(client, data.organizationId, data.webInstallationId) };
  });
}

// Records the operator's statement; it proves nothing itself.
export async function qualifyEndpoint(pool: Pool, input: z.input<typeof qualifyInput>) {
  const data = parse(qualifyInput, input);
  const revision = randomUUID();
  await transaction(pool, async (client) => {
    const row = await locked(client, data);
    await client.query(`
      UPDATE whatsapp_endpoints SET revision=$5,
        qualification=qualification || jsonb_build_object($3::text,
          jsonb_build_object('actor',$4::text,'time',clock_timestamp(),'evidence',$6::text))
      WHERE organization_id=$1 AND installation_id=$2`, [data.organizationId, data.installationId, data.gate, data.actor, revision, data.evidence]);
    await audit(client, data.organizationId, 'qualify', data.actor, { ...auditFields(data, row, revision, ['qualification']), gate: data.gate });
  });
  return { revision };
}

export async function showEndpoint(pool: Pool, input: { organizationId: number; installationId: string }) {
  const data = parse(z.object(identity), input);
  const { rows: [row] } = await pool.query(`
    SELECT e.organization_id AS "organizationId", e.installation_id AS "installationId", e.phone_number_id AS "phoneNumberId",
      e.waba_id AS "wabaId", e.app_ref AS "appRef", e.credential_ref AS "credentialRef", e.display_name AS "displayName",
      e.display_phone_number AS "displayPhoneNumber", e.production, e.consent_mode AS "consentMode", e.qualification,
      e.web_installation_id AS "webInstallationId", e.active, e.revision, i.enabled, i.verified_at AS "verifiedAt",
      i.revision AS "installationRevision"
    FROM whatsapp_endpoints e
    JOIN chat_installations i ON i.organization_id=e.organization_id AND i.id=e.installation_id
    WHERE e.organization_id=$1 AND e.installation_id=$2`, [data.organizationId, data.installationId]);
  if (!row) {
    throw new WhatsappRefusal('Endpoint not found');
  }
  return { ...row, secureWebContinuation: await webContinuation(pool, data.organizationId, row.webInstallationId) };
}
