-- Migration: Add audit trail columns (created_by, updated_by)
-- This migration adds user tracking columns to bookings, payments, and cancellations tables
-- to track which Clerk user created or last modified each record

-- Step 1: Add audit trail columns to bookings table
ALTER TABLE bookings
  ADD COLUMN IF NOT EXISTS created_by VARCHAR(255),
  ADD COLUMN IF NOT EXISTS updated_by VARCHAR(255);

-- Step 2: Add audit trail columns to payments table
ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS created_by VARCHAR(255),
  ADD COLUMN IF NOT EXISTS updated_by VARCHAR(255);

-- Step 3: Add audit trail columns to cancellations table
ALTER TABLE cancellations
  ADD COLUMN IF NOT EXISTS created_by VARCHAR(255),
  ADD COLUMN IF NOT EXISTS updated_by VARCHAR(255);

-- Step 4: Create indexes for efficient querying by user
CREATE INDEX IF NOT EXISTS bookings_created_by_idx ON bookings(created_by);
CREATE INDEX IF NOT EXISTS bookings_updated_by_idx ON bookings(updated_by);
CREATE INDEX IF NOT EXISTS payments_created_by_idx ON payments(created_by);
CREATE INDEX IF NOT EXISTS payments_updated_by_idx ON payments(updated_by);
CREATE INDEX IF NOT EXISTS cancellations_created_by_idx ON cancellations(created_by);
CREATE INDEX IF NOT EXISTS cancellations_updated_by_idx ON cancellations(updated_by);

-- Note: Existing records will have NULL values for created_by and updated_by
-- This is expected for historical data created before this migration
