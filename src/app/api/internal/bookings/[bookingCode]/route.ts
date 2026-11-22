import type { ZodError } from 'zod';

import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { validateBookingReschedule } from '@/libs/validation/booking-reschedule';
import { getCanonicalAppointment } from '@/services/appointments';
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

/**
 * GET /api/internal/bookings/{bookingCode}
 * Core-facing lookup. bookingCode is always the public code (including digit-only codes).
 * Requires: x-internal-service-key, organization_id, customer_id.
 */
export async function GET(request: Request, context: RouteContext) {
  try {
    const authError = assertInternalServiceAuth(request);
    if (authError) {
      return authError;
    }

    const params = await context.params;
    const bookingCode = params.bookingCode;
    if (!bookingCode) {
      return fail('booking_code is required.', 400);
    }

    const url = new URL(request.url);
    const organizationIdRaw = url.searchParams.get('organization_id');
    const customerIdRaw = url.searchParams.get('customer_id');
    const formatWhatsApp = url.searchParams.get('format') === 'whatsapp';

    if (!organizationIdRaw) {
      return fail('organization_id is required.', 422);
    }
    if (!customerIdRaw) {
      return fail('customer_id is required.', 422);
    }

    const organizationId = Number(organizationIdRaw);
    const customerId = Number(customerIdRaw);
    if (!Number.isInteger(organizationId) || organizationId <= 0) {
      return fail('organization_id must be a positive integer.', 422);
    }
    if (!Number.isInteger(customerId) || customerId <= 0) {
      return fail('customer_id must be a positive integer.', 422);
    }

    const appointment = await getCanonicalAppointment({
      organizationId,
      customerId,
      bookingCode,
    });

    if (!appointment) {
      return fail('Booking not found.', 404);
    }

    const responseData: {
      appointment: typeof appointment;
      formatted?: string;
      formatted_short?: string;
    } = { appointment };

    if (formatWhatsApp) {
      const timezone = appointment.timezone || (await getOrganizationTimezone(organizationId));
      const bookingData = {
        booking_code: appointment.booking_code,
        booking_type: (appointment.booking_type === 'reservation' ? 'room' : appointment.booking_type) as
          | 'service'
          | 'room',
        status: appointment.status,
        start: appointment.starts_at,
        end: appointment.ends_at,
        item_name: appointment.item.name,
        staff_name: null as string | null,
        total: 0,
        paid: 0,
        balance_due: 0,
        currency: 'USD',
        customer: '',
        cancellation: null as null,
      };
      responseData.formatted = formatBookingSummaryFull(bookingData, timezone);
      responseData.formatted_short = formatBookingSummaryShort(bookingData, timezone);
    }

    return ok(responseData);
  } catch (err) {
    console.error('[GET /api/internal/bookings/[bookingCode]] Error:', err);
    if (err instanceof Error) {
      return fail(err.message, 422);
    }
    return errorResponse(err);
  }
}

/**
 * NOT SAFE FOR CORE PRODUCTION USE (Phase C containment):
 * lacks transaction/locking, revision checks, idempotency, and concurrency-safe
 * slot allocation. Customer + org ownership and internal auth are enforced so the
 * route is not anonymously writable; DialogCart Core must not call this.
 * Use POST /api/internal/bookings/{bookingCode}/reschedule instead.
 */
export async function PATCH(request: Request, context: RouteContext) {
  try {
    const authError = assertInternalServiceAuth(request);
    if (authError) {
      return authError;
    }

    const params = await context.params;
    const bookingCode = params.bookingCode;

    if (!bookingCode) {
      return fail('booking_code is required.', 400);
    }

    const url = new URL(request.url);
    const organizationIdRaw = url.searchParams.get('organization_id');
    const customerIdRaw = url.searchParams.get('customer_id');

    if (!organizationIdRaw) {
      return fail('organization_id is required.', 422);
    }
    if (!customerIdRaw) {
      return fail('customer_id is required.', 422);
    }

    const organizationId = Number(organizationIdRaw);
    const customerId = Number(customerIdRaw);
    if (!Number.isInteger(organizationId) || organizationId <= 0) {
      return fail('organization_id must be a positive integer.', 422);
    }
    if (!Number.isInteger(customerId) || customerId <= 0) {
      return fail('customer_id must be a positive integer.', 422);
    }

    // Ownership gate before reschedule (still not concurrency-safe).
    const owned = await getCanonicalAppointment({
      organizationId,
      customerId,
      bookingCode,
    });
    if (!owned) {
      return fail('Booking not found.', 404);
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
