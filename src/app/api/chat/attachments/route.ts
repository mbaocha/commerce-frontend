import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { InspectionBusy, MAX_FILE } from '@/services/attachmentInspect';
import { ChatLimit } from '@/services/chatAdmission';
import { admitUpload, claimUpload, removeAttachment, storeUpload, visitorGrant } from '@/services/chatAttachments';
import { customerGrant, verifiedCustomer } from '@/services/chatCustomerHost';
import { allowedSite, commerceOrigin } from '@/services/chatEmbed';
import { frameReader } from '@/services/chatFrame';

// ADR-012 5C.1: one file per request, or a removal, in the binary frame of chatFrame.ts.
const uuid = z.string().uuid().regex(/^[a-f0-9-]+$/);
const site = {
  installation: uuid,
  origin: z.string().max(512),
  slot: uuid,
  mode: z.enum(['visitor', 'customer']),
};
const header = z.union([
  z.object({ ...site, upload: uuid, declared_type: z.string().max(100) }).strict(),
  z.object({ ...site, remove: uuid }).strict(),
]);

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
  let file: Uint8Array | undefined;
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
    const input = parsed.data;
    const { installation, origin, slot, mode } = input;
    const token = request.cookies.get(`__Host-dc-${installation}-${slot}`)?.value;
    if (!token || (mode === 'customer' && !identity)) {
      return deny();
    }
    const visitor = { installation, origin, token };
    const current = () => mode === 'customer' ? customerGrant(identity!, visitor) : visitorGrant(visitor);
    const grant = await current();
    if (!grant) {
      return deny();
    }
    if ('remove' in input) {
      await reader.bytes(0, 5000);
      const removed = await removeAttachment(grant, input.remove);
      return removed ? reply({ removed: true, ...(removed === 'retained' ? { retained: 'booking' } : {}) }) : deny();
    }
    const refused = await admitUpload(grant, installation);
    if (refused) {
      return reply(null, refused.status);
    }
    release = claimUpload(installation);
    try {
      file = await reader.bytes(MAX_FILE, 30000);
    } catch (error) {
      if (error instanceof Error && error.message === 'Oversize content') {
        return reply({ rejected: 'size' });
      }
      throw error;
    }
    const outcome = await storeUpload(grant, current, input.upload, input.declared_type, file);
    return reply('body' in outcome ? outcome.body : null, outcome.status);
  } catch (error) {
    return reply(null, error instanceof ChatLimit || error instanceof InspectionBusy ? 429 : 503);
  } finally {
    file?.fill(0);
    reader?.cancel();
    release?.();
  }
}
