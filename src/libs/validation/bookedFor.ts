import { z } from 'zod';

import type {
  BookingSubjectPrimitive,
  BookingSubjectSnapshot,
  PublicBookedForProjection,
} from '@/types/bookedFor';
import { toNamecase } from '@/utils/namecase';

/** @deprecated Use BOOKING_SUBJECT_* limits */
export const BOOKED_FOR_FIELDS_MAX_DEPTH = 1;
/** @deprecated Use BOOKING_SUBJECT_MAX_KEYS */
export const BOOKED_FOR_FIELDS_MAX_KEYS = 50;
/** @deprecated Use BOOKING_SUBJECT_MAX_BYTES */
export const BOOKED_FOR_FIELDS_MAX_BYTES = 4096;

export const BOOKING_SUBJECT_MAX_KEYS = 50;
export const BOOKING_SUBJECT_MAX_BYTES = 4096;
export const BOOKING_SUBJECT_MAX_KEY_LENGTH = 64;
export const BOOKING_SUBJECT_MAX_STRING_LENGTH = 512;

/** Canonical snake_case keys: start with letter, then [a-z0-9_], max 64 chars. */
export const BOOKING_SUBJECT_KEY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Deployment gate: non-person `booking_subject` writes (no usable `name`) are
 * rejected until all Commerce readers understand the flat storage shape.
 *
 * Order: deploy dual-shape readers → verify instances → set
 * BOOKING_SUBJECT_GENERIC_WRITES_ENABLED=true
 */
export function isGenericBookingSubjectWriteEnabled(): boolean {
  return process.env.BOOKING_SUBJECT_GENERIC_WRITES_ENABLED === 'true';
}

function normalizeName(name: string): string {
  return toNamecase(name.trim().replace(/\s+/g, ' '));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isBookingSubjectPrimitive(value: unknown): value is BookingSubjectPrimitive {
  if (typeof value === 'string' || typeof value === 'boolean') {
    return true;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value);
  }
  return false;
}

function isCanonicalSubjectKey(key: string): boolean {
  return (
    key.length > 0
    && key.length <= BOOKING_SUBJECT_MAX_KEY_LENGTH
    && BOOKING_SUBJECT_KEY_PATTERN.test(key)
    && !DANGEROUS_KEYS.has(key)
  );
}

function subjectsEqual(
  a: BookingSubjectSnapshot,
  b: BookingSubjectSnapshot,
): boolean {
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  if (keysA.length !== keysB.length) {
    return false;
  }
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i]!;
    if (key !== keysB[i] || a[key] !== b[key]) {
      return false;
    }
  }
  return true;
}

function hasUsablePersonName(subject: BookingSubjectSnapshot): boolean {
  const name = subject.name;
  return typeof name === 'string' && name.trim().length > 0;
}

type SubjectResult =
  | { ok: true; value: BookingSubjectSnapshot }
  | { ok: false; error: string };

type SubjectNullableResult =
  | { ok: true; value: BookingSubjectSnapshot | null }
  | { ok: false; error: string };

/**
 * Strict flat `booking_subject` write validation.
 * Rejects ambiguous/unsafe input — does not sanitize.
 */
