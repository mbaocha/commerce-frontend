import { unstable_doesMiddlewareMatch as matches } from 'next/experimental/testing/server';
import { type NextFetchEvent, NextRequest } from 'next/server';
import { expect, it, vi } from 'vitest';

import middleware, { config } from '@/middleware';

import { POST } from '../whatsapp/webhook/[appRef]/route';

// ADR-012 Phase 6 integration: the 5D admission rules against the WhatsApp webhook route.
const { ingest } = vi.hoisted(() => ({ ingest: vi.fn() }));
vi.mock('@/services/whatsappIngress', () => ({ ingest }));
vi.mock('@/services/whatsappSecrets', () => ({
  appSecrets: vi.fn(async () => ({ appSecrets: ['app-secret'], verifyToken: 'verify-token' })),
  signal: vi.fn(),
}));

it('keeps the webhook outside the middleware, so Clerk never runs for it', () => {
  expect(matches({ config, url: '/api/whatsapp/webhook/main' })).toBe(false);
  // Control: the matcher does select an internal route.
  expect(matches({ config, url: '/api/internal/chat/attachments/content' })).toBe(true);
});

it('serves no webhook beside the internal routes', async () => {
  for (const pathname of ['/api/internal/whatsapp/webhook/main', '/api/internal/chat/attachments/whatsapp']) {
    const result = await middleware(new NextRequest(`http://localhost${pathname}`, { method: 'POST' }), {} as NextFetchEvent);

    expect(result?.status, pathname).toBe(404);
  }
});

it('does not take the internal service key in place of a signature', async () => {
  vi.stubEnv('INTERNAL_API_SECRET', 'commerce-admission-test');
  const response = await POST(new Request('http://localhost/api/whatsapp/webhook/main', {
    method: 'POST',
    headers: { 'x-internal-service-key': 'commerce-admission-test' },
    body: '{"object":"whatsapp_business_account","entry":[]}',
  }), { params: Promise.resolve({ appRef: 'main' }) });

  expect(response.status).toBe(401);
  expect(ingest).not.toHaveBeenCalled();

  vi.unstubAllEnvs();
});
