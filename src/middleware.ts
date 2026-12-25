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
  '/api/test',
  '/api/test-data(.*)',
  '/:locale/api/test-data(.*)',
  '/api/internal(.*)', // Include internal API routes
  '/:locale/api/internal(.*)',
  '/api/knowledge(.*)',
  '/:locale/api/knowledge(.*)',
]);

function isServerActionRequest(request: NextRequest) {
  return (
    request.method === 'POST'
    && (request.headers.has('next-action') || request.headers.has('Next-Action'))
  );
}

function hasUnresolvedDynamicSegment(pathname: string) {
  // Next.js server-action forwarding bug can re-dispatch to literal
  // "/[locale]/..." paths; those must not be rewritten or they hang ~11m.
  return pathname.includes('[') || pathname.includes('%5B');
}

function pathnameHasLocale(pathname: string) {
  return AllLocales.some(
    locale => pathname === `/${locale}` || pathname.startsWith(`/${locale}/`),
  );
}

function runIntlWithoutActionRewrite(request: NextRequest) {
  // Already-forwarded Server Actions must not be rewritten again — that causes
  // Next's infinite action-forward loop (literal "/[locale]/..." POSTs).
  // See: https://github.com/vercel/next.js/issues/77568
  if (request.headers.get('x-action-forwarded') === '1') {
    return NextResponse.next();
  }

  // Server Actions POST to the browser URL (e.g. /business-dashboard). With
  // localePrefix "as-needed" that path is not a real page — pages live under
  // /[locale]/.... Rewrite once to the default locale so the action resolves.
  if (isServerActionRequest(request)) {
    const { pathname } = request.nextUrl;
    if (!pathnameHasLocale(pathname)) {
      const url = request.nextUrl.clone();
      url.pathname = `/${AppConfig.defaultLocale}${pathname === '/' ? '' : pathname}`;
      return NextResponse.rewrite(url);
    }
    return NextResponse.next();
  }

  return intlMiddleware(request);
}

const commerceServiceRoutes: Record<string, RegExp[]> = {
  GET: [
    /^\/(?:availability\/(?:services|staff)|customers\/[^/]+\/financial-summary)\/?$/,
    /^\/organizations\/[^/]+\/(?:details|speech|services|staff|customers|bookings\/search)\/?$/,
    /^\/bookings\/[^/]+(?:\/(?:cancellation-quote|cancel\/quote|payment-status|payment-url|reschedule\/availability))?\/?$/,
  ],
  POST: [
    /^\/(?:customers|faq\/(?:retrieve|media)|bookings(?:\/(?:intent|exact-create\/(?:outcome|quote)))?)\/?$/,
    // Core's file callbacks (ADR-012 5C.1-5C.4); each handler checks the internal service key.
    /^\/chat\/attachments\/(?:manifest|bind|content|state|hold(?:\/(?:bind|release))?)\/?$/,
    /^\/bookings\/[^/]+\/(?:cancel(?:\/outcome)?|reschedule(?:\/outcome)?|payment-url)\/?$/,
  ],
  PATCH: [/^\/organizations\/[^/]+\/customers\/[^/]+\/?$/],
};

const commerceClerkRoutes: Record<string, RegExp[]> = {
  GET: [
    /^\/bookings\/id\/[^/]+\/cancel\/quote\/?$/,
    /^\/bookings\/[^/]+\/(?:cancellation|refund\/quote)\/?$/,
    /^\/cancellations\/[^/]+\/refund\/quote\/?$/,
  ],
  POST: [
    /^\/bookings\/(?:id\/[^/]+\/cancel|[^/]+\/refund)\/?$/,
    /^\/cancellations\/[^/]+\/refund\/?$/,
  ],
};

function internalRouteAdmission(method: string, path: string): 'handler' | 'clerk' | null {
  const relative = path.slice('/api/internal'.length);
  const accessMethod = method === 'HEAD' ? 'GET' : method;
  if (commerceServiceRoutes[accessMethod]?.some(route => route.test(relative))
    || (accessMethod === 'POST' && /^\/payments\/webhook\/?$/.test(relative))) {
    return 'handler';
  }
  if (commerceClerkRoutes[accessMethod]?.some(route => route.test(relative))) {
    return 'clerk';
  }
  return null;
}

