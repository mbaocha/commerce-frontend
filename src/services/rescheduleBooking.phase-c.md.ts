/**
 * Phase C rescheduling notes.
 *
 * Core MUST use:
 *   POST /api/internal/bookings/{bookingCode}/reschedule
 * which uses shared staff advisory locks, revision CAS, and idempotency.
 *
 * Existing PATCH /api/internal/bookings/{bookingCode} remains UNSAFE for Core:
 * - no Idempotency-Key / revision CAS
 * - no shared scheduling advisory lock
 * - incorrectly wired availability check historically
 *
 * Dashboard writers (updateBooking / manual create) also bypass the shared
 * advisory lock unless separately hardened — restrict production reliance on them
 * for staff-slot exclusivity.
 *
 * RESCHEDULE_CORE_SAFE reflects the POST route after focused concurrency tests.
 */
export const RESCHEDULE_CORE_SAFE = true as const;

export const CORE_RESCHEDULE_ROUTE
  = 'POST /api/internal/bookings/{bookingCode}/reschedule' as const;

export const CORE_RESCHEDULE_AVAILABILITY_ROUTE
  = 'GET /api/internal/bookings/{bookingCode}/reschedule/availability' as const;
