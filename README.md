# DialogCart

DialogCart is an AI-powered SaaS platform that enables service businesses—including hotels, salons, clinics, barbershops, and spas—to digitize their operations. The platform offers a smart WhatsApp-based interface where customers can discover services, ask questions, book appointments, and make secure payments, while business owners manage staff availability, service listings, and customer interactions from an easy-to-use dashboard.

## Features

- 📱 **WhatsApp Integration** - Customer interactions via WhatsApp
- 📅 **Booking Management** - Appointment scheduling and management
- 💳 **Payment Processing** - Secure payments via Stripe
- 👥 **Customer Management** - Track and manage customer information
- 📊 **Business Dashboard** - Comprehensive dashboard for business owners
- 🌐 **Multi-language Support** - English and French localization
- 🎨 **Modern UI** - Built with Tailwind CSS and Radix UI components

## Tech Stack

- **Framework:** Next.js 15 (App Router)
- **Language:** TypeScript
- **Styling:** Tailwind CSS
- **UI Components:** Radix UI, Shadcn UI
- **Authentication:** Clerk
- **Database:** PostgreSQL with Drizzle ORM
- **Payments:** Stripe
- **Internationalization:** next-intl
- **Testing:** Vitest, Playwright, Testing Library
- **Monitoring:** Sentry

## Getting Started

### Prerequisites

- Node.js 18+
- npm or yarn
- PostgreSQL database
- Clerk account (for authentication)
- Stripe account (for payments)

### Installation

1. Clone the repository:
```bash
git clone <repository-url>
cd commerce-frontend
```

2. Install dependencies:
```bash
npm ci
```

