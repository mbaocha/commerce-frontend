import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { connection } from '@/libs/DB';
import { authorizeVisitor, ChatLimit, controlVisitor, issueVisitor, sendVisitor, visitorControl, widgetHistory } from '@/services/chatAdmission';
import { allowedSite, boundedText, commerceOrigin } from '@/services/chatEmbed';

const site = z.object({ installation: z.string().uuid(), origin: z.string().max(512) });
const scoped = site.extend({ slot: z.string().uuid() });
const position = z.number().int().safe().nonnegative();
const command = z.discriminatedUnion('action', [
  site.extend({ action: z.literal('site') }).strict(),
  scoped.extend({ action: z.literal('issue'), consent: z.literal(true) }).strict(),
  scoped.extend({ action: z.literal('check') }).strict(),
  scoped.extend({ action: z.literal('control'), command: visitorControl }).strict(),
  scoped.extend({ action: z.literal('send'), retry: z.string().uuid(), revision: position.nullable(), text: z.string().max(4096) }).strict(),
  scoped.extend({ action: z.literal('history'), revision: position.nullable(), after: position, read: position.nullable() }).strict(),
]);

function reply(data: unknown, status = 200) {
  return NextResponse.json(data, { status, headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });
}

export async function POST(request: NextRequest) {
  const own = commerceOrigin();
  const deny = () => reply(null, 403);
  if (!own || request.headers.get('origin') !== own || request.headers.get('sec-fetch-site') !== 'same-origin'
    || request.headers.get('content-type') !== 'application/json' || request.headers.has('content-encoding')) {
    return deny();
  }
  try {
    const parsed = command.safeParse(JSON.parse(await boundedText(request, 16384)));
    if (!parsed.success || !allowedSite(parsed.data.origin)) {
      return deny();
    }
    const body = parsed.data;
    const target = { installation: body.installation, origin: body.origin };
    if (body.action === 'site') {
      const active = await connection.query(`
        SELECT o.business_name FROM chat_installations i JOIN organizations o ON o.id=i.organization_id
        WHERE i.id=$1 AND i.origin=$2 AND i.enabled AND i.verified_at<=clock_timestamp()`, [target.installation, target.origin]);
      return active.rowCount === 1 ? reply({ name: active.rows[0].business_name }) : deny();
    }
    const name = `__Host-dc-${body.installation}-${body.slot}`;
    const token = request.cookies.get(name)?.value;
    if (body.action === 'issue') {
      if (token) {
        return deny();
      }
      const issued = await issueVisitor(target, body.consent, true);
      if (!issued) {
        return deny();
      }
      const response = reply(true);
      response.cookies.set(name, issued.token, {
        secure: true,
        httpOnly: true,
        sameSite: 'none',
        partitioned: true,
        path: '/',
        maxAge: 3600,
      });
      return response;
    }
    if (!token) {
      return deny();
    }
    const visitor = { ...target, token };
    if (body.action === 'check') {
      return await authorizeVisitor(visitor, 'read', true) ? reply(true) : deny();
    }
    const result = body.action === 'control'
      ? await controlVisitor(visitor, body.command)
      : body.action === 'send'
        ? await sendVisitor(visitor, { retry: body.retry, text: body.text, revision: body.revision }, true)
        : await widgetHistory(visitor, { revision: body.revision, read: body.read, after: body.after });
    if (result) {
      return reply(result);
    }
    return await authorizeVisitor(visitor, 'read', true) ? reply(null, 409) : deny();
  } catch (error) {
    return reply(null, error instanceof ChatLimit ? 429 : 503);
  }
}