export default function middleware(
  request: NextRequest,
  event: NextFetchEvent,
) {
  const { pathname, search } = request.nextUrl;

  if (pathname === '/chat') {
    const origin = request.nextUrl.searchParams.get('origin');
    if (!origin || !/^https:\/\/[a-z0-9.-]+\.[a-z]+$/.test(origin)
      || !process.env.CHAT_INSTALL_ORIGINS?.split(',').includes(origin)
      || origin === process.env.CHAT_COMMERCE_ORIGIN || !process.env.CHAT_COMMERCE_ORIGIN) {
      return new NextResponse(null, { status: 404 });
    }
    const response = NextResponse.next();
    response.headers.set('Content-Security-Policy', `frame-ancestors ${origin}; object-src 'none'; base-uri 'none'`);
    response.headers.set('Cache-Control', 'private, no-store');
    response.headers.set('Referrer-Policy', 'no-referrer');
    return response;
  }

  if (pathname === '/chat/sign-in' || pathname === '/chat/link') {
    if (!process.env.CHAT_COMMERCE_ORIGIN || !isClerkConfigured
      || (pathname === '/chat/link' && process.env.CHAT_CHANNEL_LINKING !== '1')) {
      return new NextResponse(null, { status: 404 });
    }
    // First-party pages for customer sign-in (the popup and the channel link). Never framed; no COOP so the widget stays its opener.
    return clerkMiddleware(() => {
      const response = NextResponse.next();
      response.headers.set('Content-Security-Policy', 'frame-ancestors \'none\'; object-src \'none\'; base-uri \'none\'');
      response.headers.set('Cache-Control', 'private, no-store');
      response.headers.set('Referrer-Policy', 'no-referrer');
      return response;
    })(request, event);
  }

  if (hasUnresolvedDynamicSegment(pathname)) {
    return new NextResponse(null, { status: 404 });
  }

  const [firstSegment = ''] = pathname.slice(1).split('/');
  const unlocalizedPath = AllLocales.includes(firstSegment)
    ? pathname.slice(firstSegment.length + 1)
    : pathname;
  if (process.env.NODE_ENV === 'production'
    && /^\/(?:test|config-test|dashboard-preview|dashboard-demo|api\/test)\/?$/.test(unlocalizedPath)) {
    return new NextResponse(null, { status: 404 });
  }

  // Don't redirect Server Actions — a 308/307 HTML response breaks fetchServerAction.
  if (
    !isServerActionRequest(request)
    && pathname.includes('/dashboard')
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
  // Only explicitly classified internal methods reach their owning admission guard.
  if (unlocalizedPath.startsWith('/api/internal/')) {
    const admission = internalRouteAdmission(request.method, unlocalizedPath);
    if (admission === 'handler') {
      return NextResponse.next();
    }
    if (admission !== 'clerk') {
      return new NextResponse(null, { status: 404 });
    }
  }

  // Check if route needs Clerk authentication (protected routes or internal API routes)
  // Note: sign-in and sign-up routes should NOT require auth - they're used to authenticate
  const needsAuth = isProtectedRoute(request)
    || request.nextUrl.pathname.startsWith('/api/internal')
    || request.nextUrl.pathname === '/api/customer-binding'
    || request.nextUrl.pathname === '/api/booking-documents';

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
      const isServerAction = isServerActionRequest(req);
      // Only call auth.protect() for protected routes that are NOT internal API routes
      // Internal API routes should handle their own authentication logic without redirecting
      // Sign-in/sign-up routes should NOT be protected
      // Server Actions must NOT be redirected — redirect bodies break fetchServerAction.
      const isInternalApiRoute = req.nextUrl.pathname.startsWith('/api/internal');
      const isAuthRoute = req.nextUrl.pathname.includes('/sign-in')
        || req.nextUrl.pathname.includes('/sign-up')
        || req.nextUrl.pathname.startsWith('/api/auth');

      if (
        !isServerAction
        && isProtectedRoute(req)
        && !isInternalApiRoute
        && !isAuthRoute
      ) {
        const locale
          = req.nextUrl.pathname.match(/(\/.*)\/dashboard/)?.at(1) ?? '';

        const signInUrl = new URL(`${locale}/sign-in`, req.url);

        await auth.protect({
          unauthenticatedUrl: signInUrl.toString(),
        });
      }

      const authObj = await auth();

      if (
        !isServerAction
        && authObj.userId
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

      return runIntlWithoutActionRewrite(req);
    })(request, event);
  }

  // If Clerk is not configured but auth is needed, log warning and continue
  if (needsAuth && !isClerkConfigured) {
    console.warn(
      '[Middleware] Clerk not configured. Skipping authentication. Set CLERK_SECRET_KEY and NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY environment variables.',
    );
  }

  return runIntlWithoutActionRewrite(request);
}

export const config = {
  matcher: [
    '/((?!.+[\\.][\\w]+$|_next|monitoring|api).*)',
    '/',
    '/api/auth(.*)', // Allow Clerk API routes
    '/api/customer-binding', // Operator customer identity (handler checks the operator right)
    '/api/booking-documents', // Staff view of booking documents (handler checks the operator right)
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
    '/api/stripe/provision-account',
    '/:locale/api/stripe/provision-account',
    '/api/test',
    '/api/test-data/seed',
    '/:locale/api/test-data/seed',
    '/api/knowledge(.*)',
    '/:locale/api/knowledge(.*)',
  ],
};