3. Create an owner-only `.env.local` and populate it with your local credentials and the [environment settings below](#environment-variables).

4. Follow the [Commerce release migration runbook](docs/COMMERCE_MIGRATIONS.md) to provision a fresh database or rehearse adoption for an existing target. Use PostgreSQL 16 with UTF-8 encoding and explicit PostgreSQL connection settings.

5. Run the development server:
```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) in your browser.

Development startup generates the Booking Requirements validator manifest when the sibling DialogCart checkout has its Python virtual environment. For Publish and Remove, [apply Commerce migrations and configure the restricted runtime login](docs/ORGANIZATION_ENTITY_PUBLICATION.md#local-owner-publication-setup). Open **Settings → Booking Requirements** for business-wide requirements.

Use one development server per checkout. The development launcher uses `flock` from util-linux to protect the shared Next.js build directory. Use separate checkouts for concurrent development servers.

Webpack uses native filesystem watching by default. If file changes are missed on a mounted filesystem, start development with `COMMERCE_WEBPACK_POLL=1 npm run dev` to opt into one-second polling.

### Local performance testing with a production build

Stop the development server with `Ctrl+C`. From `commerce-frontend`, build and start Commerce with the existing local environment and database settings:

```bash
npm run build
npm run start -- -H localhost -p 3000
```

After Next.js reports `Ready`, make an untimed authenticated warm-up request to each endpoint you plan to measure. Wait for that pass to finish before recording warm timings. Use the configured internal service key for internal API requests and Clerk sign-in for browser requests.

To return to development mode, stop the production server with `Ctrl+C` and run `npm run dev`.

## Checkout hold reconciliation

Run the Commerce maintenance command from the application directory with the deployment's usual database and Stripe environment variables. The scheduled runner needs the existing `tsx` development dependency. The command processes one page of at most 25 holds by default. Choose a limit from 1 to 50 with `--limit`.

```sh
npm run --silent bookings:reconcile-holds -- --limit 25
```

Schedule a periodic sweep on the deployment scheduler. Start at cursor zero and pass the returned `nextAfterId` to the next page until it is null. Continuing past skipped and failed rows prevents unresolved holds from blocking the rest of a sweep. This example uses `jq` to read each page's JSON summary.

```sh
cursor=0
while [ -n "$cursor" ]; do
  result=$(npm run --silent bookings:reconcile-holds -- --limit 25 --after-id "$cursor") || exit 1
  printf '%s\n' "$result"
  cursor=$(printf '%s\n' "$result" | jq -r '.nextAfterId // empty') || exit 1
done
```

Set the scheduler cadence and runtime budget for the hold volume and Stripe request timeout. Use the scheduler's overlap prevention if available to avoid redundant provider requests. Monitor nonzero `failed` counts and command failures. Each sweep retries eligible failures from the previous sweep. The `recovered` count reports linked service holds confirmed from verified Stripe success events. Uncertain holds retain capacity, and a conditional update protects unpaid expiry against concurrent booking confirmation.

## Available Scripts

### Development
- `npm run dev` - Start development server
- `npm run build` - Package for production with Next.js TypeScript validation; run ESLint separately with `npm run lint`
- `npm run start` - Start production server
- `npm run lint` - Run ESLint
- `npm run lint:fix` - Fix ESLint errors
- `npm run check-types` - Type check with TypeScript

### Testing
- `npm run test` - Run unit tests (Vitest)
- `npm run test:e2e` - Run end-to-end tests (Playwright)
- `npm run e2e:auth:setup` - Set up authentication for E2E tests

For owner-led authenticated sandbox browser acceptance, follow the [shared Playwright and Clerk procedure](../dialogcart/scripts/booking-e2e/README.md#authenticated-browser-testing). Stabilization agents do not run it; see [browser acceptance](../dialogcart/.agents/stabilization-workflow.md#browser-acceptance).

### Database
- `npm run db:generate` - Generate database migrations
- `npm run db:migrate` - Run database migrations
- `npm run db:studio` - Open Drizzle Studio

### Payments
- `npm run stripe:setup-prices` - Set up Stripe pricing

### Storybook
- `npm run storybook` - Start Storybook
- `npm run storybook:build` - Build Storybook
- `npm run storybook:serve` - Serve built Storybook

### Other
- `npm run clean` - Clean build artifacts
- `npm run build-stats` - Build with bundle analyzer
- `npm run commit` - Interactive commit with Commitizen

## Project Structure

```
commerce-frontend/
├── src/
│   ├── app/              # Next.js app router pages
│   ├── components/       # React components
│   ├── features/         # Feature modules
│   │   ├── auth/        # Authentication
│   │   ├── billing/     # Billing and pricing
│   │   ├── business-dashboard/  # Business dashboard
│   │   ├── dashboard/   # User dashboard
│   │   ├── landing/     # Landing page
│   │   ├── onboarding/  # Onboarding flow
│   │   └── sponsors/    # Sponsors section
│   ├── libs/            # Utility libraries
│   ├── models/          # Database models
│   ├── services/        # Business logic services
│   ├── styles/          # Global styles
│   ├── templates/       # Page templates
│   ├── types/           # TypeScript types
│   └── utils/           # Utility functions
├── migrations/          # Database migrations
├── messages/           # i18n translation files
├── public/             # Static assets
├── scripts/            # Utility scripts
└── tests/              # Test files
```

## Environment Variables

Set the following in the runtime environment or the private local dotenv file.

- PostgreSQL runtime pool uses `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`, and `DB_SSL`. The separate migration command uses the `PG*` variables in the [migration runbook](docs/COMMERCE_MIGRATIONS.md).
- Clerk uses `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`, and `NEXT_PUBLIC_CLERK_SIGN_IN_URL`.
- Next development and local Playwright use `STRIPE_MODE=test` from `.env.development`. Set matching `STRIPE_SECRET_KEY` and `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` in private `.env.local`. Keep `BILLING_PLAN_ENV` separate (`dev`, `test`, or `prod`).
- For a local production build and start, explicitly supply `STRIPE_MODE=test` to both commands. Price provisioning scripts read the mode and keys from the shell or `.env.local` and can create real provider objects. Vitest uses offline fixtures.
- Webhooks require four distinct signing secrets, `STRIPE_WEBHOOK_SECRET`, `STRIPE_CONNECT_WEBHOOK_SECRET`, `STRIPE_PAYMENT_WEBHOOK_SECRET` and `STRIPE_CONNECTED_PAYMENT_WEBHOOK_SECRET`. Never reuse a destination secret. A single legacy value cannot verify deliveries.
- Deploy with the same mode and publishable key at build and runtime. Docker derives the build mode from that public key. Supply private credentials only at runtime. Set `NEXT_PUBLIC_STRIPE_PRICES` consistently to `none` to disable subscriptions or a comma-separated allowlist such as `basic-gbp=price_ABC`. The HTTPS entry point checks active monthly prices, currency and mode before listening. Live transition requires separate approval.
- Set `NEXT_PUBLIC_APP_URL` to the application origin and supply the shared `INTERNAL_API_SECRET` for trusted Core requests.
- Booking Information publication uses the absolute `DIALOGCART_SERVING_VALIDATOR_MANIFEST` path. Error tracking uses the optional `NEXT_PUBLIC_SENTRY_DSN`.

## Contributing

1. Create a feature branch from `dev`
2. Make your changes
3. Run tests and linting
4. Submit a pull request

## License

See [LICENSE](LICENSE) file for details.

### Hosted Playwright and Percy

Set the Actions variable `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` before building and supply the matching test-instance secret `CLERK_SECRET_KEY`. Configure a dedicated password-based test operator with one active test organization and admin membership. Store its identifier, password, user ID and organization ID in Actions secrets `E2E_CLERK_USER`, `E2E_CLERK_PASSWORD`, `E2E_CLERK_USER_ID` and `E2E_CLERK_ORG_ID`. Set `PERCY_TOKEN` to the write token for the Commerce Percy web project. Only the public English and French landing pages are submitted to Percy.

Trusted CI runs sign in through the existing Clerk UI and verify the active test identity before saving a private, short-lived local state file. Both browsers run against separate disposable PostgreSQL databases. Missing credentials, an interactive sign-in challenge or a mismatched account block the job. Fork PRs cannot access those secrets and require a trusted run after review. Never commit session state or upload a personal login.
