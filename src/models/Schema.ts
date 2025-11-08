import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  serial,
  text,
  time,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

// This file defines the structure of your database tables using the Drizzle ORM.

// To modify the database schema:
// 1. Update this file with your desired changes.
// 2. Generate a new migration by running: `npm run db:generate`

// The generated migration file will reflect your schema changes.
// The migration is automatically applied during the next database interaction,
// so there's no need to run it manually or restart the Next.js server.

// Need a database for production? Check out https://www.prisma.io/?via=saasboilerplatesrc
// Tested and compatible with Next.js Boilerplate

// ============================================================================
// DEPRECATED: organization table (singular) - NOT USED IN CODE
// All code uses organizationsSchema (plural) instead
// This table will be dropped in migration 0011
// TODO: Remove this schema definition after migration is complete
// ============================================================================
/*
export const organizationSchema = mysqlTable(
  'organization',
  {
    id: int('id').primaryKey().autoincrement(),
    stripeCustomerId: varchar('stripe_customer_id', { length: 255 }),
    stripeSubscriptionId: varchar('stripe_subscription_id', { length: 255 }),
    stripeSubscriptionPriceId: varchar('stripe_subscription_price_id', { length: 255 }),
    stripeSubscriptionStatus: varchar('stripe_subscription_status', { length: 255 }),
    stripeSubscriptionCurrentPeriodEnd: bigint(
      'stripe_subscription_current_period_end',
      { mode: 'number' },
    ),
    updatedAt: timestamp('updated_at', { mode: 'date' })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
    createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  },
  (table) => {
    return {
      stripeCustomerIdIdx: uniqueIndex('stripe_customer_id_idx').on(
        table.stripeCustomerId,
      ),
    };
  },
);
*/

// ============================================================================
// DEPRECATED: todo table - NOT USED IN CODE
// This table will be dropped in migration 0011
// TODO: Remove this schema definition after migration is complete
// ============================================================================
/*
export const todoSchema = mysqlTable('todo', {
  id: int('id').primaryKey().autoincrement(),
  ownerId: varchar('owner_id', { length: 255 }).notNull(),
  title: varchar('title', { length: 255 }).notNull(),
  message: text('message').notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
});
*/

// Onboarding Tables
export const organizationsSchema = pgTable('organizations', {
  id: serial('id').primaryKey(),
  clerkOrgId: varchar('clerk_org_id', { length: 255 }), // Clerk Organization ID for multi-tenant support
  userId: varchar('user_id', { length: 255 }).notNull(), // Clerk user ID of the original creator
  businessType: varchar('business_type', { length: 20 }), // 'individual' or 'company'
  businessName: varchar('business_name', { length: 255 }).notNull(),
  firstName: varchar('first_name', { length: 100 }), // For individuals
  lastName: varchar('last_name', { length: 100 }), // For individuals
  businessCategory: varchar('business_category', { length: 100 }),
  businessAddress: text('business_address'),
  businessPhone: varchar('business_phone', { length: 50 }),
  businessAbout: text('business_about'),
  country: varchar('country', { length: 2 }), // ISO 3166-1 alpha-2 country code
  // Onboarding progress tracking
  currentOnboardingStep: varchar('current_onboarding_step', { length: 50 }),
  onboardingCompletedAt: timestamp('onboarding_completed_at', { mode: 'date' }),
  // Stripe: Subscription (paying YOU for platform subscription)
  stripeCustomerId: varchar('stripe_customer_id', { length: 255 }),
  stripeSubscriptionId: varchar('stripe_subscription_id', { length: 255 }),
  stripeSubscriptionPriceId: varchar('stripe_subscription_price_id', { length: 255 }),
  stripeSubscriptionStatus: varchar('stripe_subscription_status', { length: 255 }),
  stripeSubscriptionCurrentPeriodEnd: bigint('stripe_subscription_current_period_end', { mode: 'number' }),
  // Stripe: Payment Acceptance (accepting payments FROM customers via Connect)
  stripeConnectAccountId: varchar('stripe_connect_account_id', { length: 255 }),
  stripeConnectAccountStatus: varchar('stripe_connect_account_status', { length: 50 }), // e.g., 'active', 'pending', 'restricted'
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' }).defaultNow().notNull(),
}, table => ({
  clerkOrgIdIdx: uniqueIndex('clerk_org_id_idx').on(table.clerkOrgId),
}));

