import { format, parseISO } from 'date-fns';
import { formatInTimeZone } from 'date-fns-tz';

/**
 * WhatsApp-friendly formatting utilities
 * All formatting is deterministic (no LLM usage)
 */

type TimeSlot = {
  start_time: string;
  end_time?: string;
  staff?: {
    id: number;
    name: string;
  } | null;
};

type BookingData = {
  booking_code: string;
  booking_type: 'service' | 'room';
  status: string;
  start: string;
  end: string;
  item_name: string;
  staff_name?: string | null;
  total: number;
  paid: number;
  balance_due: number;
  currency: string;
  customer?: string;
  cancellation?: {
    cancellation_type: string;
    cancelled_at: string;
  } | null;
};

/**
 * Format time in WhatsApp-friendly format (e.g., "1 PM", "2:30 PM", "4 PM")
 */
export function formatWhatsAppTime(date: Date | string, timezone: string = 'UTC'): string {
  const dateObj = typeof date === 'string' ? parseISO(date) : date;
  
  try {
    // Use date-fns-tz for timezone-aware formatting
    return tzFormat(dateObj, 'h:mm a', { timeZone: timezone });
  } catch {
    // Fallback to UTC if timezone is invalid
    return format(dateObj, 'h:mm a');
  }
}

/**
 * Format date in WhatsApp-friendly format (e.g., "Monday, January 12")
 */
export function formatWhatsAppDate(date: Date | string, timezone: string = 'UTC'): string {
  const dateObj = typeof date === 'string' ? parseISO(date) : date;
  
  try {
    return tzFormat(dateObj, 'EEEE, MMMM d', { timeZone: timezone });
  } catch {
    return format(dateObj, 'EEEE, MMMM d');
  }
}

/**
 * Format weekday only (e.g., "Monday")
 */
export function formatWhatsAppWeekday(date: Date | string, timezone: string = 'UTC'): string {
  const dateObj = typeof date === 'string' ? parseISO(date) : date;
  
  try {
    return tzFormat(dateObj, 'EEEE', { timeZone: timezone });
  } catch {
    return format(dateObj, 'EEEE');
  }
}

/**
 * Check if date is today, tomorrow, or later
 */
export function getDateContext(date: Date | string, timezone: string = 'UTC'): 'today' | 'tomorrow' | 'later' {
  const dateObj = typeof date === 'string' ? parseISO(date) : date;
  const now = new Date();
  
  try {
    // Get dates in the specified timezone
    const tzDate = tzFormat(dateObj, 'yyyy-MM-dd', { timeZone: timezone });
    const tzNow = tzFormat(now, 'yyyy-MM-dd', { timeZone: timezone });
    const tzTomorrow = tzFormat(new Date(now.getTime() + 24 * 60 * 60 * 1000), 'yyyy-MM-dd', { timeZone: timezone });
    
    if (tzDate === tzNow) return 'today';
    if (tzDate === tzTomorrow) return 'tomorrow';
    return 'later';
  } catch {
    // Fallback comparison
    const dateOnly = format(dateObj, 'yyyy-MM-dd');
    const todayOnly = format(now, 'yyyy-MM-dd');
    const tomorrowOnly = format(new Date(now.getTime() + 24 * 60 * 60 * 1000), 'yyyy-MM-dd');
    
    if (dateOnly === todayOnly) return 'today';
    if (dateOnly === tomorrowOnly) return 'tomorrow';
    return 'later';
  }
}

/**
 * Format currency amount
 */
