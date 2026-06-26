import { clerkMiddleware, createRouteMatcher } from '@clerk/nextjs/server';
import {
  type NextFetchEvent,
  type NextRequest,
  NextResponse,
} from 'next/server';
import createMiddleware from 'next-intl/middleware';

import { AllLocales, AppConfig } from './utils/AppConfig';

const intlMiddleware = createMiddleware({
  locales: AllLocales,
  localePrefix: AppConfig.localePrefix,
  defaultLocale: AppConfig.defaultLocale,
});

// Check if Clerk is properly configured to avoid hangs during compilation
const isClerkConfigured = Boolean(
  process.env.CLERK_SECRET_KEY && process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY,
);

const isProtectedRoute = createRouteMatcher([
  '/dashboard(.*)',
  '/:locale/dashboard(.*)',
  '/dashboard-demo(.*)',
  '/:locale/dashboard-demo(.*)',
  '/business-dashboard(.*)',
  '/:locale/business-dashboard(.*)',
  '/onboarding(.*)',
  '/:locale/onboarding(.*)',
  '/api/onboarding(.*)',
  '/:locale/api/onboarding(.*)',
  '/api/payments/save-plan',
  '/:locale/api/payments/save-plan',
  '/api/stripe(.*)',
  '/:locale/api/stripe(.*)',
  '/api/test-data(.*)',
  '/:locale/api/test-data(.*)',
  '/api/internal(.*)', // Include internal API routes
  '/:locale/api/internal(.*)',
]);

export default function middleware(
  request: NextRequest,
  event: NextFetchEvent,
) {
  const { pathname, search } = request.nextUrl;
  if (pathname.includes('/dashboard')
    && !pathname.includes('/dashboard-demo')
    && !pathname.includes('/business-dashboard')
    && !pathname.includes('/dashboard/organization-profile')
    && !pathname.includes('/dashboard/user-profile')) {
    const redirected = pathname.replace('/dashboard', '/onboarding');
    if (redirected !== pathname) {
      const url = new URL(request.url);
      url.pathname = redirected;
      url.search = search;
      return NextResponse.redirect(url, 308);
    }
  }
  // Check if route needs Clerk authentication (protected routes or internal API routes)
  // Note: sign-in and sign-up routes should NOT require auth - they're used to authenticate
  const needsAuth = isProtectedRoute(request)
    || request.nextUrl.pathname.startsWith('/api/internal');

  // Always run Clerk middleware for sign-in/sign-up routes and protected routes
  // This allows Clerk to handle authentication flows properly
  const shouldRunClerkMiddleware = isClerkConfigured && (
    needsAuth
    || request.nextUrl.pathname.includes('/sign-in')
    || request.nextUrl.pathname.includes('/sign-up')
    || request.nextUrl.pathname.startsWith('/api/auth')
  );

  if (shouldRunClerkMiddleware) {
    return clerkMiddleware(async (auth, req) => {
      // Only call auth.protect() for protected routes that are NOT internal API routes
      // Internal API routes should handle their own authentication logic without redirecting
      // Sign-in/sign-up routes should NOT be protected
      const isInternalApiRoute = req.nextUrl.pathname.startsWith('/api/internal');
      const isAuthRoute = req.nextUrl.pathname.includes('/sign-in')
        || req.nextUrl.pathname.includes('/sign-up')
        || req.nextUrl.pathname.startsWith('/api/auth');
      
      if (isProtectedRoute(req) && !isInternalApiRoute && !isAuthRoute) {
        const locale
          = req.nextUrl.pathname.match(/(\/.*)\/dashboard/)?.at(1) ?? '';

        const signInUrl = new URL(`${locale}/sign-in`, req.url);

        await auth.protect({
          unauthenticatedUrl: signInUrl.toString(),
        });
      }

      const authObj = await auth();

      if (
        authObj.userId
        && !authObj.orgId
        && req.nextUrl.pathname.includes('/dashboard')
        && !req.nextUrl.pathname.includes('/business-dashboard')
        && !req.nextUrl.pathname.includes('/dashboard-demo')
        && !req.nextUrl.pathname.endsWith('/organization-selection')
      ) {
        const orgSelection = new URL(
          '/onboarding/organization-selection',
          req.url,
        );

        return NextResponse.redirect(orgSelection);
      }

      // Allow Clerk API routes to pass through without i18n middleware
      if (req.nextUrl.pathname.startsWith('/api/auth')) {
        return NextResponse.next();
      }

      // Internal API routes need auth but don't need i18n middleware
      if (req.nextUrl.pathname.startsWith('/api/internal')) {
        return NextResponse.next();
      }

      if (req.nextUrl.pathname.startsWith('/api/')) {
        return NextResponse.next();
      }

      return intlMiddleware(req);
    })(request, event);
  }

  // If Clerk is not configured but auth is needed, log warning and continue
  if (needsAuth && !isClerkConfigured) {
    console.warn(
      '[Middleware] Clerk not configured. Skipping authentication. Set CLERK_SECRET_KEY and NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY environment variables.',
    );
  }

  return intlMiddleware(request);
}

export const config = {
  matcher: [
    '/((?!.+[\\.][\\w]+$|_next|monitoring|api).*)',
    '/',
    '/api/auth(.*)', // Allow Clerk API routes
    '/api/internal(.*)', // Include internal API routes for Clerk auth
    '/:locale/api/internal(.*)', // Include localized internal API routes
    '/api/stripe/create-checkout-session',
    '/:locale/api/stripe/create-checkout-session',
    '/api/payments/save-plan',
    '/:locale/api/payments/save-plan',
    '/api/onboarding/load',
    '/:locale/api/onboarding/load',
    '/api/stripe/cancel-subscription',
    '/:locale/api/stripe/cancel-subscription',
    '/api/stripe/embedded-onboarding',
    '/:locale/api/stripe/embedded-onboarding',
    '/api/test-data/seed',
    '/:locale/api/test-data/seed',
  ],
};
