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
  if (typeof fromEnv === 'string' && fromEnv.length > 0) {
    return fromEnv;
  }
  return null;
}

function isProductionRuntime(): boolean {
  return process.env.NODE_ENV === 'production';
}

function secretsEqual(provided: string, expected: string): boolean {
  const a = createHash('sha256').update(provided).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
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
    if (isProductionRuntime()) {
      return fail('Internal service authentication is not configured.', 503);
    }
    // Non-production: allow only when an explicit test seam set null AND tests
    // opt into open mode by setting override to null with NODE_ENV=test, or
    // when a secret is simply unset in local/dev — still require header match
    // when a secret exists. Unset secret in development rejects to avoid
    // accidental open Core surfaces; tests must call setInternalAuthSecretForTests.
    if (testSecretOverride === null) {
      return null;
    }
    return fail('Internal service authentication is not configured.', 503);
  }

  if (!provided || !secretsEqual(provided, configured)) {
    return fail('Unauthorized', 401);
  }

  return null;
}