// Organization Members - Track which users belong to which organizations
export const organizationMembersSchema = pgTable('organization_members', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  clerkUserId: varchar('clerk_user_id', { length: 255 }).notNull(), // Clerk user ID
  role: varchar('role', { length: 50 }).default('member').notNull(), // 'owner', 'admin', 'member'
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' }).defaultNow().notNull(),
}, table => ({
  uniqueMemberOrg: uniqueIndex('unique_member_org').on(table.organizationId, table.clerkUserId),
  orgIdx: index('org_members_org_idx').on(table.organizationId),
  userIdx: index('org_members_user_idx').on(table.clerkUserId),
}));

export const catalogItemTypeEnum = pgEnum('catalog_item_type', ['room_type', 'service', 'extra']);

export const catalogItemsSchema = pgTable('catalog_items', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  type: catalogItemTypeEnum('type').notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  config: jsonb('config').$type<Record<string, unknown>>().default(sql`'{}'::jsonb`).notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' }).defaultNow().notNull(),
}, table => ({
  organizationIdx: index('catalog_items_organization_idx').on(table.organizationId),
  organizationTypeIdx: index('catalog_items_organization_type_idx').on(table.organizationId, table.type),
}));

// ============================================================================
// DEPRECATED: business_hours table - Consolidated into availability_settings
// This table will be dropped in migration 0011
// TODO: Remove this schema definition after migration is complete
// ============================================================================
/*
export const businessHoursSchema = mysqlTable('business_hours', {
  id: int('id').primaryKey().autoincrement(),
  organizationId: int('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  dayOfWeek: int('day_of_week').notNull(), // 0=Sunday, 1=Monday, etc.
  isOpen: boolean('is_open').default(true).notNull(),
  startTime: time('start_time'),
  endTime: time('end_time'),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
}, (table) => {
  return {
    organizationDayUnique: uniqueIndex('organization_day_unique').on(
      table.organizationId,
      table.dayOfWeek,
    ),
  };
});
*/

// ============================================================================
// DEPRECATED: booking_rules table - Consolidated into availability_settings
// This table will be dropped in migration 0011
// TODO: Remove this schema definition after migration is complete
// ============================================================================
/*
export const bookingRulesSchema = mysqlTable('booking_rules', {
  id: int('id').primaryKey().autoincrement(),
  organizationId: int('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  earliestBookingValue: int('earliest_booking_value').notNull(),
  earliestBookingUnit: varchar('earliest_booking_unit', { length: 20 }).notNull(), // 'hours' or 'days'
  latestBookingValue: int('latest_booking_value').notNull(),
  latestBookingUnit: varchar('latest_booking_unit', { length: 20 }).notNull(), // 'days', 'weeks', 'months'
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
}, (table) => {
  return {
    organizationUnique: uniqueIndex('organization_booking_rules_unique').on(
      table.organizationId,
    ),
  };
});
*/

export const holidaysSchema = pgTable('holidays', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  date: date('date').notNull(),
  notes: text('notes'),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' }).defaultNow().notNull(),
});

export const staffSchema = pgTable('staff', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  role: varchar('role', { length: 100 }).notNull(),
  workStartTime: time('work_start_time'),
  workEndTime: time('work_end_time'),
  breakStartTime: time('break_start_time'),
  breakEndTime: time('break_end_time'),
  isAvailable: boolean('is_available').default(true).notNull(),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' }).defaultNow().notNull(),
});

