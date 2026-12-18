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
