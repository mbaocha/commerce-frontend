/**
 * Per-booking subject snapshot stored in `bookings.booking_subject` JSONB.
 *
 * Phase 1 storage / canonical write (`booking_subject`):
 *   flat plain object of JSON primitives only
 *   { "name": "Maya Mbaocha", "date_of_birth": "2019-05-10" }
 *   { "registration_number": "AB12 CDE", "vehicle_type": "SUV" }
 *
 * Physical column is `booking_subject`. API may temporarily accept legacy
 * person-shaped `booked_for: { name, fields? }` and normalize to flat storage.
 *
 * `null` at storage/API level means no explicit subject snapshot was supplied.
 * Person display helpers may still fall back to contact / legacy meta.
 *
 * Public APIs expose name-only via `booked_for: { name }` when a usable name
 * exists. Full flat subject is admin/dashboard only in Phase 1.
 */

export type BookingSubjectPrimitive = string | number | boolean;

/** Flat subject snapshot (canonical internal / storage shape). */
export type BookingSubjectSnapshot = Record<string, BookingSubjectPrimitive>;

/**
 * @deprecated Prefer `BookingSubjectSnapshot`. Alias kept for gradual call-site migration.
 * Historically meant `{ name, fields? }`; stored value is now always flat when written.
 */
export type BookedForSnapshot = BookingSubjectSnapshot;

/** Name-only projection for public / customer-adjacent APIs. */
export type PublicBookedForProjection = {
  name: string;
};

export type ServiceRecipientSource = 'booked_for' | 'legacy_meta' | 'contact';

export type ResolvedServiceRecipient = {
  name: string;
  source: ServiceRecipientSource;
  /**
   * Sanitized flat subject when a usable person `name` drove resolution.
   * Null for legacy_meta / contact fallbacks (even if a non-person subject exists).
   */
  bookedFor: BookingSubjectSnapshot | null;
  /** Same as bookedFor when person-resolved; otherwise null. */
  bookingSubject: BookingSubjectSnapshot | null;
};
