CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE IF NOT EXISTS organizations (
  id SERIAL PRIMARY KEY,
  clerk_org_id VARCHAR(255) UNIQUE,
  user_id VARCHAR(255) UNIQUE NOT NULL,
  business_type VARCHAR(20),
  business_name VARCHAR(255) NOT NULL,
  first_name VARCHAR(100),
  last_name VARCHAR(100),
  business_category VARCHAR(100),
  business_address TEXT,
  business_phone VARCHAR(50),
  business_about TEXT,
  country CHAR(2),
  current_onboarding_step VARCHAR(50),
  onboarding_completed_at TIMESTAMP,
  stripe_customer_id VARCHAR(255),
  stripe_subscription_id VARCHAR(255),
  stripe_subscription_price_id VARCHAR(255),
  stripe_subscription_status VARCHAR(255),
  stripe_subscription_current_period_end BIGINT,
  stripe_connect_account_id VARCHAR(255),
  stripe_connect_account_status VARCHAR(50),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS faq_templates (
  id SERIAL PRIMARY KEY,
  question TEXT NOT NULL,
  scope VARCHAR(20) NOT NULL,
  category VARCHAR(100),
  business_category VARCHAR(100),
  display_order INT DEFAULT 0,
  is_active BOOLEAN DEFAULT TRUE NOT NULL,
  placeholder_hint TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);
CREATE INDEX IF NOT EXISTS faq_templates_scope_idx ON faq_templates(scope);
CREATE INDEX IF NOT EXISTS faq_templates_business_category_idx ON faq_templates(business_category);

CREATE TABLE IF NOT EXISTS faq_answers (
  id SERIAL PRIMARY KEY,
  organization_id INT NOT NULL,
  faq_template_id INT,
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  category VARCHAR(100),
  display_order INT DEFAULT 0,
  is_visible BOOLEAN DEFAULT TRUE NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  UNIQUE (organization_id, faq_template_id),
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (faq_template_id) REFERENCES faq_templates(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS faq_answers_organization_idx ON faq_answers(organization_id);

CREATE TABLE IF NOT EXISTS catalog_items (
  id SERIAL PRIMARY KEY,
  organization_id INT NOT NULL,
  type VARCHAR(20) NOT NULL CHECK (type IN ('room_type','service','extra')),
  name VARCHAR(255) NOT NULL,
  config JSONB DEFAULT '{}'::jsonb NOT NULL,
  is_active BOOLEAN DEFAULT TRUE NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS catalog_items_organization_idx ON catalog_items(organization_id);
CREATE INDEX IF NOT EXISTS catalog_items_organization_type_idx ON catalog_items(organization_id, type);

CREATE TABLE IF NOT EXISTS holidays (
  id SERIAL PRIMARY KEY,
  organization_id INT NOT NULL,
  date DATE NOT NULL,
  notes TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS holidays_organization_idx ON holidays(organization_id);

CREATE TABLE IF NOT EXISTS staff (
  id SERIAL PRIMARY KEY,
  organization_id INT NOT NULL,
  name VARCHAR(255) NOT NULL,
  role VARCHAR(100) NOT NULL,
  work_start_time TIME,
  work_end_time TIME,
  break_start_time TIME,
  break_end_time TIME,
  is_available BOOLEAN DEFAULT TRUE NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS staff_organization_idx ON staff(organization_id);

CREATE TABLE IF NOT EXISTS staff_leave (
  id SERIAL PRIMARY KEY,
  staff_id INT NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  notes TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (staff_id) REFERENCES staff(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS staff_leave_staff_idx ON staff_leave(staff_id);

CREATE TABLE IF NOT EXISTS whatsapp_integrations (
  id SERIAL PRIMARY KEY,
  organization_id INT NOT NULL UNIQUE,
  phone_number VARCHAR(50),
  integration_type VARCHAR(50) NOT NULL,
  is_active BOOLEAN DEFAULT TRUE NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS billing_subscriptions (
  id SERIAL PRIMARY KEY,
  organization_id INT NOT NULL UNIQUE,
  provider VARCHAR(50) NOT NULL,
  bank_account VARCHAR(255),
  sort_code VARCHAR(50),
  plan VARCHAR(50),
  is_active BOOLEAN DEFAULT FALSE NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS subscription_cancellations (
  id SERIAL PRIMARY KEY,
  organization_id INT NOT NULL,
  stripe_subscription_id VARCHAR(255),
  reason VARCHAR(50),
  comment TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  UNIQUE (organization_id, stripe_subscription_id),
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS subscription_cancellations_org_idx ON subscription_cancellations(organization_id);

-- room_types, services, and room_extras consolidated into catalog_items

CREATE TABLE IF NOT EXISTS organization_members (
  id SERIAL PRIMARY KEY,
  organization_id INT NOT NULL,
  clerk_user_id VARCHAR(255) NOT NULL,
  role VARCHAR(50) DEFAULT 'member' NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  UNIQUE (organization_id, clerk_user_id),
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS org_members_org_idx ON organization_members(organization_id);
CREATE INDEX IF NOT EXISTS org_members_user_idx ON organization_members(clerk_user_id);

CREATE TABLE IF NOT EXISTS customers (
  id SERIAL PRIMARY KEY,
  organization_id INT NOT NULL,
  name VARCHAR(255) NOT NULL,
  email VARCHAR(255),
  phone VARCHAR(50),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS customers_organization_idx ON customers(organization_id);
CREATE UNIQUE INDEX IF NOT EXISTS customers_org_email_unique_idx ON customers(organization_id, LOWER(email)) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS customers_org_phone_unique_idx ON customers(organization_id, phone) WHERE phone IS NOT NULL;

CREATE TABLE IF NOT EXISTS appointments (
  id SERIAL PRIMARY KEY,
  organization_id INT NOT NULL,
  customer_id INT NOT NULL,
  catalog_item_id INT NOT NULL,
  staff_id INT NOT NULL,
  appointment_date DATE NOT NULL,
  appointment_time TIME NOT NULL,
  appointment_datetime TIMESTAMPTZ NOT NULL,
  total_amount NUMERIC(10,2) NOT NULL,
  paid_amount NUMERIC(10,2) DEFAULT 0.00 NOT NULL,
  balance_due NUMERIC(10,2) DEFAULT 0.00 NOT NULL,
  status VARCHAR(20) NOT NULL,
  notes TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  CONSTRAINT appointments_status_valid CHECK (status IN ('pending','confirmed','completed','cancelled')),
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE RESTRICT,
  FOREIGN KEY (catalog_item_id) REFERENCES catalog_items(id) ON DELETE RESTRICT,
  FOREIGN KEY (staff_id) REFERENCES staff(id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS appointments_organization_idx ON appointments(organization_id);
CREATE INDEX IF NOT EXISTS appointments_customer_idx ON appointments(customer_id);
CREATE INDEX IF NOT EXISTS appointments_catalog_item_idx ON appointments(catalog_item_id);
CREATE INDEX IF NOT EXISTS appointments_staff_idx ON appointments(staff_id);
CREATE INDEX IF NOT EXISTS appointments_datetime_idx ON appointments(appointment_datetime);
CREATE INDEX IF NOT EXISTS appointments_status_idx ON appointments(status);

CREATE TABLE IF NOT EXISTS payments (
  id SERIAL PRIMARY KEY,
  organization_id INT NOT NULL,
  booking_id INT NOT NULL,
  amount NUMERIC(10,2) NOT NULL,
  amount_minor BIGINT DEFAULT 0 NOT NULL,
  currency VARCHAR(10),
  payment_method VARCHAR(50),
  payment_date TIMESTAMPTZ NOT NULL,
  reference VARCHAR(255),
  stripe_payment_intent_id VARCHAR(255),
  stripe_charge_id VARCHAR(255),
  status VARCHAR(20) DEFAULT 'succeeded',
  raw JSONB DEFAULT '{}'::jsonb NOT NULL,
  notes TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  UNIQUE (organization_id, booking_id, stripe_payment_intent_id),
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (booking_id) REFERENCES bookings(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS payments_booking_idx ON payments(booking_id);
CREATE INDEX IF NOT EXISTS payments_date_idx ON payments(payment_date);
CREATE INDEX IF NOT EXISTS payments_organization_id_idx ON payments(organization_id);

CREATE TABLE IF NOT EXISTS cancellations (
  id SERIAL PRIMARY KEY,
  organization_id INT NOT NULL,
  booking_id INT NOT NULL,
  cancellation_type VARCHAR(20) NOT NULL,
  reason TEXT,
  cancelled_at TIMESTAMPTZ NOT NULL,
  notes TEXT,
  refund_amount NUMERIC(10,2) DEFAULT 0.00 NOT NULL,
  refund_amount_minor BIGINT DEFAULT 0 NOT NULL,
  refund_currency VARCHAR(10),
  refund_status VARCHAR(20) DEFAULT 'not_applicable' NOT NULL,
  processor_ref VARCHAR(255),
  processed_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  CONSTRAINT cancellations_refund_status_check CHECK (refund_status IN ('not_applicable','pending','processed','failed')),
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (booking_id) REFERENCES bookings(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS cancellations_booking_idx ON cancellations(booking_id);
CREATE INDEX IF NOT EXISTS cancellations_date_idx ON cancellations(cancelled_at);
CREATE INDEX IF NOT EXISTS cancellations_organization_id_idx ON cancellations(organization_id);
CREATE INDEX IF NOT EXISTS cancellations_refund_status_processed_idx ON cancellations(refund_status, processed_at);

CREATE TABLE IF NOT EXISTS availability_settings (
CREATE TABLE IF NOT EXISTS webhook_events (
  id SERIAL PRIMARY KEY,
  stripe_event_id VARCHAR(255) UNIQUE NOT NULL,
  type VARCHAR(100),
  received_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  raw JSONB NOT NULL
);

  id UUID PRIMARY KEY,
  organization_id INT NOT NULL UNIQUE,
  config JSONB NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS availability_settings_organization_id_idx ON availability_settings(organization_id);

DO $$ BEGIN
  CREATE TYPE service_booking_status AS ENUM ('pending','confirmed','completed','cancelled');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS service_bookings (
  id SERIAL PRIMARY KEY,
  organization_id INT NOT NULL,
  catalog_item_id INT NOT NULL,
  staff_id INT,
  customer_id INT NOT NULL,
  booking_code VARCHAR(64) UNIQUE NOT NULL,
  start_time TIMESTAMPTZ NOT NULL,
  end_time TIMESTAMPTZ NOT NULL,
  status service_booking_status DEFAULT 'pending',
  notes TEXT,
  addons JSONB DEFAULT '[]'::jsonb NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT service_bookings_staff_time_excl
    EXCLUDE USING gist (
      staff_id WITH =,
      tstzrange(start_time, end_time, '[)') WITH &&
    )
    WHERE (staff_id IS NOT NULL),
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (catalog_item_id) REFERENCES catalog_items(id) ON DELETE CASCADE,
  FOREIGN KEY (staff_id) REFERENCES staff(id) ON DELETE SET NULL,
  FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS service_bookings_organization_idx ON service_bookings(organization_id);
CREATE INDEX IF NOT EXISTS service_bookings_customer_idx ON service_bookings(customer_id);
CREATE INDEX IF NOT EXISTS service_bookings_catalog_item_idx ON service_bookings(catalog_item_id);
CREATE INDEX IF NOT EXISTS service_bookings_staff_idx ON service_bookings(staff_id);
CREATE INDEX IF NOT EXISTS service_bookings_start_time_idx ON service_bookings(start_time);
CREATE INDEX IF NOT EXISTS service_bookings_status_idx ON service_bookings(status);
CREATE INDEX IF NOT EXISTS service_bookings_booking_code_idx ON service_bookings(booking_code);

DO $$ BEGIN
  CREATE TYPE reservation_status AS ENUM ('pending','confirmed','checked_in','checked_out','cancelled');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS room_reservations (
  id SERIAL PRIMARY KEY,
  organization_id INT NOT NULL,
  catalog_item_id INT NOT NULL,
  customer_id INT NOT NULL,
  booking_code VARCHAR(64) UNIQUE NOT NULL,
  check_in TIMESTAMPTZ NOT NULL,
  check_out TIMESTAMPTZ NOT NULL,
  total_price NUMERIC(10,2),
  status reservation_status DEFAULT 'pending',
  notes TEXT,
  extras JSONB DEFAULT '[]'::jsonb NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT room_reservations_check_out_after_check_in CHECK (check_out > check_in),
  CONSTRAINT room_reservations_total_price_nonnegative CHECK (total_price IS NULL OR total_price >= 0),
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (catalog_item_id) REFERENCES catalog_items(id) ON DELETE CASCADE,
  FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS room_reservations_organization_idx ON room_reservations(organization_id);
CREATE INDEX IF NOT EXISTS room_reservations_catalog_item_idx ON room_reservations(catalog_item_id);
CREATE INDEX IF NOT EXISTS room_reservations_customer_idx ON room_reservations(customer_id);
CREATE INDEX IF NOT EXISTS room_reservations_check_in_idx ON room_reservations(check_in);
CREATE INDEX IF NOT EXISTS room_reservations_status_idx ON room_reservations(status);
CREATE INDEX IF NOT EXISTS room_reservations_booking_code_idx ON room_reservations(booking_code);

CREATE TABLE IF NOT EXISTS bookings (
  id SERIAL PRIMARY KEY,
  organization_id INT NOT NULL,
  customer_id INT NOT NULL,
  catalog_item_id INT NOT NULL,
  booking_type VARCHAR(20) NOT NULL,
  status VARCHAR(20) NOT NULL,
  total_amount NUMERIC(12,2) DEFAULT 0.00 NOT NULL,
  paid_amount NUMERIC(12,2) DEFAULT 0.00 NOT NULL,
  balance_due NUMERIC(12,2) DEFAULT 0.00 NOT NULL,
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  notes TEXT,
  meta JSONB DEFAULT '{}'::jsonb NOT NULL,
  staff_id INT GENERATED ALWAYS AS ((meta ->> 'staff_id')::INT) STORED,
  room_id INT GENERATED ALWAYS AS ((meta ->> 'room_id')::INT) STORED,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  CHECK (booking_type IN ('service','room')),
  CHECK (status IN ('pending','confirmed','completed','cancelled','checked_in','checked_out')),
  CHECK (ends_at > starts_at),
  CHECK (total_amount >= 0),
  CHECK (paid_amount >= 0),
  CHECK (balance_due >= 0),
  CHECK ((booking_type = 'service') OR staff_id IS NULL),
  CHECK ((booking_type = 'room') OR room_id IS NULL),
  CHECK ((booking_type <> 'service') OR staff_id IS NOT NULL),
  CHECK ((booking_type <> 'room') OR room_id IS NOT NULL),
  CONSTRAINT bookings_balance_consistency CHECK (balance_due = (total_amount - paid_amount)),
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE,
  FOREIGN KEY (catalog_item_id) REFERENCES catalog_items(id) ON DELETE CASCADE,
  FOREIGN KEY (staff_id) REFERENCES staff(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS bookings_organization_id_idx ON bookings(organization_id);
CREATE INDEX IF NOT EXISTS bookings_booking_type_idx ON bookings(booking_type);
CREATE INDEX IF NOT EXISTS bookings_status_idx ON bookings(status);
CREATE INDEX IF NOT EXISTS bookings_starts_at_idx ON bookings(starts_at);
CREATE INDEX IF NOT EXISTS bookings_ends_at_idx ON bookings(ends_at);
CREATE INDEX IF NOT EXISTS bookings_time_range_idx ON bookings USING GIST (tstzrange(starts_at, ends_at, '[)'));

ALTER TABLE bookings
  ADD CONSTRAINT bookings_staff_time_excl
    EXCLUDE USING gist (
      staff_id WITH =,
      tstzrange(starts_at, ends_at, '[)') WITH &&
    )
    WHERE (booking_type = 'service' AND staff_id IS NOT NULL);

ALTER TABLE bookings
  ADD CONSTRAINT bookings_room_time_excl
    EXCLUDE USING gist (
      room_id WITH =,
      tstzrange(starts_at, ends_at, '[)') WITH &&
    )
    WHERE (booking_type = 'room' AND room_id IS NOT NULL);

-- Trigger function to automatically update updated_at timestamp
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION enforce_service_catalog_item()
RETURNS TRIGGER AS $$
DECLARE
    item_type catalog_items.type%TYPE;
BEGIN
    SELECT type INTO item_type FROM catalog_items WHERE id = NEW.catalog_item_id;

    IF item_type IS NULL THEN
        RAISE EXCEPTION USING MESSAGE = format('Catalog item %s does not exist for appointment', NEW.catalog_item_id);
    ELSIF item_type <> 'service' THEN
        RAISE EXCEPTION USING MESSAGE = format('Catalog item %s must be of type service, found %s', NEW.catalog_item_id, item_type);
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION enforce_room_catalog_item()
RETURNS TRIGGER AS $$
DECLARE
    item_type catalog_items.type%TYPE;
BEGIN
    SELECT type INTO item_type FROM catalog_items WHERE id = NEW.catalog_item_id;

    IF item_type IS NULL THEN
        RAISE EXCEPTION USING MESSAGE = format('Catalog item %s does not exist for room reservation', NEW.catalog_item_id);
    ELSIF item_type <> 'room_type' THEN
        RAISE EXCEPTION USING MESSAGE = format('Catalog item %s must be of type room_type, found %s', NEW.catalog_item_id, item_type);
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION sync_appointment_datetime()
RETURNS TRIGGER AS $$
DECLARE
    computed_datetime timestamptz;
BEGIN
    IF NEW.appointment_datetime IS NOT NULL THEN
        computed_datetime := NEW.appointment_datetime;
    ELSIF NEW.appointment_date IS NOT NULL AND NEW.appointment_time IS NOT NULL THEN
        computed_datetime := (NEW.appointment_date + NEW.appointment_time) AT TIME ZONE 'UTC';
    ELSE
        RAISE EXCEPTION 'appointment_datetime or both appointment_date and appointment_time must be provided';
    END IF;

    NEW.appointment_datetime := computed_datetime;
    NEW.appointment_date := (computed_datetime AT TIME ZONE 'UTC')::date;
    NEW.appointment_time := (computed_datetime AT TIME ZONE 'UTC')::time;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Apply trigger to all tables with updated_at column
CREATE TRIGGER update_organizations_updated_at BEFORE UPDATE ON organizations
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_faq_templates_updated_at BEFORE UPDATE ON faq_templates
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_faq_answers_updated_at BEFORE UPDATE ON faq_answers
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_catalog_items_updated_at BEFORE UPDATE ON catalog_items
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_holidays_updated_at BEFORE UPDATE ON holidays
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_staff_updated_at BEFORE UPDATE ON staff
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_staff_leave_updated_at BEFORE UPDATE ON staff_leave
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_whatsapp_integrations_updated_at BEFORE UPDATE ON whatsapp_integrations
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_billing_subscriptions_updated_at BEFORE UPDATE ON billing_subscriptions
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_organization_members_updated_at BEFORE UPDATE ON organization_members
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_customers_updated_at BEFORE UPDATE ON customers
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_appointments_updated_at BEFORE UPDATE ON appointments
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_payments_updated_at BEFORE UPDATE ON payments
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_cancellations_updated_at BEFORE UPDATE ON cancellations
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_availability_settings_updated_at BEFORE UPDATE ON availability_settings
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_service_bookings_updated_at BEFORE UPDATE ON service_bookings
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_room_reservations_updated_at BEFORE UPDATE ON room_reservations
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_bookings_updated_at BEFORE UPDATE ON bookings
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER appointments_catalog_item_service_chk
    BEFORE INSERT OR UPDATE ON appointments
    FOR EACH ROW EXECUTE FUNCTION enforce_service_catalog_item();

CREATE TRIGGER appointments_sync_datetime_trg
    BEFORE INSERT OR UPDATE ON appointments
    FOR EACH ROW EXECUTE FUNCTION sync_appointment_datetime();

CREATE TRIGGER service_bookings_catalog_item_service_chk
    BEFORE INSERT OR UPDATE ON service_bookings
    FOR EACH ROW EXECUTE FUNCTION enforce_service_catalog_item();

CREATE TRIGGER room_reservations_catalog_item_room_type_chk
    BEFORE INSERT OR UPDATE ON room_reservations
    FOR EACH ROW EXECUTE FUNCTION enforce_room_catalog_item();
