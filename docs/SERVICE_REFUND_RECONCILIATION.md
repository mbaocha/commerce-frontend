# Service refund reconciliation

The automatic cancellation refund proposal adds durable policy obligations to the existing Commerce recovery path. Until implemented and verified, this runbook describes the current manual recovery behavior. After implementation, include the original cancellation receipt and obligation in the incident and recover through the same operation and Stripe key. Cancellation remains committed while the refund is unresolved. [Release proposal](../../dialogcart/.agents/skills/refund-stabilization/journeys.md#implementation-proposal)

A refund balance hold blocks new refunds while payment or refund evidence is unresolved.
The operator should leave the hold in place while a settlement owner reviews the case.

1. Record the tenant, booking, payment, refund operation and signed Stripe event IDs in
   the incident. Preserve the original payment, receipt, operation and event records.
   Keep new refunds for the affected booking suspended across Commerce and external channels.
2. In the recorded Stripe account and mode, corroborate the payment intent, charge,
   captured amount and currency. Compare the complete refund history and terminal
   statuses against the durable Commerce operations, historical cancellations and
   offline settlement records. Match individual refund IDs and operation references.
   A lower current charge total, an equal refund amount or an absent event cannot
   resolve an earlier unidentified observation.
3. For an identified operation with authoritative terminal evidence, use Stripe's
   delivery controls to replay the original signed individual refund event if its
   delivery failed. Verify the operation status and provider reference in Commerce.
   Replaying an already recorded event is idempotent. Avoid new refund submissions,
   including reissuing an expired pending refund with a fresh key.
4. If the balance remains held, record the corroborated amounts, unmatched evidence
   and disposition in the incident. A settlement owner must approve any restoration
   of eligibility. Escalate for a separately reviewed data correction if needed.
   Apply any approved correction under the booking lock after rechecking the
   evidence, preserving original evidence and recording the approver and before
   and after state. Keep the balance blocked when the full history cannot be
   represented or corroborated. Verify a fresh quote afterward.

For initial release, an incomplete aggregate event whose lookup fails is retained
as signed evidence and leaves a durable hold. Aggregate redelivery acknowledges
the event without retrying the lookup or reopening the balance. Automatic
reconciliation of ambiguous or incomplete aggregate histories, including exact
failures discovered later, is deferred.

Use the same procedure when a quote or refund submission first saves an incomplete
charge observation. Commerce preserves the original snapshot and cutoff on the
payment record. Later quotes and submissions report the hold without retrying
attribution. An exact individual webhook can update the refund operation while
the balance stays held for operator-assisted reconciliation.