export function validateBookingSubjectWrite(raw: unknown): SubjectResult {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || !isPlainObject(raw)) {
    return { ok: false, error: 'booking_subject must be a plain JSON object' };
  }

  const entries = Object.entries(raw);
  if (entries.length === 0) {
    return { ok: false, error: 'booking_subject must not be an empty object' };
  }

  if (entries.length > BOOKING_SUBJECT_MAX_KEYS) {
    return {
      ok: false,
      error: `booking_subject exceeds max of ${BOOKING_SUBJECT_MAX_KEYS} properties`,
    };
  }

  const out: BookingSubjectSnapshot = {};

  for (const [key, value] of entries) {
    if (DANGEROUS_KEYS.has(key)) {
      return { ok: false, error: `booking_subject contains forbidden key "${key}"` };
    }
    if (!BOOKING_SUBJECT_KEY_PATTERN.test(key)) {
      return {
        ok: false,
        error: `booking_subject key "${key}" must be snake_case matching ${BOOKING_SUBJECT_KEY_PATTERN}`,
      };
    }
    if (value === null) {
      return { ok: false, error: `booking_subject.${key} must not be null` };
    }
    if (value === undefined) {
      return { ok: false, error: `booking_subject.${key} must not be undefined` };
    }
    if (Array.isArray(value) || (typeof value === 'object' && value !== null)) {
      return {
        ok: false,
        error: `booking_subject.${key} must be a string, finite number, or boolean`,
      };
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      return { ok: false, error: `booking_subject.${key} numbers must be finite` };
    }
    if (!isBookingSubjectPrimitive(value)) {
      return {
        ok: false,
        error: `booking_subject.${key} must be a string, finite number, or boolean`,
      };
    }

    if (typeof value === 'string') {
      if (value.length > BOOKING_SUBJECT_MAX_STRING_LENGTH) {
        return {
          ok: false,
          error: `booking_subject.${key} exceeds max string length of ${BOOKING_SUBJECT_MAX_STRING_LENGTH}`,
        };
      }
      if (key === 'name') {
        const trimmed = value.trim().replace(/\s+/g, ' ');
        if (!trimmed) {
          return { ok: false, error: 'booking_subject.name must not be blank' };
        }
        out.name = normalizeName(trimmed);
      } else {
        out[key] = value;
      }
    } else {
      out[key] = value;
    }
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(out);
  } catch {
    return { ok: false, error: 'booking_subject is not JSON-serializable' };
  }
  if (serialized.length > BOOKING_SUBJECT_MAX_BYTES) {
    return {
      ok: false,
      error: `booking_subject exceeds max serialized size of ${BOOKING_SUBJECT_MAX_BYTES} bytes`,
    };
  }

  if (!hasUsablePersonName(out) && !isGenericBookingSubjectWriteEnabled()) {
    return {
      ok: false,
      error:
        'booking_subject without a person name is disabled until BOOKING_SUBJECT_GENERIC_WRITES_ENABLED=true '
        + '(deploy dual-shape readers first)',
    };
  }

  return { ok: true, value: out };
}

/**
 * Legacy person-only `booked_for` write: `{ name, fields? }` → flat snapshot.
 * Does not accept arbitrary generic objects.
 */
export function validateLegacyBookedForWrite(raw: unknown): SubjectResult {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || !isPlainObject(raw)) {
    return { ok: false, error: 'booked_for must be a plain JSON object' };
  }

  const keys = Object.keys(raw);
  for (const key of keys) {
    if (key !== 'name' && key !== 'fields') {
      return {
        ok: false,
        error: 'booked_for only accepts person contract keys name and fields',
      };
    }
  }

  if (typeof raw.name !== 'string' || !raw.name.trim()) {
    return { ok: false, error: 'booked_for.name is required' };
  }

  const flat: Record<string, unknown> = {
    name: raw.name,
  };

  if (raw.fields !== undefined) {
    if (raw.fields === null || typeof raw.fields !== 'object' || Array.isArray(raw.fields) || !isPlainObject(raw.fields)) {
      return { ok: false, error: 'booked_for.fields must be a plain JSON object' };
    }

    for (const [fieldKey, fieldValue] of Object.entries(raw.fields)) {
      if (DANGEROUS_KEYS.has(fieldKey)) {
        return { ok: false, error: `booked_for.fields contains forbidden key "${fieldKey}"` };
      }
      if (!BOOKING_SUBJECT_KEY_PATTERN.test(fieldKey)) {
        return {
          ok: false,
          error: `booked_for.fields key "${fieldKey}" must be canonical snake_case`,
        };
      }
      if (fieldKey === 'name') {
        return {
          ok: false,
          error: 'booked_for.fields must not include name (use top-level name)',
        };
      }
      if (fieldValue === null || Array.isArray(fieldValue) || typeof fieldValue === 'object') {
        return {
          ok: false,
          error: `booked_for.fields.${fieldKey} must be a string, finite number, or boolean for flat storage`,
        };
      }
      if (typeof fieldValue === 'number' && !Number.isFinite(fieldValue)) {
        return { ok: false, error: `booked_for.fields.${fieldKey} numbers must be finite` };
      }
      if (!isBookingSubjectPrimitive(fieldValue)) {
        return {
          ok: false,
          error: `booked_for.fields.${fieldKey} must be a string, finite number, or boolean`,
        };
      }
      flat[fieldKey] = fieldValue;
    }
  }

  // Legacy always includes name, so the generic-write gate does not apply.
  const validated = validateBookingSubjectWrite(flat);
  if (!validated.ok) {
    return {
      ok: false,
      error: validated.error.replace(/^booking_subject/, 'booked_for'),
    };
  }
  return validated;
}

