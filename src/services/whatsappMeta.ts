// ADR-012 Phase 6 (6C-1): the only code that calls Meta. Errors are reduced to numeric codes:
// a response body or a fetch error may carry the token, the address or the text.
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';

import { MAX_VOICE_FILE } from './voiceDecode';
import type { WhatsappVerifier } from './whatsappEndpoints';
import { accessToken, signal } from './whatsappSecrets';

export const GRAPH_VERSION = 'v27.0';
const RESPONSE_LIMIT = 256 * 1024;
const notTransmitted = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED']);
const retryable = new Set([4, 80007, 130429, 131048, 131056, 190]);
const uncertain = new Set([1, 2, 131000, 131016]);

// Meta's error codes are stored in int4 columns: anything that does not fit is no code.
export const errorCode = (value: unknown) =>
  typeof value === 'number' && Number.isInteger(value) && value >= -0x80000000 && value <= 0x7FFFFFFF ? value : null;

export type SendOutcome =
  | { kind: 'accepted'; messageId: string }
  | { kind: 'retry' | 'failed' | 'unknown' | 'window_closed'; code: number | null }
  // The caller refused immediately before the request; nothing was transmitted.
  | { kind: 'aborted' };

export type SendInput = {
  credentialRef: string;
  phoneNumberId: string;
  address: { userId: string; waId?: string };
  text: string;
  // Sent with `text` as the body of reply buttons or of a one-section list.
  controls?: { form: 'buttons' | 'list'; labels: string[]; ids: string[] };
  deliveryId: string;
  ready?: () => Promise<boolean>;
};

async function bounded(response: Response) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (response.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > RESPONSE_LIMIT) {
      throw new Error('Response too large');
    }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// Every address attempt must have failed before the request was written.
function provenUnsent(error: unknown): boolean {
  const cause = (error as { cause?: { code?: string; errors?: { code?: string }[] } }).cause;
  if (cause?.errors?.length) {
    return cause.errors.every(item => notTransmitted.has(item.code ?? ''));
  }
  return notTransmitted.has(cause?.code ?? '');
}

// Meta limits the list's opening button to 20 characters.
const LIST_BUTTON = 'Choose';

function content({ text, controls }: Pick<SendInput, 'text' | 'controls'>) {
  if (!controls) {
    return { type: 'text', text: { body: text } };
  }
  const rows = controls.labels.map((title, index) => ({ id: controls.ids[index]!, title }));
  return {
    type: 'interactive',
    interactive: {
      body: { text },
      ...(controls.form === 'buttons'
        ? { type: 'button', action: { buttons: rows.map(reply => ({ type: 'reply', reply })) } }
        : { type: 'list', action: { button: LIST_BUTTON, sections: [{ rows }] } }),
    },
  };
}

export function classify(status: number, body: any): SendOutcome {
  const messageId = body?.messages?.[0]?.id;
  if (status >= 200 && status < 300 && typeof messageId === 'string' && messageId) {
    return { kind: 'accepted', messageId };
  }
  const code = errorCode(body?.error?.code);
  if (status < 400 || status >= 500 || code === null || uncertain.has(code)) {
    return { kind: 'unknown', code };
  }
  if (code === 131047) {
    return { kind: 'window_closed', code };
  }
  return { kind: retryable.has(code) ? 'retry' : 'failed', code };
}

// `unopenable`, `too_large` and `expired` (Meta no longer knows the id) cannot succeed later; `transient` is worth
// another attempt, which resolves the URL afresh.
export type MediaOutcome = { ok: true; bytes: Buffer } | { ok: false; reason: 'unopenable' | 'transient' | 'too_large' | 'expired' };

const transientStatus = (status: number) => status === 408 || status === 429 || status >= 500;

