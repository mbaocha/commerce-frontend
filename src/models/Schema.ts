import {
  bigint,
  boolean,
  date,
  datetime,
  decimal,
  index,
  int,
  json,
  mysqlTable,
  text,
  time,
  timestamp,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/mysql-core';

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
export const organizationsSchema = mysqlTable('organizations', {
  id: int('id').primaryKey().autoincrement(),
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
  updatedAt: timestamp('updated_at', { mode: 'date' })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
}, (table) => ({
  clerkOrgIdIdx: uniqueIndex('clerk_org_id_idx').on(table.clerkOrgId),
}));

// Organization Members - Track which users belong to which organizations
export const organizationMembersSchema = mysqlTable('organization_members', {
  id: int('id').primaryKey().autoincrement(),
  organizationId: int('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  clerkUserId: varchar('clerk_user_id', { length: 255 }).notNull(), // Clerk user ID
  role: varchar('role', { length: 50 }).default('member').notNull(), // 'owner', 'admin', 'member'
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
}, (table) => ({
  uniqueMemberOrg: uniqueIndex('unique_member_org').on(table.organizationId, table.clerkUserId),
  orgIdx: index('org_members_org_idx').on(table.organizationId),
  userIdx: index('org_members_user_idx').on(table.clerkUserId),
}));

export const servicesSchema = mysqlTable('services', {
  id: int('id').primaryKey().autoincrement(),
  organizationId: int('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  role: varchar('role', { length: 100 }).notNull(),
  price: decimal('price', { precision: 10, scale: 2 }).notNull(),
  durationMinutes: int('duration_minutes').notNull(),
  details: text('details'),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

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

export const holidaysSchema = mysqlTable('holidays', {
  id: int('id').primaryKey().autoincrement(),
  organizationId: int('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  date: varchar('date', { length: 50 }).notNull(), // Using varchar for date to match form input
  notes: text('notes'),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

export const staffSchema = mysqlTable('staff', {
  id: int('id').primaryKey().autoincrement(),
  organizationId: int('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  role: varchar('role', { length: 100 }).notNull(),
  workStartTime: time('work_start_time'),
  workEndTime: time('work_end_time'),
  breakStartTime: time('break_start_time'),
  breakEndTime: time('break_end_time'),
  isAvailable: boolean('is_available').default(true).notNull(),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

export const staffLeaveSchema = mysqlTable('staff_leave', {
  id: int('id').primaryKey().autoincrement(),
  staffId: int('staff_id').references(() => staffSchema.id, { onDelete: 'cascade' }).notNull(),
  startDate: varchar('start_date', { length: 50 }).notNull(), // Using varchar for date to match form input
  endDate: varchar('end_date', { length: 50 }).notNull(),
  notes: text('notes'),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

export const whatsappIntegrationsSchema = mysqlTable('whatsapp_integrations', {
  id: int('id').primaryKey().autoincrement(),
  organizationId: int('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  phoneNumber: varchar('phone_number', { length: 50 }),
  integrationType: varchar('integration_type', { length: 50 }).notNull(), // 'demo' or 'twilio'
  isActive: boolean('is_active').default(false).notNull(),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
}, (table) => {
  return {
    organizationUnique: uniqueIndex('organization_whatsapp_unique').on(
      table.organizationId,
    ),
  };
});

export const paymentSettingsSchema = mysqlTable('payment_settings', {
  id: int('id').primaryKey().autoincrement(),
  organizationId: int('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  provider: varchar('provider', { length: 50 }).notNull(), // 'stripe', 'paystack', 'flutterwave'
  bankAccount: varchar('bank_account', { length: 255 }),
  sortCode: varchar('sort_code', { length: 50 }),
  plan: varchar('plan', { length: 50 }), // 'basic' | 'professional' | 'premium'
  isActive: boolean('is_active').default(false).notNull(),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
}, (table) => {
  return {
    organizationUnique: uniqueIndex('organization_payment_unique').on(
      table.organizationId,
    ),
  };
});

// Subscription cancellations history (reason/comment logging)
export const subscriptionCancellationsSchema = mysqlTable('subscription_cancellations', {
  id: int('id').primaryKey().autoincrement(),
  organizationId: int('organization_id').notNull(),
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
export const faqTemplatesSchema = mysqlTable('faq_templates', {
  id: int('id').primaryKey().autoincrement(),
  question: text('question').notNull(),
  scope: varchar('scope', { length: 20 }).notNull(), // 'global', 'category'
  category: varchar('category', { length: 100 }), // 'general', 'payments', 'services', 'policies'
  businessCategory: varchar('business_category', { length: 100 }), // 'salon', 'restaurant', 'clinic'
  displayOrder: int('display_order').default(0),
  isActive: boolean('is_active').default(true).notNull(),
  placeholderHint: text('placeholder_hint'), // Help text for businesses
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
}, (table) => {
  return {
    scopeIdx: index('scope_idx').on(table.scope),
    businessCategoryIdx: index('business_category_idx').on(table.businessCategory),
  };
});

// FAQ Answers - Each business's responses to templates + custom FAQs
export const faqAnswersSchema = mysqlTable('faq_answers', {
  id: int('id').primaryKey().autoincrement(),
  organizationId: int('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  faqTemplateId: int('faq_template_id').references(() => faqTemplatesSchema.id, { onDelete: 'set null' }),
  question: text('question').notNull(), // Used for custom FAQs
  answer: text('answer').notNull(),
  category: varchar('category', { length: 100 }),
  displayOrder: int('display_order').default(0),
  isVisible: boolean('is_visible').default(true).notNull(),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
}, (table) => {
  return {
    organizationTemplateUnique: uniqueIndex('organization_template_unique').on(
      table.organizationId,
      table.faqTemplateId
    ),
    organizationIdx: index('organization_idx').on(table.organizationId),
  };
});

// Customers - Store customer information for appointments
export const customersSchema = mysqlTable('customers', {
  id: int('id').primaryKey().autoincrement(),
  organizationId: int('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  email: varchar('email', { length: 255 }),
  phone: varchar('phone', { length: 50 }),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
}, (table) => {
  return {
    organizationIdx: index('customers_organization_idx').on(table.organizationId),
  };
});

// Appointments - Main appointment booking table
export const appointmentsSchema = mysqlTable('appointments', {
  id: int('id').primaryKey().autoincrement(),
  organizationId: int('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  customerId: int('customer_id').references(() => customersSchema.id, { onDelete: 'restrict' }).notNull(),
  serviceId: int('service_id').references(() => servicesSchema.id, { onDelete: 'restrict' }).notNull(),
  staffId: int('staff_id').references(() => staffSchema.id, { onDelete: 'restrict' }).notNull(),
  appointmentDate: date('appointment_date').notNull(), // Date only
  appointmentTime: time('appointment_time').notNull(), // Time only
  appointmentDatetime: datetime('appointment_datetime', { mode: 'date' }).notNull(), // Full datetime for querying
  totalAmount: decimal('total_amount', { precision: 10, scale: 2 }).notNull(),
  paidAmount: decimal('paid_amount', { precision: 10, scale: 2 }).default('0.00').notNull(),
  balanceDue: decimal('balance_due', { precision: 10, scale: 2 }).default('0.00').notNull(),
  status: varchar('status', { length: 20 }).notNull(), // 'scheduled', 'completed', 'cancelled', 'no_show'
  notes: text('notes'),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
}, (table) => {
  return {
    organizationIdx: index('appointments_organization_idx').on(table.organizationId),
    customerIdx: index('appointments_customer_idx').on(table.customerId),
    serviceIdx: index('appointments_service_idx').on(table.serviceId),
    staffIdx: index('appointments_staff_idx').on(table.staffId),
    appointmentDatetimeIdx: index('appointments_datetime_idx').on(table.appointmentDatetime),
    statusIdx: index('appointments_status_idx').on(table.status),
  };
});

// Appointment Payments - Track individual payments for appointments (supports partial payments)
export const appointmentPaymentsSchema = mysqlTable('appointment_payments', {
  id: int('id').primaryKey().autoincrement(),
  appointmentId: int('appointment_id').references(() => appointmentsSchema.id, { onDelete: 'cascade' }).notNull(),
  amount: decimal('amount', { precision: 10, scale: 2 }).notNull(),
  paymentMethod: varchar('payment_method', { length: 50 }), // 'cash', 'card', 'online', 'other'
  paymentDate: datetime('payment_date', { mode: 'date' }).notNull(),
  reference: varchar('reference', { length: 255 }), // Payment reference/transaction ID
  notes: text('notes'),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
}, (table) => {
  return {
    appointmentIdx: index('appointment_payments_appointment_idx').on(table.appointmentId),
    paymentDateIdx: index('appointment_payments_date_idx').on(table.paymentDate),
  };
});

// Appointment Cancellations - Track cancellations with reasons
export const appointmentCancellationsSchema = mysqlTable('appointment_cancellations', {
  id: int('id').primaryKey().autoincrement(),
  appointmentId: int('appointment_id').references(() => appointmentsSchema.id, { onDelete: 'cascade' }).notNull(),
  cancellationType: varchar('cancellation_type', { length: 20 }).notNull(), // 'no_show', 'cancelled', 'rescheduled'
  reason: text('reason'), // Detailed reason for cancellation
  cancelledAt: datetime('cancelled_at', { mode: 'date' }).notNull(),
  notes: text('notes'),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
}, (table) => {
  return {
    appointmentIdx: index('appointment_cancellations_appointment_idx').on(table.appointmentId),
    cancelledAtIdx: index('appointment_cancellations_date_idx').on(table.cancelledAt),
  };
});

// Room Types - For hospitality businesses (hotels, guesthouses, etc.)
export const roomTypesSchema = mysqlTable('room_types', {
  id: int('id').primaryKey().autoincrement(),
  organizationId: int('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  category: varchar('category', { length: 50 }), // 'Single', 'Double', 'Family', 'Apartment', 'Suite'
  description: text('description'),
  pricePerNight: decimal('price_per_night', { precision: 10, scale: 2 }).notNull(),
  currency: varchar('currency', { length: 3 }).notNull(), // ISO currency code (derived from org.country)
  maxGuests: int('max_guests').notNull(),
  inventoryCount: int('inventory_count').notNull(),
  minStayNights: int('min_stay_nights').default(1),
  maxStayNights: int('max_stay_nights'),
  imagesJson: text('images_json'), // JSON.stringify(string[]) - array of image URLs
  isActive: boolean('is_active').default(true).notNull(),
  extraBedAllowed: int('extra_bed_allowed').default(0).notNull(),
  extraBedFee: decimal('extra_bed_fee', { precision: 10, scale: 2 }),
  createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
}, (table) => {
  return {
    organizationIdx: index('room_types_organization_idx').on(table.organizationId),
  };
});

// Hotel Availability - DEPRECATED: Now consolidated into availability_settings
// This schema is kept temporarily for migration purposes only
// TODO: Remove after migration is complete

// Availability Settings - Consolidated availability configuration (general + hotels)
export const availabilitySettingsSchema = mysqlTable('availability_settings', {
  id: varchar('id', { length: 36 }).primaryKey(), // UUID stored as VARCHAR(36)
  organizationId: int('organization_id').references(() => organizationsSchema.id, { onDelete: 'cascade' }).notNull(),
  config: json('config').$type<{
    business_hours: Array<{
      dayOfWeek: number;
      isOpen: boolean;
      startTime: string;
      endTime: string;
    }>;
    booking_rules: {
      earliestBookingHours: number;
      latestBookingDays: number;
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
  updatedAt: timestamp('updated_at', { mode: 'date' })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
}, (table) => {
  return {
    organizationIdUnique: uniqueIndex('availability_settings_organization_id_unique').on(table.organizationId),
    organizationIdIdx: index('availability_settings_organization_id_idx').on(table.organizationId),
  };
});