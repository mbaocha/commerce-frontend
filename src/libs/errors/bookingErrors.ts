import { NextResponse } from 'next/server';

export type BookingErrorCode =
  | 'VALIDATION_ERROR'
  | 'INVALID_TIME_WINDOW'
  | 'NO_AVAILABILITY'
  | 'NO_STAFF_AVAILABLE'
  | 'INVALID_IDEMPOTENCY_KEY'
  | 'BOOKING_CUSTOMER_NOT_FOUND'
  | 'IDEMPOTENCY_CONFLICT'
  | 'IDEMPOTENCY_IN_PROGRESS'
  | 'BOOKING_CONFLICT'
  | 'ATTACHMENT_UNAVAILABLE'
  | 'BOOKING_FINANCIAL_TERMS_CHANGED'
  | 'BOOKING_FINANCIAL_TERMS_UNAVAILABLE'
  | 'INVALID_DATE_RANGE'
  | 'NO_INVENTORY'
  | 'MIN_STAY_VIOLATION'
  | 'MAX_STAY_VIOLATION'
  | 'ROOM_CONFIGURATION_ERROR'
  | 'SERVICE_CONFIGURATION_ERROR'
  | 'SERVICE_NOT_FOUND'
  | 'ADDON_INVALID'
  | 'BOOKING_CREATION_FAILED'
  | 'INVALID_JSON'
  | 'INTERNAL_ERROR';

type BookingErrorDescriptor = {
  http: number;
  message: string;
};

export const BOOKING_ERRORS: Record<BookingErrorCode, BookingErrorDescriptor> = {
  VALIDATION_ERROR: { http: 422, message: 'Invalid booking payload' },
  INVALID_TIME_WINDOW: { http: 422, message: 'Invalid time window' },
  NO_AVAILABILITY: { http: 409, message: 'No availability in the selected time window' },
  NO_STAFF_AVAILABLE: { http: 409, message: 'No staff available for the selected service' },
  INVALID_IDEMPOTENCY_KEY: { http: 422, message: 'A valid Idempotency-Key is required for exact bookings' },
  BOOKING_CUSTOMER_NOT_FOUND: { http: 404, message: 'Customer not found in the organization' },
  IDEMPOTENCY_CONFLICT: { http: 409, message: 'Idempotency-Key was reused with different booking details' },
  IDEMPOTENCY_IN_PROGRESS: { http: 409, message: 'An operation with this Idempotency-Key is already in progress' },
  BOOKING_FINANCIAL_TERMS_CHANGED: { http: 409, message: 'The booking financial terms changed' },
  BOOKING_FINANCIAL_TERMS_UNAVAILABLE: { http: 422, message: 'The booking financial terms are unavailable' },
  BOOKING_CONFLICT: { http: 409, message: 'No non-overlapping slot available in the selected time window' },
  ATTACHMENT_UNAVAILABLE: { http: 409, message: 'A document for this booking is no longer available' },
  INVALID_DATE_RANGE: { http: 422, message: 'Invalid date range' },
  NO_INVENTORY: { http: 409, message: 'No rooms available for the selected dates' },
  MIN_STAY_VIOLATION: { http: 422, message: 'Minimum stay not satisfied' },
  MAX_STAY_VIOLATION: { http: 422, message: 'Maximum stay exceeded' },
  ROOM_CONFIGURATION_ERROR: { http: 500, message: 'Room configuration is invalid' },
  SERVICE_CONFIGURATION_ERROR: { http: 500, message: 'Service is missing duration configuration' },
  SERVICE_NOT_FOUND: { http: 404, message: 'Service not found or inactive' },
  ADDON_INVALID: { http: 422, message: 'One or more addons are invalid' },
  BOOKING_CREATION_FAILED: { http: 500, message: 'Failed to create booking' },
  INVALID_JSON: { http: 400, message: 'Invalid JSON payload' },
  INTERNAL_ERROR: { http: 500, message: 'Unexpected error' },
};

export class BookingError extends Error {
  code: BookingErrorCode;

  details?: Record<string, unknown>;

  status: number;

  constructor(code: BookingErrorCode, details?: Record<string, unknown>, message?: string) {
    super(message ?? BOOKING_ERRORS[code].message);
    this.code = code;
    this.details = details;
    this.status = BOOKING_ERRORS[code].http;
  }
}

export function bookingErrorResponse(err: BookingError | unknown) {
  if (err instanceof BookingError) {
    return NextResponse.json(
      {
        success: false,
        error: {
          code: err.code,
          message: err.message,
          ...(err.details ? { details: err.details } : {}),
        },
      },
      { status: err.status },
    );
  }

  return NextResponse.json(
    {
      success: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: BOOKING_ERRORS.INTERNAL_ERROR.message,
      },
    },
    { status: BOOKING_ERRORS.INTERNAL_ERROR.http },
  );
}
