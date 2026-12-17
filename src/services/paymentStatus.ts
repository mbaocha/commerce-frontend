import { and, eq, inArray } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { paymentsSchema } from '@/models/Schema';

import { fetchBookingWithRelations } from './bookings';
import {
  extractCatalogCurrency,
  extractServiceReservationFee,
  isServicePendingHoldExpired,
  parseServiceHoldExpiresAt,
  readStoredConfirmationReservationFee,
  resolveServicePaymentCurrency,
} from './serviceBookingLifecycle';

export type PaymentStatusResult = {
  booking_code: string;
  booking_id: number;
  status: string;
  payment_required: boolean;
  lifecycle_status: string;
  confirmation_payment_satisfied: boolean;
  advance_required?: boolean;
  advance_amount?: string;
  payment_summary: {
    total_amount: string;
    paid_amount: string;
    balance_due: string;
    currency: string | null;
    payment_status: 'paid-in-full' | 'partial-payment' | 'no-payment';
  };
  payments: Array<{
    id: number;
    amount: string;
    currency: string | null;
    payment_method: string | null;
    payment_date: Date;
    status: string | null;
    reference: string | null;
    stripe_payment_intent_id: string | null;
  }>;
  next_payment_due: {
    amount: string;
    currency: string | null;
    due_date: Date;
  };
};

export async function getPaymentStatus(
  organizationId: number,
  bookingCode: string,
): Promise<PaymentStatusResult | null> {
  const booking = await fetchBookingWithRelations(organizationId, bookingCode, db);

  if (!booking) {
    return null;
  }

  // Get all payments for this booking
  const payments = await db
    .select({
      id: paymentsSchema.id,
      amount: paymentsSchema.amount,
      currency: paymentsSchema.currency,
      paymentMethod: paymentsSchema.paymentMethod,
      paymentDate: paymentsSchema.paymentDate,
      status: paymentsSchema.status,
      raw: paymentsSchema.raw,
      reference: paymentsSchema.reference,
      stripePaymentIntentId: paymentsSchema.stripePaymentIntentId,
    })
    .from(paymentsSchema)
    .where(
      and(
        eq(paymentsSchema.organizationId, organizationId),
        eq(paymentsSchema.bookingId, booking.id),
        inArray(paymentsSchema.bookingType, booking.bookingType === 'service'
          ? ['service']
          : ['room', 'reservation']),
      ),
    )
    .orderBy(paymentsSchema.paymentDate);

  // Settlement writers update the credited totals atomically with their audit evidence.
  const totalAmount = Number(booking.totalAmount);
  const paidAmount = Number(booking.paidAmount);
  const balanceDue = Number(booking.balanceDue);
  const service = booking.bookingType === 'service';
  const credited = payments.filter(payment => payment.status === 'succeeded' && Number(payment.amount) > 0
    && String(payment.raw?.reconciliation_required) !== 'true'
    && String(payment.raw?.service_refund_unattributed) !== 'true');
  const currency = service
    ? resolveServicePaymentCurrency(
      booking.meta,
      credited.map(payment => payment.currency),
      booking.paidAmount,
      booking.itemConfig,
      booking.organizationCountry ?? null,
    )
    : extractCatalogCurrency(booking.itemConfig ?? {}) ?? payments[0]?.currency ?? null;
  const storedFee = readStoredConfirmationReservationFee(booking.meta);
  const storedRequirement = booking.meta.payment_required_before_confirmation;
  const reservationFee = storedRequirement === false
    ? 0
    : storedFee
      ?? (service && booking.status === 'pending' ? extractServiceReservationFee(booking.itemConfig ?? {}) : 0);
  const requiresAdvance = typeof storedRequirement === 'boolean' ? storedRequirement : reservationFee > 0;
  const pendingAdvance = service && booking.status === 'pending' && requiresAdvance;
  const holdElapsed = pendingAdvance && isServicePendingHoldExpired(
    booking.status,
    parseServiceHoldExpiresAt(booking.meta),
    booking.createdAt,
  );

  const confirmedLifecycle = ['confirmed', 'upcoming', 'completed'].includes(booking.status);
  const storedAdvanceSatisfied = storedFee !== null && storedFee > 0 && storedRequirement !== false
    && Number.isFinite(paidAmount) && paidAmount >= storedFee;
  const storedNoAdvance = (storedFee === 0 && storedRequirement !== true)
    || (storedRequirement === false && (storedFee === null || storedFee === 0));

  // Determine payment status
  let paymentStatus: 'paid-in-full' | 'partial-payment' | 'no-payment';
  if (balanceDue <= 0) {
    paymentStatus = 'paid-in-full';
  } else if (paidAmount > 0) {
    paymentStatus = 'partial-payment';
  } else {
    paymentStatus = 'no-payment';
  }

  return {
    booking_code: booking.bookingCode ?? bookingCode,
    booking_id: booking.id,
    status: booking.status,
    payment_required: service
      ? pendingAdvance && !holdElapsed && paidAmount < reservationFee
      : balanceDue > 0,
    lifecycle_status: pendingAdvance ? 'reserved_pending_payment' : booking.status,
    confirmation_payment_satisfied: confirmedLifecycle && (
      service ? storedNoAdvance || storedAdvanceSatisfied : balanceDue === 0
    ),
    ...(service && { advance_required: requiresAdvance, advance_amount: reservationFee.toFixed(2) }),
    payment_summary: {
      total_amount: totalAmount.toFixed(2),
      paid_amount: paidAmount.toFixed(2),
      balance_due: balanceDue.toFixed(2),
      currency,
      payment_status: paymentStatus,
    },
    payments: payments.map(p => ({
      id: p.id,
      amount: p.amount ?? '0',
      currency: p.currency,
      payment_method: p.paymentMethod,
      payment_date: p.paymentDate,
      status: p.status,
      reference: p.reference,
      stripe_payment_intent_id: p.stripePaymentIntentId,
    })),
    next_payment_due: {
      amount: balanceDue > 0 ? balanceDue.toFixed(2) : '0.00',
      currency,
      due_date: booking.startsAt,
    },
  };
}
