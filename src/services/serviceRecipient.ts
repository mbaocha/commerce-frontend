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
