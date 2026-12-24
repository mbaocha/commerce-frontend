import type { PoolClient } from 'pg';
import { z } from 'zod';

import { attachmentStorageConfig } from '@/utils/storage';

import type { RejectCode } from './attachmentInspect';
import { storageMatched } from './attachmentStorage';
import { assistanceState } from './chatAssistance';
import { customerModeConfigured } from './customerSession';

// ADR-012 5C.1: activation, and what the send and history paths need to know about files. Everything here
// reads without row locks, so it is safe beside a send that holds the installation and grant.

export type Querier = Pick<PoolClient, 'query'>;
type Scope = { organizationId: number; conversationId: string; actorId: string };

const policy = z.object({
  unsent_seconds: z.number().int().min(1).max(3600),
  retention_seconds: z.number().int().min(1).max(604800),
  anonymous: z.object({ enabled: z.boolean(), files: z.number().int().min(0).max(5), bytes: z.number().int().min(0).max(15 * 1024 * 1024) }).strict(),
  // ADR-012 5C.4: platform retention classes for files kept with a booking, and the category names a
  // published document requirement may use. No defaults: without them no document field can be published.
  classes: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,39}$/), z.object({
    seconds: z.number().int().min(1).max(315_360_000),
    label: z.string().trim().min(1).max(80),
  }).strict()).optional(),
  categories: z.array(z.string().min(1).max(40)).max(20).optional(),
}).strict();

export function attachmentPolicy() {
  try {
    return policy.parse(JSON.parse(process.env.DIALOGCART_ATTACHMENT_POLICY ?? ''));
  } catch {
    return null;
  }
}

function storageConfigured() {
  try {
    return !!attachmentStorageConfig();
  } catch {
    return false;
  }
}

// Platform flag, policy, storage settings, tenant switch; unavailable while assistance governs the tenant.
export async function attachmentsEnabled(querier: Querier, organizationId: number) {
  if (process.env.DIALOGCART_CUSTOMER_ATTACHMENTS !== '1' || !attachmentPolicy() || !storageConfigured()
    || assistanceState(organizationId) === 'on') {
    return false;
  }
  return !!(await querier.query('SELECT 1 FROM organization_speech_settings WHERE organization_id=$1 AND attachments', [organizationId])).rowCount;
}

// New files also need the recorded bucket, so a file is never stored where it could not be deleted.
export async function attachmentUploadsOpen(querier: Querier, organizationId: number) {
  return await attachmentsEnabled(querier, organizationId) && storageMatched(querier);
}

// The page hint: an anonymous page is offered sign-in while anonymous uploads are off.
export async function attachmentsHint(querier: Querier, organizationId: number, signedIn: boolean) {
  if (!await attachmentUploadsOpen(querier, organizationId)) {
    return undefined;
  }
  if (signedIn || attachmentPolicy()?.anonymous.enabled) {
    return true as const;
  }
  return customerModeConfigured() ? 'sign-in' as const : undefined;
}

export type SendRefusal = { failed: 'unavailable' } | { rejected: RejectCode };

// Commerce's own check before Core, by plain read. A file already named in a dispatched send may belong to
// an accepted turn, which a retry must get back after removal, expiry or switch-off: Core decides those.
// `null` means a file that is not this customer's.
export async function sendRefusal(querier: Querier, scope: Scope, ids: string[]): Promise<SendRefusal | { ok: true } | null> {
  const found = await querier.query<{ pages: number; chars: number; usable: boolean; sent: boolean }>(`
    SELECT pages, extracted_chars AS chars, sent_at IS NOT NULL AS sent,
      state<>'received' AND delete_requested_at IS NULL AND expires_at>clock_timestamp() AS usable
    FROM chat_attachments WHERE organization_id=$1 AND conversation_id=$2 AND actor_id=$3 AND id=ANY($4::uuid[])`, [scope.organizationId, scope.conversationId, scope.actorId, ids]);
  if (found.rows.length !== ids.length) {
    return null;
  }
  const fresh = found.rows.filter(row => !row.sent);
  if (fresh.some(row => !row.usable)) {
    return { rejected: 'removed' };
  }
  if (fresh.length && !await attachmentsEnabled(querier, scope.organizationId)) {
    return { failed: 'unavailable' };
  }
  if (found.rows.reduce((sum, row) => sum + row.pages, 0) > 10) {
    return { rejected: 'pages' };
  }
  if (found.rows.reduce((sum, row) => sum + row.chars, 0) > 60000) {
    return { rejected: 'text' };
  }
  return { ok: true };
}

export async function markSent(querier: Querier, scope: Scope, ids: string[]) {
  await querier.query(`UPDATE chat_attachments SET sent_at=coalesce(sent_at, clock_timestamp())
    WHERE organization_id=$1 AND conversation_id=$2 AND actor_id=$3 AND id=ANY($4::uuid[])`, [scope.organizationId, scope.conversationId, scope.actorId, ids]);
}

export type Attached = { id: string; type: 'pdf' | 'png' | 'jpeg' | null; state: 'available' | 'removed' };

// Core's history names files by id; the page gets their state from this table. Expired and unknown read
// as removed, whether or not reconciliation has run.
export async function describeAttachments<T extends { attachments?: string[] }>(querier: Querier, scope: Omit<Scope, 'actorId'>, messages: readonly T[]) {
  const ids = messages.flatMap(message => message.attachments ?? []);
  if (!ids.length) {
    return messages;
  }
  const found = await querier.query<{ id: string; type: Attached['type']; available: boolean }>(`
    SELECT id, type, state<>'received' AND delete_requested_at IS NULL AND expires_at>clock_timestamp() AS available
    FROM chat_attachments WHERE organization_id=$1 AND conversation_id=$2 AND id=ANY($3::uuid[])`, [scope.organizationId, scope.conversationId, ids]);
  const rows = new Map(found.rows.map(row => [row.id, row]));
  return messages.map(message => !message.attachments
    ? message
    : {
        ...message,
        attachments: message.attachments.map((id): Attached => ({ id, type: rows.get(id)?.type ?? null, state: rows.get(id)?.available ? 'available' : 'removed' })),
      });
}