export const staffLeaveSchema = pgTable('staff_leave', {
  id: serial('id').primaryKey(),
  staffId: integer('staff_id').references(() => staffSchema.id, { onDelete: 'cascade' }).notNull(),
  startDate: date('start_date').notNull(),
  endDate: date('end_date').notNull(),
  notes: text('notes'),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' }).defaultNow().notNull(),
});

export const reservationStatusEnum = pgEnum('reservation_status', ['pending', 'confirmed', 'checked_in', 'checked_out', 'cancelled']);

export const roomReservationsSchema = pgTable('room_reservations', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  catalogItemId: integer('catalog_item_id').references(() => catalogItemsSchema.id, { onDelete: 'cascade' }).notNull(),
  customerId: integer('customer_id').references(() => customersSchema.id, { onDelete: 'cascade' }).notNull(),
  bookingCode: varchar('booking_code', { length: 64 }).notNull(),
  checkIn: timestamp('check_in', { mode: 'date', withTimezone: true }).notNull(),
  checkOut: timestamp('check_out', { mode: 'date', withTimezone: true }).notNull(),
  totalPrice: numeric('total_price', { precision: 10, scale: 2 }),
  status: reservationStatusEnum('status').default('pending').notNull(),
  notes: text('notes'),
  extras: jsonb('extras').$type<Array<Record<string, unknown>>>().default(sql`'[]'::jsonb`).notNull(),
  holdExpiresAt: timestamp('hold_expires_at', { mode: 'date', withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow(),
  updatedAt: timestamp('updated_at', { mode: 'date' }).defaultNow(),
}, table => ({
  organizationIdx: index('room_reservations_organization_idx').on(table.organizationId),
  catalogItemIdx: index('room_reservations_catalog_item_idx').on(table.catalogItemId),
  customerIdx: index('room_reservations_customer_idx').on(table.customerId),
  checkInIdx: index('room_reservations_check_in_idx').on(table.checkIn),
  statusIdx: index('room_reservations_status_idx').on(table.status),
  bookingCodeUnique: uniqueIndex('room_reservations_booking_code_idx').on(table.bookingCode),
}));

export const serviceBookingStatusEnum = pgEnum('service_booking_status', ['pending', 'confirmed', 'completed', 'cancelled']);

export const serviceBookingsSchema = pgTable('service_bookings', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  catalogItemId: integer('catalog_item_id').references(() => catalogItemsSchema.id, { onDelete: 'cascade' }).notNull(),
  staffId: integer('staff_id').references(() => staffSchema.id, { onDelete: 'set null' }),
  customerId: integer('customer_id').references(() => customersSchema.id, { onDelete: 'cascade' }).notNull(),
  bookingCode: varchar('booking_code', { length: 64 }).notNull(),
  startTime: timestamp('start_time', { mode: 'date' }).notNull(),
  endTime: timestamp('end_time', { mode: 'date' }).notNull(),
  status: serviceBookingStatusEnum('status').default('pending').notNull(),
  notes: text('notes'),
  addons: jsonb('addons').$type<Array<Record<string, unknown>>>().default(sql`'[]'::jsonb`).notNull(),
  holdExpiresAt: timestamp('hold_expires_at', { mode: 'date', withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow(),
  updatedAt: timestamp('updated_at', { mode: 'date' }).defaultNow(),
}, table => ({
  organizationIdx: index('service_bookings_organization_idx').on(table.organizationId),
  catalogItemIdx: index('service_bookings_catalog_item_idx').on(table.catalogItemId),
  staffIdx: index('service_bookings_staff_idx').on(table.staffId),
  startTimeIdx: index('service_bookings_start_time_idx').on(table.startTime),
  bookingCodeUnique: uniqueIndex('service_bookings_booking_code_idx').on(table.bookingCode),
}));

export const whatsappIntegrationsSchema = pgTable('whatsapp_integrations', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  phoneNumber: varchar('phone_number', { length: 50 }),
  integrationType: varchar('integration_type', { length: 50 }).notNull(), // 'demo' or 'twilio'
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' }).defaultNow().notNull(),
}, (table) => {
  return {
    organizationUnique: uniqueIndex('organization_whatsapp_unique').on(
      table.organizationId,
    ),
  };
});

export const billingSubscriptionsSchema = pgTable('billing_subscriptions', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  provider: varchar('provider', { length: 50 }).notNull(), // 'stripe', 'paystack', 'flutterwave'
  bankAccount: varchar('bank_account', { length: 255 }),
  sortCode: varchar('sort_code', { length: 50 }),
  plan: varchar('plan', { length: 50 }), // 'basic' | 'professional' | 'premium'
  isActive: boolean('is_active').default(false).notNull(),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' }).defaultNow().notNull(),
}, (table) => {
  return {
    organizationUnique: uniqueIndex('organization_billing_subscription_unique').on(
      table.organizationId,
    ),
  };
});

