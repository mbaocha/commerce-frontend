-- Prevent duplicate rows per organization + subscription
ALTER TABLE `subscription_cancellations`
  ADD UNIQUE KEY `org_sub_unique` (`organization_id`, `stripe_subscription_id`);
