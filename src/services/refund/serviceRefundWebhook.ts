import { and, asc, eq, or } from 'drizzle-orm';
import type Stripe from 'stripe';

import { db } from '@/libs/DB';
import { bookingsSchema, paymentsSchema, serviceRefundOperationsSchema, webhookEventsSchema } from '@/models/Schema';
import { serializeStripeObject } from '@/services/bookingPaymentSuccess';
import { lockBookingRowForUpdate } from '@/services/idempotency';

import { applyServiceRefundEvidence, completeServiceChargeRefundList, matchesServiceRefund, objectId, observeServiceChargeRefunds, paymentAccount, providerKey } from './ServiceRefund';

export async function commitServiceRefundEvent(stripe: Stripe, event: Stripe.Event): Promise<{ duplicate: boolean } | null> {
  const aggregate = event.type === 'charge.refunded';
  const object = event.data.object as Stripe.Refund | Stripe.Charge;
  const intentId = objectId(object.payment_intent);
  const chargeId = aggregate ? object.id : objectId((object as Stripe.Refund).charge);
  if (!intentId && !chargeId) {
    return null;
  }

  return db.transaction(async (tx) => {
    const rows = await tx.select({ payment: paymentsSchema }).from(paymentsSchema)
      .innerJoin(bookingsSchema, and(eq(bookingsSchema.id, paymentsSchema.bookingId), eq(bookingsSchema.organizationId, paymentsSchema.organizationId), eq(bookingsSchema.bookingType, 'service')))
      .where(and(eq(paymentsSchema.bookingType, 'service'), or(
        intentId ? eq(paymentsSchema.stripePaymentIntentId, intentId) : undefined,
        chargeId ? eq(paymentsSchema.stripeChargeId, chargeId) : undefined,
      ))).orderBy(asc(paymentsSchema.bookingId), asc(paymentsSchema.id));
    const account = event.account ?? null;
    const payments = rows.map(row => row.payment)
      .filter(payment => paymentAccount(payment) === account || paymentAccount(payment) === undefined);
    if (rows.length === 0) {
      return null;
    }

    const [receipt] = await tx.insert(webhookEventsSchema).values({
      stripeEventId: event.id,
      type: event.type,
      raw: serializeStripeObject(event),
    }).onConflictDoNothing({ target: webhookEventsSchema.stripeEventId }).returning({ id: webhookEventsSchema.id });
    if (!receipt) {
      return { duplicate: true };
    }

    for (const payment of payments) {
      await lockBookingRowForUpdate(tx, payment.bookingId, payment.organizationId);
      const [current] = await tx.select().from(paymentsSchema).where(eq(paymentsSchema.id, payment.id));
      if (!current) {
        continue;
      }
      const exact = payments.length === 1 && paymentAccount(current) === account
        && current.stripePaymentIntentId === intentId && current.stripeChargeId === chargeId
        && current.currency?.toUpperCase() === object.currency?.toUpperCase()
        && (typeof current.raw.livemode !== 'boolean' || current.raw.livemode === event.livemode);

      if (aggregate && exact) {
        const operations = await tx.select().from(serviceRefundOperationsSchema).where(and(
          eq(serviceRefundOperationsSchema.paymentId, current.id),
          eq(serviceRefundOperationsSchema.organizationId, current.organizationId),
          eq(serviceRefundOperationsSchema.bookingId, current.bookingId),
        ));
        const processed = operations.filter(operation => operation.status === 'processed');
        const charge = object as Stripe.Charge;
        // A refund processed after the observation cannot explain the total
        // without identities tying it to that observation.
        const accountedAtCutoff = processed.reduce((total, operation) =>
          operation.processedAt && operation.processedAt.getTime() < event.created * 1000
            ? total + operation.amountMinor
            : total, 0);
        const requiresIdentification = charge.amount_refunded > accountedAtCutoff;
        let observation = charge;
        if (charge.refunds?.has_more !== false && Number.isSafeInteger(event.created)
          && requiresIdentification) {
          try {
            // A later list may contain replacements. Bind same-second entries
            // to the original event's embedded identity or Stripe request key.
            observation = await completeServiceChargeRefundList(stripe, charge, account, event.created, refund => operations.some(operation => providerKey(operation) === event.request?.idempotency_key
              && matchesServiceRefund(operation, refund, account)));
          } catch {
            // Keep the signed receipt and let the incomplete observation hold the balance.
          }
        }
        await observeServiceChargeRefunds(tx, current, observation, processed, requiresIdentification);
        continue;
      } else if (!aggregate && exact) {
        const refund = object as Stripe.Refund;
        const id = Number(refund.metadata?.service_refund_operation);
        if (Number.isInteger(id) && id > 0 && id <= 2147483647) {
          const [operation] = await tx.select().from(serviceRefundOperationsSchema).where(and(
            eq(serviceRefundOperationsSchema.id, id),
            eq(serviceRefundOperationsSchema.organizationId, payment.organizationId),
            eq(serviceRefundOperationsSchema.bookingId, payment.bookingId),
            eq(serviceRefundOperationsSchema.paymentId, payment.id),
          ));
          if (operation && matchesServiceRefund(operation, refund, account)) {
            await applyServiceRefundEvidence(tx, operation, refund);
            continue;
          }
        }
      }

      await tx.update(paymentsSchema).set({ raw: { ...current.raw, service_refund_unattributed: true } })
        .where(eq(paymentsSchema.id, payment.id));
    }
    return { duplicate: false };
  });
}
