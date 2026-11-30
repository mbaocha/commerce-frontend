import { ensureGlobalConfigLoaded } from '@/config/globalConfig';

// Ensure semantic global config is loaded once at startup
ensureGlobalConfigLoaded();

// Some server-bundled dependencies require self. Keep window absent so
// browser-only loaders such as Clerk's stay disabled on the server.
if (typeof globalThis.self === 'undefined') {
  Object.defineProperty(globalThis, 'self', { configurable: true, writable: true, value: globalThis });
}

export async function register() {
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