/**
 * Zod wrapper for legacy booked_for person writes (flattens to storage shape).
 */
export const bookedForWriteSchema = z.unknown().transform((data, ctx) => {
  const result = validateLegacyBookedForWrite(data);
  if (!result.ok) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: result.error });
    return z.NEVER;
  }
  return result.value;
});

/** @deprecated Alias */
export const bookedForPublicWriteSchema = bookedForWriteSchema;
/** @deprecated Alias */
export const bookedForApiInputSchema = bookedForWriteSchema;
/** @deprecated Alias */
export const bookedForInputSchema = bookedForWriteSchema;

export function validateBookedForWrite(data: unknown) {
  const result = validateLegacyBookedForWrite(data);
  if (!result.ok) {
    return {
      success: false as const,
      error: new z.ZodError([
        {
          code: z.ZodIssueCode.custom,
          message: result.error,
          path: [],
        },
      ]),
    };
  }
  return { success: true as const, data: result.value };
}

export function validateBookedForInput(data: unknown) {
  return validateBookedForWrite(data);
}

export function validateBookedForApiInput(data: unknown) {
  return validateBookedForWrite(data);
}

export function formatBookedForValidationError(error: z.ZodError): string {
  return error.issues.map(issue => issue.message).join('; ') || 'Invalid booked_for';
}

/**
 * Resolve create/update subject from dual API keys.
 * Canonical: booking_subject (flat). Legacy: booked_for (person nested only).
 */
export function resolveBookingSubjectInput(input: {
  bookingSubject?: unknown;
  bookedFor?: unknown;
}): SubjectNullableResult {
  const hasSubject = input.bookingSubject !== undefined;
  const hasBookedFor = input.bookedFor !== undefined;

  if (!hasSubject && !hasBookedFor) {
    return { ok: true, value: null };
  }

  let fromSubject: BookingSubjectSnapshot | null | undefined;
  let fromLegacy: BookingSubjectSnapshot | null | undefined;

  if (hasSubject) {
    if (input.bookingSubject === null) {
      fromSubject = null;
    } else {
      const parsed = validateBookingSubjectWrite(input.bookingSubject);
      if (!parsed.ok) {
        return parsed;
      }
      fromSubject = parsed.value;
    }
  }

  if (hasBookedFor) {
    if (input.bookedFor === null) {
      fromLegacy = null;
    } else {
      const parsed = validateLegacyBookedForWrite(input.bookedFor);
      if (!parsed.ok) {
        return parsed;
      }
      fromLegacy = parsed.value;
    }
  }

  if (hasSubject && hasBookedFor) {
    if (fromSubject === null && fromLegacy === null) {
      return { ok: true, value: null };
    }
    if (fromSubject == null || fromLegacy == null) {
      return {
        ok: false,
        error: 'booking_subject and booked_for conflict (one is null)',
      };
    }
    if (!subjectsEqual(fromSubject, fromLegacy)) {
      return {
        ok: false,
        error: 'booking_subject and booked_for conflict (values differ after normalization)',
      };
    }
    return { ok: true, value: fromSubject };
  }

  if (hasSubject) {
    return { ok: true, value: fromSubject ?? null };
  }

  return { ok: true, value: fromLegacy ?? null };
}

/**
 * Explicit subject column update (full replacement).
 * - null → clear
 * - object → replace
 * - undefined → caller error (omit incorrectly)
 */
