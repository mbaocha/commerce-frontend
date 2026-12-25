// ADR-012 6D-3: where the payment success page links back to. Public and read-only. The reference
// only selects the business's own public site or WhatsApp number; it grants nothing.
import { and, eq, sql } from 'drizzle-orm';
import { NextResponse } from 'next/server';

import { db } from '@/libs/DB';
import { bookingsSchema, chatInstallations, whatsappEndpoints } from '@/models/Schema';

export const dynamic = 'force-dynamic';

const referencePattern = /^([1-9]\d{0,9})\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const headers = { 'Cache-Control': 'no-store' };

async function destination(reference: string): Promise<string | null> {
  const bookingId = Number(referencePattern.exec(reference)?.[1]);
  if (!Number.isInteger(bookingId) || bookingId > 2_147_483_647) {
    return null;
  }

  const [booking] = await db.select({ organizationId: bookingsSchema.organizationId, meta: bookingsSchema.meta })
    .from(bookingsSchema)
    .where(eq(bookingsSchema.id, bookingId))
    .limit(1);
  const issuance = (booking?.meta as any)?.checkout_issuance;
  const age = Date.now() - Date.parse(issuance?.startedAt);
  if (!booking || issuance?.origin?.reference !== reference || !(age <= LIFETIME_MS)) {
    return null;
  }

  const [installation] = await db.select({ origin: chatInstallations.origin })
    .from(chatInstallations)
    .where(and(
      eq(chatInstallations.organizationId, booking.organizationId),
      eq(chatInstallations.id, issuance.origin.installationId),
      eq(chatInstallations.channel, 'web'),
      eq(chatInstallations.enabled, true),
      sql`${chatInstallations.verifiedAt} <= clock_timestamp()`,
    ))
    .limit(1);
  if (installation) {
    return installation.origin;
  }

  // WhatsApp: the test Commerce routes by (whatsappEndpoints.ts), plus a number to link to.
  const [endpoint] = await db.select({ number: whatsappEndpoints.displayPhoneNumber })
    .from(whatsappEndpoints)
    .innerJoin(chatInstallations, and(
      eq(chatInstallations.organizationId, whatsappEndpoints.organizationId),
      eq(chatInstallations.id, whatsappEndpoints.installationId),
    ))
    .where(and(
      eq(whatsappEndpoints.organizationId, booking.organizationId),
      eq(whatsappEndpoints.installationId, issuance.origin.installationId),
      eq(whatsappEndpoints.active, true),
      eq(chatInstallations.channel, 'whatsapp'),
      eq(chatInstallations.enabled, true),
      sql`${chatInstallations.verifiedAt} <= clock_timestamp()`,
    ))
    .limit(1);
  return endpoint?.number ? `https://wa.me/${endpoint.number.slice(1)}` : null;
}

export async function GET(request: Request) {
  if (process.env.CHECKOUT_RETURN_LINK === '1') {
    try {
      const href = await destination(new URL(request.url).searchParams.get('r') ?? '');
      if (href) {
        return NextResponse.json({ href }, { headers });
      }
    } catch (error) {
      console.error('Checkout return lookup failed.', error instanceof Error ? error.name : 'unknown');
    }
  }
  return NextResponse.json({ error: 'not_found' }, { status: 404, headers });
}
