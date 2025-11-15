-- Migration: Add per-organization booking code support
-- This migration adds booking code columns to organizations and bookings tables
-- and implements a sequential booking code generation system

-- Step 1: Add booking code columns to organizations table
ALTER TABLE organizations
  ADD COLUMN IF NOT EXISTS booking_code_prefix VARCHAR(10),
  ADD COLUMN IF NOT EXISTS next_booking_number INT DEFAULT 1 NOT NULL;

-- Step 2: Add booking_code column to bookings table
ALTER TABLE bookings
  ADD COLUMN IF NOT EXISTS booking_code VARCHAR(50);

-- Step 3: Create unique index to ensure booking codes are unique per organization
CREATE UNIQUE INDEX IF NOT EXISTS bookings_org_code_unique_idx
  ON bookings(organization_id, booking_code);

-- Step 4: Create index for efficient booking code searches
CREATE INDEX IF NOT EXISTS bookings_booking_code_idx
  ON bookings(booking_code);

-- Step 5: Initialize next_booking_number for existing organizations
-- This ensures existing orgs start from 1 if they don't have a value
UPDATE organizations
SET next_booking_number = 1
WHERE next_booking_number IS NULL;

-- Step 6: Optional: Generate booking codes for existing bookings
-- This is a one-time migration to backfill booking codes for existing bookings
-- Note: This uses a simple sequential approach per org, but you may want to customize
DO $$
DECLARE
  org_record RECORD;
  booking_record RECORD;
  current_number INT;
  generated_code VARCHAR(50);
  org_prefix VARCHAR(10);
BEGIN
  -- Loop through each organization
  FOR org_record IN SELECT id, booking_code_prefix FROM organizations LOOP
    -- Get prefix or use fallback
    org_prefix := COALESCE(org_record.booking_code_prefix, 'ORG' || org_record.id);
    
    -- Get current counter for this org
    SELECT COALESCE(MAX(next_booking_number), 1) INTO current_number
    FROM organizations
    WHERE id = org_record.id;
    
    -- Generate booking codes for existing bookings without codes
    FOR booking_record IN 
      SELECT id 
      FROM bookings 
      WHERE organization_id = org_record.id 
        AND booking_code IS NULL
      ORDER BY id
    LOOP
      -- Generate code: PREFIX-000001 format
      generated_code := org_prefix || '-' || LPAD(current_number::text, 6, '0');
      
      -- Update booking with generated code
      UPDATE bookings
      SET booking_code = generated_code
      WHERE id = booking_record.id;
      
      -- Increment counter
      current_number := current_number + 1;
    END LOOP;
    
    -- Update organization's next_booking_number to continue from where we left off
    UPDATE organizations
    SET next_booking_number = current_number
    WHERE id = org_record.id;
  END LOOP;
END $$;