export function resolveBookingSubjectColumnUpdate(
  input: unknown,
  options?: { legacyBookedFor?: boolean },
): SubjectNullableResult {
  if (input === null) {
    return { ok: true, value: null };
  }
  if (input === undefined) {
    return {
      ok: false,
      error: options?.legacyBookedFor
        ? 'booked_for update was omitted incorrectly'
        : 'booking_subject update was omitted incorrectly',
    };
  }

  if (options?.legacyBookedFor) {
    return validateLegacyBookedForWrite(input);
  }

  // Dashboard / internal may send flat subject via bookedFor camelCase.
  if (isPlainObject(input) && 'fields' in input && isPlainObject(input.fields)) {
    return validateLegacyBookedForWrite(input);
  }

  return validateBookingSubjectWrite(input);
}

/** @deprecated Prefer resolveBookingSubjectColumnUpdate */
export function resolveBookedForColumnUpdate(
  input: unknown,
): SubjectNullableResult {
  return resolveBookingSubjectColumnUpdate(input);
}

export function resolveBookedForCreate(
  input: unknown,
): SubjectNullableResult {
  if (input === undefined || input === null) {
    return { ok: true, value: null };
  }
  if (isPlainObject(input) && isPlainObject(input.fields)) {
    return validateLegacyBookedForWrite(input);
  }
  // Flat person { name } or gated generic
  return validateBookingSubjectWrite(input);
}

export function resolveBookingSubjectCreate(
  input: unknown,
): SubjectNullableResult {
  if (input === undefined || input === null) {
    return { ok: true, value: null };
  }
  return validateBookingSubjectWrite(input);
}

/**
 * Dual-shape read normalizer for `bookings.booking_subject`.
 *
 * Supports legacy `{ name, fields }` and flat subjects.
 * Malformed portions are ignored; recoverable name/safe fields preserved.
 * Never writes back — read-only sanitization.
 */
export function parseStoredBookingSubject(raw: unknown): BookingSubjectSnapshot | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (!isPlainObject(raw)) {
    return null;
  }

  const record = raw;
  const out: BookingSubjectSnapshot = {};
  let keyCount = 0;

  const tryAdd = (key: string, value: unknown): void => {
    if (!isCanonicalSubjectKey(key)) {
      return;
    }
    if (!isBookingSubjectPrimitive(value)) {
      return;
    }
    if (typeof value === 'string') {
      if (value.length > BOOKING_SUBJECT_MAX_STRING_LENGTH) {
        return;
      }
      if (key === 'name') {
        const trimmed = value.trim().replace(/\s+/g, ' ');
        if (!trimmed) {
          return;
        }
        out.name = normalizeName(trimmed);
      } else {
        out[key] = value;
      }
    } else {
      out[key] = value;
    }
    keyCount += 1;
  };

  const fieldsValue = record.fields;
  const isLegacyNested = fieldsValue !== undefined
    && (fieldsValue === null || typeof fieldsValue === 'object');

  if (isLegacyNested) {
    if (typeof record.name === 'string') {
      tryAdd('name', record.name);
    }
    if (isPlainObject(fieldsValue)) {
      for (const [key, value] of Object.entries(fieldsValue)) {
        if (keyCount >= BOOKING_SUBJECT_MAX_KEYS) {
          break;
        }
        if (key === 'name' && out.name !== undefined) {
          continue;
        }
        tryAdd(key, value);
      }
    }
    // Ignore other top-level keys on legacy nested rows (except name/fields handled).
  } else {
    for (const [key, value] of Object.entries(record)) {
      if (keyCount >= BOOKING_SUBJECT_MAX_KEYS) {
        break;
      }
      tryAdd(key, value);
    }
  }

  if (Object.keys(out).length === 0) {
    return null;
  }

  try {
    const serialized = JSON.stringify(out);
    if (serialized.length > BOOKING_SUBJECT_MAX_BYTES) {
      // Prefer preserving name if oversized
      if (typeof out.name === 'string') {
        return { name: out.name };
      }
      return null;
    }
  } catch {
    if (typeof out.name === 'string') {
      return { name: out.name };
    }
    return null;
  }

  return out;
}

/** @deprecated Alias — returns flat subject (not nested). */
export function parseStoredBookedFor(raw: unknown): BookingSubjectSnapshot | null {
  return parseStoredBookingSubject(raw);
}

