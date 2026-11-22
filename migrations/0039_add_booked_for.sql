-- Add nullable booked_for JSONB for service-booking subject snapshots.
-- Physical column for externally supplied booking_subject (and legacy booked_for).
-- Canonical stored shape: flat JSON object of primitives, e.g.
--   { "name": "Maya Mbaocha" }
--   { "name": "Maya Mbaocha", "date_of_birth": "2019-05-10" }
--   { "registration_number": "AB12 CDE" }
-- Hotel/room bookings are not backfilled; the column remains available structurally.
--
-- Safe for fresh installs (column already in schema.sql) and upgrades:
-- ADD COLUMN IF NOT EXISTS is idempotent.
-- Backfill name comparison: trim, collapse repeated internal whitespace, case-insensitive.

ALTER TABLE bookings
  ADD COLUMN IF NOT EXISTS booked_for JSONB;

-- Idempotent backfill: service bookings only, when legacy meta.customerName
-- represents a recipient distinct from the contact name.
-- Writes name-only JSON; does not touch meta or room bookings.
UPDATE bookings b
SET booked_for = jsonb_build_object(
  'name',
  trim(both FROM regexp_replace(b.meta ->> 'customerName', '\s+', ' ', 'g'))
)
FROM customers c
WHERE b.customer_id = c.id
  AND b.booking_type = 'service'
  AND b.booked_for IS NULL
  AND b.meta ->> 'customerName' IS NOT NULL
  AND trim(both FROM regexp_replace(COALESCE(b.meta ->> 'customerName', ''), '\s+', ' ', 'g')) <> ''
  AND lower(trim(both FROM regexp_replace(b.meta ->> 'customerName', '\s+', ' ', 'g')))
   <> lower(trim(both FROM regexp_replace(COALESCE(c.name, ''), '\s+', ' ', 'g')));
