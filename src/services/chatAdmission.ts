import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { connection } from '@/libs/DB';

const limits = { input: 120, inference: 30, referral: 10, email: 5 } as const;

type Site = { installation: string; origin: string };
type Visitor = Site & { token: string };
type Command = 'read' | 'revoke' | Exclude<keyof typeof limits, 'input'>;

function canonicalSite({ installation, origin }: Site) {
  if (typeof installation !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(installation)
    || typeof origin !== 'string' || origin.length > 512 || origin.includes(',')) {
    return false;
  }
  try {
    const url = new URL(origin);
    return url.protocol === 'https:' && url.origin === origin;
  } catch {
    return false;
  }
}

export function issueVisitor(site: Site) {
  const token = randomBytes(32).toString('hex');
  return admit(site, 'issue', token).then(scope => scope && { ...scope, token });
}

export function authorizeVisitor(visitor: Visitor, command: Command) {
  if (typeof visitor.token !== 'string' || !/^[0-9a-f]{64}$/.test(visitor.token)
    || !['read', 'revoke', 'inference', 'referral', 'email'].includes(command)) {
    return Promise.resolve(null);
  }
  return admit(visitor, command, visitor.token);
}

// Commerce admission is a point-in-time check. It grants no customer or business authority.
async function admit(site: Site, command: Command | 'issue', token: string) {
  if (!canonicalSite(site)) {
    return null;
  }
  const { installation, origin } = site;
  const digest = createHash('sha256').update(token).digest('hex');
  const client = await connection.connect();
  try {
    await client.query('BEGIN');
    const deny = async () => {
      await client.query('ROLLBACK');
      return null;
    };
    const sites = await client.query<{ organization_id: number; revision: string }>(`
      SELECT organization_id, revision FROM chat_installations
      WHERE id=$1 AND origin=$2 AND enabled AND verified_at <= clock_timestamp()
      FOR UPDATE`, [installation, origin]);
    const row = sites.rows[0];
    if (!row || sites.rowCount !== 1) {
      return await deny();
    }
    const { organization_id: organizationId, revision } = row;
    const scope = [organizationId, installation, revision, digest];

    if (command !== 'revoke') {
      const capabilities: (keyof typeof limits)[] = ['input'];
      if (command !== 'issue' && command !== 'read') {
        capabilities.push(command);
      }
      for (const capability of capabilities) {
        const reservation = await client.query(`
          INSERT INTO chat_usage (organization_id,installation_id,capability,window_start,consumed)
          VALUES ($1,$2,$3,date_trunc('minute',clock_timestamp()),1)
          ON CONFLICT (organization_id,installation_id,capability,window_start)
          DO UPDATE SET consumed=chat_usage.consumed+1 WHERE chat_usage.consumed < $4`, [organizationId, installation, capability, limits[capability]]);
        if (!reservation.rowCount) {
          return await deny();
        }
      }
    }
    if (command === 'issue') {
      const conversationId = randomUUID();
      const actorId = randomUUID();
      await client.query(`
        INSERT INTO chat_visitor_grants
          (organization_id,installation_id,installation_revision,token_digest,conversation_id,actor_id,issued_at,expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,statement_timestamp(),statement_timestamp()+interval '1 hour')`, [...scope, conversationId, actorId]);
      await client.query('COMMIT');
      return { organizationId, revision, conversationId, actorId };
    }

    const grant = await client.query<{ conversation_id: string; actor_id: string }>(`
      SELECT conversation_id, actor_id FROM chat_visitor_grants
      WHERE organization_id=$1 AND installation_id=$2 AND installation_revision=$3 AND token_digest=$4
      FOR UPDATE`, scope);
    const actor = grant.rows[0];
    if (!actor) {
      return await deny();
    }
    // A lock wait can outlive the grant. Check the database clock after acquiring it.
    const current = await client.query(`
      ${command === 'revoke' ? 'UPDATE chat_visitor_grants SET revoked_at=clock_timestamp()' : 'SELECT 1 FROM chat_visitor_grants'}
      WHERE organization_id=$1 AND installation_id=$2 AND installation_revision=$3 AND token_digest=$4
        AND revoked_at IS NULL AND issued_at <= clock_timestamp() AND expires_at > clock_timestamp()`, scope);
    if (!current.rowCount) {
      return await deny();
    }
    await client.query('COMMIT');
    return { organizationId, revision, conversationId: actor.conversation_id, actorId: actor.actor_id };
  } catch {
    await client.query('ROLLBACK');
    throw new Error('Visitor admission unavailable');
  } finally {
    client.release();
  }
}
