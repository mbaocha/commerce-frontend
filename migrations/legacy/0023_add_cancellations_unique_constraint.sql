-- Migration: Add unique constraint to prevent duplicate cancellations per booking
-- This ensures that each booking can only have one cancellation record per organization

-- First, clean up any existing duplicate cancellations (keep the most recent one)
DELETE FROM cancellations
WHERE id IN (
  SELECT id
  FROM (
    SELECT id,
           ROW_NUMBER() OVER (
             PARTITION BY organization_id, booking_type, booking_id 
             ORDER BY cancelled_at DESC, id DESC
           ) as rn
    FROM cancellations
  ) t
  WHERE rn > 1
);

-- Add unique constraint to prevent future duplicates
ALTER TABLE cancellations
ADD CONSTRAINT cancellations_booking_unique 
UNIQUE (organization_id, booking_type, booking_id);

-- Add comment explaining the constraint
COMMENT ON CONSTRAINT cancellations_booking_unique ON cancellations IS 
  'Ensures each booking can only have one cancellation record per organization';

