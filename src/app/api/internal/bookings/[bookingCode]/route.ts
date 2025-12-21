import type { ZodError } from 'zod';

import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { validateBookingReschedule } from '@/libs/validation/booking-reschedule';
import { getBookingByCode } from '@/services/bookings';
import { rescheduleBooking } from '@/services/rescheduleBooking';
import {
  formatBookingSummaryFull,
  formatBookingSummaryShort,
  getOrganizationTimezone,
} from '@/utils/whatsapp-formatting';

type RouteContext = {
  params: Promise<{
    bookingCode: string;
  }>;
};

export async function GET(request: Request, context: RouteContext) {
  try {
    const params = await context.params;
    const bookingCode = params.bookingCode;
    if (!bookingCode) {
      return fail('booking_code is required.', 400);
    }

    const url = new URL(request.url);
    const organizationIdRaw = url.searchParams.get('organization_id');
    const formatWhatsApp = url.searchParams.get('format') === 'whatsapp';

    if (!organizationIdRaw) {
      return fail('organization_id is required.', 422);
    }

    const organizationId = Number(organizationIdRaw);
    if (!Number.isInteger(organizationId) || organizationId <= 0) {
      return fail('organization_id must be a positive integer.', 422);
    }

    const booking = await getBookingByCode(organizationId, bookingCode);

    if (!booking) {
      return fail('Booking not found.', 404);
    }

    const responseData: { booking: typeof booking; formatted?: string; formatted_short?: string } = {
      booking,
    };

    // Add WhatsApp formatting if requested
    if (formatWhatsApp) {
      const timezone = await getOrganizationTimezone(organizationId);
      const bookingData = {
        booking_code: booking.booking_code,
        booking_type: booking.booking_type,
        status: booking.status,
        start: booking.start,
        end: booking.end,
        item_name: booking.item_name,
        staff_name: booking.staff_name,
        total: booking.total,
        paid: booking.paid,
        balance_due: booking.balance_due,
        currency: booking.currency,
        customer: booking.customer,
        cancellation: booking.cancellation,
      };

      responseData.formatted = formatBookingSummaryFull(bookingData, timezone);
      responseData.formatted_short = formatBookingSummaryShort(bookingData, timezone);
    }

    return ok(responseData);
  } catch (err) {
    console.error('[GET /api/internal/bookings/[bookingCode]] Error:', err);
    if (err instanceof Error) {
      console.error('Error message:', err.message);
      console.error('Error stack:', err.stack);
      return fail(err.message, 422);
    }
    return errorResponse(err);
  }
}

export async function PATCH(request: Request, context: RouteContext) {
  try {
    const params = await context.params;
    const bookingCode = params.bookingCode;

    if (!bookingCode) {
      return fail('booking_code is required.', 400);
    }

    const url = new URL(request.url);
    const organizationIdRaw = url.searchParams.get('organization_id');

    if (!organizationIdRaw) {
      return fail('organization_id is required.', 422);
    }

    const organizationId = Number(organizationIdRaw);
    if (!Number.isInteger(organizationId) || organizationId <= 0) {
      return fail('organization_id must be a positive integer.', 422);
    }

    const payload = await request.json();
    const parsed = validateBookingReschedule(payload);

    if (!parsed.success) {
      const message = formatValidationMessage(parsed.error);
      return fail(message, 422, parsed.error.flatten());
    }

    const result = await rescheduleBooking(organizationId, bookingCode, parsed.data.updates);

    if (!result.success) {
      const error = result.error;
      switch (error.type) {
        case 'booking_not_found':
          return fail('Booking not found.', 404);
        case 'booking_not_modifiable':
          return fail(error.message, 400);
        case 'min_reschedule_notice':
          return fail(error.message, 422);
        case 'validation_error':
          return fail(error.message, 422);
        case 'conflict':
          return fail(error.message, 409);
        default:
          return fail('Failed to reschedule booking.', 422);
      }
    }

    return ok(result.data, 200, 'Booking rescheduled successfully');
  } catch (err) {
    if (err instanceof SyntaxError) {
      return fail('Invalid JSON payload', 400);
    }
    if (err instanceof Error) {
      return fail(err.message, 422);
    }
    return errorResponse(err);
  }
}

function formatValidationMessage(error: ZodError) {
  return error.issues.map(issue => issue.message).join('; ') || 'Validation error';
}
