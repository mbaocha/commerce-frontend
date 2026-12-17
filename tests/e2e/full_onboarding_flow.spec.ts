// tests/e2e/full_onboarding_flow.spec.ts
import { expect, test } from '@playwright/test';

const BASE_URL = process.env.E2E_BASE_URL ?? 'http://localhost:3000';
const STORAGE_STATE_PATH
  = process.env.E2E_STORAGE_STATE_PATH ?? 'tests/e2e/.auth/storageState.json';
const SESSION_EXPIRED_MESSAGE
  = 'Stored Clerk session is invalid. Run "npm run e2e:auth:setup" to sign in again before re-running Playwright tests.';

test.use({
  storageState: STORAGE_STATE_PATH,
  // Authenticated traces and video may capture session material.
  trace: 'off',
  video: 'off',
  screenshot: 'off',
});

async function assertAuthenticated(page: import('@playwright/test').Page) {
  if (page.url().includes('/sign-in')) {
    throw new Error(SESSION_EXPIRED_MESSAGE);
  }
}

/**
 * This spec is self-contained:
 * - Reuses a saved Clerk session via storageState.json so authentication persists.
 * - Mocks Stripe endpoints and redirects so no external network calls are needed.
 * - Drives a full account setup → billing → onboarding (single-page steps) → success → dashboard(FAQs) flow.
 */

async function navigateToBillingStep(page: import('@playwright/test').Page) {
  await page.goto(`${BASE_URL}/onboarding`, { waitUntil: 'domcontentloaded' });
  await assertAuthenticated(page);
  await page.getByText(/loading your setup/i).first().waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {});

  const businessName = page.getByLabel(/business name/i).or(page.getByPlaceholder(/business name/i));

  await expect(businessName).toBeVisible({ timeout: 10_000 });

  if (await businessName.isVisible().catch(() => false)) {
    await businessName.fill('Test Business');
  }
  const businessCategory = page.getByLabel(/service category/i).or(page.getByLabel(/category/i));
  if (await businessCategory.isVisible().catch(() => false)) {
    await businessCategory.selectOption({ index: 1 }).catch(async () => {
      await businessCategory.fill('Consulting');
    });
  }
  const businessPhone = page.getByLabel(/business phone|phone number/i).first();
  if (await businessPhone.isVisible().catch(() => false)) {
    await businessPhone.fill('+441234567890');
  }
  const businessAbout = page.getByLabel(/tell us about your business/i).or(page.getByPlaceholder(/Describe your business/i));
  if (await businessAbout.isVisible().catch(() => false)) {
    await businessAbout.fill('Automated onboarding test business description.');
  }

  let continueButton = page.locator('button:has-text("Next"), button:has-text("Continue")').first();
  await continueButton.waitFor({ state: 'visible', timeout: 10_000 });
  await continueButton.click();

  const servicesHeading = page.getByText(/services/i).first();
  await servicesHeading.waitFor({ state: 'visible', timeout: 10_000 });
  const serviceName = page.getByLabel(/service name/i).or(page.getByPlaceholder(/service name/i));
  if (await serviceName.isVisible().catch(() => false)) {
    await serviceName.fill('Automation Preview Service');
  }
  continueButton = page.locator('button:has-text("Next"), button:has-text("Continue")').first();
  await continueButton.waitFor({ state: 'visible', timeout: 10_000 });
  await continueButton.click();

  const availabilityHeading = page.getByText(/availability/i).first();
  await availabilityHeading.waitFor({ state: 'visible', timeout: 10_000 });
  const minStay = page.getByLabel(/minimum stay/i).or(page.getByPlaceholder(/minimum stay/i));
  if (await minStay.isVisible().catch(() => false)) {
    await minStay.fill('1');
  }
  continueButton = page.locator('button:has-text("Next"), button:has-text("Continue")').first();
  await continueButton.waitFor({ state: 'visible', timeout: 10_000 });
  await continueButton.click();

  const billingHeading = page.getByText(/step 4:\s*choose your plan/i).first();
  await billingHeading.waitFor({ state: 'visible', timeout: 10_000 });
  await billingHeading.scrollIntoViewIfNeeded().catch(() => {});
}

