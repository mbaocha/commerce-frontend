/// <reference types="vite/client" />

import { beforeEach, describe, expect, it, vi } from 'vitest';

const protectedWork = vi.hoisted(() => {
  vi.stubEnv('INTERNAL_API_SECRET', 'commerce-admission-test');
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_admission');
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'whsec_admission');
  return vi.fn(() => {
    throw new Error('Protected work invoked before admission');
  });
});
vi.mock('@/libs/DB', () => ({
  db: new Proxy({}, { get: () => protectedWork }),
}));
vi.mock('@/utils/embeddings', () => ({ embed: protectedWork }));

const routes = import.meta.glob('./**/route.ts');
const grants = [
  ['GET', 'availability/services'],
  ['GET', 'availability/staff'],
  ['POST', 'bookings'],
  ['POST', 'bookings/intent'],
  ['POST', 'bookings/exact-create/outcome'],
  ['POST', 'bookings/exact-create/quote'],
  ['GET', 'bookings/[bookingCode]'],
  ['POST', 'bookings/[bookingCode]/cancel'],
  ['POST', 'bookings/[bookingCode]/cancel/outcome'],
  ['GET', 'bookings/[bookingCode]/cancel/quote'],
  ['GET', 'bookings/[bookingCode]/cancellation-quote'],
  ['GET', 'bookings/[bookingCode]/payment-status'],
  ['GET', 'bookings/[bookingCode]/payment-url'],
  ['POST', 'bookings/[bookingCode]/payment-url'],
  ['POST', 'bookings/[bookingCode]/reschedule'],
  ['GET', 'bookings/[bookingCode]/reschedule/availability'],
  ['POST', 'bookings/[bookingCode]/reschedule/outcome'],
  ['POST', 'customers'],
  ['GET', 'customers/[customerId]/financial-summary'],
  ['POST', 'faq/retrieve'],
  ['POST', 'faq/media'],
  ['POST', 'chat/attachments/manifest'],
  ['POST', 'chat/attachments/bind'],
  ['GET', 'organizations/[organizationId]/bookings/search'],
  ['GET', 'organizations/[organizationId]/customers'],
  ['PATCH', 'organizations/[organizationId]/customers/[customerId]'],
  ['GET', 'organizations/[organizationId]/details'],
  ['GET', 'organizations/[organizationId]/speech'],

  ['GET', 'organizations/[organizationId]/services'],
  ['GET', 'organizations/[organizationId]/staff'],
];

type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>;

async function getHandler(method: string, route: string): Promise<Handler> {
  const load = routes[`./${route}/route.ts`];
  if (!load) {
    throw new Error(`Missing route ${route}`);
  }
  const handler = (await load() as Record<string, Handler>)[method];
  if (!handler) {
    throw new Error(`Missing ${method} on ${route}`);
  }
  return handler;
}

describe('Core-to-Commerce route admission', () => {
  it('keeps the retired Quick Answers endpoint absent', () => {
    expect(routes['./organizations/[organizationId]/faqs/route.ts']).toBeUndefined();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_admission');
    vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'whsec_admission');
    vi.stubEnv('INTERNAL_API_SECRET', 'commerce-admission-test');
  });

  it.each(grants)('rejects absent, invalid and wrong-relationship keys for %s %s before protected work', async (method, route) => {
    const handler = await getHandler(method!, route!);
    const pathname = route.replace(/\[[^\]]+\]/g, '7');
    const context = { params: Promise.resolve({ organizationId: '7', bookingCode: 'SYNTHETIC', customerId: '7' }) };
    for (const key of [undefined, '', 'incorrect', 'different-ingress-key', 'different-nlu-key', 'commerce-admission-test, commerce-admission-test']) {
      const headers = new Headers();
      if (key !== undefined) {
        headers.set('x-internal-service-key', key);
      }
      const response = await handler(new Request(`http://localhost/api/internal/${pathname}`, {
        method,
        headers,
        body: method === 'GET' ? undefined : '{}',
      }), context);

      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ data: null });
      expect(protectedWork).not.toHaveBeenCalled();
    }
    vi.stubEnv('INTERNAL_API_SECRET', '');
    const response = await handler(new Request(`http://localhost/api/internal/${pathname}`, { method }), context);

    expect(response.status).toBe(503);
    expect(protectedWork).not.toHaveBeenCalled();
  });
});

describe('retired internal methods', () => {
  const retired = [
    ['GET', 'availability/reservation'],
    ['GET', 'organizations/[organizationId]/room-types'],
    ['GET', 'organizations/[organizationId]/reservation'],
    ['GET', 'organizations/[organizationId]/extras'],
    ['GET', 'organizations/[organizationId]/bookings'],
    ['GET', 'organizations/[organizationId]/customers/[customerId]/bookings'],
    ['GET', 'staff/[staffId]'],
    ['POST', 'bookings/[bookingCode]/confirm'],
    ['GET', 'bookings/[bookingCode]/confirmation'],
    ['PATCH', 'bookings/[bookingCode]'],
  ];

  it.each(retired)('closes %s %s even to Core', async (method, route) => {
    vi.clearAllMocks();
    const handler = await getHandler(method!, route!);
    const request = new Request('http://localhost/api/internal/retired', {
      method,
      headers: { 'x-internal-service-key': 'commerce-admission-test' },
    });
    const result = await handler(request, { params: Promise.resolve({}) });

    expect(result.status).toBe(404);
    expect(protectedWork).not.toHaveBeenCalled();
  });
});
