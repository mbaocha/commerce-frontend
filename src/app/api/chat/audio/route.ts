import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { audioVisitor, authorizeVisitor, ChatLimit, claimAudio } from '@/services/chatAdmission';
import { customerAudio, verifiedCustomer } from '@/services/chatCustomerHost';
import { allowedSite, commerceOrigin } from '@/services/chatEmbed';
import { CUSTOMER_AUDIO, frameReader } from '@/services/chatFrame';

// ADR-012 5B: customer recordings and their `resolve`, in the binary frame of chatFrame.ts.
const position = z.number().int().safe().nonnegative();
const header = z.object({
  installation: z.string().uuid().regex(/^[a-f0-9-]+$/),
  origin: z.string().max(512),
  slot: z.string().uuid().regex(/^[a-f0-9-]+$/),
  retry: z.string().uuid(),
  revision: position.nullable(),
  mode: z.enum(['visitor', 'customer']),
  supersedes: z.string().uuid().optional(),
  attachments: z.array(z.string().uuid()).max(3).optional(),
  contact_phone: z.string().regex(/^\+\d{7,15}$/).optional(),
  resolve: z.literal(true).optional(),
}).strict();

function reply(data: unknown, status = 200) {
  return NextResponse.json(data, { status, headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });
}

export async function POST(request: NextRequest) {
  const own = commerceOrigin();
  const deny = () => reply(null, 403);
  if (!own || request.headers.get('origin') !== own || request.headers.get('sec-fetch-site') !== 'same-origin'
    || request.headers.get('content-type') !== 'application/octet-stream' || request.headers.has('content-encoding')
    || !request.cookies.getAll().some(item => item.name.startsWith('__Host-dc-'))) {
    return deny();
  }
  let reader: ReturnType<typeof frameReader> | undefined;
  let release: (() => void) | undefined;
  let audio: Uint8Array | undefined;
  try {
    const authorization = request.headers.get('authorization');
    const identity = authorization === null ? null : await verifiedCustomer(authorization);
    if (authorization !== null && !identity) {
      return deny();
    }
    reader = frameReader(request.body);
    const parsed = header.safeParse(await reader.header(5000));
    if (!parsed.success || !allowedSite(parsed.data.origin)) {
      return deny();
    }
    const { installation, origin, slot, mode, resolve, ...input } = parsed.data;
    const token = request.cookies.get(`__Host-dc-${installation}-${slot}`)?.value;
    if (!token || (mode === 'customer' && !identity)) {
      return deny();
    }
    release = claimAudio(installation, !resolve);
    audio = await reader.bytes(resolve ? 0 : CUSTOMER_AUDIO, 20000);
    const visitor = { installation, origin, token };
    const submission = { ...input, audio: resolve ? null : audio };
    const result = mode === 'customer'
      ? await customerAudio(identity!, visitor, submission)
      : await audioVisitor(visitor, submission, true);
    if (result === 'changed') {
      return reply(null, 409);
    }
    if (result) {
      return reply(result);
    }
    if (mode === 'customer') {
      return deny();
    }
    // Core may already have been reached: a limit here must not read as "nothing was reserved".
    try {
      return await authorizeVisitor(visitor, 'read', true) ? reply(null, 409) : deny();
    } catch (error) {
      if (error instanceof ChatLimit) {
        return reply(null, 409);
      }
      throw error;
    }
  } catch (error) {
    return reply(null, error instanceof ChatLimit ? 429 : 503);
  } finally {
    audio?.fill(0);
    reader?.cancel();
    release?.();
  }
}
