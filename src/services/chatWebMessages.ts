import { randomUUID } from 'node:crypto';

import type { PoolClient } from 'pg';
import { z } from 'zod';

import { connection } from '@/libs/DB';

import { candidateDigests, tokenDigest } from './chatAdmission';
import { conversationOpenSql } from './chatConversationBinding';

// Records that a web customer message reached Commerce, whatever then becomes of it. No text, no
// answered state: a fresh token per new attempt, which changes the others' value (chatOthers).

type Visitor = { installation: string; origin: string; token: string };

const DEADLINE_MS = 5000;
const RETRY_MS = 100;
const attempt = z.string().uuid();
const reported = z.array(z.object({ retry: z.string().uuid(), attempt })).max(10);

// The attempts a page reports for messages it has no reply to. Unreadable markers report nothing.
export function markedAttempts(markers: unknown) {
  const parsed = reported.safeParse(markers);
  return parsed.success ? parsed.data.map(marker => marker.attempt) : [];
}

export function attemptOf(value: unknown) {
  const parsed = attempt.safeParse(value);
  return parsed.success ? parsed.data : randomUUID();
}

async function write(client: PoolClient, visitor: Visitor, signedIn: boolean, attempts: string[], remaining: number) {
  await client.query('BEGIN');
  await client.query('SELECT set_config(\'statement_timeout\', $1, true), set_config(\'lock_timeout\', $1, true)', [`${remaining}ms`]);
  // A signed-in proof is not checked yet: holding the slot credential is enough, as for withdrawal.
  const digests = signedIn ? await candidateDigests(client, visitor) : [tokenDigest(visitor.token)];
  const { rows: [grant] } = await client.query<{ organization_id: number; conversation_id: string; actor_id: string }>(`
    SELECT g.organization_id, g.conversation_id, g.actor_id
    FROM chat_visitor_grants g
    JOIN chat_installations i ON i.organization_id=g.organization_id AND i.id=g.installation_id
    WHERE i.id=$1 AND i.origin=$2 AND g.token_digest = ANY($3::text[])
      AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp() - interval '30 days'
      AND (g.customer_binding_id IS NULL OR EXISTS (SELECT 1 FROM customer_identity_bindings b
        WHERE b.organization_id=g.organization_id AND b.id=g.customer_binding_id AND b.state='active'))
      AND ${conversationOpenSql}`, [visitor.installation, visitor.origin, digests]);
  if (grant) {
    // A repeat report of the attempt already on the row changes nothing.
    await client.query(`
      INSERT INTO chat_web_messages AS m (organization_id, conversation_id, actor_id, attempt_id, recorded_at)
      VALUES ($1, $2, $3, $4, clock_timestamp())
      ON CONFLICT (organization_id, conversation_id, actor_id) DO UPDATE
      SET attempt_id=EXCLUDED.attempt_id, token=gen_random_uuid(), recorded_at=clock_timestamp()
      WHERE EXISTS (SELECT 1 FROM unnest($5::uuid[]) a(id) WHERE a.id <> m.attempt_id)`, [grant.organization_id, grant.conversation_id, grant.actor_id, attempts.at(-1), attempts]);
  }
  await client.query('COMMIT');
  return !!grant;
}

// One try on its own connection, given up at `until`: a connection that arrives late is released, and
// one still working is destroyed. A commit that lands late only tightens.
async function once(visitor: Visitor, signedIn: boolean, attempts: string[], until: number) {
  let client: PoolClient | undefined;
  let abandoned = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abandoned = true;
      reject(new Error('Web message not recorded in time'));
    }, Math.max(0, until - Date.now()));
  });
  const work = (async () => {
    const connected = await connection.connect();
    if (abandoned) {
      connected.release();
      return false;
    }
    client = connected;
    return write(connected, visitor, signedIn, attempts, Math.max(1, until - Date.now()));
  })();
  work.catch(() => {});
  let failed = true;
  try {
    const found = await Promise.race([work, expired]);
    failed = false;
    return found;
  } finally {
    clearTimeout(timer);
    // A failed or unfinished transaction must not return to the pool.
    client?.release(failed);
  }
}

// True when the attempts are recorded, false when the credential names no chat that may still be
// written to. Throws after 5 seconds of failures; the send is then refused. The last attempt is stored.
export async function recordWebMessage(visitor: Visitor, signedIn: boolean, attempts: string[]) {
  if (!/^[0-9a-f]{64}$/.test(visitor.token) || !attempts.length) {
    return false;
  }
  const until = Date.now() + DEADLINE_MS;
  for (;;) {
    try {
      return await once(visitor, signedIn, attempts, until);
    } catch (error) {
      if (Date.now() + RETRY_MS >= until) {
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, RETRY_MS));
    }
  }
}
