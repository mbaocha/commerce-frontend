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
npm install
```

3. Set up environment variables:
```bash
cp .env.example .env.local
```

Fill in the required environment variables (see `.env.example` for details).

4. Set up the database:
```bash
npm run db:generate
npm run db:migrate
```

#### Existing databases — organization timezone (0044)

Apply [0044](migrations/0044_add_organization_timezone.sql) to each approved target before releasing Commerce code that reads or writes `organizations.timezone`. Run from the Commerce repository root with the verified target connection supplied through PostgreSQL client settings:

```bash
psql -X --dbname="$COMMERCE_DB_NAME" --set=ON_ERROR_STOP=1 --single-transaction \
  --file=migrations/0044_add_organization_timezone.sql
```

- Confirm the server, database, schema and deployment role before applying. Confirm that `public.organizations` exists and that the connection's search path resolves the SQL's unqualified `organizations` to that table. Take a recoverable backup and use the approved migration window. PostgreSQL needs a table lock for the change.
- Inspect `information_schema.columns` before and after. The expected column is `public.organizations.timezone`, nullable `character varying(100)`, with no default. Stop before applying if a column already exists with a different definition. The SQL skips an existing column without validating its definition.
- On the pre-change rehearsal database, the first application left existing organization fields and appointment rows unchanged. A second application preserved all rows and a timezone saved through Commerce. Existing organizations retain a null timezone until configured and use the country-based resolution. Verify an organization read on each upgraded target and use an approved test organization for any write smoke test.
- Track the standalone application in the release record. Confirm any separate release migrations, including `0042` and `0043` if required for the target release, independently. The Drizzle migration command is blocked by incomplete migration history. See the [infrastructure TODO](Todo.md) before attempting to use it for an upgrade.

5. Run the development server:
```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) in your browser.

Development startup generates the Booking Requirements validator manifest when the sibling DialogCart checkout has its Python virtual environment. For Publish and Remove, [install the local publication routines and grants once](docs/ORGANIZATION_ENTITY_PUBLICATION.md#local-owner-publication-setup). Commerce uses its existing database connection. Open **Settings → Booking Requirements** for business-wide requirements.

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
- `npm run build` - Build for production
- `npm run start` - Start production server
- `npm run lint` - Run ESLint
- `npm run lint:fix` - Fix ESLint errors
- `npm run check-types` - Type check with TypeScript

### Testing
- `npm run test` - Run unit tests (Vitest)
- `npm run test:e2e` - Run end-to-end tests (Playwright)
- `npm run e2e:auth:setup` - Set up authentication for E2E tests

For sandbox stabilization, start Commerce on loopback with its Clerk test configuration.
Use a fresh private path outside the workspace for the browser state.

```bash
umask 077
E2E_STORAGE_STATE_PATH=/path/to/private-run/operator-auth/storageState.json \
  npm run e2e:auth:setup -- --sandbox
```

The setup reads `USER` and `PWD` directly from `.env.local` and checks the
Clerk test instance before filling the sign-in form. Set
`E2E_CHROMIUM_EXECUTABLE` if the runner uses a separately installed Chromium.
Use the saved state locally and verify the active Clerk organization and the
operator's Commerce role before any financial write.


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

Key environment variables required:

- `DATABASE_URL` - PostgreSQL connection string
- `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` - Clerk publishable key
- `CLERK_SECRET_KEY` - Clerk secret key
- `STRIPE_SECRET_KEY` - Stripe secret key
- `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` - Stripe publishable key
- `SENTRY_DSN` - Sentry DSN for error tracking

See `.env.example` for the complete list.

## Contributing

1. Create a feature branch from `dev`
2. Make your changes
3. Run tests and linting
4. Submit a pull request

## License

See [LICENSE](LICENSE) file for details.