// Subscription cancellations history (reason/comment logging)
export const subscriptionCancellationsSchema = pgTable('subscription_cancellations', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').notNull(),
  stripeSubscriptionId: varchar('stripe_subscription_id', { length: 255 }),
  reason: varchar('reason', { length: 50 }),
  comment: text('comment'),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
});

// ============================================================================
// DEPRECATED: cancellation_rules table - Consolidated into availability_settings
// This table will be dropped in migration 0011
// TODO: Remove this schema definition after migration is complete
// ============================================================================
/*
export const cancellationRulesSchema = mysqlTable('cancellation_rules', {
  id: int('id').primaryKey().autoincrement(),
  organizationId: int('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  policy: varchar('policy', { length: 20 }).notNull(), // 'free', 'partial', 'none'
  timeLimit: int('time_limit').notNull(), // hours before appointment
  refundPercentage: int('refund_percentage').notNull(), // percentage for partial refund (0-100)
  reschedulingPolicy: varchar('rescheduling_policy', { length: 20 }).notNull(), // 'allowed', 'timeLimit', 'notAllowed'
  reschedulingTimeLimit: int('rescheduling_time_limit').notNull(), // hours before appointment
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
}, (table) => {
  return {
    organizationUnique: uniqueIndex('organization_cancellation_rules_unique').on(
      table.organizationId,
    ),
  };
});
*/

// FAQ Templates - Standard questions that businesses answer
export const faqTemplatesSchema = pgTable('faq_templates', {
  id: serial('id').primaryKey(),
  question: text('question').notNull(),
  scope: varchar('scope', { length: 20 }).notNull(), // 'global', 'category'
  category: varchar('category', { length: 100 }), // 'general', 'payments', 'services', 'policies'
  businessCategory: varchar('business_category', { length: 100 }), // 'salon', 'restaurant', 'clinic'
  displayOrder: integer('display_order').default(0),
  isActive: boolean('is_active').default(true).notNull(),
  placeholderHint: text('placeholder_hint'), // Help text for businesses
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' }).defaultNow().notNull(),
}, (table) => {
  return {
    scopeIdx: index('scope_idx').on(table.scope),
    businessCategoryIdx: index('business_category_idx').on(table.businessCategory),
  };
});

// FAQ Answers - Each business's responses to templates + custom FAQs
export const faqAnswersSchema = pgTable('faq_answers', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  faqTemplateId: integer('faq_template_id').references(() => faqTemplatesSchema.id, { onDelete: 'set null' }),
  question: text('question').notNull(), // Used for custom FAQs
  answer: text('answer').notNull(),
  category: varchar('category', { length: 100 }),
  displayOrder: integer('display_order').default(0),
  isVisible: boolean('is_visible').default(true).notNull(),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' }).defaultNow().notNull(),
}, (table) => {
  return {
    organizationTemplateUnique: uniqueIndex('organization_template_unique').on(
      table.organizationId,
      table.faqTemplateId,
    ),
    organizationIdx: index('organization_idx').on(table.organizationId),
  };
});

