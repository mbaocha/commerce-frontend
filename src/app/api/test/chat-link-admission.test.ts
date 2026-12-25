import type { NextFetchEvent } from 'next/server';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@arcjet/next', () => ({ detectBot: () => null, request: vi.fn() }));
vi.mock('@clerk/nextjs/server', () => ({ clerkMiddleware: (handler: () => unknown) => () => handler(), createRouteMatcher: () => () => false }));
vi.mock('@/libs/Arcjet', () => ({ default: { withRule: () => ({ protect: async () => ({ isDenied: () => false }) }) } }));

// Imported per visit: whether Clerk is configured is read when the module loads.
async function visit() {
  vi.resetModules();
  const { default: proxy } = await import('@/middleware');
  return await proxy(new NextRequest('https://chat.example.org/chat/link'), {} as NextFetchEvent) as Response;
}

describe('verification link page admission', () => {
  beforeEach(() => {
    for (const [name, value] of Object.entries({
      ARCJET_KEY: '',
      CHAT_CHANNEL_LINKING: '1',
      CHAT_COMMERCE_ORIGIN: 'https://chat.example.org',
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: 'pk_test_fixture',
      CLERK_SECRET_KEY: 'sk_test_fixture',
    })) {
      vi.stubEnv(name, value);
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('serves the page unframed and unstored while linking is on', async () => {
    const response = await visit();

    expect(response?.status).not.toBe(404);
    expect(response?.headers.get('content-security-policy')).toContain('frame-ancestors \'none\'');
    expect(response?.headers.get('cache-control')).toBe('private, no-store');
    expect(response?.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it.each(['CHAT_CHANNEL_LINKING', 'CHAT_COMMERCE_ORIGIN', 'CLERK_SECRET_KEY'])('is not found without %s', async (name) => {
    vi.stubEnv(name, '');

    expect((await visit())?.status).toBe(404);
  });
});
