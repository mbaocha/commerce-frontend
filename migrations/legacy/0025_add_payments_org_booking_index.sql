-- Add composite index for fast payments lookup by organization and booking
-- This index ensures getBookingPayments queries execute in constant time
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_org_booking
ON payments (organization_id, booking_id);












