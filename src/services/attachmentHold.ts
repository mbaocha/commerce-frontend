import { eq, sql } from 'drizzle-orm';
import type { PoolClient } from 'pg';
import { z } from 'zod';

import { connection, type db } from '@/libs/DB';
import { BookingError } from '@/libs/errors/bookingErrors';
import { organizationEntityPublicationsSchema as publications } from '@/models/Schema';

import { attachmentPolicy } from './attachmentGate';
import { ownOrJoined } from './chatAttachments';

// ADR-012 5C.4 §2.3: a file is held for one booking attempt, then kept with the booking. Everything here
// reads and writes `chat_attachments` only, with no grant lock or foreign key (5B.0 C4): a send holds the
// installation and grant locks while Core calls back.

const HOLD_SECONDS = 900;
const uuid = z.string().uuid().regex(/^[a-f0-9-]+$/);
const positive = z.number().int().positive().safe();
const operationKey = z.string().min(1).max(255);
const owner = { organization: positive, conversation: uuid, actor: uuid, operation_key: operationKey };

export const holdItem = z.object({
  attachment: uuid,
  revision: positive,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  requirement: z.string().min(1).max(64),
}).strict();
export const holdRequest = z.object({ ...owner, items: z.array(holdItem).min(1).max(10) }).strict();
export const holdBindRequest = z.object(owner).strict();
export const holdReleaseRequest = z.object({ organization: positive, operation_key: operationKey }).strict();
type Item = z.infer<typeof holdItem>;

const declared = z.record(z.object({ type: z.string(), retention_class: z.string().optional() }).passthrough());

// Retention seconds of each requirement, from the published document and the platform's classes. A
// requirement that is not a published document field, or whose class is gone, has none.
function classSeconds(configuration: unknown) {
  const entities = declared.safeParse((configuration as { entities?: unknown } | null | undefined)?.entities);
  const classes = attachmentPolicy()?.classes ?? {};
  return (requirement: string) => {
    const field = entities.success && Object.hasOwn(entities.data, requirement) ? entities.data[requirement] : undefined;
    const name = field?.type === 'document' ? field.retention_class : undefined;
    return name && Object.hasOwn(classes, name) ? classes[name]!.seconds : null;
  };
}

async function transaction<T>(run: (client: PoolClient) => Promise<T>) {
  const client = await connection.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL lock_timeout = \'2s\'');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

type Held = { id: string; type: string; revision: number; sha256: string; state: string; showable: string | null; hold_key: string | null; booking_id: number | null; live: boolean };

// All or nothing. `refused` names the files that cannot be kept; repeating the same key renews the hold.
export async function holdAttachments({ organization, conversation, actor, operation_key: key, items }: z.infer<typeof holdRequest>): Promise<{ held_until: number } | { refused: string[] }> {
  const ids = [...new Set(items.map(item => item.attachment))];
  return transaction(async (client) => {
    const found = await client.query<Held>(`
      SELECT id, type, content_revision AS revision, sha256, state, showable, hold_key, booking_id,
        delete_requested_at IS NULL AND expires_at>clock_timestamp() AS live
      FROM chat_attachments WHERE organization_id=$1 AND conversation_id=$2 AND ${ownOrJoined()} AND id=ANY($4::uuid[])
      ORDER BY id FOR UPDATE`, [organization, conversation, actor, ids]);
    const published = await client.query<{ entity_configuration: unknown }>(
      'SELECT entity_configuration FROM organization_entity_publications WHERE organization_id=$1',
      [organization],
    );
    const seconds = classSeconds(published.rows[0]?.entity_configuration);
    const rows = new Map(found.rows.map(row => [row.id, row]));
    const usable = (item: Item) => {
      const row = rows.get(item.attachment);
      return !!row && row.live && row.state === 'ready' && row.revision === item.revision && row.sha256 === item.sha256
        // Stored images are re-encoded copies, so one from before the verdict column is showable.
        && (row.showable === 'yes' || (row.showable === null && row.type !== 'pdf'))
        && (row.hold_key === null || row.hold_key === key) && row.booking_id === null && seconds(item.requirement) !== null;
    };
    const refused = [...new Set(items.filter(item => !usable(item)).map(item => item.attachment))];
    if (refused.length) {
      return { refused };
    }
    const held = await client.query<{ held_until: number }>(`
      UPDATE chat_attachments SET hold_key=$3, held_until=clock_timestamp()+make_interval(secs => $4::int), state_version=state_version+1
      WHERE organization_id=$1 AND id=ANY($2::uuid[])
      RETURNING floor(extract(epoch FROM held_until)*1000)::float8 AS held_until`, [organization, ids, key, HOLD_SECONDS]);
    return { held_until: Math.min(...held.rows.map(row => row.held_until)) };
  });
}

