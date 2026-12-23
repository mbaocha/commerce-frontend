import { connection } from '@/libs/DB';
import { attachmentStorageConfig } from '@/utils/storage';

import { finishDeletion } from './attachmentDeletion';
import { purge, storageMatched, versionPages } from './attachmentStorage';

// ADR-012 5C.1: expiry, unfinished deletions and objects without a live row. `limit` bounds successful
// purges, never the listing, so failing or live keys cannot starve later ones.
export async function reconcileAttachments({ limit = 100 } = {}, log: (line: string) => void = () => {}) {
  const matched = await storageMatched();
  if (!matched) {
    // Said before anything is attempted: intent and Core deletion still proceed, purging does not.
    log('attachment storage does not match the database record; nothing will be purged');
  }
  // ADR-012 5C.2: a reading whose turn never reported back. Its deadline is the send's 60 s, with margin.
  const abandoned = (await connection.query(`
    UPDATE chat_attachments SET state='unknown', state_version=state_version+1, state_at=clock_timestamp()
    WHERE state='processing' AND delete_requested_at IS NULL AND state_at<=clock_timestamp()-interval '2 minutes'`)).rowCount ?? 0;
  const expired = (await connection.query(`
    UPDATE chat_attachments SET delete_reason='expired', delete_requested_at=clock_timestamp(), state_version=state_version+1
    WHERE delete_requested_at IS NULL AND expires_at<=clock_timestamp()
      AND (state<>'received' OR created_at<=clock_timestamp()-interval '15 minutes')`)).rowCount ?? 0;
  const counts = { matched, abandoned, expired, deleted: 0, pending: 0, uncertain: 0, orphans: 0, erasure_outstanding: 0 };
  let purged = 0;

  const intents = await connection.query<{ organization_id: number; id: string }>(`
    SELECT organization_id, id FROM chat_attachments WHERE delete_requested_at IS NOT NULL AND purged_at IS NULL
    ORDER BY delete_requested_at, id`);
  for (const row of intents.rows) {
    if (purged >= limit) {
      break;
    }
    const result = await finishDeletion(row.organization_id, row.id);
    counts[result]++;
    purged += result === 'deleted' ? 1 : 0;
  }

  if (matched) {
    const seen = new Set<string>();
    for await (const versions of versionPages('attachments/')) {
      // A key's versions are listed together, newest first, so its first page holds its newest.
      const newest = new Map<string, number>();
      for (const [key, , modified] of versions) {
        if (!seen.has(key)) {
          newest.set(key, Math.max(modified, newest.get(key) ?? 0));
        }
      }
      for (const [key, modified] of newest) {
        seen.add(key);
        if (purged >= limit) {
          continue;
        }
        const row = (await connection.query<{ purged: boolean }>('SELECT purged_at IS NOT NULL AS purged FROM chat_attachments WHERE object_key=$1 OR text_key=$1', [key])).rows[0];
        if ((row ? row.purged : Date.now() - modified > 3_600_000) && await purge(key) === 'purged') {
          purged++;
          counts.orphans++;
        }
      }
    }
  }

  counts.erasure_outstanding = (await connection.query<{ count: number }>(`
    SELECT count(*)::int AS count FROM chat_attachments WHERE delete_reason='erasure' AND purged_at IS NULL`)).rows[0]!.count;
  return counts;
}

// Operator only: records which bucket this database may delete from. One statement, so an interrupted run
// leaves nothing or a complete record.
export async function initStorage(adopt: boolean) {
  const config = attachmentStorageConfig();
  const record = [config.bucket, config.environment];
  const found = (await connection.query<{ bucket: string; environment: string }>('SELECT bucket, environment FROM chat_attachment_storage')).rows[0];
  if (found?.bucket === config.bucket && found.environment === config.environment) {
    return 'unchanged' as const;
  }
  if (!adopt) {
    if (found) {
      throw new Error('A different storage record exists');
    }
    for await (const versions of versionPages('attachments/')) {
      if (versions.length) {
        throw new Error('The bucket already holds attachments; verify it belongs to this database, then use --adopt');
      }
    }
    await connection.query('INSERT INTO chat_attachment_storage (bucket, environment) VALUES ($1,$2)', record);
    return 'recorded' as const;
  }
  const written = await connection.query(`
    INSERT INTO chat_attachment_storage (bucket, environment) VALUES ($1,$2)
    ON CONFLICT (singleton) DO UPDATE SET bucket=excluded.bucket, environment=excluded.environment
    WHERE NOT EXISTS (SELECT 1 FROM chat_attachments WHERE delete_requested_at IS NOT NULL AND purged_at IS NULL)`, record);
  if (!written.rowCount) {
    throw new Error('Unfinished purges belong to the recorded storage');
  }
  return 'adopted' as const;
}
