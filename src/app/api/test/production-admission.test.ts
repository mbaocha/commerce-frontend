import { type NextFetchEvent, NextRequest } from 'next/server';
import { afterEach, expect, it, vi } from 'vitest';

import { seedTestAppointmentData } from '@/app/actions/seed-test-data';
import middleware from '@/middleware';

import { GET, POST } from './route';

const protectedWork = vi.hoisted(() => vi.fn());
vi.mock('@/libs/DB', () => ({ db: { select: protectedWork, insert: protectedWork } }));
vi.mock('@clerk/nextjs/server', async importOriginal => ({
  ...await importOriginal<typeof import('@clerk/nextjs/server')>(),
  auth: protectedWork,
}));

afterEach(() => vi.unstubAllEnvs());

it('disables Commerce development diagnostics and the seed action in production', async () => {
  vi.stubEnv('NODE_ENV', 'production');

  expect((await GET()).status).toBe(404);
  expect((await POST()).status).toBe(404);
  expect(await seedTestAppointmentData()).toMatchObject({ success: false });

  for (const pathname of ['/test', '/fr/config-test', '/dashboard-preview', '/fr/dashboard-demo']) {
    const result = await middleware(new NextRequest(`http://localhost${pathname}`), {} as NextFetchEvent);

    expect(result?.status).toBe(404);
  }

  expect(protectedWork).not.toHaveBeenCalled();
});

it('passes classified service and signed methods to their handlers and denies other internal routes', async () => {
  const event = {} as NextFetchEvent;
  for (const [method, pathname] of [
    ['GET', '/api/internal/organizations/7/details'],
    ['GET', '/api/internal/organizations/7/speech'],
    ['HEAD', '/api/internal/organizations/7/speech'],
    ['POST', '/api/internal/faq/media'],
    ['POST', '/api/internal/payments/webhook'],
    ...['manifest', 'bind', 'content', 'state', 'hold', 'hold/bind', 'hold/release']
      .map(route => ['POST', `/api/internal/chat/attachments/${route}`]),
    ['POST', '/api/internal/bookings/exact-create/quote'],
    ['POST', '/api/internal/bookings/intent'],
    ['HEAD', '/api/internal/availability/services'],
  ] as const) {
    const result = await middleware(new NextRequest(`http://localhost${pathname}`, { method }), event);

    expect(result?.headers.get('x-middleware-next')).toBe('1');
  }
  for (const [method, pathname] of [
    ['POST', '/api/internal/unknown'],
    ['GET', '/api/internal/bookings/exact-create/quote'],
    ['POST', '/api/internal/organizations/7/speech'],
    ['GET', '/api/internal/organizations/7/speech-extra'],
    ['GET', '/api/internal/faq/media'],
    ['POST', '/api/internal/faq/media/other'],
    ['POST', '/api/internal/bookings/exact-create/unknown'],
    ['POST', '/fr/api/internal/unknown'],
    ['DELETE', '/api/internal/customers'],
    ['PATCH', '/api/internal/bookings/fixture'],
  ] as const) {
    const result = await middleware(new NextRequest(`http://localhost${pathname}`, { method }), event);

    expect(result?.status).toBe(404);
  }
});