/** Name-only public projection — never includes other subject properties. */
export function projectPublicBookedFor(
  snapshot: BookingSubjectSnapshot | null | undefined,
): PublicBookedForProjection | null {
  if (!snapshot) {
    return null;
  }
  const name = snapshot.name;
  if (typeof name !== 'string' || !name.trim()) {
    return null;
  }
  return { name: name.trim() };
}

/**
 * Admin / dashboard projection: full sanitized flat subject.
 */
export function projectAdminBookingSubject(
  raw: unknown,
): BookingSubjectSnapshot | null {
  return parseStoredBookingSubject(raw);
}

/** @deprecated Prefer projectAdminBookingSubject */
export function projectAdminBookedFor(
  raw: unknown,
): BookingSubjectSnapshot | null {
  return projectAdminBookingSubject(raw);
}

/**
 * Dashboard UI helper: full-replacement when only the recipient name changed.
 * Preserves all existing validated non-name subject properties.
 *
 * Returns:
 * - `undefined` — omit (name unchanged)
 * - `null` — clear subject (explicit empty name)
 * - snapshot — full replace with updated name
 */
export function buildDashboardBookedForNameUpdate(input: {
  existing: BookingSubjectSnapshot | null | undefined;
  nextName: string;
  initialName: string;
}): BookingSubjectSnapshot | null | undefined {
  const nextName = input.nextName.trim().replace(/\s+/g, ' ');
  const initialName = input.initialName.trim().replace(/\s+/g, ' ');

  if (nextName === initialName) {
    return undefined;
  }

  if (!nextName) {
    return null;
  }

  const existing = input.existing ?? null;
  if (existing && Object.keys(existing).length > 0) {
    const rest: BookingSubjectSnapshot = { ...existing };
    rest.name = nextName;
    return rest;
  }

  return { name: nextName };
}

/**
 * @deprecated Legacy helper for nested fields validation.
 * Phase 1 flat writes reject nesting; retained for test/compat imports.
 */
export function validateBookedForFieldsValue(
  raw: unknown,
  options?: { maxDepth?: number; maxKeys?: number; maxBytes?: number },
): { ok: true; value: Record<string, unknown>; keyCount: number } | { ok: false; error: string } {
  const maxKeys = options?.maxKeys ?? BOOKING_SUBJECT_MAX_KEYS;
  const maxBytes = options?.maxBytes ?? BOOKING_SUBJECT_MAX_BYTES;

  if (raw === undefined) {
    return { ok: true, value: {}, keyCount: 0 };
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || !isPlainObject(raw)) {
    return { ok: false, error: 'booked_for.fields must be a plain JSON object' };
  }

  const out: Record<string, unknown> = {};
  let keyCount = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (DANGEROUS_KEYS.has(key)) {
      return { ok: false, error: `booked_for.fields contains forbidden key "${key}"` };
    }
    if (!isCanonicalSubjectKey(key)) {
      return { ok: false, error: `booked_for.fields key "${key}" is invalid` };
    }
    if (!isBookingSubjectPrimitive(value)) {
      return {
        ok: false,
        error: `booked_for.fields.${key} must be a string, finite number, or boolean`,
      };
    }
    keyCount += 1;
    if (keyCount > maxKeys) {
      return { ok: false, error: `booked_for.fields exceeds max of ${maxKeys} keys` };
    }
    out[key] = value;
  }

  try {
    if (JSON.stringify(out).length > maxBytes) {
      return { ok: false, error: `booked_for.fields exceeds max serialized size of ${maxBytes} bytes` };
    }
  } catch {
    return { ok: false, error: 'booked_for.fields is not JSON-serializable' };
  }

  return { ok: true, value: out, keyCount };
}

export function normalizeBookedForSnapshot(
  name: string,
  fields?: Record<string, unknown>,
): BookingSubjectSnapshot {
  const flat: Record<string, unknown> = { name };
  if (fields) {
    for (const [key, value] of Object.entries(fields)) {
      if (isBookingSubjectPrimitive(value) && isCanonicalSubjectKey(key) && key !== 'name') {
        flat[key] = value;
      }
    }
  }
  const validated = validateBookingSubjectWrite(flat);
  if (validated.ok) {
    return validated.value;
  }
  return { name: normalizeName(name) };
}
