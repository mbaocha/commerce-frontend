import type { ZodError } from 'zod';

import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { validateCustomerBookingsQuery } from '@/libs/validation/customer-bookings';
import { getCustomerBookings } from '@/services/customerBookings';
import {
  formatBookingSummaryShort,
  getOrganizationTimezone,
} from '@/utils/whatsapp-formatting';

type RouteContext = {
  params: Promise<{
    organizationId: string;
    customerId: string;
  }>;
};

export async function GET(request: Request, context: RouteContext) {
  try {
    const params = await context.params;
    const url = new URL(request.url);
    const formatWhatsApp = url.searchParams.get('format') === 'whatsapp';

    const rawParams = {
      organization_id: params.organizationId,
      customer_id: params.customerId,
      customer_phone: url.searchParams.get('customer_phone') ?? undefined,
      customer_email: url.searchParams.get('customer_email') ?? undefined,
      upcoming_only: url.searchParams.get('upcoming_only') ?? undefined,
      status: url.searchParams.get('status') ?? undefined,
      booking_type: url.searchParams.get('booking_type') ?? undefined,
      date_from: url.searchParams.get('date_from') ?? undefined,
      date_to: url.searchParams.get('date_to') ?? undefined,
      limit: url.searchParams.get('limit') ?? undefined,
      offset: url.searchParams.get('offset') ?? undefined,
    };

    const parsed = validateCustomerBookingsQuery(rawParams);

    if (!parsed.success) {
      const message = formatValidationMessage(parsed.error);
      return fail(message, 422, parsed.error.flatten());
    }

    const result = await getCustomerBookings(parsed.data);

    const responseData: {
      bookings: typeof result.bookings;
      total: number;
      limit: number;
      offset: number;
    } = {
      bookings: result.bookings,
      total: result.total,
      limit: parsed.data.limit,
      offset: parsed.data.offset,
    };

    // Add WhatsApp formatting if requested
    if (formatWhatsApp) {
      const timezone = await getOrganizationTimezone(parsed.data.organizationId);
      responseData.bookings = result.bookings.map(booking => {
        const itemName = booking.service_name || booking.room_type_name || 'Unknown';
        const bookingData = {
          booking_code: booking.booking_code,
          booking_type: booking.booking_type,
          status: booking.status,
          start: booking.starts_at.toISOString(),
          end: booking.ends_at.toISOString(),
          item_name: itemName,
          staff_name: booking.staff_name,
          total: Number(booking.total_amount),
          paid: Number(booking.paid_amount),
          balance_due: Number(booking.balance_due),
          currency: booking.currency || 'USD',
          customer: booking.customer.name,
          cancellation: null, // Customer bookings don't include cancellation info
        };

        return {
          ...booking,
          formatted: formatBookingSummaryShort(bookingData, timezone),
        };
      });
    }

    return ok(responseData, 200);
  } catch (err) {
    return errorResponse(err);
  }
}

function formatValidationMessage(error: ZodError) {
  return error.issues.map(issue => issue.message).join('; ') || 'Validation error';
}