// Customers - Store customer information for appointments
export const customersSchema = pgTable('customers', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  email: varchar('email', { length: 255 }),
  phone: varchar('phone', { length: 50 }),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' }).defaultNow().notNull(),
}, (table) => {
  return {
    organizationIdx: index('customers_organization_idx').on(table.organizationId),
    organizationPhoneUnique: uniqueIndex('customers_org_phone_unique').on(
      table.organizationId,
      table.phone,
    ),
    organizationEmailUnique: uniqueIndex('customers_org_email_unique').on(
      table.organizationId,
      table.email,
    ),
  };
});

// Appointments - Main appointment booking table
export const appointmentsSchema = pgTable('appointments', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  customerId: integer('customer_id').references(() => customersSchema.id, { onDelete: 'restrict' }).notNull(),
  catalogItemId: integer('catalog_item_id').references(() => catalogItemsSchema.id, { onDelete: 'restrict' }).notNull(),
  staffId: integer('staff_id').references(() => staffSchema.id, { onDelete: 'restrict' }).notNull(),
  appointmentDate: date('appointment_date').notNull(), // Date only
  appointmentTime: time('appointment_time').notNull(), // Time only
  appointmentDatetime: timestamp('appointment_datetime', { mode: 'date' }).notNull(), // Full datetime for querying
  totalAmount: numeric('total_amount', { precision: 10, scale: 2 }).notNull(),
  paidAmount: numeric('paid_amount', { precision: 10, scale: 2 }).default('0.00').notNull(),
  balanceDue: numeric('balance_due', { precision: 10, scale: 2 }).default('0.00').notNull(),
  status: varchar('status', { length: 20 }).notNull(), // 'scheduled', 'completed', 'cancelled', 'no_show'
  notes: text('notes'),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' }).defaultNow().notNull(),
}, (table) => {
  return {
    organizationIdx: index('appointments_organization_idx').on(table.organizationId),
    customerIdx: index('appointments_customer_idx').on(table.customerId),
    catalogItemIdx: index('appointments_catalog_item_idx').on(table.catalogItemId),
    staffIdx: index('appointments_staff_idx').on(table.staffId),
    appointmentDatetimeIdx: index('appointments_datetime_idx').on(table.appointmentDatetime),
    statusIdx: index('appointments_status_idx').on(table.status),
  };
});

// Payments - Unified payments table supporting multiple booking types
export const paymentsSchema = pgTable('payments', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  bookingType: varchar('booking_type', { length: 20 }).default('appointment').notNull(),
  bookingId: integer('booking_id').notNull(),
  amount: numeric('amount', { precision: 10, scale: 2 }).notNull(),
  amountMinor: bigint('amount_minor', { mode: 'number' }).notNull().default(0),
  currency: varchar('currency', { length: 10 }),
  paymentMethod: varchar('payment_method', { length: 50 }), // 'cash', 'card', 'online', 'other'
  paymentDate: timestamp('payment_date', { mode: 'date' }).notNull(),
  reference: varchar('reference', { length: 255 }), // Payment reference/transaction ID
  stripePaymentIntentId: varchar('stripe_payment_intent_id', { length: 255 }),
  stripeChargeId: varchar('stripe_charge_id', { length: 255 }),
  status: varchar('status', { length: 20 }).default('succeeded'),
  raw: jsonb('raw').$type<Record<string, unknown>>().default(sql`'{}'::jsonb`).notNull(),
  notes: text('notes'),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' }).defaultNow().notNull(),
}, (table) => {
  return {
    organizationIdx: index('payments_organization_idx').on(table.organizationId),
    bookingIdx: index('payments_booking_idx').on(table.bookingType, table.bookingId),
    paymentDateIdx: index('payments_date_idx').on(table.paymentDate),
    uniqueStripe: uniqueIndex('payments_unique_stripe_intent').on(
      table.organizationId,
      table.bookingType,
      table.bookingId,
      table.stripePaymentIntentId,
    ),
  };
});

