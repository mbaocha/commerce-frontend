import type { Buffer } from 'node:buffer';

import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  check,
  customType,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  pgView,
  primaryKey,
  serial,
  text,
  time,
  timestamp,
  unique,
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

// Custom vector type for pgvector (768 dimensions for gte-base embeddings)
const vector512 = customType<{ data: number[]; driverData: string }>({
  dataType: () => 'vector(512)',
  toDriver: (value: number[]) => `[${value.join(',')}]`,
  fromDriver: (value: string) => {
    const cleaned = value.replace(/[[\]]/g, '');
    return cleaned.split(',').map(Number.parseFloat);
  },
});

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
  businessCategoryId: varchar('business_category_id', { length: 100 }),
  serviceCategories: jsonb('service_categories').$type<string[]>().default(sql`'[]'::jsonb`).notNull(),
  businessAddress: text('business_address'),
  businessPhone: varchar('business_phone', { length: 50 }),
  businessAbout: text('business_about'),
  country: varchar('country', { length: 2 }), // ISO 3166-1 alpha-2 country code
  timezone: varchar('timezone', { length: 100 }),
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
  // Booking code generation
  bookingCodePrefix: varchar('booking_code_prefix', { length: 10 }), // e.g., 'POP', 'BLESS'
  nextBookingNumber: integer('next_booking_number').default(1).notNull(), // Sequential counter for booking codes
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' }).defaultNow().notNull(),
}, table => ({
  clerkOrgIdIdx: uniqueIndex('clerk_org_id_idx').on(table.clerkOrgId),
  businessCategoryIdIdx: index('business_category_id_idx').on(table.businessCategoryId),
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

export const organizationEntityPublicationsSchema = pgTable('organization_entity_publications', {
  organizationId: integer('organization_id').primaryKey()
    .references(() => organizationsSchema.id, { onDelete: 'cascade' }),
  revision: uuid('revision').notNull(),
  entityConfiguration: jsonb('entity_configuration').$type<Record<string, unknown>>(),
});

export const catalogItemTypeEnum = pgEnum('catalog_item_type', ['service', 'reservation']);

export const catalogItemsSchema = pgTable('catalog_items', {
  optionImageRevision: uuid('option_image_revision'),
  imageRevision: uuid('image_revision'),
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  type: catalogItemTypeEnum('type').notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  canonicalKey: varchar('canonical_key', { length: 255 }),
  config: jsonb('config').$type<Record<string, unknown>>().default(sql`'{}'::jsonb`).notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' }).defaultNow().notNull(),
}, table => ({
  organizationIdx: index('catalog_items_organization_idx').on(table.organizationId),
  organizationTypeIdx: index('catalog_items_organization_type_idx').on(table.organizationId, table.type),
  organizationCanonicalIdx: index('catalog_items_org_canonical_idx').on(table.organizationId, table.canonicalKey),
  organizationUpdatedIdx: index('catalog_items_org_updated_idx').on(table.organizationId, table.updatedAt),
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

export const staffServicesSchema = pgTable('staff_services', {
  id: serial('id').primaryKey(),
  staffId: integer('staff_id').references(() => staffSchema.id, { onDelete: 'cascade' }).notNull(),
  serviceId: integer('service_id').references(() => catalogItemsSchema.id, { onDelete: 'cascade' }).notNull(),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' }).defaultNow().notNull(),
}, table => ({
  staffServiceUnique: uniqueIndex('staff_services_staff_service_unique').on(table.staffId, table.serviceId),
  staffIdx: index('staff_services_staff_idx').on(table.staffId),
  serviceIdx: index('staff_services_service_idx').on(table.serviceId),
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

// Customers - Store customer information for appointments
export const customersSchema = pgTable('customers', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  email: varchar('email', { length: 255 }),
  phone: varchar('phone', { length: 50 }),
  dob: date('dob'),
  meta: jsonb('meta').$type<{
    address?: string;
    idType?: 'passport' | 'national_id' | 'driver_license' | 'voter_id' | 'other';
    idNumber?: string;
    idNotes?: string;
  }>().default(sql`'{}'::jsonb`).notNull(),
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

export const bookingsSchema = pgTable('bookings', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  customerId: integer('customer_id').references(() => customersSchema.id, { onDelete: 'cascade' }).notNull(),
  catalogItemId: integer('catalog_item_id').references(() => catalogItemsSchema.id, { onDelete: 'cascade' }).notNull(),
  bookingType: varchar('booking_type', { length: 20 }).$type<'service' | 'room' | 'reservation'>().notNull(),
  status: varchar('status', { length: 20 }).notNull(),
  startsAt: timestamp('starts_at', { mode: 'date', withTimezone: true }).notNull(),
  endsAt: timestamp('ends_at', { mode: 'date', withTimezone: true }).notNull(),
  totalAmount: numeric('total_amount', { precision: 12, scale: 2 }).default('0.00').notNull(),
  refundBalanceVerified: boolean('refund_balance_verified').notNull().default(false),
  paidAmount: numeric('paid_amount', { precision: 12, scale: 2 }).default('0.00').notNull(),
  balanceDue: numeric('balance_due', { precision: 12, scale: 2 }).default('0.00').notNull(),
  notes: text('notes'),
  meta: jsonb('meta').$type<Record<string, unknown>>().default(sql`'{}'::jsonb`).notNull(),
  /** Physical column `booking_subject`; stores flat BookingSubjectSnapshot JSON. */
  bookingSubject: jsonb('booking_subject').$type<import('@/types/bookedFor').BookingSubjectSnapshot | null>(),
  staffId: integer('staff_id')
    .references(() => staffSchema.id, { onDelete: 'set null' }),
  roomId: integer('room_id'),
  bookingCode: varchar('booking_code', { length: 50 }), // Per-organization sequential booking code (e.g., POP-000001)
  createdBy: varchar('created_by', { length: 255 }), // Clerk user ID who created this booking
  updatedBy: varchar('updated_by', { length: 255 }), // Clerk user ID who last updated this booking
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' }).defaultNow().notNull(),
}, table => ({
  organizationIdx: index('bookings_organization_id_idx').on(table.organizationId),
  bookingTypeIdx: index('bookings_booking_type_idx').on(table.bookingType),
  statusIdx: index('bookings_status_idx').on(table.status),
  timeWindowIdx: index('bookings_time_window_idx').on(table.startsAt, table.endsAt),
  bookingCodeIdx: index('bookings_booking_code_idx').on(table.bookingCode),
  orgCodeUnique: uniqueIndex('bookings_org_code_unique_idx').on(table.organizationId, table.bookingCode),
}));

// Payments - Unified payments table supporting multiple booking types
export const paymentsSchema = pgTable('payments', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  bookingType: varchar('booking_type', { length: 20 }).default('service').notNull(),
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
  createdBy: varchar('created_by', { length: 255 }), // Clerk user ID who recorded this payment
  updatedBy: varchar('updated_by', { length: 255 }), // Clerk user ID who last updated this payment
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
  bookingType: varchar('booking_type', { length: 20 }).default('service').notNull(),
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
  createdBy: varchar('created_by', { length: 255 }), // Clerk user ID who created this cancellation
  updatedBy: varchar('updated_by', { length: 255 }), // Clerk user ID who last updated this cancellation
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
      guestRequirements?: {
        requirementLevel: 'none' | 'primary_on_checkin' | 'all_on_checkin';
        allowedTypes: Array<'passport' | 'national_id' | 'driver_license' | 'voter_id' | 'other'>;
        captureMode: 'number_only' | 'number_and_type';
        requireVerificationCheckbox: boolean;
        allowIdNotes: boolean;
        collectDobForPrimary: boolean;
        collectDobForOtherAdults: boolean;
        collectDobForMinors: boolean;
        collectAddressForPrimary: boolean;
      };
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

// Payment Options Settings - Front-desk operational payment configurations
export const paymentOptionsSettingsSchema = pgTable('payment_options_settings', {
  id: uuid('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  config: jsonb('config').$type<{
    paymentMethods: Array<{
      id: string; // e.g., 'cash', 'pos', 'transfer', 'mobile_money', 'online', 'other'
      enabled: boolean;
      displayLabel: string; // Short label for chips (e.g., 'Cash', 'POS', 'Momo')
      fullName: string; // Full method name (e.g., 'Cash', 'POS / Card Terminal', 'Mobile Money')
      notes?: string; // Optional notes/description
    }>;
  }>().notNull(),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' }).defaultNow().notNull(),
}, (table) => {
  return {
    organizationIdUnique: uniqueIndex('payment_options_settings_organization_id_unique').on(table.organizationId),
    organizationIdIdx: index('payment_options_settings_organization_id_idx').on(table.organizationId),
  };
});

// Knowledge Documents - Tracks uploaded files for RAG pipeline
export const knowledgeDocumentsSchema = pgTable('knowledge_documents', {
  id: serial('id').primaryKey(),
  orgId: integer('org_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  fileUrl: text('file_url').notNull(),
  fileType: varchar('file_type', { length: 20 }).notNull(),
  fileSizeBytes: integer('file_size_bytes').notNull(),
  status: varchar('status', { length: 20 }).notNull().default('pending'),
  error: text('error'),
  serviceIds: integer('service_ids').array(),
  mediaRevision: uuid('media_revision'),
  description: text('description'),
  transcript: text('transcript'),
  alt: text('alt'),
  comparison: boolean('comparison').notNull().default(false),
  chunkCount: integer('chunk_count'),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' }).defaultNow().notNull(),
}, table => ({
  orgIdx: index('knowledge_documents_org_idx').on(table.orgId),
  orgStatusIdx: index('knowledge_documents_org_status_idx').on(table.orgId, table.status),
}));

// Knowledge Chunks - Unified vector store for documents and catalogue descriptions
export const knowledgeChunksSchema = pgTable('knowledge_chunks', {
  id: serial('id').primaryKey(),
  orgId: integer('org_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  sourceType: varchar('source_type', { length: 20 }).notNull(), // 'document' | 'service' | 'room'
  sourceId: integer('source_id').notNull(),
  content: text('content').notNull(),
  embedding: vector512('embedding').notNull(),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
}, table => ({
  orgIdx: index('knowledge_chunks_org_idx').on(table.orgId),
  sourceIdx: index('knowledge_chunks_source_idx').on(table.orgId, table.sourceType, table.sourceId),
}));

// Audit Logs - Track all cancellation and refund actions
export const auditLogsSchema = pgTable('audit_logs', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  action: varchar('action', { length: 50 }).notNull(), // 'booking_cancelled', 'booking_refunded', etc.
  entityType: varchar('entity_type', { length: 20 }).notNull(), // 'booking', 'cancellation', 'refund'
  entityId: integer('entity_id').notNull(),
  userId: varchar('user_id', { length: 255 }), // Clerk user ID
  metadata: jsonb('metadata').$type<Record<string, unknown>>().default(sql`'{}'::jsonb`).notNull(),
  description: text('description'),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
}, (table) => {
  return {
    organizationIdx: index('audit_logs_organization_idx').on(table.organizationId),
    entityIdx: index('audit_logs_entity_idx').on(table.entityType, table.entityId),
    createdAtIdx: index('audit_logs_created_at_idx').on(table.createdAt),
  };
});

/** Idempotent Core mutation replay store (Phase C: booking.cancel, booking.reschedule). */
export const idempotencyRecordsSchema = pgTable('idempotency_records', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  operation: varchar('operation', { length: 64 }).notNull(),
  idempotencyKey: varchar('idempotency_key', { length: 255 }).notNull(),
  requestFingerprint: varchar('request_fingerprint', { length: 64 }).notNull(),
  status: varchar('status', { length: 20 }).$type<'processing' | 'completed' | 'failed'>().notNull().default('processing'),
  response: jsonb('response').$type<Record<string, unknown> | null>(),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' }).defaultNow().notNull(),
}, table => ({
  scopeUnique: uniqueIndex('idempotency_records_scope_unique').on(
    table.organizationId,
    table.operation,
    table.idempotencyKey,
  ),
  orgOpIdx: index('idempotency_records_org_op_idx').on(table.organizationId, table.operation),
  statusCheck: check(
    'idempotency_records_status_check',
    sql`${table.status} IN ('processing', 'completed', 'failed')`,
  ),
}));

export const serviceRefundOperationsSchema = pgTable('service_refund_operations', {
  id: serial('id').primaryKey(),
  receiptId: integer('receipt_id').notNull().unique().references(() => idempotencyRecordsSchema.id, { onDelete: 'cascade' }),
  organizationId: integer('organization_id').notNull().references(() => organizationsSchema.id, { onDelete: 'cascade' }),
  bookingId: integer('booking_id').notNull().references(() => bookingsSchema.id, { onDelete: 'cascade' }),
  cancellationId: integer('cancellation_id'),
  amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
  currency: varchar('currency', { length: 3 }).notNull(),
  method: varchar('method', { length: 50 }).notNull(),
  notes: text('notes'),
  updatedBy: varchar('updated_by', { length: 255 }),
  paymentId: integer('payment_id'),
  providerKey: uuid('provider_key').notNull().defaultRandom().unique(),
  stripeAccount: varchar('stripe_account', { length: 255 }),
  stripePaymentIntentId: varchar('stripe_payment_intent_id', { length: 255 }),
  stripeChargeId: varchar('stripe_charge_id', { length: 255 }),
  providerRef: varchar('provider_ref', { length: 255 }).unique(),
  status: varchar('status', { length: 20 }).$type<'pending' | 'processed' | 'failed'>().notNull(),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  processedAt: timestamp('processed_at', { mode: 'date' }),
}, table => ({
  bookingIdx: index('service_refund_operations_booking_idx').on(table.organizationId, table.bookingId),
  amountCheck: check('service_refund_operations_amount_minor_check', sql`${table.amountMinor} BETWEEN 1 AND 9999999999`),
  statusCheck: check('service_refund_operations_status_check', sql`${table.status} IN ('pending', 'processed', 'failed')`),
}));

export const dashboardRefundRecords = pgView('dashboard_refund_records', {
  id: integer('id').notNull(),
  organizationId: integer('organization_id').notNull(),
  bookingType: varchar('booking_type', { length: 20 }).notNull(),
  bookingId: integer('booking_id').notNull(),
  cancellationType: varchar('cancellation_type', { length: 20 }),
  refundAmount: numeric('refund_amount').notNull(),
  refundAmountMinor: bigint('refund_amount_minor', { mode: 'number' }).notNull(),
  refundCurrency: varchar('refund_currency', { length: 10 }),
  refundStatus: varchar('refund_status', { length: 20 }).notNull(),
  refundMethod: varchar('refund_method', { length: 255 }),
  processorRef: varchar('processor_ref', { length: 255 }),
  notes: text('notes'),
  processedAt: timestamp('processed_at', { mode: 'date' }),
  updatedBy: varchar('updated_by', { length: 255 }),
  submittedAt: timestamp('submitted_at', { mode: 'date' }).notNull(),
  transactionAt: timestamp('transaction_at', { mode: 'date' }),
}).existing();

export const chatInstallations = pgTable('chat_installations', {
  organizationId: integer('organization_id').notNull().references(() => organizationsSchema.id),
  id: uuid('id').defaultRandom().notNull(),
  origin: text('origin'),
  revision: uuid('revision').defaultRandom().notNull(),
  enabled: boolean('enabled').notNull().default(false),
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
  channel: text('channel').notNull().default('web'),
}, table => ({
  identity: primaryKey({ columns: [table.organizationId, table.id] }),
  site: uniqueIndex('chat_tenant_origin').on(table.organizationId, table.origin),
  verification: check('chat_verification', sql`NOT ${table.enabled} OR ${table.verifiedAt} IS NOT NULL`),
  channelIdentity: unique('chat_installation_channel').on(table.organizationId, table.id, table.channel),
  channels: check('chat_channel', sql`${table.channel} IN ('web', 'whatsapp')`),
  originChannel: check('chat_channel_origin', sql`(${table.channel} = 'web') = (${table.origin} IS NOT NULL)`),
}));

// ADR-012 Phase 6: one WhatsApp number bound to one WhatsApp installation. Routing authority;
// written only by the operator command (the runtime role reads it).
export const whatsappEndpoints = pgTable('whatsapp_endpoints', {
  organizationId: integer('organization_id').notNull(),
  installationId: uuid('installation_id').notNull(),
  channel: text('channel').notNull().default('whatsapp'),
  phoneNumberId: text('phone_number_id').notNull(),
  wabaId: text('waba_id').notNull(),
  appRef: text('app_ref').notNull(),
  credentialRef: text('credential_ref').notNull(),
  displayName: text('display_name').notNull(),
  displayPhoneNumber: text('display_phone_number'),
  production: boolean('production').notNull().default(true),
  consentMode: text('consent_mode'),
  qualification: jsonb('qualification').notNull().default(sql`'{}'::jsonb`),
  webInstallationId: uuid('web_installation_id'),
  webChannel: text('web_channel').notNull().default('web'),
  active: boolean('active').notNull().default(false),
  revision: uuid('revision').notNull(),
}, table => ({
  identity: primaryKey({ columns: [table.organizationId, table.installationId] }),
  installation: foreignKey({
    name: 'whatsapp_endpoint_installation',
    columns: [table.organizationId, table.installationId, table.channel],
    foreignColumns: [chatInstallations.organizationId, chatInstallations.id, chatInstallations.channel],
  }),
  webInstallation: foreignKey({
    name: 'whatsapp_endpoint_web_installation',
    columns: [table.organizationId, table.webInstallationId, table.webChannel],
    foreignColumns: [chatInstallations.organizationId, chatInstallations.id, chatInstallations.channel],
  }),
  activeNumber: uniqueIndex('whatsapp_endpoint_active_number').on(table.phoneNumberId).where(sql`${table.active}`),
  channels: check('whatsapp_endpoint_channel', sql`${table.channel} = 'whatsapp'`),
  webChannels: check('whatsapp_endpoint_web_channel', sql`${table.webChannel} = 'web'`),
  phoneNumber: check('whatsapp_endpoint_phone_number_id', sql`${table.phoneNumberId} ~ '^[0-9]{1,32}$'`),
  waba: check('whatsapp_endpoint_waba_id', sql`${table.wabaId} ~ '^[0-9]{1,32}$'`),
  app: check('whatsapp_endpoint_app_ref', sql`${table.appRef} ~ '^[a-z0-9][a-z0-9_-]{0,31}$'`),
  credential: check('whatsapp_endpoint_credential_ref', sql`${table.credentialRef} ~ '^wa-[a-z0-9][a-z0-9_-]{0,60}$'`),
  name: check('whatsapp_endpoint_display_name', sql`length(${table.displayName}) BETWEEN 1 AND 128`),
  displayNumber: check('whatsapp_endpoint_display_phone_number', sql`${table.displayPhoneNumber} ~ '^[+][0-9]{6,15}$'`),
  consent: check('whatsapp_endpoint_consent_mode', sql`${table.consentMode} IN ('notice', 'explicit')`),
}));

// ADR-012 Phase 6 (6C-1): durable WhatsApp transport. User and message identifiers are keyed
// digests; addresses and text are ciphertext. Every row is bound to one endpoint.
const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });

export const whatsappThreads = pgTable('whatsapp_threads', {
  organizationId: integer('organization_id').notNull(),
  installationId: uuid('installation_id').notNull(),
  id: uuid('id').notNull(),
  userDigest: text('user_digest').notNull(),
  digestKeyId: text('digest_key_id').notNull(),
  address: bytea('address'),
  addressKeyId: text('address_key_id'),
  retiredAt: timestamp('retired_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  // When the message or change that set the address was sent, and the privacy notice already shown (6C-2).
  addressSentAt: timestamp('address_sent_at', { withTimezone: true }),
  noticeVersion: text('notice_version'),
}, table => ({
  identity: primaryKey({ columns: [table.organizationId, table.installationId, table.id] }),
  endpoint: foreignKey({
    name: 'whatsapp_thread_endpoint',
    columns: [table.organizationId, table.installationId],
    foreignColumns: [whatsappEndpoints.organizationId, whatsappEndpoints.installationId],
  }),
  liveUser: uniqueIndex('whatsapp_thread_live_user').on(table.organizationId, table.installationId, table.userDigest).where(sql`${table.retiredAt} IS NULL`),
  addressKey: check('whatsapp_thread_address_key', sql`(${table.address} IS NULL) = (${table.addressKeyId} IS NULL)`),
  retired: check('whatsapp_thread_retired', sql`(${table.retiredAt} IS NULL) = (${table.address} IS NOT NULL)`),
}));

export const whatsappEvents = pgTable('whatsapp_events', {
  organizationId: integer('organization_id').notNull(),
  installationId: uuid('installation_id').notNull(),
  id: uuid('id').notNull(),
  threadId: uuid('thread_id').notNull(),
  messageDigest: text('message_digest').notNull(),
  digestKeyId: text('digest_key_id').notNull(),
  seq: bigserial('seq', { mode: 'number' }).notNull(),
  kind: text('kind').notNull(),
  contentType: text('content_type').notNull(),
  content: bytea('content'),
  contentKeyId: text('content_key_id'),
  sentAt: timestamp('sent_at', { withTimezone: true }).notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  state: text('state').notNull(),
  attempts: integer('attempts').notNull().default(0),
  availableAt: timestamp('available_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  leaseToken: uuid('lease_token'),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  outcome: text('outcome'),
  settledAt: timestamp('settled_at', { withTimezone: true }),
  // The dispatch record (6C-2): what was sent to Core, kept until the event is purged.
  dispatchConversationId: uuid('dispatch_conversation_id'),
  dispatchActorId: uuid('dispatch_actor_id'),
  dispatchRevision: bigint('dispatch_revision', { mode: 'number' }),
  dispatchRetryId: uuid('dispatch_retry_id'),
  dispatchCount: integer('dispatch_count').notNull().default(0),
  dispatchRestarted: boolean('dispatch_restarted').notNull().default(false),
  // What the other participants had sent when this message first went to Core; NULL is not recorded.
  dispatchOthers: text('dispatch_others'),
}, table => ({
  identity: primaryKey({ columns: [table.organizationId, table.installationId, table.id] }),
  endpoint: foreignKey({
    name: 'whatsapp_event_endpoint',
    columns: [table.organizationId, table.installationId],
    foreignColumns: [whatsappEndpoints.organizationId, whatsappEndpoints.installationId],
  }),
  thread: foreignKey({
    name: 'whatsapp_event_thread',
    columns: [table.organizationId, table.installationId, table.threadId],
    foreignColumns: [whatsappThreads.organizationId, whatsappThreads.installationId, whatsappThreads.id],
  }),
  message: uniqueIndex('whatsapp_event_message').on(table.organizationId, table.installationId, table.messageDigest),
  claim: index('whatsapp_event_claim').on(table.state, table.availableAt),
  order: index('whatsapp_event_order').on(table.organizationId, table.installationId, table.threadId, table.seq),
  age: index('whatsapp_event_age').on(table.receivedAt),
  kinds: check('whatsapp_event_kind', sql`${table.kind} IN ('message', 'identity_change')`),
  contentTypes: check('whatsapp_event_content_type', sql`${table.contentType} IN ('text', 'audio', 'file', 'unsupported')`),
  states: check('whatsapp_event_state', sql`${table.state} IN ('pending', 'claimed', 'done', 'failed', 'expired')`),
  change: check('whatsapp_event_identity_change', sql`${table.kind} <> 'identity_change' OR ${table.state} = 'done'`),
  contentKey: check('whatsapp_event_content_key', sql`(${table.content} IS NULL) = (${table.contentKeyId} IS NULL)`),
  held: check('whatsapp_event_content_held', sql`${table.content} IS NULL OR ${table.state} IN ('pending', 'claimed')`),
  lease: check('whatsapp_event_lease', sql`(${table.state} = 'claimed') = (${table.leaseToken} IS NOT NULL AND ${table.leaseUntil} IS NOT NULL)`),
  dispatch: check('whatsapp_event_dispatch', sql`(${table.dispatchCount} = 0 AND ${table.dispatchConversationId} IS NULL AND ${table.dispatchActorId} IS NULL AND ${table.dispatchRetryId} IS NULL AND ${table.dispatchRevision} IS NULL) OR (${table.dispatchCount} > 0 AND ${table.dispatchConversationId} IS NOT NULL AND ${table.dispatchActorId} IS NOT NULL AND ${table.dispatchRetryId} IS NOT NULL)`),
}));

export const whatsappDeliveries = pgTable('whatsapp_deliveries', {
  organizationId: integer('organization_id').notNull(),
  installationId: uuid('installation_id').notNull(),
  id: uuid('id').notNull(),
  eventId: uuid('event_id').notNull(),
  threadId: uuid('thread_id').notNull(),
  part: integer('part').notNull(),
  content: bytea('content'),
  contentKeyId: text('content_key_id'),
  state: text('state').notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  availableAt: timestamp('available_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  leaseToken: uuid('lease_token'),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  providerDigest: text('provider_digest'),
  providerKeyId: text('provider_key_id'),
  errorCode: integer('error_code'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  readAt: timestamp('read_at', { withTimezone: true }),
  finalAt: timestamp('final_at', { withTimezone: true }),
  // The Core reply a part carries, and whether it is that reply's text unchanged (6C-2).
  replyOrdinal: bigint('reply_ordinal', { mode: 'number' }),
  unaltered: boolean('unaltered').notNull().default(false),
}, table => ({
  identity: primaryKey({ columns: [table.organizationId, table.installationId, table.id] }),
  endpoint: foreignKey({
    name: 'whatsapp_delivery_endpoint',
    columns: [table.organizationId, table.installationId],
    foreignColumns: [whatsappEndpoints.organizationId, whatsappEndpoints.installationId],
  }),
  event: foreignKey({
    name: 'whatsapp_delivery_event',
    columns: [table.organizationId, table.installationId, table.eventId],
    foreignColumns: [whatsappEvents.organizationId, whatsappEvents.installationId, whatsappEvents.id],
  }),
  thread: foreignKey({
    name: 'whatsapp_delivery_thread',
    columns: [table.organizationId, table.installationId, table.threadId],
    foreignColumns: [whatsappThreads.organizationId, whatsappThreads.installationId, whatsappThreads.id],
  }),
  parts: uniqueIndex('whatsapp_delivery_part').on(table.organizationId, table.installationId, table.eventId, table.part),
  provider: uniqueIndex('whatsapp_delivery_provider').on(table.organizationId, table.installationId, table.providerDigest).where(sql`${table.providerDigest} IS NOT NULL`),
  claim: index('whatsapp_delivery_claim').on(table.state, table.availableAt),
  order: index('whatsapp_delivery_order').on(table.organizationId, table.installationId, table.threadId),
  age: index('whatsapp_delivery_age').on(table.createdAt),
  states: check('whatsapp_delivery_state', sql`${table.state} IN ('pending', 'sending', 'accepted', 'sent', 'delivered', 'read', 'unknown', 'failed', 'expired')`),
  contentKey: check('whatsapp_delivery_content_key', sql`(${table.content} IS NULL) = (${table.contentKeyId} IS NULL)`),
  held: check('whatsapp_delivery_content_held', sql`${table.content} IS NULL OR ${table.state} IN ('pending', 'sending')`),
  providerKey: check('whatsapp_delivery_provider_key', sql`(${table.providerDigest} IS NULL) = (${table.providerKeyId} IS NULL)`),
}));

export const chatVisitorGrants = pgTable('chat_visitor_grants', {
  bindingRevision: uuid('binding_revision').defaultRandom().notNull(),
  alertActivatedAt: timestamp('alert_activated_at', { withTimezone: true }),
  alertObservedAt: timestamp('alert_observed_at', { withTimezone: true }),
  mailboxId: uuid('mailbox_id'),
  bindingDigest: text('binding_digest'),
  bindingVerifiedAt: timestamp('binding_verified_at', { withTimezone: true }),
  bindingUntil: timestamp('binding_until', { withTimezone: true }),
  emailAlerts: boolean('email_alerts').default(false).notNull(),
  allowRecovery: boolean('allow_recovery').default(false).notNull(),
  organizationId: integer('organization_id').notNull(),
  installationId: uuid('installation_id').notNull(),
  installationRevision: uuid('installation_revision').notNull(),
  conversationId: uuid('conversation_id').notNull(),
  actorId: uuid('actor_id').notNull(),
  tokenDigest: text('token_digest'),
  issuedAt: timestamp('issued_at', { withTimezone: true }).defaultNow().notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  // Set once by the verified (customer) rotation, never cleared. No identity data (ADR-011 D05-A.1).
  customerUpgradedAt: timestamp('customer_upgraded_at', { withTimezone: true }),
  // ADR-012 2A: the binding and provider session that own an upgraded grant. No FK; cleared by erasure and retention.
  customerBindingId: uuid('customer_binding_id'),
  providerSessionDigest: text('provider_session_digest'),
  // A WhatsApp thread holds the grant instead of a token (6C-2); its last resolved Core revision.
  threadId: uuid('thread_id'),
  coreRevision: bigint('core_revision', { mode: 'number' }),
  // ADR-012 6E-b: a bound thread grant is proved by its redeemed link and encrypted session id, not a session digest.
  linkId: uuid('link_id'),
  sessionCiphertext: text('session_ciphertext'),
}, table => ({
  associationPair: check('chat_grant_association_pair', sql`CASE WHEN ${table.threadId} IS NULL THEN (${table.customerBindingId} IS NULL) = (${table.providerSessionDigest} IS NULL) AND ${table.linkId} IS NULL AND ${table.sessionCiphertext} IS NULL ELSE ${table.providerSessionDigest} IS NULL AND (${table.customerBindingId} IS NULL) = (${table.linkId} IS NULL) AND (${table.customerBindingId} IS NULL) = (${table.sessionCiphertext} IS NULL) END`),
  sessionDigestFormat: check('chat_grant_session_digest_format', sql`${table.providerSessionDigest} ~ '^[0-9a-f]{64}$'`),
  associationUpgraded: check('chat_grant_association_requires_upgrade', sql`${table.customerBindingId} IS NULL OR ${table.customerUpgradedAt} IS NOT NULL`),
  activeUpgradeComplete: check('chat_grant_active_upgrade_complete', sql`${table.revokedAt} IS NOT NULL OR ${table.customerUpgradedAt} IS NULL OR (${table.customerBindingId} IS NOT NULL AND (${table.providerSessionDigest} IS NOT NULL OR (${table.threadId} IS NOT NULL AND ${table.linkId} IS NOT NULL AND ${table.sessionCiphertext} IS NOT NULL)))`),
  identity: primaryKey({ columns: [table.organizationId, table.conversationId, table.actorId] }),
  token: uniqueIndex('chat_visitor_token').on(table.tokenDigest),
  mailbox: uniqueIndex('chat_visitor_mailbox').on(table.mailboxId),
  liveThread: uniqueIndex('chat_visitor_live_thread').on(table.organizationId, table.installationId, table.threadId).where(sql`${table.threadId} IS NOT NULL AND ${table.revokedAt} IS NULL`),
  oneHolder: check('chat_grant_one_holder', sql`(${table.tokenDigest} IS NULL) <> (${table.threadId} IS NULL)`),
  threadPlain: check('chat_grant_thread_plain', sql`${table.threadId} IS NULL OR (${table.bindingDigest} IS NULL AND ${table.mailboxId} IS NULL AND ${table.alertActivatedAt} IS NULL AND NOT ${table.emailAlerts} AND NOT ${table.allowRecovery})`),
  thread: foreignKey({
    name: 'chat_visitor_thread',
    columns: [table.organizationId, table.installationId, table.threadId],
    foreignColumns: [whatsappThreads.organizationId, whatsappThreads.installationId, whatsappThreads.id],
  }),
  installation: foreignKey({
    name: 'chat_visitor_installation',
    columns: [table.organizationId, table.installationId],
    foreignColumns: [chatInstallations.organizationId, chatInstallations.id],
  }),
}));

// One row per upgraded conversation. A null binding means closed: no actor may continue it.
export const chatConversationBindings = pgTable('chat_conversation_bindings', {
  organizationId: integer('organization_id').notNull(),
  conversationId: uuid('conversation_id').notNull(),
  bindingId: uuid('binding_id'),
}, table => ({
  primary: primaryKey({ name: 'chat_conversation_bindings_primary', columns: [table.organizationId, table.conversationId] }),
}));

// ADR-012 6E-b: one single-use account link. Only the secret's digest is stored. No FK: a link may outlive what it names.
export const chatChannelLinks = pgTable('chat_channel_links', {
  id: uuid('id').defaultRandom().primaryKey(),
  organizationId: integer('organization_id').notNull(),
  purpose: text('purpose').notNull(),
  secretDigest: text('secret_digest').notNull(),
  issuedAt: timestamp('issued_at', { withTimezone: true }).defaultNow().notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  supersededAt: timestamp('superseded_at', { withTimezone: true }),
  endpointId: uuid('endpoint_id'),
  endpointRevision: uuid('endpoint_revision'),
  webInstallationId: uuid('web_installation_id'),
  webInstallationRevision: uuid('web_installation_revision'),
  conversationId: uuid('conversation_id').notNull(),
  actorId: uuid('actor_id').notNull(),
  // Null for a join to WhatsApp from an anonymous chat, and a verification link before it names a customer.
  bindingId: uuid('binding_id'),
  sessionDigest: text('session_digest'),
  sessionCiphertext: text('session_ciphertext'),
  actorExpiresAt: timestamp('actor_expires_at', { withTimezone: true }),
  grantConversationId: uuid('grant_conversation_id'),
  grantActorId: uuid('grant_actor_id'),
}, table => ({
  secret: uniqueIndex('chat_channel_link_secret').on(table.secretDigest),
  actor: index('chat_channel_link_actor').on(table.organizationId, table.actorId, table.purpose),
  purposes: check('chat_channel_link_purpose', sql`${table.purpose} IN ('whatsapp_verify', 'join_whatsapp', 'join_web')`),
  secretFormat: check('chat_channel_link_secret_format', sql`${table.secretDigest} ~ '^[0-9a-f]{64}$'`),
  binding: check('chat_channel_link_binding', sql`${table.bindingId} IS NOT NULL OR ${table.purpose} IN ('join_whatsapp', 'whatsapp_verify')`),
  sessionFormat: check('chat_channel_link_session_digest_format', sql`${table.sessionDigest} ~ '^[0-9a-f]{64}$'`),
}));

export const chatUsage = pgTable('chat_usage', {
  organizationId: integer('organization_id').notNull(),
  installationId: uuid('installation_id').notNull(),
  capability: text('capability').notNull(),
  windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
  consumed: integer('consumed').notNull().default(0),
}, table => ({
  identity: primaryKey({ name: 'chat_usage_pk', columns: [table.organizationId, table.installationId, table.capability, table.windowStart] }),
  installation: foreignKey({
    name: 'chat_usage_installation',
    columns: [table.organizationId, table.installationId],
    foreignColumns: [chatInstallations.organizationId, chatInstallations.id],
  }),
}));

// A web message reached Commerce, one row per actor. It grants nothing and holds no text. No FK to the
// grant: its check would wait on the row a send holds locked.
export const chatWebMessages = pgTable('chat_web_messages', {
  organizationId: integer('organization_id').notNull(),
  conversationId: uuid('conversation_id').notNull(),
  actorId: uuid('actor_id').notNull(),
  attemptId: uuid('attempt_id').notNull(),
  token: uuid('token').notNull().defaultRandom(),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, table => ({
  identity: primaryKey({ name: 'chat_web_message_pk', columns: [table.organizationId, table.conversationId, table.actorId] }),
  age: index('chat_web_message_age').on(table.recordedAt),
}));

export const speechSettingsSchema = pgTable('organization_speech_settings', {
  organizationId: integer('organization_id').primaryKey().references(() => organizationsSchema.id, { onDelete: 'cascade' }),
  incoming: boolean('incoming').notNull().default(false),
  outgoing: boolean('outgoing').notNull().default(false),
  defaultAudio: boolean('default_audio').notNull().default(false),
  language: text('language').notNull().default('en'),
  voice: text('voice').notNull().default('british-1'),
  revision: uuid('revision').notNull().defaultRandom(),
  // ADR-012 5C.1: customer files, independent of voice; off by default.
  attachments: boolean('attachments').notNull().default(false),
});

// ADR-012 5C.1: one row per customer file. No FK to installations or grants: an insert must never wait on
// the locks a send holds. Extracted text is an object, so it is purged with versions and kept out of dumps.
export const chatAttachments = pgTable('chat_attachments', {
  organizationId: integer('organization_id').notNull(),
  id: uuid('id').notNull(),
  conversationId: uuid('conversation_id').notNull(),
  actorId: uuid('actor_id').notNull(),
  channel: text('channel').notNull().default('web'),
  state: text('state').notNull().default('received'),
  contentRevision: integer('content_revision').notNull().default(1),
  stateVersion: integer('state_version').notNull().default(1),
  type: text('type').notNull(),
  bytes: integer('bytes').notNull(),
  sha256: text('sha256').notNull(),
  pages: integer('pages').notNull(),
  objectKey: text('object_key').notNull(),
  textKey: text('text_key'),
  extractedChars: integer('extracted_chars').notNull().default(0),
  retentionClass: text('retention_class').notNull().default('conversation'),
  upload: uuid('upload').notNull(),
  inputSha256: text('input_sha256').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  // Set in the debit of the first send that names the file: only then can Core hold a turn with it.
  sentAt: timestamp('sent_at', { withTimezone: true }),
  boundOrdinal: integer('bound_ordinal'),
  deleteReason: text('delete_reason'),
  deleteRequestedAt: timestamp('delete_requested_at', { withTimezone: true }),
  coreDeletedAt: timestamp('core_deleted_at', { withTimezone: true }),
  purgedAt: timestamp('purged_at', { withTimezone: true }),
  // The turn that made the last state change, and when: Core's state reports are idempotent on it.
  stateRetry: uuid('state_retry'),
  stateAt: timestamp('state_at', { withTimezone: true }),
  lastPutAt: timestamp('last_put_at', { withTimezone: true }),
  putsStarted: integer('puts_started').notNull().default(0),
  putsConfirmed: integer('puts_confirmed').notNull().default(0),
  // ADR-012 5C.4: the hold of one booking attempt, then the booking the file is kept with.
  holdKey: text('hold_key'),
  heldUntil: timestamp('held_until', { withTimezone: true }),
  holdBound: boolean('hold_bound').notNull().default(false),
  bookingId: integer('booking_id'),
  requirements: jsonb('requirements'),
  retainUntil: timestamp('retain_until', { withTimezone: true }),
  // Whether staff can be shown the file: 'yes', 'font' or 'no'. Null: a row from before this column.
  showable: text('showable'),
}, table => ({
  identity: primaryKey({ name: 'chat_attachments_pk', columns: [table.organizationId, table.id] }),
  upload: uniqueIndex('chat_attachment_upload').on(table.organizationId, table.conversationId, table.actorId, table.upload),
  scope: index('chat_attachment_scope').on(table.organizationId, table.conversationId),
  due: index('chat_attachment_due').on(table.expiresAt).where(sql`${table.deleteRequestedAt} IS NULL`),
  intent: index('chat_attachment_intent').on(table.deleteRequestedAt).where(sql`${table.deleteRequestedAt} IS NOT NULL AND ${table.purgedAt} IS NULL`),
  object: uniqueIndex('chat_attachment_object').on(table.objectKey),
  held: index('chat_attachment_held').on(table.organizationId, table.holdKey).where(sql`${table.holdKey} IS NOT NULL`),
  booking: index('chat_attachment_booking').on(table.organizationId, table.bookingId).where(sql`${table.bookingId} IS NOT NULL`),
  showable: check('chat_attachment_showable', sql`${table.showable} IN ('yes', 'font', 'no')`),
  state: check('chat_attachment_state', sql`${table.state} IN ('received', 'stored', 'processing', 'ready', 'failed', 'unknown')`),
  type: check('chat_attachment_type', sql`${table.type} IN ('pdf', 'png', 'jpeg')`),
  reason: check('chat_attachment_reason', sql`(${table.deleteReason} IS NULL) = (${table.deleteRequestedAt} IS NULL)`),
  // Deleted means both confirmations are recorded; `purged_at` is written last.
  deleted: check('chat_attachment_deleted', sql`${table.purgedAt} IS NULL OR ${table.coreDeletedAt} IS NOT NULL`),
}));

// The one bucket this database may delete from. Operator-written; the runtime only reads it.
export const chatAttachmentStorage = pgTable('chat_attachment_storage', {
  singleton: boolean('singleton').primaryKey().default(true),
  bucket: text('bucket').notNull(),
  environment: text('environment').notNull(),
}, table => ({
  one: check('chat_attachment_storage_one', sql`${table.singleton}`),
}));

export const serviceImagesSchema = pgTable('service_images', {
  id: uuid('id').primaryKey(),
  organizationId: integer('organization_id').notNull().references(() => organizationsSchema.id),
  serviceId: integer('service_id').references(() => catalogItemsSchema.id),
  fieldName: text('field_name'),
  optionValue: text('option_value'),
  publicationRevision: uuid('publication_revision'),
  alt: varchar('alt', { length: 300 }).notNull(),
  size: integer('size').notNull(),
  contentType: text('content_type').notNull(),
  status: text('status').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, table => ({
  current: uniqueIndex('service_image_current').on(table.organizationId, table.serviceId).where(sql`${table.status} = 'current' AND ${table.fieldName} IS NULL`),
  option: uniqueIndex('option_image_current').on(table.organizationId, table.serviceId, table.fieldName, table.optionValue)
    .where(sql`${table.status} = 'current' AND ${table.fieldName} IS NOT NULL`),
  identity: check('option_image_identity', sql`(${table.fieldName} IS NULL AND ${table.optionValue} IS NULL AND ${table.publicationRevision} IS NULL)
    OR (${table.fieldName} IS NOT NULL AND ${table.fieldName} <> '' AND ${table.optionValue} IS NOT NULL AND ${table.optionValue} <> '' AND ${table.publicationRevision} IS NOT NULL)`),
  description: check('service_images_alt_check', sql`length(trim(${table.alt})) > 0`),
  bytes: check('service_images_size_check', sql`${table.size} between 1 and 5242880`),
  type: check('service_images_content_type_check', sql`${table.contentType} = 'image/png'`),
  lifecycle: check('service_images_status_check', sql`${table.status} in ('pending','current','retired','deleted')`),
}));

export const chatOperatorAccess = pgTable('chat_operator_access', {
  emailAlertGrant: uuid('email_alert_grant'),
  alertActivatedAt: timestamp('alert_activated_at', { withTimezone: true }),
  alertObservedAt: timestamp('alert_observed_at', { withTimezone: true }),
  alertRevision: uuid('alert_revision').defaultRandom().notNull(),
  organizationId: integer('organization_id').notNull().references(() => organizationsSchema.id),
  userId: varchar('user_id', { length: 255 }).notNull(),
  membershipId: varchar('membership_id', { length: 255 }).notNull(),
  revision: uuid('revision').defaultRandom().notNull(),
  reply: boolean('reply').default(false).notNull(),
  triage: boolean('triage').default(false).notNull(),
  history: boolean('history').default(false).notNull(),
  reassign: boolean('reassign').default(false).notNull(),
  customerIdentity: boolean('customer_identity').default(false).notNull(),
  documents: boolean('documents').default(false).notNull(),
}, table => ({
  identity: primaryKey({ columns: [table.organizationId, table.userId] }),
  principal: check('chat_operator_principal', sql`length(btrim(${table.userId})) > 0 AND length(btrim(${table.membershipId})) > 0`),
}));

// Provider-independent, tenant-scoped customer identity: a trusted (issuer, subject) after a verified
// passwordless sign-in (ADR-011 D05-A.1). Never references a Commerce customer.
export const customerIdentityBindings = pgTable('customer_identity_bindings', {
  id: uuid('id').defaultRandom().primaryKey(),
  organizationId: integer('organization_id').notNull().references(() => organizationsSchema.id, { onDelete: 'cascade' }),
  issuer: varchar('issuer', { length: 64 }).notNull(),
  subjectDigest: varchar('subject_digest', { length: 64 }),
  keyId: varchar('key_id', { length: 32 }).notNull(),
  state: varchar('state', { length: 16 }).default('active').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  revokedBy: varchar('revoked_by', { length: 255 }),
  revokedReason: varchar('revoked_reason', { length: 32 }),
}, table => ({
  activeSubject: uniqueIndex('customer_identity_active_subject').on(table.organizationId, table.issuer, table.subjectDigest).where(sql`${table.state} = 'active'`),
  lifecycle: check('customer_identity_state', sql`(${table.state} = 'active' AND ${table.revokedAt} IS NULL AND ${table.subjectDigest} IS NOT NULL) OR (${table.state} = 'revoked' AND ${table.revokedAt} IS NOT NULL)`),
}));

// Account-level marker of a customer account restricted at the provider (ADR-011 D05-A.1).
// Pseudonymous keyed digest without tenant; outside tenant erasure. Blocks legacy business creation.
export const customerAccounts = pgTable('customer_accounts', {
  issuer: varchar('issuer', { length: 64 }).notNull(),
  subjectDigest: varchar('subject_digest', { length: 64 }).notNull(),
  keyId: varchar('key_id', { length: 32 }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, table => ({
  identity: primaryKey({ columns: [table.issuer, table.subjectDigest] }),
}));

export const chatCategories = pgTable('chat_categories', {
  organizationId: integer('organization_id').primaryKey().references(() => organizationsSchema.id),
  revision: uuid('revision').defaultRandom().notNull(),
  categories: jsonb('categories').notNull(),
  // ADR-012 business capabilities: shared revision with categories; consumed from Phase 3 only.
  enquiryEnabled: boolean('enquiry_enabled').default(false).notNull(),
  takeoverEnabled: boolean('takeover_enabled').default(false).notNull(),
}, t => ({
  bounded: check('chat_categories_bounded', sql`jsonb_typeof(${t.categories}) = 'array' AND jsonb_array_length(${t.categories}) <= 16`),
}));
