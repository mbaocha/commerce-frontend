import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';

import { expect, it, vi } from 'vitest';

import { GET } from '@/app/api/internal/availability/services/route';

import { registerTelemetry, serviceIdentity } from './telemetry';

vi.mock('@/services/serviceAvailability', () => ({
  findAvailableServiceSlots: vi.fn(async () => ({ data: { available_slots: [] } })),
}));
vi.mock('@/utils/whatsapp-formatting', () => ({}));

it('does not start an exporter with invalid configuration', () => {
  vi.stubEnv('DC_OTLP_ENDPOINT', 'https://untrusted.invalid');

  expect(registerTelemetry()).toBeUndefined();

  vi.unstubAllEnvs();
});

it('does not forward untrusted deployment labels', () => {
  vi.stubEnv('DC_SERVICE_IMAGE', 'secret');
  vi.stubEnv('DC_RELEASE_ID', 'secret');
  vi.stubEnv('DC_ENVIRONMENT', 'secret');

  expect(serviceIdentity()).toEqual({ 'service.name': 'commerce' });

  vi.unstubAllEnvs();
});

// Opt-in cross-repository fixture. The driver supplies ephemeral TLS and
// stops this listener after checking the real availability route.
it.skipIf(!process.env.ADR009_FIXTURE)('serves an isolated availability read', async () => {
  const dir = process.env.ADR009_FIXTURE!;
  const flush = registerTelemetry();
  const server = createServer({
    key: readFileSync(`${dir}/run/collector/key.pem`),
    cert: readFileSync(`${dir}/loop.pem`),
  }, async (req, res) => {
    const response = await GET(new Request(`https://localhost${req.url}`, {
      headers: req.headers as Record<string, string>,
    }));
    res.writeHead(response.status, { 'Content-Type': 'application/json' });
    res.end(await response.text());
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Missing listener');
  }
  writeFileSync(`${dir}/port`, String(address.port));
  try {
    for (let n = 0; n < 750 && !existsSync(`${dir}/done`); n++) {
      await delay(200);
    }
    if (flush) {
      await flush();
    }
  } finally {
    server.close();
  }
}, 160000);