export function formatCurrency(amount: number, currency: string): string {
  const symbol = getCurrencySymbol(currency);
  return `${symbol}${amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Get currency symbol
 */
function getCurrencySymbol(currency: string): string {
  const symbols: Record<string, string> = {
    USD: '$',
    GBP: '£',
    EUR: '€',
    INR: '₹',
    JPY: '¥',
    CAD: 'C$',
    AUD: 'A$',
  };
  
  return symbols[currency.toUpperCase()] || currency.toUpperCase();
}

/**
 * Format availability slots for WhatsApp
 */
export function formatAvailabilitySlots(
  slots: TimeSlot[],
  date: string,
  timezone: string = 'UTC',
  staffName?: string | null,
): {
  formatted: string;
  slots: string[];
} {
  if (slots.length === 0) {
    const dateContext = getDateContext(date, timezone);
    if (dateContext === 'today') {
      return {
        formatted: 'No available slots for this service today.',
        slots: [],
      };
    }
    const weekday = formatWhatsAppWeekday(date, timezone);
    return {
      formatted: `No available slots for this service on ${weekday}.`,
      slots: [],
    };
  }

  const times = slots.map(slot => formatWhatsAppTime(slot.start_time, timezone));
  const dateContext = getDateContext(date, timezone);
  
  let prefix: string;
  if (dateContext === 'today') {
    prefix = 'Available today:';
  } else if (dateContext === 'tomorrow') {
    prefix = 'Available tomorrow:';
  } else {
    const weekday = formatWhatsAppWeekday(date, timezone);
    prefix = `Available on ${weekday}:`;
  }

  const timeList = times.join(', ');
  let formatted = `${prefix} ${timeList}`;

  // Append staff name only for single-slot responses
  if (slots.length === 1 && staffName) {
    formatted += ` with ${staffName}`;
  }

  return {
    formatted,
    slots: times,
  };
}

/**
 * Format booking summary for WhatsApp (short format for listings)
 */
export function formatBookingSummaryShort(
  booking: BookingData,
  timezone: string = 'UTC',
): string {
  if (booking.cancellation) {
    return 'This booking was cancelled.';
  }

  const startDate = parseISO(booking.start);
  const weekday = formatWhatsAppWeekday(startDate, timezone);
  const time = formatWhatsAppTime(startDate, timezone);
  const status = booking.status.charAt(0).toUpperCase() + booking.status.slice(1).replace(/_/g, ' ');

  return `${booking.item_name} — ${weekday} ${time} — ${status}`;
}

/**
 * Format booking summary for WhatsApp (full format for single booking)
 */
export function formatBookingSummaryFull(
  booking: BookingData,
  timezone: string = 'UTC',
): string {
  if (booking.cancellation) {
    return 'This booking was cancelled.';
  }

  const startDate = parseISO(booking.start);
  const endDate = parseISO(booking.end);
  
  const date = formatWhatsAppDate(startDate, timezone);
  const time = formatWhatsAppTime(startDate, timezone);
  const status = booking.status.charAt(0).toUpperCase() + booking.status.slice(1).replace(/_/g, ' ');

  // Calculate duration
  let duration: string;
  if (booking.booking_type === 'room') {
    const nights = Math.ceil((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24));
    duration = `${nights} night${nights === 1 ? '' : 's'}`;
  } else {
    const minutes = Math.round((endDate.getTime() - startDate.getTime()) / (1000 * 60));
    const hours = Math.floor(minutes / 60);
    const mins = minutes % 60;
    if (hours > 0 && mins > 0) {
      duration = `${hours}h ${mins}m`;
    } else if (hours > 0) {
      duration = `${hours} hour${hours === 1 ? '' : 's'}`;
    } else {
      duration = `${minutes} minute${minutes === 1 ? '' : 's'}`;
    }
  }

  const lines: string[] = [
    booking.item_name,
    `📅 ${date}`,
    `⏰ ${time}`,
  ];

  if (booking.staff_name) {
    lines.push(`👤 With ${booking.staff_name}`);
  }

  lines.push(`⏱️ Duration: ${duration}`);

  const total = formatCurrency(booking.total, booking.currency);
  const paid = formatCurrency(booking.paid, booking.currency);
  const balance = formatCurrency(booking.balance_due, booking.currency);

  lines.push(`💳 Total: ${total} | Paid: ${paid} | Balance: ${balance}`);
  lines.push(`Status: ${status}`);
  lines.push(`Booking Code: ${booking.booking_code}`);

  return lines.join('\n');
}

/**
 * Get organization timezone (defaults to UTC if not configured)
 * TODO: Store timezone in organization or availability_settings
 */
export function getOrganizationTimezone(organizationId: number): Promise<string> {
  // For now, return UTC. In the future, this should query the organization's timezone setting
  return Promise.resolve('UTC');
}

