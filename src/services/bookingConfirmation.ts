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

  const totalAmount = parseFloat(booking.totalAmount ?? '0');
  const paidAmount = parseFloat(booking.paidAmount ?? '0');
  const balanceDue = totalAmount - paidAmount;
  
  // Extract currency from itemConfig or default to USD
  const itemConfig = booking.itemConfig ?? {};
  const currency = (itemConfig.currency as string) ?? 'USD';

  let paymentStatus: 'paid-in-full' | 'partial-payment' | 'no-payment';
  if (balanceDue <= 0) {
    paymentStatus = 'paid-in-full';
  } else if (paidAmount > 0) {
    paymentStatus = 'partial-payment';
  } else {
    paymentStatus = 'no-payment';
  }

  const durationMinutes = Math.round(
    (booking.endsAt.getTime() - booking.startsAt.getTime()) / (1000 * 60),
  );

  const dateStr = formatDate(booking.startsAt);
  const timeStr = formatTime(booking.startsAt);
  const durationStr = formatDuration(durationMinutes);

  // Build formatted message
  let message = `✅ Booking Confirmed\n\n`;
  message += `Booking Code: ${booking.bookingCode ?? 'N/A'}\n\n`;

  if (booking.bookingType === 'service') {
    message += `Service: ${booking.itemName ?? 'N/A'}\n`;
    if (booking.staffName) {
      message += `Staff: ${booking.staffName}\n`;
    }
  } else {
    message += `Room: ${booking.itemName ?? 'N/A'}\n`;
  }

  message += `Date: ${dateStr}\n`;
  message += `Time: ${timeStr}\n`;
  message += `Duration: ${durationStr}\n\n`;

  message += `Customer: ${booking.customerName ?? 'N/A'}\n\n`;

  message += `Payment Summary:\n`;
  message += `Total: ${currency} ${totalAmount.toFixed(2)}\n`;
  message += `Paid: ${currency} ${paidAmount.toFixed(2)}\n`;
  if (balanceDue > 0) {
    message += `Balance Due: ${currency} ${balanceDue.toFixed(2)}\n`;
  }
  message += `Status: ${paymentStatus === 'paid-in-full' ? 'Paid in Full' : paymentStatus === 'partial-payment' ? 'Partial Payment' : 'Payment Pending'}\n`;

  if (booking.notes) {
    message += `\nNotes: ${booking.notes}`;
  }

  return {
    booking_code: booking.bookingCode ?? '',
    formatted_message: message,
    details: {
      booking_type: booking.bookingType as 'service' | 'room',
      service_name: booking.bookingType === 'service' ? booking.itemName ?? undefined : undefined,
      room_name: booking.bookingType === 'room' ? booking.itemName ?? undefined : undefined,
      room_type_name: booking.bookingType === 'room' ? booking.itemName ?? undefined : undefined,
      date: dateStr,
      time: timeStr,
      duration_minutes: durationMinutes,
      staff_name: booking.staffName ?? undefined,
      customer_name: booking.customerName ?? 'N/A',
      total_amount: totalAmount.toFixed(2),
      paid_amount: paidAmount.toFixed(2),
      balance_due: balanceDue.toFixed(2),
      currency,
      payment_status: paymentStatus,
      status: booking.status,
    },
  };
}

