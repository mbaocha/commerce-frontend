import { type SQLWrapper, and, eq, gt, sql } from 'drizzle-orm';

import { bookingsSchema, dashboardRefundRecords, paymentsSchema } from '@/models/Schema';

export function grossCollectionCandidate(
  payment: Record<'status' | 'amount' | 'raw' | 'paymentMethod', SQLWrapper> = paymentsSchema,
) {
  return and(
    eq(payment.status, 'succeeded'),
    gt(payment.amount, '0'),
    sql`coalesce(${payment.raw}->>'reconciliation_required', 'false') <> 'true'`,
    sql`coalesce(${payment.raw}->>'service_refund_unattributed', 'false') <> 'true'`,
    sql`coalesce(${payment.raw}->>'source', '') <> 'payment_reversal'`,
    sql`coalesce(${payment.paymentMethod}, '') <> 'reversal'`,
  );
}

export function evidencedRefundAmountMinor() {
  const decimalMinor = sql`(${dashboardRefundRecords.refundAmount} * 100)`;
  return sql`case when ${decimalMinor} > 0 and ${decimalMinor} = trunc(${decimalMinor})
    and (coalesce(${dashboardRefundRecords.refundAmountMinor}, 0) = 0
      or ${dashboardRefundRecords.refundAmountMinor} = ${decimalMinor})
    then trunc(${decimalMinor}) end`;
}

export function scopedBookingCreditCurrencies() {
  return sql<Array<string | null>>`array(
    select distinct upper(${paymentsSchema.currency})
    from ${paymentsSchema}
    where ${paymentsSchema.organizationId} = ${bookingsSchema.organizationId}
      and ${paymentsSchema.bookingType} = ${bookingsSchema.bookingType}
      and ${paymentsSchema.bookingId} = ${bookingsSchema.id}
      and ${grossCollectionCandidate()}
  )`;
}
