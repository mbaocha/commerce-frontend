import { ensureGlobalConfigLoaded } from '@/config/globalConfig';

// Ensure semantic global config is loaded once at startup
ensureGlobalConfigLoaded();

// Polyfill browser globals in Node.js context (must be at top level)
// This prevents "self is not defined" and "window.location is undefined" errors
if (typeof global !== 'undefined') {
  if (typeof (global as any).self === 'undefined') {
    (global as any).self = global;
  }
  if (typeof (global as any).window === 'undefined') {
    (global as any).window = global;
    // Polyfill window.location for dependencies that access it (e.g., Sentry)
    if (typeof (global as any).window.location === 'undefined') {
      (global as any).window.location = {
        protocol: 'https:',
        host: 'localhost',
        hostname: 'localhost',
        port: '',
        pathname: '/',
        search: '',
        hash: '',
        href: 'https://localhost/',
        origin: 'https://localhost',
      };
    }
  }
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
