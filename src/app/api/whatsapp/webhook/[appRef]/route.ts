// ADR-012 Phase 6 (6C-1): Meta webhook. Outside Clerk: the HMAC of the exact bytes is the credential.
import { Buffer } from 'node:buffer';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import { ingest } from '@/services/whatsappIngress';
import { appSecrets, signal } from '@/services/whatsappSecrets';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const BODY_LIMIT = 3 * 1024 * 1024;

type Context = { params: Promise<{ appRef: string }> };

const reply = (status: number, body: string | null = null) =>
  new Response(body, { status, headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' } });

const sha256 = (value: string) => createHash('sha256').update(value).digest();

async function rawBody(request: Request) {
  if (Number(request.headers.get('content-length')) > BODY_LIMIT) {
    return null;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (request.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > BODY_LIMIT) {
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function signed(body: Buffer, header: string | null, secrets: string[]) {
  const hex = /^sha256=([0-9a-f]{64})$/u.exec(header ?? '')?.[1];
  if (!hex) {
    return false;
  }
  const claimed = Buffer.from(hex, 'hex');
  return secrets.some(secret => timingSafeEqual(createHmac('sha256', secret).update(body).digest(), claimed));
}

export async function GET(request: Request, context: Context) {
  try {
    const app = await appSecrets((await context.params).appRef);
    if (!app) {
      return reply(404);
    }
    const query = new URL(request.url).searchParams;
    const challenge = query.get('hub.challenge');
    return query.get('hub.mode') === 'subscribe'
      && timingSafeEqual(sha256(query.get('hub.verify_token') ?? ''), sha256(app.verifyToken))
      && challenge && challenge.length <= 256
      ? reply(200, challenge)
      : reply(403);
  } catch {
    signal('whatsapp_webhook_failed', {}, 'error');
    return reply(500);
  }
}

export async function POST(request: Request, context: Context) {
  try {
    const { appRef } = await context.params;
    const app = await appSecrets(appRef);
    if (!app) {
      return reply(404);
    }
    const body = await rawBody(request);
    if (!body) {
      return reply(413);
    }
    if (!signed(body, request.headers.get('x-hub-signature-256'), app.appSecrets)) {
      return reply(401);
    }
    let payload: any;
    try {
      payload = JSON.parse(body.toString('utf8'));
    } catch {
      return reply(400);
    }
    if (payload?.object !== 'whatsapp_business_account') {
      return reply(400);
    }
    await ingest(appRef, payload);
    return reply(200);
  } catch (error) {
    // The message of a database or secret error is never logged.
    const code = (error as { code?: unknown }).code;
    signal('whatsapp_webhook_failed', typeof code === 'string' ? { code } : {}, 'error');
    return reply(500);
  }
}
