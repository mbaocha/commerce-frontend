/// <reference types="vite/client" />

import { beforeEach, describe, expect, it, vi } from 'vitest';

// ADR-012 5D: the Core file callbacks that service-admission.test.ts does not list.
const protectedWork = vi.hoisted(() => vi.fn(() => {
  throw new Error('Protected work invoked before admission');
}));
vi.mock('@/libs/DB', () => ({
  db: new Proxy({}, { get: () => protectedWork }),
  connection: { query: protectedWork, connect: protectedWork },
}));

const routes = import.meta.glob('./chat/attachments/**/route.ts');
type Handler = (request: Request) => Promise<Response>;

describe('Core file callback admission', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.stubEnv('INTERNAL_API_SECRET', 'commerce-admission-test');
  });

  it.each(['content', 'state', 'hold', 'hold/bind', 'hold/release'])('rejects absent, wrong and unset keys for POST chat/attachments/%s before protected work', async (route) => {
    const load = routes[`./chat/attachments/${route}/route.ts`];

    expect(load, route).toBeDefined();

    const { POST } = await load!() as { POST: Handler };
    const call = (key?: string) => POST(new Request(`http://localhost/api/internal/chat/attachments/${route}`, {
      method: 'POST',
      headers: key === undefined ? {} : { 'x-internal-service-key': key },
      body: '{}',
    }));
    for (const key of [undefined, '', 'incorrect', 'different-ingress-key', 'different-nlu-key', 'commerce-admission-test, commerce-admission-test']) {
      expect((await call(key)).status, String(key)).toBe(401);
    }

    // The control: the right key passes admission and is refused only for its body.
    expect((await call('commerce-admission-test')).status).toBe(422);

    vi.stubEnv('INTERNAL_API_SECRET', '');

    expect((await call('commerce-admission-test')).status).toBe(503);
    expect(protectedWork).not.toHaveBeenCalled();
  });
});
