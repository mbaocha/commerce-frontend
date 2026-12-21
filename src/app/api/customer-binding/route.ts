import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { boundedText, commerceOrigin } from '@/services/chatEmbed';
import { cancelClaim, issueClaim, listBindings, purgeCustomerIdentity, revokeBinding } from '@/services/customerBinding';

// Operator surface for ADR-011 D05-A customer identity. Requires the Clerk session
// of a staff member holding the customer_identity right (checked by withOperator).
const customer = z.number().int().positive().max(2147483647);
const command = z.discriminatedUnion('action', [
  z.object({ action: z.literal('issue'), customerId: customer }).strict(),
  z.object({ action: z.literal('list'), customerId: customer }).strict(),
  z.object({ action: z.literal('cancel'), claimId: z.string().uuid() }).strict(),
  z.object({ action: z.literal('revoke'), bindingId: z.string().uuid() }).strict(),
]);

function reply(data: unknown, status = 200) {
  return NextResponse.json(data, { status, headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });
}

export async function POST(request: NextRequest) {
  const own = commerceOrigin();
  if (!own || request.headers.get('origin') !== own || request.headers.get('sec-fetch-site') !== 'same-origin'
    || request.headers.get('content-type') !== 'application/json' || request.headers.has('content-encoding')) {
    return reply(null, 403);
  }
  try {
    const parsed = command.safeParse(JSON.parse(await boundedText(request, 1024)));
    if (!parsed.success) {
      return reply(null, 403);
    }
    const body = parsed.data;
    const result = body.action === 'issue'
      ? await issueClaim(body.customerId)
      : body.action === 'list'
        ? await listBindings(body.customerId)
        : body.action === 'cancel'
          ? await cancelClaim(body.claimId)
          : await revokeBinding(body.bindingId);
    if (body.action === 'issue') {
      await purgeCustomerIdentity().catch(() => {});
    }
    return result ? reply(result) : reply(null, 403);
  } catch {
    return reply(null, 503);
  }
}
