import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';

import { auth } from '@clerk/nextjs/server';
import type { PoolClient } from 'pg';
import { z } from 'zod';

import { attachmentObject } from '@/utils/storage';

import { finishDeletion } from './attachmentDeletion';
import { InspectionBusy, renderPages } from './attachmentInspect';
import { asAdministrator, withOperator } from './chatOperators';

// ADR-012 5C.4 §2.5: what staff may see of a file kept with a booking, and its authorised deletion. Staff
// receive stored re-encoded images or pages rendered on request, never an uploaded PDF.

const positive = z.number().int().positive().max(2147483647);
const uuid = z.string().uuid();
export const documentTarget = z.object({ bookingId: positive, attachment: uuid }).strict();
type Target = z.infer<typeof documentTarget>;

// Kept for this booking, still within its retention, and not deleted for any reason but the chat's own.
const visible = `organization_id=$1 AND booking_id=$2 AND retain_until>clock_timestamp() AND purged_at IS NULL
  AND (delete_requested_at IS NULL OR delete_reason IN ('expired','removed'))`;

type Stored = { id: string; type: 'pdf' | 'png' | 'jpeg'; pages: number; sha256: string; object_key: string; showable: string | null };

async function find(client: PoolClient, organization: number, { bookingId, attachment }: Target) {
  return (await client.query<Stored>(`SELECT id, type, pages, sha256, object_key, showable FROM chat_attachments
    WHERE ${visible} AND id=$3`, [organization, bookingId, attachment])).rows[0];
}

export async function listBookingDocuments(bookingId: unknown) {
  const parsed = positive.safeParse(bookingId);
  if (!parsed.success) {
    return null;
  }
  const { orgRole } = await auth();
  return withOperator('documents', async ({ client, id }) => {
    const found = await client.query<{ id: string; type: Stored['type']; pages: number; requirements: string[]; retain_until: Date }>(`
      SELECT id, type, pages, requirements, retain_until FROM chat_attachments WHERE ${visible} ORDER BY created_at, id`, [id, parsed.data]);
    // Staff read the business's own label, not the field's machine name.
    const published = await client.query<{ entity_configuration: { entities?: Record<string, { display_label?: string }> } | null }>(
      'SELECT entity_configuration FROM organization_entity_publications WHERE organization_id=$1',
      [id],
    );
    const label = (name: string) => published.rows[0]?.entity_configuration?.entities?.[name]?.display_label ?? 'Document';
    return {
      canDelete: orgRole === 'org:admin',
      documents: found.rows.map(row => ({ id: row.id, type: row.type, pages: row.pages, requirements: row.requirements.map(label), keptUntil: row.retain_until.toISOString() })),
    };
  });
}

export type DocumentView =
  | { status: 'denied' | 'busy' | 'undisplayable' }
  | { status: 'image'; data: Buffer; contentType: string }
  | { status: 'pages'; pages: { page: number; data: string }[] };

// Authorise, read and render outside any database transaction, authorise again, then answer.
export async function viewBookingDocument(input: unknown): Promise<DocumentView> {
  const parsed = documentTarget.safeParse(input);
  if (!parsed.success) {
    return { status: 'denied' };
  }
  const target = parsed.data;
  const row = await withOperator('documents', async ({ client, id }) => find(client, id, target));
  if (!row) {
    return { status: 'denied' };
  }
  let view: DocumentView;
  let data: Buffer;
  try {
    data = await attachmentObject('get', row.object_key);
  } catch {
    return { status: 'busy' }; // a read that failed is tried again; nothing is wrong with the file
  }
  try {
    if (createHash('sha256').update(data).digest('hex') !== row.sha256) {
      return { status: 'undisplayable' };
    }
    if (row.type === 'pdf') {
      const rendered = await renderPages(data, Array.from({ length: row.pages }, (_, index) => index + 1));
      // A failed page fails the file: the original is never served in its place.
      if ('rejected' in rendered) {
        return { status: 'undisplayable' };
      }
      view = { status: 'pages', pages: rendered.pages };
    } else {
      view = { status: 'image', data: Buffer.from(data), contentType: `image/${row.type}` };
    }
  } catch (error) {
    return { status: error instanceof InspectionBusy ? 'busy' : 'undisplayable' };
  }
  const still = await withOperator('documents', async ({ client, id, actor }) => {
    if (!await find(client, id, target)) {
      return false;
    }
    await client.query(`INSERT INTO audit_logs(organization_id,entity_type,entity_id,action,user_id,metadata,created_at)
      VALUES($1,'booking',$2,'booking_document_viewed',$3,$4,clock_timestamp() AT TIME ZONE 'UTC')`, [id, target.bookingId, actor, { attachment: target.attachment }]);
    return true;
  });
  return still ? view : { status: 'denied' };
}

// A new delete intent, or a stronger reason on an earlier one: retention is cleared and Core is told again.
// `erasure` and `sensitive` are never downgraded. Tenant offboarding (5D) commits the same change.
export async function commitDeletion(client: PoolClient, organization: number, attachment: string, reason: 'removed' | 'offboarding') {
  const changed = await client.query(`
    UPDATE chat_attachments SET retain_until=NULL,
      delete_reason=CASE WHEN delete_reason IN ('erasure','sensitive') THEN delete_reason ELSE $3 END,
      delete_requested_at=coalesce(delete_requested_at,clock_timestamp()),
      core_deleted_at=CASE WHEN delete_reason IN ('erasure','sensitive') THEN core_deleted_at ELSE NULL END,
      state_version=state_version+1
    WHERE organization_id=$1 AND id=$2 AND purged_at IS NULL`, [organization, attachment, reason]);
  return !!changed.rowCount;
}

export async function deleteBookingDocument(input: unknown) {
  const parsed = documentTarget.safeParse(input);
  if (!parsed.success) {
    return false;
  }
  const { bookingId, attachment } = parsed.data;
  const organization = await asAdministrator(async ({ client, id, actor, membership }) => {
    // A grant made to an earlier membership of this user gives nothing.
    const owned = await client.query(`SELECT 1 FROM chat_operator_access
      WHERE organization_id=$1 AND user_id=$2 AND membership_id=$3 AND documents FOR SHARE`, [id, actor, membership]);
    const row = await client.query('SELECT 1 FROM chat_attachments WHERE organization_id=$1 AND booking_id=$2 AND id=$3 AND purged_at IS NULL FOR UPDATE', [id, bookingId, attachment]);
    if (!owned.rowCount || !row.rowCount || !await commitDeletion(client, id, attachment, 'removed')) {
      throw new Error('Access unavailable');
    }
    await client.query(`INSERT INTO audit_logs(organization_id,entity_type,entity_id,action,user_id,metadata,created_at)
      VALUES($1,'booking',$2,'booking_document_deleted',$3,$4,clock_timestamp() AT TIME ZONE 'UTC')`, [id, bookingId, actor, { attachment }]);
    return id;
  });
  if (!organization) {
    return false;
  }
  // The intent is committed; anything unfinished is retried by reconciliation.
  await finishDeletion(organization, attachment).catch(() => {});
  return true;
}
