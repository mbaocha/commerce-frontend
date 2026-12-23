import { Buffer } from 'node:buffer';

import { z } from 'zod';

import { connection } from '@/libs/DB';
import { attachmentObject, attachmentStorageConfig } from '@/utils/storage';

// ADR-012 5C.1: the storage match and the single delete gate.

type Querier = Pick<typeof connection, 'query'>;

const listing = z.object({
  versions: z.array(z.tuple([z.string(), z.string(), z.number().int()])),
  next: z.tuple([z.string(), z.string()]).nullable(),
});

// The configured bucket and environment are the ones the operator recorded in this database. Anything
// else, including a missing record or a failed read, is no match.
export async function storageMatched(querier: Querier = connection) {
  try {
    const config = attachmentStorageConfig();
    const found = await querier.query<{ bucket: string; environment: string }>('SELECT bucket, environment FROM chat_attachment_storage');
    return found.rowCount === 1 && found.rows[0]!.bucket === config.bucket && found.rows[0]!.environment === config.environment;
  } catch {
    return false;
  }
}

// Every page of versions and delete markers under a prefix, newest first within a key.
export async function* versionPages(prefix: string) {
  let next: [string, string] | null = null;
  do {
    const page: z.infer<typeof listing> = listing.parse(JSON.parse(String(await attachmentObject('list', prefix, undefined, next ?? []))));
    yield page.versions;
    next = page.next;
  } while (next);
}

async function versionsOf(key: string) {
  const versions: string[] = [];
  for await (const page of versionPages(key)) {
    versions.push(...page.filter(([found]) => found === key).map(([, version]) => version));
  }
  return versions;
}

// The only code that deletes attachment objects or versions. Without a storage match it issues no delete
// call. `purged` means a later listing showed no version and no marker of this exact key.
export async function purge(key: string): Promise<'purged' | 'uncertain'> {
  if (!/^attachments\/[1-9]\d*\/[a-f0-9-]{36}$/.test(key) || !await storageMatched()) {
    return 'uncertain';
  }
  try {
    const versions = await versionsOf(key);
    if (versions.length) {
      await attachmentObject('remove', key, Buffer.from(JSON.stringify(versions)));
    }
    return (await versionsOf(key)).length ? 'uncertain' : 'purged';
  } catch {
    return 'uncertain';
  }
}
