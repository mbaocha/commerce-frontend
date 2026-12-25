// Test support only: a process that starts the installed Sentry SDK the way the application does and
// handles WhatsApp-shaped traffic. Its envelopes go to the loopback DSN the test gives it.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

const load = createRequire(join(process.cwd(), 'package.json'));
const webhook = '/api/whatsapp/webhook/[appRef]';

// Edge: without sendDefaultPii the SDK leaves the request out of events, so what can carry the secrets
// there is what spans and breadcrumbs record.
async function edge() {
  Object.assign(globalThis, { AsyncLocalStorage });
  const { sentryOptions } = await import('./instrumentation');
  const sdk = load('./node_modules/@sentry/nextjs/build/cjs/edge/index.js');
  sdk.init(sentryOptions());
  const request = new Request(`http://localhost/api/whatsapp/webhook/main?${process.env.FIXTURE_QUERY}`, {
    headers: { 'x-hub-signature-256': process.env.FIXTURE_SIGNATURE! },
  });
  await sdk.wrapMiddlewareWithSentry(async () => {
    const target = `/api/whatsapp/webhook/main?${process.env.FIXTURE_QUERY}`;
    sdk.addBreadcrumb({ category: 'fetch', data: { url: target } });
    sdk.startSpan({ name: `GET ${target}`, attributes: { 'http.target': target, 'http.request.header.x_hub_signature_256': process.env.FIXTURE_SIGNATURE } }, () => {});
    throw new Error('edge failure');
  })(request).catch(() => {});
  await sdk.flush(5000);
}

async function node() {
  const { register } = await import('./instrumentation');
  await register();
  const Sentry = load('@sentry/nextjs');
  const http = load('node:http') as typeof import('node:http');
  const { createMetaClient } = await import('./services/whatsappMeta');
  const meta = createMetaClient({ baseUrl: process.env.FIXTURE_META_URL });

  let remaining = Number(process.env.FIXTURE_REQUESTS);
  const server = http.createServer(async (incoming, outgoing) => {
    let body = '';
    for await (const chunk of incoming) {
      body += chunk;
    }
    const handle = Sentry.wrapRouteHandlerWithSentry(async () => {
      console.warn('{"event":"fixture"}');
      const message = body ? JSON.parse(body) : null;
      if (message) {
        await meta.send({ address: { userId: message.from, waId: message.from }, text: message.text, credentialRef: 'wa-first', phoneNumberId: '1', deliveryId: 'delivery' });
      }
      // The span Next.js opens for a request carries its full target.
      Sentry.startSpan({ name: `${incoming.method} ${incoming.url}`, attributes: { 'http.target': incoming.url } }, () => {});
      Sentry.captureException(new Error(`failure in ${incoming.method}`));
    }, { method: incoming.method, parameterizedRoute: webhook, headers: new Headers(incoming.headers as Record<string, string>) });
    await handle();
    outgoing.end();
    remaining -= 1;
    if (!remaining) {
      // After the response, so that the request's own transaction has ended.
      setTimeout(async () => {
        await Sentry.flush(5000);
        server.close(() => process.exit(0));
        server.closeAllConnections();
      }, 500);
    }
  });
  server.listen(0, '127.0.0.1', () => process.stdout.write(`port ${(server.address() as AddressInfo).port}\n`));
}

(process.env.NEXT_RUNTIME === 'edge' ? edge() : node()).catch((error) => {
  process.stderr.write(`${error.stack}\n`);
  process.exit(1);
});
