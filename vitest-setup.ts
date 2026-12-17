import '@testing-library/jest-dom/vitest';

import failOnConsole from 'vitest-fail-on-console';

failOnConsole({
  shouldFailOnDebug: true,
  shouldFailOnError: true,
  shouldFailOnInfo: true,
  shouldFailOnLog: true,
  shouldFailOnWarn: true,
});

// Set up environment variables for testing
process.env.BILLING_PLAN_ENV = 'test';
process.env.STRIPE_MODE = 'test';
process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY = 'pk_test_offline';
process.env.STRIPE_SECRET_KEY = 'sk_test_offline';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_billing';
process.env.STRIPE_CONNECT_WEBHOOK_SECRET = 'whsec_connect';
process.env.STRIPE_PAYMENT_WEBHOOK_SECRET = 'whsec_payment';
process.env.STRIPE_CONNECTED_PAYMENT_WEBHOOK_SECRET = 'whsec_connected_payment';
process.env.CLERK_SECRET_KEY = 'sk_test_offline';
process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = 'pk_test_ZXhhbXBsZS5jbGVyay5hY2NvdW50cy5kZXYk';
process.env.NEXT_PUBLIC_CLERK_SIGN_IN_URL = '/sign-in';
