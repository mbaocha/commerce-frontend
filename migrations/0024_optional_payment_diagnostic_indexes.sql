-- Migration: 0024_optional_payment_diagnostic_indexes.sql
-- Purpose: Optional indexes for payment diagnostic queries (if needed in separate diagnostic utilities)
-- Note: These indexes are NOT required for production code paths.
--       They are only useful if diagnostic queries are reintroduced in a separate diagnostic utility or script.
--       Do NOT add diagnostic queries back to hot paths like getBookingPayments.

-- Index for checking duplicate Stripe payment intents across bookings
-- Useful for: Finding payments with same stripe_payment_intent_id but different booking_id
CREATE INDEX IF NOT EXISTS payments_stripe_intent_idx 
ON payments(organization_id, stripe_payment_intent_id)
WHERE stripe_payment_intent_id IS NOT NULL;

-- Index for finding similar payments (same amount + method)
-- Useful for: Detecting potential duplicate payments without matching intent IDs
CREATE INDEX IF NOT EXISTS payments_amount_method_idx 
ON payments(organization_id, amount, payment_method)
WHERE payment_method = 'stripe';

-- Note: These indexes will improve performance IF diagnostic queries are ever reintroduced
-- in a separate diagnostic endpoint or utility script. They should NOT be used in production
-- hot paths like getBookingPayments, which should remain fast and simple.












