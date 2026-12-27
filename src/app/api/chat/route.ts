import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { connection } from '@/libs/DB';
import { authorizeVisitor, ChatLimit, controlVisitor, issueVisitor, sendVisitor, visitorControl, widgetHistory } from '@/services/chatAdmission';
import { customerControl, customerHistory, customerSend, endCustomer, identifyCustomer, startCustomer, unlinkVerified, verifiedCustomer } from '@/services/chatCustomerHost';
import { allowedSite, boundedText, commerceOrigin } from '@/services/chatEmbed';
import { linkingEnabled } from '@/services/chatLinks';
import { revokeOwnSession } from '@/services/chatSession';
import { detachWhatsapp, joinWeb, joinWhatsapp, linkStatus, openLink, verifyWhatsapp } from '@/services/chatWebLinks';
import { attemptOf, markedAttempts, recordWebMessage } from '@/services/chatWebMessages';

const site = z.object({ installation: z.string().uuid(), origin: z.string().max(512) });
const scoped = site.extend({ slot: z.string().uuid() });
const position = z.number().int().safe().nonnegative();
// ADR-012 5C.1: validated in full by chatAdmission.
const files = { attachments: z.array(z.string().uuid()).max(3).optional(), supersedes: z.string().uuid().optional() };
// Whether this browser still holds Core's last reply to it, and the attempts it has no answer about.
// Markers and the attempt ID are read by chatWebMessages: an unreadable one never refuses a send.
const reported = { markers: z.unknown().optional() };
const continuity = { continuous: z.boolean().optional(), others: z.string().max(64).optional(), attempt: z.unknown().optional(), ...reported };
// ADR-012 6E-b. These act on a link secret or the caller's own sign-in, not on a site.
const accountCommand = z.discriminatedUnion('action', [
  z.object({ action: z.literal('link-open'), secret: z.string().min(1).max(128) }).strict(),
  z.object({ action: z.literal('link-verify'), secret: z.string().min(1).max(128) }).strict(),
  z.object({ action: z.literal('link-join'), secret: z.string().min(1).max(128) }).strict(),
  z.object({ action: z.literal('sign-out') }).strict(),
  z.object({ action: z.literal('linking') }).strict(),
]);
const command = z.discriminatedUnion('action', [
  site.extend({ action: z.literal('site') }).strict(),
  scoped.extend({ action: z.literal('issue'), consent: z.literal(true) }).strict(),
  scoped.extend({ action: z.literal('check') }).strict(),
  scoped.extend({ action: z.literal('control'), command: visitorControl }).strict(),
  scoped.extend({ action: z.literal('send'), retry: z.string().uuid(), revision: position.nullable(), text: z.string().max(4096), contact_phone: z.string().regex(/^\+\d{7,15}$/).optional(), displayed: position.positive().optional(), composed_at_ordinal: position.positive().optional(), ...files, ...continuity }).strict(),
  scoped.extend({ action: z.literal('history'), revision: position.nullable(), after: position, read: position.nullable(), ...reported }).strict(),
  site.extend({ action: z.literal('customer-identify') }).strict(),
  scoped.extend({ action: z.literal('customer-start') }).strict(),
  scoped.extend({ action: z.literal('customer-history'), revision: position.positive().nullable(), after: position, read: position.nullable(), ...reported }).strict(),
  scoped.extend({ action: z.literal('customer-send'), retry: z.string().uuid(), revision: position.nullable(), text: z.string().max(4096), contact_phone: z.string().regex(/^\+\d{7,15}$/).optional(), displayed: position.positive().optional(), composed_at_ordinal: position.positive().optional(), ...files, ...continuity }).strict(),
  scoped.extend({ action: z.literal('customer-control'), command: visitorControl }).strict(),
  scoped.extend({ action: z.literal('customer-end') }).strict(),
  scoped.extend({ action: z.literal('customer-unlink') }).strict(),
  scoped.extend({ action: z.literal('link-status') }).strict(),
  scoped.extend({ action: z.literal('link-whatsapp') }).strict(),
  scoped.extend({ action: z.literal('link-detach') }).strict(),
]);

// ADR-012 6E §11.2: a browser holding a chat that has a customer keeps its credential for 30 days, as long
// as a revoked identity association is kept. It is recognition only: no grant or sign-in is extended.
const BOUND_COOKIE_SECONDS = 30 * 24 * 60 * 60;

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

async function account(request: NextRequest, body: z.infer<typeof accountCommand>) {
  const authorization = request.headers.get('authorization');
  // The session ended is the one the bearer token names. No session id is read from the body.
  if (body.action === 'sign-out') {
    const outcome = await revokeOwnSession(authorization);
    return outcome === 'unauthenticated' ? reply(null, 403) : reply({ confirmed: outcome === 'confirmed' });
  }
  if (body.action === 'linking') {
    return reply({ linking: true });
  }
  if (body.action === 'link-open') {
    return reply(await openLink(body.secret) ?? { status: 'failed' });
  }
  const identity = await verifiedCustomer(authorization);
  if (!identity) {
    return reply(null, 403);
  }
  if (body.action === 'link-verify') {
    return reply(await verifyWhatsapp(body.secret, identity));
  }
  const result = await joinWeb(body.secret, identity);
  if (result.status !== 'joined') {
    return reply(result);
  }
  const { token, ...opened } = result;
  const response = reply(opened);
  response.cookies.set(`__Host-dc-${opened.installation}-${opened.slot}`, token, cookie(BOUND_COOKIE_SECONDS));
  return response;
}