// Cancellations - Unified cancellations table supporting multiple booking types
export const cancellationsSchema = pgTable('cancellations', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  bookingType: varchar('booking_type', { length: 20 }).default('appointment').notNull(),
  bookingId: integer('booking_id').notNull(),
  cancellationType: varchar('cancellation_type', { length: 20 }).notNull(), // 'no_show', 'cancelled', 'rescheduled'
  reason: text('reason'), // Detailed reason for cancellation
  cancelledAt: timestamp('cancelled_at', { mode: 'date' }).notNull(),
  notes: text('notes'),
  refundAmount: numeric('refund_amount', { precision: 10, scale: 2 }).default('0.00').notNull(),
  refundAmountMinor: bigint('refund_amount_minor', { mode: 'number' }).notNull().default(0),
  refundCurrency: varchar('refund_currency', { length: 10 }),
  refundStatus: varchar('refund_status', { length: 20 }).default('not_applicable').notNull(),
  processorRef: varchar('processor_ref', { length: 255 }),
  processedAt: timestamp('processed_at', { mode: 'date' }),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' }).defaultNow().notNull(),
}, (table) => {
  return {
    bookingIdx: index('cancellations_booking_idx').on(table.bookingType, table.bookingId),
    cancelledAtIdx: index('cancellations_date_idx').on(table.cancelledAt),
    refundStatusProcessedIdx: index('cancellations_refund_status_processed_idx').on(table.refundStatus, table.processedAt),
    refundStatusCheck: check(
      'cancellations_refund_status_check',
      sql`${table.refundStatus} IN ('not_applicable','pending','processed','failed')`,
    ),
  };
});

export const webhookEventsSchema = pgTable('webhook_events', {
  id: serial('id').primaryKey(),
  stripeEventId: varchar('stripe_event_id', { length: 255 }).notNull(),
  type: varchar('type', { length: 100 }),
  receivedAt: timestamp('received_at', { mode: 'date' }).defaultNow().notNull(),
  raw: jsonb('raw').$type<Record<string, unknown>>().notNull(),
}, (table) => {
  return {
    stripeEventUnique: uniqueIndex('webhook_events_stripe_event_unique').on(table.stripeEventId),
  };
});

// Room Types - For hospitality businesses (hotels, guesthouses, etc.)
// room_types, services, and room_extras consolidated into catalogItemsSchema

// Hotel Availability - DEPRECATED: Now consolidated into availability_settings
// This schema is kept temporarily for migration purposes only
// TODO: Remove after migration is complete

// Availability Settings - Consolidated availability configuration (general + hotels)
export const availabilitySettingsSchema = pgTable('availability_settings', {
  id: uuid('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  config: jsonb('config').$type<{
    business_hours: Array<{
      dayOfWeek: number;
      isOpen: boolean;
      startTime: string;
      endTime: string;
    }>;
    booking_rules: {
      earliestBookingHours: number;
      latestBookingHours: number; // Changed from latestBookingDays for consistency
    };
    cancellation_rules: {
      refundType: 'free' | 'partial' | 'none';
      cancelBeforeHours: number;
      refundPercent: number;
    };
    rescheduling_policy: {
      type: 'always' | 'allowed_until' | 'not_allowed';
      rescheduleBeforeHours?: number;
    };
    hotel_settings?: {
      checkInTime: string;
      checkOutTime: string;
      blackoutDates: Array<{
        dateFrom: string;
        dateTo?: string | null;
        notes?: string;
      }>;
    };
  }>().notNull(),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' }).defaultNow().notNull(),
}, (table) => {
  return {
    organizationIdUnique: uniqueIndex('availability_settings_organization_id_unique').on(table.organizationId),
    organizationIdIdx: index('availability_settings_organization_id_idx').on(table.organizationId),
  };
});
