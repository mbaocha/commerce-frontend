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
]);

export default function middleware(
  request: NextRequest,
  event: NextFetchEvent,
) {
  const { pathname, search } = request.nextUrl;
  // Locale-aware redirect: /.../dashboard → /.../onboarding (but keep /dashboard-demo, /business-dashboard, and /organization-profile)
  // Note: Database check for onboarding completion is handled in dashboard page server component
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
  if (
    request.nextUrl.pathname.includes('/sign-in')
    || request.nextUrl.pathname.includes('/sign-up')
    || isProtectedRoute(request)
  ) {
    return clerkMiddleware(async (auth, req) => {
      if (isProtectedRoute(req)) {
        const locale
          = req.nextUrl.pathname.match(/(\/.*)\/dashboard/)?.at(1) ?? '';

        const signInUrl = new URL(`${locale}/sign-in`, req.url);

        await auth.protect({
          // `unauthenticatedUrl` is needed to avoid error: "Unable to find `next-intl` locale because the middleware didn't run on this request"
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

      // Avoid locale rewriting for API routes; just proceed after auth
      if (req.nextUrl.pathname.startsWith('/api/')) {
        return NextResponse.next();
      }

      return intlMiddleware(req);
    })(request, event);
  }

  return intlMiddleware(request);
}

export const config = {
  matcher: [
    '/((?!.+[\\.][\\w]+$|_next|monitoring|api).*)',
    '/',
    // Ensure Clerk wraps checkout session creation so auth() works
    '/api/stripe/create-checkout-session',
    '/:locale/api/stripe/create-checkout-session',
    // Explicitly include this API route so Clerk middleware runs
    '/api/payments/save-plan',
    '/:locale/api/payments/save-plan',
    '/api/onboarding/load',
    '/:locale/api/onboarding/load',
    '/api/stripe/cancel-subscription',
    '/:locale/api/stripe/cancel-subscription',
    // Stripe embedded onboarding - must be wrapped by Clerk
    '/api/stripe/embedded-onboarding',
    '/:locale/api/stripe/embedded-onboarding',
    // Test data seeding - must be wrapped by Clerk for auth
    '/api/test-data/seed',
    '/:locale/api/test-data/seed',
  ],
};

