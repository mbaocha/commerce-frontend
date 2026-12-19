import { createHash, timingSafeEqual } from 'node:crypto';

import { fail } from '@/libs/http/responses';

export const INTERNAL_SERVICE_KEY_HEADER = 'x-internal-service-key';

/** Test seam: when set (including empty string), overrides env secret resolution. */
let testSecretOverride: string | null | undefined;

export function setInternalAuthSecretForTests(secret: string | null) {
  testSecretOverride = secret;
}

export function resetInternalAuthForTests() {
  testSecretOverride = undefined;
}

function resolveConfiguredSecret(): string | null {
  if (testSecretOverride !== undefined) {
    return testSecretOverride;
  }
  const fromEnv = process.env.INTERNAL_API_SECRET;
  if (typeof fromEnv === 'string' && fromEnv !== process.env.COMMERCE_TO_CORE_CHAT_KEY && /^[\x21-\x2B\x2D-\x7E]+$/.test(fromEnv)) {
    return fromEnv;
  }
  return null;
}

function secretsEqual(provided: string, expected: string): boolean {
  const a = createHash('sha256').update(provided).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

export function trustedServiceHeader(header: string | string[] | undefined) {
  const secret = resolveConfiguredSecret();
  return !!secret && typeof header === 'string' && secretsEqual(header, secret);
}

/**
 * Server-to-server auth for Core-facing `/api/internal` booking routes.
 * Trust comes only from the configured secret header — never from body/query.
 * Production fails closed when the secret is missing or the header is invalid.
 */
export function assertInternalServiceAuth(request: Request): Response | null {
  const configured = resolveConfiguredSecret();
  const provided = request.headers.get(INTERNAL_SERVICE_KEY_HEADER);

  if (!configured) {
    return fail('Internal service authentication is not configured.', 503);
  }

  if (!provided || !secretsEqual(provided, configured)) {
    return fail('Unauthorized', 401);
  }

  return null;
}