// W10a (SEC-16 G7): middleware classification of the staff dashboard, its server actions and the chat routes.
it('protects dashboard pages, leaves server actions to their own auth, keeps /api/chat outside the matcher and gates /chat framing', async () => {
  vi.stubEnv('CLERK_SECRET_KEY', 'sk_test_middleware');
  vi.stubEnv('NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY', 'pk_test_middleware');
  vi.stubEnv('CHAT_INSTALL_ORIGINS', 'https://shop.example.com,https://commerce.example.com');
  vi.stubEnv('CHAT_COMMERCE_ORIGIN', 'https://commerce.example.com');
  const protect = vi.fn();
  const session = Object.assign(vi.fn(async () => ({ userId: null, orgId: null })), { protect });
  // isClerkConfigured is read at module load, so the middleware is imported after the stubs.
  vi.resetModules();
  vi.doMock('@clerk/nextjs/server', async importOriginal => ({
    ...await importOriginal<typeof import('@clerk/nextjs/server')>(),
    clerkMiddleware: (handler: (auth: typeof session, request: NextRequest) => unknown) => (request: NextRequest) => handler(session, request),
  }));
  const { default: handle, config } = await import('@/middleware');
  const { unstable_doesMiddlewareMatch: matches } = await import('next/experimental/testing/server');
  const event = {} as NextFetchEvent;

  for (const [pathname, signIn] of [['/business-dashboard/conversations', 'http://localhost/sign-in'], ['/fr/business-dashboard/conversations', 'http://localhost/fr/sign-in']] as const) {
    protect.mockClear();
    const result = await handle(new NextRequest(`http://localhost${pathname}`), event);

    expect(protect, pathname).toHaveBeenCalledTimes(1);
    // Security property: every dashboard page is protected and unauthenticated users go to a same-origin sign-in.
    // The French locale prefix is lost (backlog W10a-D1); the localized URL is pinned by the it.fails test below.
    expect(protect, pathname).toHaveBeenCalledWith({ unauthenticatedUrl: pathname.startsWith('/fr/') ? expect.stringMatching(/^http:\/\/localhost\/(?:fr\/)?sign-in$/) : signIn });
    expect(result?.headers.get('location'), pathname).toBeNull();
  }

  protect.mockClear();
  const action = { method: 'POST', headers: { 'next-action': 'a'.repeat(40) } };
  const rewritten = await handle(new NextRequest('http://localhost/business-dashboard/conversations', action), event);
  const localized = await handle(new NextRequest('http://localhost/fr/business-dashboard/conversations', action), event);

  expect(protect).not.toHaveBeenCalled();
  expect(rewritten?.status).toBe(200);
  expect(rewritten?.headers.get('location')).toBeNull();
  expect(rewritten?.headers.get('x-middleware-rewrite')).toBe('http://localhost/en/business-dashboard/conversations');
  expect(localized?.status).toBe(200);
  expect(localized?.headers.get('location')).toBeNull();
  expect(localized?.headers.get('x-middleware-next')).toBe('1');

  expect(matches({ config, url: '/api/chat' })).toBe(false);
  expect(matches({ config, url: '/api/chat?origin=https://shop.example.com' })).toBe(false);

  for (const url of ['/chat', '/business-dashboard/conversations', '/fr/business-dashboard/conversations']) {
    expect(matches({ config, url }), url).toBe(true);
  }

  for (const query of ['', '?origin=https://other.example.com', '?origin=https://commerce.example.com', '?origin=http://shop.example.com']) {
    expect((await handle(new NextRequest(`http://localhost/chat${query}`), event))?.status, query).toBe(404);
  }

  const framed = await handle(new NextRequest('http://localhost/chat?origin=https://shop.example.com'), event);

  expect(framed?.status).toBe(200);
  expect(framed?.headers.get('content-security-policy')).toBe('frame-ancestors https://shop.example.com; object-src \'none\'; base-uri \'none\'');

  vi.doUnmock('@clerk/nextjs/server');
  vi.resetModules();
});

// Known defect W10a-D1 (route F, UX only): middleware.ts:235 matches '/dashboard' but not '-dashboard', so a localized
// business-dashboard page sends unauthenticated users to the default-locale sign-in. Remove .fails when fixed.
it.fails('sends unauthenticated users on a localized business-dashboard page to the localized sign-in', async () => {
  vi.stubEnv('CLERK_SECRET_KEY', 'sk_test_middleware');
  vi.stubEnv('NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY', 'pk_test_middleware');
  const protect = vi.fn();
  const session = Object.assign(vi.fn(async () => ({ userId: null, orgId: null })), { protect });
  vi.resetModules();
  vi.doMock('@clerk/nextjs/server', async importOriginal => ({
    ...await importOriginal<typeof import('@clerk/nextjs/server')>(),
    clerkMiddleware: (handler: (auth: typeof session, request: NextRequest) => unknown) => (request: NextRequest) => handler(session, request),
  }));
  try {
    const { default: handle } = await import('@/middleware');
    await handle(new NextRequest('http://localhost/fr/business-dashboard/conversations'), {} as NextFetchEvent);

    expect(protect).toHaveBeenCalledWith({ unauthenticatedUrl: 'http://localhost/fr/sign-in' });
  } finally {
    vi.doUnmock('@clerk/nextjs/server');
    vi.resetModules();
  }
});
