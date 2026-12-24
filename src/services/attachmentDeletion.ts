import { z } from 'zod';

import { connection } from '@/libs/DB';
import { INTERNAL_SERVICE_KEY_HEADER } from '@/libs/internalAuth';

import { purge } from './attachmentStorage';

// ADR-012 5C.1 §D: delete intent, then Core, then purge. `deleted` needs both confirmations.

const confirmed = z.object({ deleted: z.literal(true) }).strict();

// Commerce's private route on Core: the parsed reply, or null when Core gave no usable answer.
export async function askCore(path: '/api/attachments/delete' | '/api/attachments/operation', body: object): Promise<unknown> {
  const key = process.env.COMMERCE_TO_CORE_CHAT_KEY;
  const base = process.env.CORE_BASE_URL;
  if (!key || !/^[a-f0-9]{64}$/.test(key) || key === process.env.INTERNAL_API_SECRET
    || (base !== 'https://core:8000' && !(process.env.DIALOGCART_LOCAL_DEVELOPMENT === '1'
      && process.env.NODE_ENV !== 'production' && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(base ?? '')))) {
    return null;
  }
  try {
    const response = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [INTERNAL_SERVICE_KEY_HEADER]: key },
      body: JSON.stringify(body),
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(3000),
    });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

async function coreDelete(row: { organization_id: number; conversation_id: string; id: string; content_revision: number; delete_reason: string }) {
  return confirmed.safeParse(await askCore('/api/attachments/delete', { contract: 'attachment-v1', organization: row.organization_id, conversation: row.conversation_id, attachment: row.id, revision: row.content_revision, reason: row.delete_reason })).success;
}

// Finishes a committed delete intent as far as it can now; safe to repeat.
// `pending`: purged, but a put that was never confirmed could still land. `retained`: Core has dropped the
// file, but a booking hold or a booking's retention keeps its objects (ADR-012 5C.4). This is the only purge
// of a named file, so the gate is here.
export async function finishDeletion(organizationId: number, id: string): Promise<'deleted' | 'pending' | 'uncertain' | 'retained'> {
  // `settled` is read before the purge: a put confirmed during the purge must not count.
  const found = await connection.query(`
    SELECT organization_id, id, conversation_id, content_revision, delete_reason, object_key, text_key,
      core_deleted_at IS NOT NULL AS core_done, purged_at IS NOT NULL AS purged,
      puts_started <= puts_confirmed OR last_put_at < clock_timestamp() - interval '15 minutes' AS settled,
      hold_key IS NOT NULL OR coalesce(retain_until>clock_timestamp(),false) AS retained
    FROM chat_attachments WHERE organization_id=$1 AND id=$2 AND delete_requested_at IS NOT NULL`, [organizationId, id]);
  const row = found.rows[0];
  if (!row) {
    return 'pending';
  }
  if (row.purged) {
    return 'deleted';
  }
  if (!row.core_done) {
    if (!await coreDelete(row)) {
      return 'uncertain';
    }
    await connection.query('UPDATE chat_attachments SET core_deleted_at=clock_timestamp() WHERE organization_id=$1 AND id=$2 AND delete_requested_at IS NOT NULL', [organizationId, id]);
  }
  // No hold can be placed once a delete intent exists, so this cannot become true again after the read.
  if (row.retained) {
    return 'retained';
  }
  for (const key of [row.object_key, row.text_key]) {
    if (key && await purge(key) !== 'purged') {
      return 'uncertain';
    }
  }
  if (!row.settled) {
    return 'pending';
  }
  const done = await connection.query(`UPDATE chat_attachments SET purged_at=clock_timestamp(), state_version=state_version+1
    WHERE organization_id=$1 AND id=$2 AND delete_requested_at IS NOT NULL AND core_deleted_at IS NOT NULL`, [organizationId, id]);
  return done.rowCount ? 'deleted' : 'uncertain';
}