export function createMetaClient(options: {
  // Exact host names that a media URL may name. Unset or empty refuses every host.
  mediaHosts?: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
} = {}) {
  const base = `${options.baseUrl ?? 'https://graph.facebook.com'}/${GRAPH_VERSION}`;
  const request = options.fetch ?? fetch;
  const call = (path: string, token: string, body?: unknown) => request(`${base}/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'manual',
    signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
  });

  async function send(input: SendInput): Promise<SendOutcome> {
    let token: string;
    try {
      token = await accessToken(input.credentialRef);
    } catch {
      return { kind: 'retry', code: null };
    }
    if (input.ready && !await input.ready()) {
      return { kind: 'aborted' };
    }
    try {
      const response = await call(`${encodeURIComponent(input.phoneNumberId)}/messages`, token, {
        messaging_product: 'whatsapp',
        ...(input.address.waId ? { to: input.address.waId } : { recipient: input.address.userId }),
        ...content(input),
        biz_opaque_callback_data: input.deliveryId,
      });
      const outcome = classify(response.status, await bounded(response));
      // Refused controls are proven unsent: the next attempt sends the same body as text.
      return input.controls && outcome.kind === 'failed' ? { kind: 'retry', code: outcome.code } : outcome;
    } catch (error) {
      return { kind: provenUnsent(error) ? 'retry' : 'unknown', code: null };
    }
  }

  const mediaHosts = new Set((options.mediaHosts ?? process.env.WHATSAPP_MEDIA_HOSTS ?? '').split(',').map(host => host.trim().toLowerCase()).filter(Boolean));

  function allowedMedia(value: unknown) {
    try {
      const url = new URL(String(value));
      return url.protocol === 'https:' && !url.port && !url.username && !url.password && mediaHosts.has(url.hostname) ? url.href : null;
    } catch {
      return null;
    }
  }

  // Reads at most `limit`, and returns null beyond it. The chunks are zeroed; the caller owns, and zeroes, the result.
  async function capped(response: Response, limit: number): Promise<Buffer | null> {
    const chunks: Uint8Array[] = [];
    let length = 0;
    const reader = response.body?.getReader();
    if (!reader) {
      return Buffer.alloc(0);
    }
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          return Buffer.concat(chunks);
        }
        chunks.push(value);
        length += value.length;
        if (length > limit) {
          void reader.cancel().catch(() => {});
          return null;
        }
      }
    } finally {
      for (const chunk of chunks) {
        chunk.fill(0);
      }
    }
  }

  // The media id, URL and token are never logged; a failure is a status number.
  // Without `accept` this fetches a voice recording: Ogg, at most MAX_VOICE_FILE.
  async function media(input: { credentialRef: string; id: string; sha256: string; accept?: { mimes: readonly string[]; maxBytes: number } }): Promise<MediaOutcome> {
    const { mimes, maxBytes } = input.accept ?? { mimes: ['audio/ogg'], maxBytes: MAX_VOICE_FILE };
    const failed = (reason: Exclude<MediaOutcome, { ok: true }>['reason'], status = 0): MediaOutcome => {
      signal('whatsapp_media_failed', { status });
      return { ok: false, reason };
    };
    try {
      const token = await accessToken(input.credentialRef);
      const lookup = await call(encodeURIComponent(input.id), token);
      if (lookup.status !== 200) {
        return failed(lookup.status === 400 || lookup.status === 404 ? 'expired' : 'transient', lookup.status);
      }
      const found = await bounded(lookup);
      const url = allowedMedia(found?.url);
      const size = Number(found?.file_size);
      if (!url || !mimes.includes(String(found?.mime_type).split(';')[0]!.toLowerCase()) || !Number.isInteger(size) || size <= 0) {
        return failed('unopenable', lookup.status);
      }
      if (size > maxBytes) {
        return failed('too_large', lookup.status);
      }
      const response = await request(url, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
      });
      if (response.status !== 200) {
        const redirected = response.status >= 300 && response.status < 400;
        return failed(redirected || (!transientStatus(response.status) && ![401, 403, 404, 410].includes(response.status)) ? 'unopenable' : 'transient', response.status);
      }
      const bytes = await capped(response, maxBytes);
      if (!bytes) {
        return failed('too_large', response.status);
      }
      const digest = createHash('sha256').update(bytes).digest();
      const expected = Buffer.from(input.sha256, /^[a-f0-9]{64}$/i.test(input.sha256) ? 'hex' : 'base64');
      if (bytes.length !== size || !digest.equals(expected)) {
        bytes.fill(0);
        return failed('unopenable', response.status);
      }
      return { ok: true, bytes };
    } catch {
      return failed('transient');
    }
  }

  // Proves that the credential can see the number; not the app secret or the webhook subscription.
  const verify: WhatsappVerifier['verify'] = async (input) => {
    const refused = { ok: false, displayName: '', displayPhoneNumber: '' };
    try {
      const token = await accessToken(input.credentialRef);
      let after = '';
      for (let page = 0; page < 10; page += 1) {
        const response = await call(`${encodeURIComponent(input.wabaId)}/phone_numbers?fields=id,verified_name,display_phone_number&limit=100${after ? `&after=${encodeURIComponent(after)}` : ''}`, token);
        const body = await bounded(response);
        if (!response.ok || !Array.isArray(body?.data)) {
          return refused;
        }
        const number = body.data.find((item: { id?: unknown }) => item?.id === input.phoneNumberId);
        if (number) {
          const digits = typeof number.display_phone_number === 'string' ? number.display_phone_number.replace(/\D/gu, '') : '';
          return {
            ok: true,
            displayName: typeof number.verified_name === 'string' ? number.verified_name : '',
            displayPhoneNumber: digits ? `+${digits}` : '',
          };
        }
        after = body.paging?.next ? String(body.paging?.cursors?.after ?? '') : '';
        if (!after) {
          break;
        }
      }
      return refused;
    } catch {
      return refused;
    }
  };

  return { send, verify, media };
}

export type MetaClient = ReturnType<typeof createMetaClient>;
