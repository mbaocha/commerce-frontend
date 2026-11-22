-- Create junction table for staff-service assignments (many-to-many relationship)
-- This replaces the role-based matching system

CREATE TABLE IF NOT EXISTS staff_services (
  id SERIAL PRIMARY KEY,
  staff_id INT NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  service_id INT NOT NULL REFERENCES catalog_items(id) ON DELETE CASCADE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(staff_id, service_id)
);

-- Indexes for efficient queries
CREATE INDEX IF NOT EXISTS staff_services_staff_idx ON staff_services(staff_id);
CREATE INDEX IF NOT EXISTS staff_services_service_idx ON staff_services(service_id);
CREATE INDEX IF NOT EXISTS staff_services_staff_service_idx ON staff_services(staff_id, service_id);

-- Migration note: The role field in staff table and catalog_items.config.role 
-- can remain for backward compatibility or be removed in a future migration

