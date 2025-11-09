## Automated Stripe Reconciliation

- [ ] Add a scheduled job (cron or queue worker) that periodically calls `listWebhookEvents` or refreshes from Stripe directly and syncs new events into `webhook_events`.
- [ ] When an event is unmatched after sync, automatically replay the Stripe event handler or create the missing `payments` row and log the action.
- [ ] Send an alert (Slack/email) if unmatched events remain for more than 2 hours so support can follow up without checking the UI.
- [ ] Document a quick runbook for support: how to replay a webhook, how to confirm the payment in Stripe, and how to mark the issue resolved in-app.