// Core's claim for this key is durable. The hold was made under the access rule, and the key names it, so a
// grant that ended since does not undo it.
export async function bindHold({ organization, conversation, operation_key: key }: z.infer<typeof holdBindRequest>) {
  const bound = await connection.query(`
    UPDATE chat_attachments SET hold_bound=true, state_version=state_version+1
    WHERE organization_id=$1 AND conversation_id=$2 AND hold_key=$3`, [organization, conversation, key]);
  return !!bound.rowCount;
}

// Frees the files of one attempt. `expires_at` was never changed, so their chat expiry is what it was.
// `overdue` limits the release to a hold still past its time, for a caller that asked Core first.
export async function releaseHold(organization: number, key: string, overdue = false) {
  return (await connection.query(`
    UPDATE chat_attachments SET hold_key=NULL, held_until=NULL, hold_bound=false, state_version=state_version+1
    WHERE organization_id=$1 AND hold_key=$2 AND booking_id IS NULL
      AND (NOT $3::boolean OR held_until<=clock_timestamp())`, [organization, key, overdue])).rowCount ?? 0;
}

export type BookingAttachment = { attachment: string; revision: number; sha256: string; requirement: string };
type BookingTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

// Inside the booking's own transaction: the booking and its files commit or roll back together. This is
// the authoritative gate: a released or purged file cannot be associated, whatever Core believes.
export async function associateAttachments(tx: BookingTx, organizationId: number, key: string, attachments: BookingAttachment[], bookingId: number) {
  const [published] = await tx.select({ configuration: publications.entityConfiguration })
    .from(publications).where(eq(publications.organizationId, organizationId));
  const seconds = classSeconds(published?.configuration);
  const files = new Map<string, BookingAttachment[]>();
  for (const item of attachments) {
    files.set(item.attachment, [...files.get(item.attachment) ?? [], item]);
  }
  for (const [id, items] of [...files].sort(([left], [right]) => left.localeCompare(right))) {
    const kept = items.map(item => seconds(item.requirement));
    const [first] = items;
    if (kept.includes(null) || items.some(item => item.revision !== first!.revision || item.sha256 !== first!.sha256)) {
      throw new BookingError('ATTACHMENT_UNAVAILABLE');
    }
    // One file may answer several requirements of one booking: it is kept for the longest of them. An
    // erased, offboarded or sensitive file gets no retention, so it is purged as soon as the hold is gone.
    const updated = await tx.execute(sql`
      UPDATE chat_attachments SET booking_id=${bookingId},
        requirements=${JSON.stringify(items.map(item => item.requirement).sort())}::jsonb,
        retain_until=CASE WHEN delete_reason IN ('erasure','offboarding','sensitive') THEN NULL
          ELSE clock_timestamp()+make_interval(secs => ${Math.max(...kept as number[])}::int) END,
        hold_key=NULL, held_until=NULL, hold_bound=false, state_version=state_version+1
      WHERE organization_id=${organizationId} AND id=${id}::uuid AND hold_key=${key}
        AND content_revision=${first!.revision} AND sha256=${first!.sha256} AND booking_id IS NULL AND purged_at IS NULL`);
    if (updated.rowCount !== 1) {
      throw new BookingError('ATTACHMENT_UNAVAILABLE');
    }
  }
}
