import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  assertInternalServiceAuth,
  INTERNAL_SERVICE_KEY_HEADER,
  resetInternalAuthForTests,
  setInternalAuthSecretForTests,
} from '@/libs/internalAuth';

describe('assertInternalServiceAuth', () => {
  afterEach(() => {
    resetInternalAuthForTests();
    vi.unstubAllEnvs();
  });

  it('rejects when secret is not configured', async () => {
    vi.stubEnv('INTERNAL_API_SECRET', '');
    const response = assertInternalServiceAuth(new Request('http://localhost/api/internal/bookings/x'));

    expect(response?.status).toBe(503);
  });

  it('fails closed when the configured secret is null', async () => {
    setInternalAuthSecretForTests(null);
    const response = assertInternalServiceAuth(new Request('http://localhost/api/internal/bookings/x'));

    expect(response?.status).toBe(503);
  });

  it('rejects missing header when secret is configured', async () => {
    setInternalAuthSecretForTests('test-secret');
    const response = assertInternalServiceAuth(new Request('http://localhost/api/internal/bookings/x'));

    expect(response?.status).toBe(401);

    const body = await response!.json();

    expect(body.success).toBe(false);
  });

  it('accepts matching service key header', () => {
    setInternalAuthSecretForTests('test-secret');
    const response = assertInternalServiceAuth(
      new Request('http://localhost/api/internal/bookings/x', {
        headers: { [INTERNAL_SERVICE_KEY_HEADER]: 'test-secret' },
      }),
    );

    expect(response).toBeNull();
  });

  it('rejects wrong service key', () => {
    setInternalAuthSecretForTests('test-secret');
    const response = assertInternalServiceAuth(
      new Request('http://localhost/api/internal/bookings/x', {
        headers: { [INTERNAL_SERVICE_KEY_HEADER]: 'wrong' },
      }),
    );

    expect(response?.status).toBe(401);
  });
});
