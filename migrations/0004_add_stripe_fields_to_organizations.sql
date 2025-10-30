-- Add Stripe linkage fields to organizations
ALTER TABLE `organizations`
  ADD COLUMN `stripe_customer_id` varchar(255) NULL,
  ADD COLUMN `stripe_subscription_id` varchar(255) NULL,
  ADD COLUMN `stripe_subscription_price_id` varchar(255) NULL,
  ADD COLUMN `stripe_subscription_status` varchar(255) NULL,
  ADD COLUMN `stripe_subscription_current_period_end` bigint NULL;
