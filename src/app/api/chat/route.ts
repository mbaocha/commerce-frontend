import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { connection } from '@/libs/DB';
import { authorizeVisitor, ChatLimit, controlVisitor, issueVisitor, sendVisitor, visitorControl, widgetHistory } from '@/services/chatAdmission';
import { customerControl, customerHistory, customerSend, endCustomer, identifyCustomer, startCustomer, unlinkVerified, verifiedCustomer } from '@/services/chatCustomerHost';
import { allowedSite, boundedText, commerceOrigin } from '@/services/chatEmbed';

const site = z.object({ installation: z.string().uuid(), origin: z.string().max(512) });
const scoped = site.extend({ slot: z.string().uuid() });
const position = z.number().int().safe().nonnegative();
// ADR-012 5C.1: validated in full by chatAdmission.
const files = { attachments: z.array(z.string().uuid()).max(3).optional(), supersedes: z.string().uuid().optional() };
const command = z.discriminatedUnion('action', [
  site.extend({ action: z.literal('site') }).strict(),
  scoped.extend({ action: z.literal('issue'), consent: z.literal(true) }).strict(),
  scoped.extend({ action: z.literal('check') }).strict(),
  scoped.extend({ action: z.literal('control'), command: visitorControl }).strict(),
  scoped.extend({ action: z.literal('send'), retry: z.string().uuid(), revision: position.nullable(), text: z.string().max(4096), contact_phone: z.string().regex(/^\+\d{7,15}$/).optional(), ...files }).strict(),
  scoped.extend({ action: z.literal('history'), revision: position.nullable(), after: position, read: position.nullable() }).strict(),
  site.extend({ action: z.literal('customer-identify') }).strict(),
  scoped.extend({ action: z.literal('customer-start') }).strict(),
  scoped.extend({ action: z.literal('customer-history'), revision: position.positive().nullable(), after: position, read: position.nullable() }).strict(),
  scoped.extend({ action: z.literal('customer-send'), retry: z.string().uuid(), revision: position.nullable(), text: z.string().max(4096), contact_phone: z.string().regex(/^\+\d{7,15}$/).optional(), ...files }).strict(),
  scoped.extend({ action: z.literal('customer-control'), command: visitorControl }).strict(),
  scoped.extend({ action: z.literal('customer-end') }).strict(),
  scoped.extend({ action: z.literal('customer-unlink') }).strict(),
]);

const cookie = (maxAge: number) => ({
  secure: true,
  httpOnly: true,
  sameSite: 'none',
  partitioned: true,
  path: '/',
  maxAge,
} as const);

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
    if (body.action === 'customer-identify') {
      // Customer authentication needs no conversation (ADR-011 D05-A.1).
      const identity = await verifiedCustomer(request.headers.get('authorization'));
      if (!identity) {
        return deny();
      }
      const identified = await identifyCustomer(identity, target);
      return identified === 'closed' ? reply(null, 503) : identified ? reply(true) : deny();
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
      response.cookies.set(name, issued.token, cookie(3600));
      return response;
    }
    if (!token) {
      return deny();
    }
    const visitor = { ...target, token };
    if (body.action === 'customer-end') {
      await endCustomer(visitor);
      const response = reply(true);
      response.cookies.set(name, '', cookie(0));
      return response;
    }
    if (body.action !== 'check' && body.action !== 'control' && body.action !== 'send' && body.action !== 'history') {
      const identity = await verifiedCustomer(request.headers.get('authorization'));
      if (!identity) {
        return deny();
      }
      if (body.action === 'customer-start') {
        const started = await startCustomer(identity, visitor);
        if (started === 'closed') {
          return reply(null, 503);
        }
        if (!started) {
          return deny();
        }
        if ('token' in started) {
          const response = reply({ customer: true });
          response.cookies.set(name, started.token, cookie(Math.max(1, Math.floor((started.expires - Date.now()) / 1000))));
          return response;
        }
        return reply({ customer: started.customer });
      }
      if (body.action === 'customer-history') {
        const page = await customerHistory(identity, visitor, { revision: body.revision, after: body.after, read: body.read });
        return page ? reply(page) : deny();
      }
      if (body.action === 'customer-send') {
        const receipt = await customerSend(identity, visitor, { retry: body.retry, text: body.text, revision: body.revision, contact_phone: body.contact_phone, attachments: body.attachments, supersedes: body.supersedes });
        if (receipt === 'changed') {
          return reply(null, 409);
        }
        return receipt ? reply(receipt) : deny();
      }
      if (body.action === 'customer-control') {
        const outcome = await customerControl(identity, visitor, body.command);
        if (outcome === 'changed') {
          return reply(null, 409);
        }
        return outcome ? reply(outcome) : deny();
      }
      if (body.action === 'customer-unlink') {
        const unlinked = await unlinkVerified(identity, visitor);
        if (unlinked === 'closed') {
          return reply(null, 503);
        }
        if (!unlinked) {
          return deny();
        }
        const response = reply(true);
        if (unlinked.cleared) {
          response.cookies.set(name, '', cookie(0));
        }
        return response;
      }
    }
    if (body.action === 'check') {
      return await authorizeVisitor(visitor, 'read', true) ? reply(true) : deny();
    }
    const result = body.action === 'control'
      ? await controlVisitor(visitor, body.command)
      : body.action === 'send'
        ? await sendVisitor(visitor, { retry: body.retry, text: body.text, revision: body.revision, contact_phone: body.contact_phone, attachments: body.attachments, supersedes: body.supersedes }, true)
        : await widgetHistory(visitor, { revision: body.revision, read: body.read, after: body.after });
    if (result) {
      return reply(result);
    }
    return await authorizeVisitor(visitor, 'read', true) ? reply(null, 409) : deny();
  } catch (error) {
    return reply(null, error instanceof ChatLimit ? 429 : 503);
  }
}
