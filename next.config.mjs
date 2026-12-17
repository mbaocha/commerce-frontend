import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import withBundleAnalyzer from '@next/bundle-analyzer';
import { withSentryConfig } from '@sentry/nextjs';
import createJiti from 'jiti';
import withNextIntl from 'next-intl/plugin';

import { stripeKey } from './src/libs/stripeMode.mjs';

const jiti = createJiti(fileURLToPath(import.meta.url));

jiti('./src/libs/Env');
stripeKey();
if (process.env.NODE_ENV !== 'production' && process.env.STRIPE_MODE !== 'test') {
  throw new Error('Commerce development requires Stripe test mode');
}

// Use standard relative path - should work with both webpack and Turbopack
const withNextIntlConfig = withNextIntl();

// Get the project root directory to fix the lockfile warning
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const projectRoot = resolve(__dirname);

const bundleAnalyzer = withBundleAnalyzer({
  enabled: process.env.ANALYZE === 'true',
});

/** @type {import('next').NextConfig} */
export default withSentryConfig(
  bundleAnalyzer(
    withNextIntlConfig({
      poweredByHeader: false,
      // Avoid double-invocation of effects and mounts in development
      // See: https://react.dev/reference/react/StrictMode#fixing-bugs-found-by-double-rendering-in-development
      reactStrictMode: process.env.NODE_ENV === 'production',
      // Fix workspace root detection warning by explicitly setting the root
      outputFileTracingRoot: projectRoot,
      serverExternalPackages: ['@electric-sql/pglite', '@xenova/transformers', 'mammoth'],
      experimental: {
        // Optimize compilation
        optimizePackageImports: ['lucide-react', '@radix-ui/react-icons'],
        // Removed turbo key as it's invalid in Next.js 16
      },
      // Improve hot reload on Windows
      webpack: (config, { dev, isServer }) => {
        // Note: Polyfills are handled in instrumentation.ts to avoid breaking vendor bundles
        // The BannerPlugin approach was causing "exports is not defined" errors

        // Fix "exports is not defined" error - ensure proper module resolution
        if (isServer) {
          config.resolve = {
            ...config.resolve,
            extensionAlias: {
              '.js': ['.ts', '.tsx', '.js', '.jsx'],
            },
          };
        }

        if (dev && process.env.COMMERCE_WEBPACK_POLL === '1') {
          config.watchOptions = {
            ...config.watchOptions,
            poll: 1000,
            aggregateTimeout: 300,
          };
          // Remove aggressive splitChunks to avoid CommonJS/ESM conflicts
          // config.optimization = {
          //   ...config.optimization,
          //   splitChunks: {
          //     chunks: 'all',
          //     cacheGroups: {
          //       vendor: {
          //         test: /[\\/]node_modules[\\/]/,
          //         name: 'vendors',
          //         chunks: 'all',
          //       },
          //     },
          //   },
          // };
        }
        return config;
      },
    }),
  ),
  {
    // For all available options, see:
    // https://github.com/getsentry/sentry-webpack-plugin#options
    // FIXME: Add your Sentry organization and project names
    org: 'nextjs-boilerplate-org',
    project: 'nextjs-boilerplate',

    // Only print logs for uploading source maps in CI
    silent: !process.env.CI,

    // For all available options, see:
    // https://docs.sentry.io/platforms/javascript/guides/nextjs/manual-setup/

    // Upload a larger set of source maps for prettier stack traces (increases build time)
    widenClientFileUpload: true,

    // Route browser requests to Sentry through a Next.js rewrite to circumvent ad-blockers.
    // This can increase your server load as well as your hosting bill.
    // Note: Check that the configured route will not match with your Next.js middleware, otherwise reporting of client-
    // side errors will fail.
    tunnelRoute: '/monitoring',

    // Hides source maps from generated client bundles
    hideSourceMaps: true,

    // Automatically tree-shake Sentry logger statements to reduce bundle size
    disableLogger: true,

    // Enables automatic instrumentation of Vercel Cron Monitors. (Does not yet work with App Router route handlers.)
    // See the following for more information:
    // https://docs.sentry.io/product/crons/
    // https://vercel.com/docs/cron-jobs
    automaticVercelMonitors: true,

    // Disable Sentry telemetry
    telemetry: false,
  },
);
