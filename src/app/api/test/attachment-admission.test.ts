import { type NextFetchEvent, NextRequest } from 'next/server';
import { afterEach, expect, it, vi } from 'vitest';

import middleware from '@/middleware';

// ADR-012 5D: what the middleware refuses around the Phase 5 routes, and the staff document route.
const event = {} as NextFetchEvent;
const attachmentRoutes = ['manifest', 'bind', 'content', 'state', 'hold', 'hold/bind', 'hold/release'];

afterEach(() => vi.unstubAllEnvs());

const status = async (method: string, pathname: string) =>
  (await middleware(new NextRequest(`http://localhost${pathname}`, { method }), event))?.status;

it('admits only POST on each attachment route and no path beside them', async () => {
  for (const route of attachmentRoutes) {
    for (const method of ['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE']) {
      expect(await status(method, `/api/internal/chat/attachments/${route}`), `${method} ${route}`).toBe(404);
    }

    expect(await status('POST', `/api/internal/chat/attachments/${route}/extra`), route).toBe(404);
  }

  for (const pathname of ['/api/internal/chat/attachments', '/api/internal/chat/attachments/unknown', '/api/internal/chat/attachments/hold/unknown', '/fr/api/internal/chat/attachments/unknown']) {
    expect(await status('POST', pathname), pathname).toBe(404);
  }
});

it('admits the booking create Core sends', async () => {
  const result = await middleware(new NextRequest('http://localhost/api/internal/bookings', { method: 'POST' }), event);

  expect(result?.headers.get('x-middleware-next')).toBe('1');
});

it('runs Clerk for the staff document route and passes it to its handler without a redirect', async () => {
  vi.stubEnv('CLERK_SECRET_KEY', 'sk_test_middleware');
  vi.stubEnv('NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY', 'pk_test_middleware');
  const protect = vi.fn();
  const session = Object.assign(vi.fn(async () => ({ userId: null, orgId: null })), { protect });
  const clerk = vi.fn((handler: (auth: typeof session, request: NextRequest) => unknown) => (request: NextRequest) => handler(session, request));
  // isClerkConfigured is read at module load, so the middleware is imported after the stubs.
  vi.resetModules();
  vi.doMock('@clerk/nextjs/server', async importOriginal => ({
    ...await importOriginal<typeof import('@clerk/nextjs/server')>(),
    clerkMiddleware: clerk,
  }));
  try {
    const { default: handle, config } = await import('@/middleware');
    const { unstable_doesMiddlewareMatch: matches } = await import('next/experimental/testing/server');

    expect(matches({ config, url: '/api/booking-documents' })).toBe(true);

    const result = await handle(new NextRequest('http://localhost/api/booking-documents', { method: 'POST' }), event);

    // Without the middleware run, the handler's `auth()` would have no session to read.
    expect(clerk).toHaveBeenCalledTimes(1);
    expect(protect).not.toHaveBeenCalled();
    expect(result?.headers.get('x-middleware-next')).toBe('1');
    expect(result?.headers.get('location')).toBeNull();
    expect(result?.headers.get('x-middleware-rewrite')).toBeNull();
  } finally {
    vi.doUnmock('@clerk/nextjs/server');
    vi.resetModules();
  }
});