export async function POST(request: NextRequest) {
  const own = commerceOrigin();
  const deny = () => reply(null, 403);
  if (!own || request.headers.get('origin') !== own || request.headers.get('sec-fetch-site') !== 'same-origin'
    || request.headers.get('content-type') !== 'application/json' || request.headers.has('content-encoding')) {
    return deny();
  }
  try {
    const input = JSON.parse(await boundedText(request, 16384));
    // Off: these do not exist, and the site commands below are unchanged.
    const unscoped = linkingEnabled() ? accountCommand.safeParse(input) : null;
    if (unscoped?.success) {
      return await account(request, unscoped.data);
    }
    const parsed = command.safeParse(input);
    if (!parsed.success || !allowedSite(parsed.data.origin)) {
      return deny();
    }
    const body = parsed.data;
    const target = { installation: body.installation, origin: body.origin };
    if (body.action === 'site') {
      const active = await connection.query(`
        SELECT o.business_name FROM chat_installations i JOIN organizations o ON o.id=i.organization_id
        WHERE i.id=$1 AND i.origin=$2 AND i.enabled AND i.verified_at<=clock_timestamp()`, [target.installation, target.origin]);
      return active.rowCount === 1 ? reply({ name: active.rows[0].business_name, ...(linkingEnabled() ? { linking: true } : {}) }) : deny();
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
    if (body.action === 'link-status' || body.action === 'link-whatsapp' || body.action === 'link-detach') {
      if (!linkingEnabled()) {
        return deny();
      }
      const authorization = request.headers.get('authorization');
      const identity = authorization ? await verifiedCustomer(authorization) : null;
      if (authorization && !identity) {
        return deny();
      }
      const act = body.action === 'link-status' ? linkStatus : body.action === 'link-whatsapp' ? joinWhatsapp : detachWhatsapp;
      const outcome = await act(visitor, identity);
      return outcome ? reply(outcome) : deny();
    }
    if (body.action === 'customer-end') {
      await endCustomer(visitor);
      const response = reply(true);
      response.cookies.set(name, '', cookie(0));
      return response;
    }
    // Written first: before slot limits, the sign-in proof, admission locks and the debit, so a send
    // refused by any of them still counts as received. A send that cannot be recorded is refused.
    if (body.action === 'send' || body.action === 'customer-send') {
      await recordWebMessage(visitor, body.action === 'customer-send', [...markedAttempts(body.markers), attemptOf(body.attempt)]);
    }
    // A failed report is not confirmed, so the page sends it again, at the latest with its next message.
    let recorded: { recorded: string[] } | undefined;
    if (body.action === 'history' || body.action === 'customer-history') {
      const attempts = markedAttempts(body.markers);
      if (attempts.length && await recordWebMessage(visitor, body.action === 'customer-history', attempts).catch(() => false)) {
        recorded = { recorded: attempts };
      }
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
          response.cookies.set(name, started.token, cookie(linkingEnabled() ? BOUND_COOKIE_SECONDS : Math.max(1, Math.floor((started.expires - Date.now()) / 1000))));
          return response;
        }
        return reply({ customer: started.customer });
      }
      if (body.action === 'customer-history') {
        const page = await customerHistory(identity, visitor, { revision: body.revision, after: body.after, read: body.read });
        return page ? reply({ ...page, ...recorded }) : deny();
      }
      if (body.action === 'customer-send') {
        const receipt = await customerSend(identity, visitor, { retry: body.retry, text: body.text, revision: body.revision, contact_phone: body.contact_phone, attachments: body.attachments, supersedes: body.supersedes, displayed: body.displayed, composed_at_ordinal: body.composed_at_ordinal, continuous: body.continuous, others: body.others });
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
        ? await sendVisitor(visitor, { retry: body.retry, text: body.text, revision: body.revision, contact_phone: body.contact_phone, attachments: body.attachments, supersedes: body.supersedes, displayed: body.displayed, composed_at_ordinal: body.composed_at_ordinal, continuous: body.continuous, others: body.others }, true)
        : await widgetHistory(visitor, { revision: body.revision, read: body.read, after: body.after });
    if (result) {
      return reply(recorded && typeof result === 'object' ? { ...result, ...recorded } : result);
    }
    return await authorizeVisitor(visitor, 'read', true) ? reply(null, 409) : deny();
  } catch (error) {
    return reply(null, error instanceof ChatLimit ? 429 : 503);
  }
}
