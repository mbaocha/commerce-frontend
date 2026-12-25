import { ensureGlobalConfigLoaded } from '@/config/globalConfig';
import { signals } from '@/libs/operations';

// Ensure semantic global config is loaded once at startup
ensureGlobalConfigLoaded();

// Some server-bundled dependencies require self. Keep window absent so
// browser-only loaders such as Clerk's stay disabled on the server.
if (typeof globalThis.self === 'undefined') {
  Object.defineProperty(globalThis, 'self', { configurable: true, writable: true, value: globalThis });
}

// WhatsApp webhook secrets must not leave in Sentry events or spans: the verify token Meta sends in
// the query, and the request signature header. Nothing else is changed.
const verifyToken = /(hub(?:\.|%2e)verify_token=)[^&#\s"']*/giu;
const secretName = /hub[._-](?:verify[._-]token|signature)/iu;

// A copy: the SDK still shares some of an event's objects, such as request headers, with the request.
function withoutWhatsappSecrets(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(verifyToken, '$1[Filtered]');
  }
  if (Array.isArray(value)) {
    return value.length === 2 && typeof value[0] === 'string' && secretName.test(value[0])
      ? [value[0], '[Filtered]']
      : value.map(withoutWhatsappSecrets);
  }
  if (value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    return Object.fromEntries(Object.entries(value).map(([name, item]) =>
      [name, secretName.test(name) ? '[Filtered]' : withoutWhatsappSecrets(item)]));
  }
  return value;
}

const scrub = <T>(event: T) => withoutWhatsappSecrets(event) as T;

// The same for the Node.js and edge runtimes.
export function sentryOptions() {
  return {
    // Sentry DSN
    dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,

    // Enable Spotlight in development
    spotlight: process.env.NODE_ENV === 'development',

    // Adjust this value in production, or use tracesSampler for greater control
    tracesSampleRate: 1,

    // Setting this option to true will print useful information to the console while you're setting up Sentry.
    debug: false,

    environment: process.env.NODE_ENV,

    // Errors and transactions, which carry the spans.
    beforeSend: scrub,
    beforeSendTransaction: scrub,
  };
}

export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs' && process.env.DC_OTLP_ENDPOINT) {
    // Keep free-form legacy console output out of the monitoring profile.
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      globalThis.console[method] = () => {
        try {
          signals.dcSignal?.('application', method === 'error' ? 'error' : method === 'warn' ? 'warning' : 'info');
        } catch {}
      };
    }
    try {
      (await import('./libs/telemetry')).registerTelemetry();
    } catch {
      process.stderr.write('{"event":"telemetry.unavailable"}\n');
    }
    return;
  }
  // Only initialize Sentry if we have a DSN configured
  if (!process.env.NEXT_PUBLIC_SENTRY_DSN) {
    return;
  }

  // Dynamic import to avoid loading Sentry in incompatible contexts
  const Sentry = await import('@sentry/nextjs');

  if (process.env.NEXT_RUNTIME === 'nodejs' || process.env.NEXT_RUNTIME === 'edge') {
    Sentry.init(sentryOptions());
  }
}
