import { ensureGlobalConfigLoaded } from '@/config/globalConfig';
import { signals } from '@/libs/operations';

// Ensure semantic global config is loaded once at startup
ensureGlobalConfigLoaded();

// Some server-bundled dependencies require self. Keep window absent so
// browser-only loaders such as Clerk's stay disabled on the server.
if (typeof globalThis.self === 'undefined') {
  Object.defineProperty(globalThis, 'self', { configurable: true, writable: true, value: globalThis });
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

  if (process.env.NEXT_RUNTIME === 'nodejs') {
    // Node.js Sentry configuration
    Sentry.init({
      // Sentry DSN
      dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,

      // Enable Spotlight in development
      spotlight: process.env.NODE_ENV === 'development',

      // Adjust this value in production, or use tracesSampler for greater control
      tracesSampleRate: 1,

      // Setting this option to true will print useful information to the console while you're setting up Sentry.
      debug: false,

      // Ensure we're running in server context
      environment: process.env.NODE_ENV,
    });
  }

  if (process.env.NEXT_RUNTIME === 'edge') {
    // Edge Sentry configuration
    Sentry.init({
      // Sentry DSN
      dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,

      // Enable Spotlight in development
      spotlight: process.env.NODE_ENV === 'development',

      // Adjust this value in production, or use tracesSampler for greater control
      tracesSampleRate: 1,

      // Setting this option to true will print useful information to the console while you're setting up Sentry.
      debug: false,

      // Ensure we're running in edge context
      environment: process.env.NODE_ENV,
    });
  }
}
