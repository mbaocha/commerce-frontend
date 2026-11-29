# Commerce roadmap backlog

This engineering checkpoint records existing work and open issues. Release
readiness is unverified. The checkpoint adds no new verification results.

## Booking mutations and capacity

- Recover exact-create and reschedule outcomes consistently. Verify receipt
  ownership, request fingerprints, replay after a lost response, and agreement
  between the returned booking status and current persisted status.
- Align offer visibility, conflict checks, expiration, and database capacity.
  Elapsed deadlines can differ from authoritative expiry. Include checked-in
  appointments, legacy holds, and historical overlaps in verification.
- Align canonical, legacy, and dashboard cancellations, reschedules, and
  confirmations. Verify stale writes, concurrent payment and booking mutations,
  manual confirmation policy, refund data contracts, and audit behavior.

## Payments and recovery

- Recover verified successes after missed webhooks and failures to persist
  Checkout references. Make recovery idempotent with concurrent webhook
  delivery. Reconcile paid appointments that can no longer be fulfilled.
- Keep uncertain payment holds protected. Verify provider-confirmed abandonment,
  scheduler deployment, and capacity release for eligible holds. Resolve legacy
  and unlinked holds using authoritative evidence.

## Migrations, timezone, and build

- Drizzle migration history is incomplete. Obtain authoritative SQL and deployed
  ledger evidence before repairing it. Rehearse the ordered capacity migrations
  and verify the target exclusion predicate and PostgreSQL compatibility.
- Follow the documented standalone timezone migration procedure. Verify the
  target column definition, legacy timezone fallback, preservation of existing
  appointment instants, DST gaps and folds, and date-only reservations.
- Restore the normal production build. The prior review recorded unresolved
  TypeScript and lint failures, including refund and cancellation defects.

## Access, data, and follow-up work

- Audit authentication, tenant scope, and customer ownership on internal routes.
  Prior checks found inconsistent internal API authentication.
- Verify legacy booking-subject readers before relying on generic writes.
  Review customer scope and field visibility for inquiry responses.
- Align availability filters with the supported booking criteria. Measure warm
  production latency once the critical lifecycle and build work is complete.
- Revisit dashboard cancellation history, settings preload, insights,
  occupancy interactions, and panel sizing.
