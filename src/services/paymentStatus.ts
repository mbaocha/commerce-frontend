import { and, eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { bookingsSchema, paymentsSchema } from '@/models/Schema';
import { getBookingByCode } from './bookings';

export type PaymentStatusResult = {
  booking_code: string;
  booking_id: number;
  status: string;
  payment_required: boolean;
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
  const booking = await getBookingByCode(organizationId, bookingCode);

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
      reference: paymentsSchema.reference,
      stripePaymentIntentId: paymentsSchema.stripePaymentIntentId,
    })
    .from(paymentsSchema)
    .where(
      and(
        eq(paymentsSchema.organizationId, organizationId),
        eq(paymentsSchema.bookingId, booking.id),
      ),
    )
    .orderBy(paymentsSchema.paymentDate);

  // Calculate totals
  const totalAmount = parseFloat(booking.totalAmount ?? '0');
  const paidAmount = payments.reduce((sum, p) => sum + parseFloat(p.amount ?? '0'), 0);
  const balanceDue = totalAmount - paidAmount;
  const currency = payments[0]?.currency ?? null;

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
    booking_code: booking.bookingCode ?? '',
    booking_id: booking.id,
    status: booking.status,
    payment_required: balanceDue > 0,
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

