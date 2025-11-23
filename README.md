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

5. Run the development server:
```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) in your browser.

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
