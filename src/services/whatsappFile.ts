// ADR-012 6F-2: a WhatsApp file, from the event to a stored attachment. It runs before any thread lock.
import { Buffer } from 'node:buffer';

import { connection } from '@/libs/DB';

import { MAX_FILE, type RejectCode } from './attachmentInspect';
import { admitUpload, lookupUpload, storeUpload, threadUploadGrant } from './chatAttachments';
import type { FileContent } from './whatsappIngress';
import { createMetaClient, type MediaOutcome } from './whatsappMeta';
import { FILE_EXPIRED_REPLY, FILE_OFF_REPLY, FILE_QUOTA_REPLY, FILE_TOO_LARGE_REPLY, FILE_UNREADABLE_REPLY, FILE_UNSUPPORTED_REPLY } from './whatsappOutgoing';
import { type EventClaim, keepContent, renewEvent } from './whatsappQueue';
import { signal } from './whatsappSecrets';

const HEARTBEAT_MS = 20_000;

const MIMES = ['application/pdf', 'image/png', 'image/jpeg'];

const rejections: Record<RejectCode, string> = {
  size: FILE_TOO_LARGE_REPLY,
  pixels: FILE_TOO_LARGE_REPLY,
  pages: FILE_TOO_LARGE_REPLY,
  type: FILE_UNREADABLE_REPLY,
  text: FILE_UNREADABLE_REPLY,
  encrypted: FILE_UNREADABLE_REPLY,
  active: FILE_UNREADABLE_REPLY,
  malformed: FILE_UNREADABLE_REPLY,
  font: FILE_UNREADABLE_REPLY,
  unsupported: FILE_UNSUPPORTED_REPLY,
  quota: FILE_QUOTA_REPLY,
  removed: FILE_EXPIRED_REPLY,
};

const unfetched: Record<Exclude<Extract<MediaOutcome, { ok: false }>['reason'], 'transient'>, string> = {
  unopenable: FILE_UNREADABLE_REPLY,
  too_large: FILE_TOO_LARGE_REPLY,
  expired: FILE_EXPIRED_REPLY,
};

export type FileClaim = EventClaim & { content: FileContent };

export type FileLoad =
  // `ready` is stored but not sent; `dispatched` may belong to a turn Core accepted.
  | { ready: string }
  | { dispatched: string | undefined }
  | { refusal: string }
  // `retry` is charged to the event; `wait` and `unavailable` are not.
  | { retry: true }
  | { wait: true }
  | { unavailable: true }
  | { lost: true };

// Keeps the claim while a file is fetched and stored. Once it is gone, nothing more is written.
export function holdLease(claim: EventClaim) {
  let held = true;
  const renew = async () => {
    held = await renewEvent(claim) && held;
    return held;
  };
  const timer = setInterval(() => {
    renew().catch(() => {});
  }, HEARTBEAT_MS);
  return { renew, stop: () => clearInterval(timer) };
}

class LeaseLost extends Error {}

const digest = (value: string) => Buffer.from(value, /^[0-9a-f]{64}$/i.test(value) ? 'hex' : 'base64').toString('hex');

export async function loadFile(claim: FileClaim, options: {
  credentialRef: string;
  renew: () => Promise<boolean>;
  // This turn's sign-in liveness, asked again when the download has outlasted the answer.
  live: () => Promise<'live' | 'anonymous' | 'lapsed' | 'unavailable'>;
}): Promise<FileLoad> {
  if (process.env.WHATSAPP_DOCUMENTS !== '1') {
    return { refusal: FILE_OFF_REPLY };
  }
  const mime = claim.content.mime.split(';')[0]!.trim().toLowerCase();
  if (!MIMES.includes(mime)) {
    return { refusal: FILE_UNSUPPORTED_REPLY };
  }
  const keep = async (querier: Parameters<typeof keepContent>[0], change: Partial<FileContent>) => {
    const content = { ...claim.content, ...change };
    if (!await keepContent(querier, claim, content)) {
      throw new LeaseLost();
    }
    claim.content = content;
  };
  let liveness = await options.live();
  // Unchecked is not signed out: going on would refuse the file of a signed-in customer for good.
  if (liveness === 'unavailable') {
    return { unavailable: true };
  }
  const grant = async () => threadUploadGrant(claim, liveness === 'live');
  let bytes: Buffer | undefined;
  try {
    const held = await grant();
    if (!held) {
      return { wait: true };
    }
    const row = await lookupUpload(held, claim.requestId);
    if (row) {
      if (row.gone) {
        return { refusal: FILE_EXPIRED_REPLY };
      }
      if (row.input !== digest(claim.content.sha256)) {
        return { refusal: FILE_UNREADABLE_REPLY };
      }
      if (row.state !== 'received') {
        await keep(connection, { attachment: row.id });
        return { ready: row.id };
      }
    }
    // The event is written only after the debit, and in its transaction.
    let reserved = claim.content.reserved;
    const refused = await admitUpload(held, claim.installationId, {
      done: !!reserved,
      record: async (client) => {
        await keep(client, { reserved: true });
        reserved = true;
      },
    });
    if (refused) {
      return { refusal: FILE_OFF_REPLY };
    }
    const media = await createMetaClient().media({ credentialRef: options.credentialRef, id: claim.content.id, sha256: claim.content.sha256, accept: { mimes: MIMES, maxBytes: MAX_FILE } });
    if (!media.ok) {
      return media.reason === 'transient' ? { retry: true } : { refusal: unfetched[media.reason] };
    }
    bytes = media.bytes;
    liveness = await options.live();
    if (liveness === 'unavailable') {
      return { unavailable: true };
    }
    // A sign-in that lapsed meanwhile stores nothing; the turn then asks for it again.
    if (liveness === 'lapsed') {
      return { wait: true };
    }
    if (!await options.renew()) {
      return { lost: true };
    }
    const outcome = await storeUpload(held, async () => await options.renew() ? grant() : null, claim.requestId, mime, bytes);
    if (!('body' in outcome)) {
      return outcome.status === 403 ? { wait: true } : { refusal: FILE_UNREADABLE_REPLY };
    }
    if ('rejected' in outcome.body) {
      return { refusal: rejections[outcome.body.rejected] };
    }
    await keep(connection, { attachment: outcome.body.id });
    return { ready: outcome.body.id };
  } catch (error) {
    if (error instanceof LeaseLost) {
      return { lost: true };
    }
    // Rate limit, busy inspection, storage or database.
    signal('whatsapp_file_deferred', { reason: error instanceof Error ? error.constructor.name : 'unknown' });
    return { retry: true };
  } finally {
    bytes?.fill(0);
  }
}
