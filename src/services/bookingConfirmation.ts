import { getBookingByCode } from './bookings';

export type BookingConfirmationResult = {
  booking_code: string;
  formatted_message: string;
  details: {
    booking_type: 'service' | 'room';
    service_name?: string;
    room_name?: string;
    room_type_name?: string;
    date: string;
    time: string;
    duration_minutes: number;
    staff_name?: string;
    customer_name: string;
    booked_for?: { name: string } | null;
    service_recipient_name?: string;
    total_amount: string;
    paid_amount: string;
    balance_due: string;
    currency: string | null;
    payment_status: 'paid-in-full' | 'partial-payment' | 'no-payment';
    status: string;
  };
};

function formatDate(date: Date): string {
  return date.toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

function formatTime(date: Date): string {
  return date.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
}

function formatDuration(minutes: number): string {
  if (minutes < 60) {
    return `${minutes} minutes`;
  }
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  if (mins === 0) {
    return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  }
  return `${hours} ${hours === 1 ? 'hour' : 'hours'} ${mins} minutes`;
}

export async function getBookingConfirmation(
  organizationId: number,
  bookingCode: string,
): Promise<BookingConfirmationResult | null> {
  const booking = await getBookingByCode(organizationId, bookingCode);

  if (!booking) {
    return null;
  }

  const totalAmount = booking.total;
  const paidAmount = booking.paid;
  const balanceDue = booking.balance_due;
  const currency = booking.currency ?? 'USD';
  const startsAt = new Date(booking.start);
  const endsAt = new Date(booking.end);

  let paymentStatus: 'paid-in-full' | 'partial-payment' | 'no-payment';
  if (balanceDue <= 0) {
    paymentStatus = 'paid-in-full';
  } else if (paidAmount > 0) {
    paymentStatus = 'partial-payment';
  } else {
    paymentStatus = 'no-payment';
  }

  const durationMinutes = Math.round(
    (endsAt.getTime() - startsAt.getTime()) / (1000 * 60),
  );

  const dateStr = formatDate(startsAt);
  const timeStr = formatTime(startsAt);
  const durationStr = formatDuration(durationMinutes);

  const isService = booking.booking_type === 'service';
  const recipientName = isService
    ? (booking.service_recipient_name ?? booking.customer)
    : booking.customer;

  let message = `✅ Booking Confirmed\n\n`;
  message += `Booking Code: ${booking.booking_code ?? 'N/A'}\n\n`;

  if (isService) {
    message += `Service: ${booking.item_name ?? 'N/A'}\n`;
    if (booking.staff_name) {
      message += `Staff: ${booking.staff_name}\n`;
    }
  } else {
    message += `Room: ${booking.item_name ?? 'N/A'}\n`;
  }

  message += `Date: ${dateStr}\n`;
  message += `Time: ${timeStr}\n`;
  message += `Duration: ${durationStr}\n\n`;

  message += `${isService ? 'Service for' : 'Customer'}: ${recipientName ?? 'N/A'}\n\n`;

  message += `Payment Summary:\n`;
  message += `Total: ${currency} ${totalAmount.toFixed(2)}\n`;
  message += `Paid: ${currency} ${paidAmount.toFixed(2)}\n`;
  if (balanceDue > 0) {
    message += `Balance Due: ${currency} ${balanceDue.toFixed(2)}\n`;
  }
  message += `Status: ${paymentStatus === 'paid-in-full' ? 'Paid in Full' : paymentStatus === 'partial-payment' ? 'Partial Payment' : 'Payment Pending'}\n`;

  return {
    booking_code: booking.booking_code ?? '',
    formatted_message: message,
    details: {
      booking_type: booking.booking_type as 'service' | 'room',
      service_name: isService ? booking.item_name ?? undefined : undefined,
      room_name: booking.booking_type === 'room' ? booking.item_name ?? undefined : undefined,
      room_type_name: booking.booking_type === 'room' ? booking.item_name ?? undefined : undefined,
      date: dateStr,
      time: timeStr,
      duration_minutes: durationMinutes,
      staff_name: booking.staff_name ?? undefined,
      customer_name: booking.customer,
      ...(isService
        ? {
            // Person-compat only: name-only public projection. Never dump subject JSON.
            booked_for: booking.booked_for
              ? { name: booking.booked_for.name }
              : null,
            service_recipient_name: recipientName,
          }
        : {}),
      total_amount: totalAmount.toFixed(2),
      paid_amount: paidAmount.toFixed(2),
      balance_due: balanceDue.toFixed(2),
      currency,
      payment_status: paymentStatus,
      status: booking.status,
    },
  };
}
