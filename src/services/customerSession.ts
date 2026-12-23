import { verifyToken } from '@clerk/nextjs/server';

import { commerceOrigin } from './chatEmbed';

// Networkless Clerk session-JWT verification for the customer widget (ADR-011 D05-A, D05-A.1).
// Fails closed: a missing CLERK_JWT_KEY, a missing commerce origin, any verification
// error, or a token with any active organization (a business account) all yield null.
// Business accounts never authenticate as customers.
export type CustomerIdentity = {
  issuer: 'clerk';
  subject: string;
  session: string;
  expiresAt: number; // ms epoch, from the token's exp claim
};

export function customerModeConfigured() {
  return Boolean(process.env.CLERK_JWT_KEY && commerceOrigin()
    && process.env.CUSTOMER_IDENTITY_KEY_ID && process.env.CUSTOMER_IDENTITY_DIGEST_KEY);
}

export async function verifyCustomerToken(token: unknown): Promise<CustomerIdentity | null> {
  const jwtKey = process.env.CLERK_JWT_KEY;
  const origin = commerceOrigin();
  if (typeof token !== 'string' || !token || !jwtKey || !origin) {
    return null;
  }
  try {
    const claims = await verifyToken(token, { jwtKey, authorizedParties: [origin] });
    const org = (claims as { o?: { id?: string }; org_id?: string }).o?.id
      ?? (claims as { org_id?: string }).org_id;
    if (org) {
      return null;
    }
    const { sub, sid, exp } = claims as { sub?: string; sid?: string; exp?: number };
    if (!sub || !sid || typeof exp !== 'number') {
      return null;
    }
    return { issuer: 'clerk', subject: sub, session: sid, expiresAt: exp * 1000 };
  } catch {
    return null;
  }
}
