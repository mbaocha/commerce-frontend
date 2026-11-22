-- Script to clean up duplicate cancellation records
-- Run this BEFORE running migration 0023_add_cancellations_unique_constraint.sql
-- This will remove duplicate cancellations, keeping only the most recent one per booking

-- Step 1: Identify duplicate cancellations
SELECT 
  organization_id,
  booking_type,
  booking_id,
  COUNT(*) as duplicate_count,
  ARRAY_AGG(id ORDER BY cancelled_at DESC, id DESC) as cancellation_ids
FROM cancellations
GROUP BY organization_id, booking_type, booking_id
HAVING COUNT(*) > 1
ORDER BY duplicate_count DESC;

-- Step 2: Delete duplicates, keeping only the most recent cancellation per booking
-- This keeps the cancellation with the latest cancelled_at timestamp (or highest id if timestamps are equal)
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

-- Step 3: Verify no duplicates remain
SELECT 
  organization_id,
  booking_type,
  booking_id,
  COUNT(*) as count
FROM cancellations
GROUP BY organization_id, booking_type, booking_id
HAVING COUNT(*) > 1;
-- Should return no rows

-- Step 4: Show summary of cleaned cancellations
SELECT 
  COUNT(*) as total_cancellations,
  COUNT(DISTINCT (organization_id, booking_type, booking_id)) as unique_bookings
FROM cancellations;