async function verifyAndSelectProfessionalPlan(page: import('@playwright/test').Page) {
  await expect(page.getByRole('heading', { name: /^basic$/i })).toBeVisible();
  await expect(page.getByRole('heading', { name: /^professional$/i })).toBeVisible();
  await expect(page.getByRole('heading', { name: /^premium$/i })).toBeVisible();

  const professionalCard = page
    .locator('div')
    .filter({ has: page.getByRole('heading', { name: /^professional$/i }) })
    .first();

  await expect(professionalCard).toBeVisible();

  await professionalCard.scrollIntoViewIfNeeded().catch(() => {});
  await professionalCard.click();

  await expect(professionalCard).toContainText(/£?\s*49\.00\s*\/month/i, { timeout: 5_000 });
  await expect(professionalCard).toContainText(/selected/i, { timeout: 5_000 });

  const proceedButton = page.getByRole('button', { name: /proceed to checkout/i });
  await proceedButton.scrollIntoViewIfNeeded().catch(() => {});

  await expect(proceedButton).toBeEnabled();

  await proceedButton.click();
}

test.describe('Full Billing → Onboarding → Success → Dashboard (FAQs) flow', () => {
  test('happy path including Next/Back and Stripe mocks', async ({ page }) => {
    // ─────────────────────────────────────────────────────────────────────────────
    // Global route mocks (Stripe + onboarding + org details)
    // ─────────────────────────────────────────────────────────────────────────────

    // Mock: create checkout session → we return a "Stripe checkout" URL under our domain
    await page.route('**/api/stripe/create-checkout-session', async (route) => {
      // Assert request payload shape if needed (uncomment to validate)
      // const req = route.request();
      // const body = req.postDataJSON();

      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          url: `${BASE_URL}/__mock/stripe/checkout`,
        }),
      });
    });

    // Mock: Stripe Connect start → return a local "connect" URL we control
    await page.route('**/api/stripe/connect', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          url: `${BASE_URL}/__mock/stripe/connect`,
        }),
      });
    });

    // Mock: Stripe account status polling → report connected after connect step
    await page.route('**/api/stripe/account-status', async (route) => {
      // You can toggle this flag to simulate failure:
      const connected = true;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ connected }),
      });
    });

    // Optional: if your onboarding fetches initial data
    await page.route('**/api/onboarding/load', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          data: {
            organization: {
              id: 123,
              businessType: 'company',
              businessName: '',
              firstName: '',
              lastName: '',
              businessCategory: '',
              businessPhone: '',
              businessAbout: '',
              country: 'GB',
              currentOnboardingStep: 'profile',
              onboardingCompletedAt: null,
            },
            businessHours: [],
            bookingRules: null,
            holidays: [],
            staff: [],
            services: [],
            cancellationRules: null,
            payments: null,
            faqTemplates: [],
            faqAnswers: [],
          },
        }),
      });
    });

    // Optional: dashboard/org details call (ensure the FAQs view can render)
    await page.route('**/api/internal/organizations/*/details', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          organization: { id: 123, name: 'Acme Hotels' },
          catalog: { services: [] },
          availabilitySnapshot: { rooms: [], services: [] },
        }),
      });
    });

    // ─────────────────────────────────────────────────────────────────────────────
    // Fake "hosted" pages used by the mocks to simulate Stripe flows
    // We intercept navigation to these and immediately push the app to the next step.
    // ─────────────────────────────────────────────────────────────────────────────

    // Visiting our fake checkout -> simulate success -> redirect to /onboarding
    await page.route('**/__mock/stripe/checkout', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `
          <html><body>
            <script>window.location.replace("${BASE_URL}/onboarding");</script>
          </body></html>
        `,
      });
    });

    // Visiting our fake connect -> simulate success -> redirect to onboarding success step
    await page.route('**/__mock/stripe/connect', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `
          <html><body>
            <script>window.location.replace("${BASE_URL}/onboarding?step=success");</script>
          </body></html>
        `,
      });
    });

    // ─────────────────────────────────────────────────────────────────────────────
    // 1) Start on /onboarding (sign in via Clerk if redirected)
    // ─────────────────────────────────────────────────────────────────────────────
    await page.goto(`${BASE_URL}/onboarding`, { waitUntil: 'domcontentloaded' });
    await page.getByText(/loading your setup/i).first().waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {});

    // ─────────────────────────────────────────────────────────────────────────────
    // 2) Onboarding - single page with step navigation: Business -> Services -> Availability -> Success
    //    We assert Next/Back + data persistence.
    //    NOTE: Selectors are intentionally role/text-based to "just work".
    // ─────────────────────────────────────────────────────────────────────────────

    // Step: Business
    // Fill some fields
    const businessName = page.getByLabel(/business name/i).or(page.getByPlaceholder(/business name/i));

    await expect(businessName).toBeVisible();

    await businessName.fill('Acme Hotels');
    const timezone = page.getByLabel(/timezone/i).or(page.getByRole('combobox', { name: /timezone/i }));
    await timezoneIfAvailable(timezone);

    // Next
    const nextBtn = page.locator('button:has-text("Next"), button:has-text("Continue")').first();
    await nextBtn.waitFor({ state: 'visible', timeout: 10_000 });
    await nextBtn.click();

    // Step: Services
    // Quick sanity: page has services content
    await expect(page.getByText(/services/i)).toBeVisible();

    // Enter a service name if present
    const serviceName = page.getByLabel(/service name/i).or(page.getByPlaceholder(/service name/i));

    await expect(serviceName).toBeVisible();

    await serviceName.fill('Standard Room Cleaning');

    // Test Back navigation and data persistence
    const backBtn = page.getByRole('button', { name: /^back$/i });
    await backBtn.click();

    await expect(page.getByText(/business/i)).toBeVisible();

    await expect(businessName).toBeVisible();
    await expect(businessName).toHaveValue(/acme hotels/i);

    // Go forward again to Services
    await nextBtn.click();

    await expect(page.getByText(/services/i)).toBeVisible();

    await expect(serviceName).toBeVisible();
    await expect(serviceName).toHaveValue(/standard room cleaning/i);

    // Next to Availability
    await nextBtn.click();

    await expect(page.getByText(/availability/i)).toBeVisible();

    // Optionally interact with availability fields
    const minStay = page.getByLabel(/minimum stay/i).or(page.getByPlaceholder(/minimum stay/i));
    await minStayIfAvailable(minStay);

    // Next to Billing (Step 4 inside onboarding)
    await nextBtn.click();

    const billingHeading = page.getByText(/step 4:\s*choose your plan/i).first();

    await expect(billingHeading).toBeVisible();

    // Confirm plans are visible and pick professional before proceeding
    await verifyAndSelectProfessionalPlan(page);

    // App should navigate to our fake "Stripe checkout", which auto-redirects to /onboarding
    await page.waitForURL('**/onboarding**', { timeout: 20_000 });

    // At this point your app might automatically call /api/stripe/connect and redirect to our fake connect,
    // which will then bounce back to /onboarding?step=success. We already mocked that above.

    // Wait until success step is visible
    await page.waitForURL(/onboarding.*(success|step=success)/i, { timeout: 20_000 }).catch(() => {});

    await expect(page.getByText(/onboarding complete|success/i)).toBeVisible({ timeout: 10_000 });

    // ─────────────────────────────────────────────────────────────────────────────
    // 3) Auto-redirect to Dashboard → Settings → FAQs
    //    Your app waits "a few seconds", so we tolerate that here.
    // ─────────────────────────────────────────────────────────────────────────────
    // Wait up to 15s for the redirect to FAQs settings path
    await page.waitForURL(/(dashboard|settings).*faq/i, { timeout: 15_000 });

    // Assert FAQs UI appears
    // We try a few common selectors/texts to reduce flakiness:
    const faqsHeading
      = page.getByRole('heading', { name: /faq|frequently asked questions/i }).first();
    const faqKeyword = page.getByText(/faq|frequently asked questions/i).first();

    // One of them should be visible
    await expect(faqsHeading.or(faqKeyword)).toBeVisible();

    // Optionally assert organization name somewhere on the page (from mocked details)
    await expect(page.getByText(/acme hotels/i)).toBeVisible();

    // ─────────────────────────────────────────────────────────────────────────────
    // Done: the whole flow has been exercised with assertions at each transition.
    // ─────────────────────────────────────────────────────────────────────────────
  });

  test('Stripe Checkout error shows user-friendly message', async ({ page }) => {
    // Fail create-checkout-session
    await page.route('**/api/stripe/create-checkout-session', async (route) => {
      await route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Unable to start checkout session' }),
      });
    });

    await navigateToBillingStep(page);
    await verifyAndSelectProfessionalPlan(page);

    // Expect a user-friendly error on the page
    await expect(
      page.getByText(/unable to start checkout session|payment error|try again/i),
    ).toBeVisible({ timeout: 10_000 });
  });

  test('Stripe Connect failure keeps user on onboarding with an error', async ({ page }) => {
    // Mock checkout success → onboarding
    await page.route('**/api/stripe/create-checkout-session', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ url: `${BASE_URL}/__mock/stripe/checkout` }),
      });
    });
    await page.route('**/__mock/stripe/checkout', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<html><body><script>location.replace("${BASE_URL}/onboarding");</script></body></html>`,
      });
    });

    // Mock connect start
    await page.route('**/api/stripe/connect', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ url: `${BASE_URL}/__mock/stripe/connect` }),
      });
    });

    // Simulate account-status = false (not connected)
    await page.route('**/api/stripe/account-status', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ connected: false }),
      });
    });

    await navigateToBillingStep(page);
    await verifyAndSelectProfessionalPlan(page);

    // Land on onboarding
    await page.waitForURL('**/onboarding**', { timeout: 15_000 });

    // Trigger the connect step within onboarding UI
    // (If there's an explicit "Connect Stripe" button, click it; otherwise your app may auto-call)
    const connectBtn = page.getByRole('button', { name: /connect stripe|connect payouts/i }).first();
    await connectBtnIfAvailable(connectBtn);

    // If your app navigates to our fake connect page, bounce back:
    await page.route('**/__mock/stripe/connect', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<html><body><script>location.replace("${BASE_URL}/onboarding?connect=failed");</script></body></html>`,
      });
    });

    // Expect an onboarding error message instead of success
    await expect(
      page.getByText(/stripe connect.*failed|payout.*not connected|try again/i),
    ).toBeVisible({ timeout: 10_000 });
    await expect(page).toHaveURL(/onboarding/i);
  });
});

async function timezoneIfAvailable(timezone: import('@playwright/test').Locator) {
  if (await timezone.isVisible().catch(() => false)) {
    await timezone.selectOption({ label: 'Europe/London' }).catch(async () => {
      await timezone.fill('Europe/London');
    });
  }
}

async function minStayIfAvailable(minStay: import('@playwright/test').Locator) {
  if (await minStay.isVisible().catch(() => false)) {
    await minStay.fill('2');
  }
}

async function connectBtnIfAvailable(connectBtn: import('@playwright/test').Locator) {
  if (await connectBtn.isVisible().catch(() => false)) {
    await connectBtn.click();
  }
}
