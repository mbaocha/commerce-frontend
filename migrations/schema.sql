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

CREATE TABLE IF NOT EXISTS services (
  id SERIAL PRIMARY KEY,
  organization_id INT NOT NULL,
  name VARCHAR(255) NOT NULL,
  role VARCHAR(100) NOT NULL,
  price NUMERIC(10,2) NOT NULL,
  duration_minutes INT NOT NULL,
  details TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS services_organization_idx ON services(organization_id);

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
  is_active BOOLEAN DEFAULT FALSE NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS payment_settings (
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

CREATE TABLE IF NOT EXISTS room_types (
  id SERIAL PRIMARY KEY,
  organization_id INT NOT NULL,
  name VARCHAR(255) NOT NULL,
  category VARCHAR(50),
  description TEXT,
  price_per_night NUMERIC(10,2) NOT NULL,
  currency VARCHAR(3) NOT NULL,
  max_guests INT NOT NULL,
  inventory_count INT NOT NULL,
  min_stay_nights INT DEFAULT 1,
  max_stay_nights INT,
  images_json TEXT,
  is_active BOOLEAN DEFAULT TRUE NOT NULL,
  extra_bed_allowed INT DEFAULT 0 NOT NULL,
  extra_bed_fee NUMERIC(10,2),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS room_types_organization_idx ON room_types(organization_id);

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

CREATE TABLE IF NOT EXISTS appointments (
  id SERIAL PRIMARY KEY,
  organization_id INT NOT NULL,
  customer_id INT NOT NULL,
  service_id INT NOT NULL,
  staff_id INT NOT NULL,
  appointment_date DATE NOT NULL,
  appointment_time TIME NOT NULL,
  appointment_datetime TIMESTAMP NOT NULL,
  total_amount NUMERIC(10,2) NOT NULL,
  paid_amount NUMERIC(10,2) DEFAULT 0.00 NOT NULL,
  balance_due NUMERIC(10,2) DEFAULT 0.00 NOT NULL,
  status VARCHAR(20) NOT NULL,
  notes TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE RESTRICT,
  FOREIGN KEY (service_id) REFERENCES services(id) ON DELETE RESTRICT,
  FOREIGN KEY (staff_id) REFERENCES staff(id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS appointments_organization_idx ON appointments(organization_id);
CREATE INDEX IF NOT EXISTS appointments_customer_idx ON appointments(customer_id);
CREATE INDEX IF NOT EXISTS appointments_service_idx ON appointments(service_id);
CREATE INDEX IF NOT EXISTS appointments_staff_idx ON appointments(staff_id);
CREATE INDEX IF NOT EXISTS appointments_datetime_idx ON appointments(appointment_datetime);
CREATE INDEX IF NOT EXISTS appointments_status_idx ON appointments(status);

CREATE TABLE IF NOT EXISTS appointment_payments (
  id SERIAL PRIMARY KEY,
  appointment_id INT NOT NULL,
  amount NUMERIC(10,2) NOT NULL,
  payment_method VARCHAR(50),
  payment_date TIMESTAMP NOT NULL,
  reference VARCHAR(255),
  notes TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  FOREIGN KEY (appointment_id) REFERENCES appointments(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS appointment_payments_appointment_idx ON appointment_payments(appointment_id);
CREATE INDEX IF NOT EXISTS appointment_payments_date_idx ON appointment_payments(payment_date);

CREATE TABLE IF NOT EXISTS appointment_cancellations (
  id SERIAL PRIMARY KEY,
  appointment_id INT NOT NULL,
  cancellation_type VARCHAR(20) NOT NULL,
  reason TEXT,
  cancelled_at TIMESTAMP NOT NULL,
  notes TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  FOREIGN KEY (appointment_id) REFERENCES appointments(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS appointment_cancellations_appointment_idx ON appointment_cancellations(appointment_id);
CREATE INDEX IF NOT EXISTS appointment_cancellations_date_idx ON appointment_cancellations(cancelled_at);

CREATE TABLE IF NOT EXISTS availability_settings (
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
  service_id INT NOT NULL,
  staff_id INT,
  customer_id INT NOT NULL,
  start_time TIMESTAMP NOT NULL,
  end_time TIMESTAMP NOT NULL,
  status service_booking_status DEFAULT 'pending',
  notes TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (staff_id, start_time, end_time),
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (service_id) REFERENCES services(id) ON DELETE CASCADE,
  FOREIGN KEY (staff_id) REFERENCES staff(id) ON DELETE SET NULL,
  FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS service_bookings_organization_idx ON service_bookings(organization_id);
CREATE INDEX IF NOT EXISTS service_bookings_customer_idx ON service_bookings(customer_id);
CREATE INDEX IF NOT EXISTS service_bookings_service_idx ON service_bookings(service_id);
CREATE INDEX IF NOT EXISTS service_bookings_staff_idx ON service_bookings(staff_id);
CREATE INDEX IF NOT EXISTS service_bookings_start_time_idx ON service_bookings(start_time);
CREATE INDEX IF NOT EXISTS service_bookings_status_idx ON service_bookings(status);

DO $$ BEGIN
  CREATE TYPE reservation_status AS ENUM ('pending','confirmed','checked_in','checked_out','cancelled');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS room_reservations (
  id SERIAL PRIMARY KEY,
  organization_id INT NOT NULL,
  room_type_id INT NOT NULL,
  customer_id INT NOT NULL,
  check_in DATE NOT NULL,
  check_out DATE NOT NULL,
  total_price NUMERIC(10,2),
  status reservation_status DEFAULT 'pending',
  notes TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (room_type_id) REFERENCES room_types(id) ON DELETE CASCADE,
  FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS room_reservations_organization_idx ON room_reservations(organization_id);
CREATE INDEX IF NOT EXISTS room_reservations_room_type_idx ON room_reservations(room_type_id);
CREATE INDEX IF NOT EXISTS room_reservations_customer_idx ON room_reservations(customer_id);
CREATE INDEX IF NOT EXISTS room_reservations_check_in_idx ON room_reservations(check_in);
CREATE INDEX IF NOT EXISTS room_reservations_status_idx ON room_reservations(status);

-- Trigger function to automatically update updated_at timestamp
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = CURRENT_TIMESTAMP;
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

CREATE TRIGGER update_services_updated_at BEFORE UPDATE ON services
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_holidays_updated_at BEFORE UPDATE ON holidays
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_staff_updated_at BEFORE UPDATE ON staff
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_staff_leave_updated_at BEFORE UPDATE ON staff_leave
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_whatsapp_integrations_updated_at BEFORE UPDATE ON whatsapp_integrations
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_payment_settings_updated_at BEFORE UPDATE ON payment_settings
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_room_types_updated_at BEFORE UPDATE ON room_types
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_organization_members_updated_at BEFORE UPDATE ON organization_members
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_customers_updated_at BEFORE UPDATE ON customers
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_appointments_updated_at BEFORE UPDATE ON appointments
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_appointment_payments_updated_at BEFORE UPDATE ON appointment_payments
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_appointment_cancellations_updated_at BEFORE UPDATE ON appointment_cancellations
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_availability_settings_updated_at BEFORE UPDATE ON availability_settings
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_service_bookings_updated_at BEFORE UPDATE ON service_bookings
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_room_reservations_updated_at BEFORE UPDATE ON room_reservations
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
