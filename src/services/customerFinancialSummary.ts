import { and, eq, sql } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { bookingsSchema, catalogItemsSchema, customersSchema, paymentsSchema } from '@/models/Schema';

export type CustomerFinancialSummaryResult = {
  customer_id: number;
  customer_name: string;
  total_outstanding_balance: string;
  currency: string;
  unpaid_bookings_count: number;
  unpaid_bookings: Array<{
    booking_code: string;
    booking_id: number;
    booking_type: 'service' | 'room';
    service_name: string | null;
    room_name: string | null;
    starts_at: string;
    total_amount: string;
    paid_amount: string;
    balance_due: string;
    status: string;
  }>;
  last_payment_date: string | null;
  last_payment_amount: string | null;
  total_lifetime_spent: string;
  total_lifetime_bookings: number;
};

export async function getCustomerFinancialSummary(
  organizationId: number,
  customerId: number,
): Promise<CustomerFinancialSummaryResult | null> {
  // Get customer
  const [customer] = await db
    .select()
    .from(customersSchema)
    .where(
      and(
        eq(customersSchema.id, customerId),
        eq(customersSchema.organizationId, organizationId),
      ),
    )
    .limit(1);

  if (!customer) {
    return null;
  }

  // Get all bookings for this customer
  const allBookings = await db
    .select({
      id: bookingsSchema.id,
      bookingCode: bookingsSchema.bookingCode,
      bookingType: bookingsSchema.bookingType,
      startsAt: bookingsSchema.startsAt,
      totalAmount: bookingsSchema.totalAmount,
      paidAmount: bookingsSchema.paidAmount,
      balanceDue: bookingsSchema.balanceDue,
      status: bookingsSchema.status,
      itemName: catalogItemsSchema.name,
      itemConfig: catalogItemsSchema.config,
    })
    .from(bookingsSchema)
    .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
    .where(
      and(
        eq(bookingsSchema.organizationId, organizationId),
        eq(bookingsSchema.customerId, customerId),
      ),
    )
    .orderBy(bookingsSchema.startsAt);

  // Calculate totals
  let totalOutstanding = 0;
  let totalLifetimeSpent = 0;
  const unpaidBookings: CustomerFinancialSummaryResult['unpaid_bookings'] = [];
  let lastPaymentDate: Date | null = null;
  let lastPaymentAmount: string | null = null;
  let currency = 'USD';

  for (const booking of allBookings) {
    const balanceDue = parseFloat(booking.balanceDue ?? '0');
    const paidAmount = parseFloat(booking.paidAmount ?? '0');
    const totalAmount = parseFloat(booking.totalAmount ?? '0');
    
    // Extract currency from itemConfig
    const config = (booking.itemConfig ?? {}) as Record<string, unknown>;
    const bookingCurrency = (config.currency as string) ?? 'USD';
    if (bookingCurrency && bookingCurrency !== 'USD') {
      currency = bookingCurrency;
    }

    totalLifetimeSpent += paidAmount;

    if (balanceDue > 0) {
      totalOutstanding += balanceDue;
      unpaidBookings.push({
        booking_code: booking.bookingCode ?? '',
        booking_id: booking.id,
        booking_type: booking.bookingType as 'service' | 'room',
        service_name: booking.bookingType === 'service' ? booking.itemName : null,
        room_name: booking.bookingType === 'room' ? booking.itemName : null,
        starts_at: booking.startsAt.toISOString(),
        total_amount: booking.totalAmount ?? '0',
        paid_amount: booking.paidAmount ?? '0',
        balance_due: booking.balanceDue ?? '0',
        status: booking.status,
      });
    }
  }

  // Get last payment date
  const [lastPayment] = await db
    .select({
      paymentDate: paymentsSchema.paymentDate,
      amount: paymentsSchema.amount,
    })
    .from(paymentsSchema)
    .innerJoin(bookingsSchema, eq(paymentsSchema.bookingId, bookingsSchema.id))
    .where(
      and(
        eq(bookingsSchema.organizationId, organizationId),
        eq(bookingsSchema.customerId, customerId),
      ),
    )
    .orderBy(sql`${paymentsSchema.paymentDate} DESC`)
    .limit(1);

  if (lastPayment) {
    lastPaymentDate = lastPayment.paymentDate;
    lastPaymentAmount = String(lastPayment.amount);
  }

  return {
    customer_id: customer.id,
    customer_name: customer.name,
    total_outstanding_balance: totalOutstanding.toFixed(2),
    currency,
    unpaid_bookings_count: unpaidBookings.length,
    unpaid_bookings: unpaidBookings,
    last_payment_date: lastPaymentDate ? lastPaymentDate.toISOString() : null,
    last_payment_amount: lastPaymentAmount,
    total_lifetime_spent: totalLifetimeSpent.toFixed(2),
    total_lifetime_bookings: allBookings.length,
  };
}

