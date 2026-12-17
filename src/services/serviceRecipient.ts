import {
  buildDashboardBookedForNameUpdate,
  parseStoredBookedFor,
  parseStoredBookingSubject,
  projectAdminBookedFor,
  projectAdminBookingSubject,
  projectPublicBookedFor,
  resolveBookedForColumnUpdate,
  resolveBookedForCreate,
  resolveBookingSubjectColumnUpdate,
  resolveBookingSubjectCreate,
  resolveBookingSubjectInput,
} from '@/libs/validation/bookedFor';
import type {
  BookingSubjectSnapshot,
  PublicBookedForProjection,
  ResolvedServiceRecipient,
  ServiceRecipientSource,
} from '@/types/bookedFor';
import { toNamecase } from '@/utils/namecase';

export {
  buildDashboardBookedForNameUpdate,
  parseStoredBookedFor,
  parseStoredBookingSubject,
  projectAdminBookedFor,
  projectAdminBookingSubject,
  projectPublicBookedFor,
  resolveBookedForColumnUpdate,
  resolveBookedForCreate,
  resolveBookingSubjectColumnUpdate,
  resolveBookingSubjectCreate,
  resolveBookingSubjectInput,
};

/**
 * Normalize names for equality: trim, collapse internal whitespace, casefold.
 */
export function normalizeComparableName(value: string | null | undefined): string {
  return (value ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/**
 * Parse stored booked_for / subject column. Returns sanitized flat snapshot.
 */
export function parseBookedFor(raw: unknown): BookingSubjectSnapshot | null {
  return parseStoredBookingSubject(raw);
}

const INTERNAL_SUBJECT_FIELDS = new Set([
  'id',
  'booking_id',
  'booking_code',
  'organization_id',
  'customer_id',
  'service_id',
  'staff_id',
  'resource_id',
  'payment_id',
  'catalog_item_id',
  'technician_id',
  'tenant_id',
  'org_id',
  'clerk_org_id',
  'confirmation_id',
  'idempotency_key',
  'idempotency_id',
  'session_id',
  'request_id',
  'revision',
]);

/** Business-visible fields from the persisted, sanitized service booking subject. */
export function bookingSubjectDisplayFields(raw: unknown) {
  const snapshot = parseStoredBookingSubject(raw);
  return Object.entries(snapshot ?? {}).flatMap(([key, value]) => {
    if (key === 'name' || INTERNAL_SUBJECT_FIELDS.has(key) || (typeof value === 'string' && !value.trim())) {
      return [];
    }
    // Owner-authored fields retain their generated key on rename.
    const phrase = (key.match(/^requirement_([a-z0-9_]+)_[0-9a-f]{8}$/)?.[1] ?? key).replaceAll('_', ' ');
    return [{
      key,
      label: phrase.charAt(0).toUpperCase() + phrase.slice(1),
      value: typeof value === 'boolean' ? (value ? 'Yes' : 'No') : String(value),
    }];
  });
}

export function toPublicBookedFor(
  snapshot: BookingSubjectSnapshot | null | undefined,
): PublicBookedForProjection | null {
  return projectPublicBookedFor(snapshot);
}

/**
 * Legacy service-only attendee name from meta.customerName.
 * Only used when it differs from the contact name.
 */
export function extractLegacyServiceRecipientName(
  meta: Record<string, unknown> | null | undefined,
  contactName: string,
): string | null {
  const legacyName = typeof meta?.customerName === 'string' ? meta.customerName.trim() : '';
  if (!legacyName) {
    return null;
  }

  if (normalizeComparableName(legacyName) === normalizeComparableName(contactName)) {
    return null;
  }

  return legacyName.replace(/\s+/g, ' ').trim();
}

export type ResolveServiceRecipientInput = {
  bookingType: string;
  bookedFor: unknown;
  meta?: Record<string, unknown> | null;
  contactName: string;
};

/**
 * Person-specific display-name helper (not a generic subject renderer).
 * Priority: usable subject.name → service meta.customerName → contact.
 * Non-person subjects (no name) do not contribute a display label.
 */
export function resolveServiceRecipient(
  input: ResolveServiceRecipientInput,
): ResolvedServiceRecipient {
  const contactName = (input.contactName ?? '').trim() || 'Unknown';

  if (input.bookingType !== 'service') {
    return {
      name: contactName,
      source: 'contact',
      bookedFor: null,
      bookingSubject: null,
    };
  }

  const subject = parseStoredBookingSubject(input.bookedFor);
  const personName = typeof subject?.name === 'string' ? subject.name.trim() : '';
  if (subject && personName) {
    return {
      name: personName,
      source: 'booked_for',
      bookedFor: subject,
      bookingSubject: subject,
    };
  }

  const legacyName = extractLegacyServiceRecipientName(input.meta ?? null, contactName);
  if (legacyName) {
    return {
      name: legacyName,
      source: 'legacy_meta',
      bookedFor: null,
      bookingSubject: null,
    };
  }

  return {
    name: contactName,
    source: 'contact',
    bookedFor: null,
    bookingSubject: null,
  };
}

export function resolveServiceRecipientName(input: ResolveServiceRecipientInput): string {
  return resolveServiceRecipient(input).name;
}

/**
 * Build a name-only flat snapshot when recipient differs from contact.
 */
export function buildBookedForFromRecipientName(
  recipientName: string | null | undefined,
  contactName: string,
): { name: string } | null {
  const trimmedRecipient = recipientName?.trim().replace(/\s+/g, ' ') ?? '';
  if (!trimmedRecipient) {
    return null;
  }

  if (normalizeComparableName(trimmedRecipient) === normalizeComparableName(contactName)) {
    return null;
  }

  return { name: toNamecase(trimmedRecipient) };
}

export function recipientSourceLabel(source: ServiceRecipientSource): string {
  switch (source) {
    case 'booked_for':
      return 'booked_for';
    case 'legacy_meta':
      return 'legacy_meta.customerName';
    default:
      return 'contact';
  }
}
