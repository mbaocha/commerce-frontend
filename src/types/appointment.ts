/**
 * Canonical Core-facing appointment / cancellation contracts (Commerce Phase C).
 */

import type { BookingSubjectSnapshot } from '@/types/bookedFor';

export type CanonicalAppointment = {
  appointment_id: number;
  booking_code: string;
  organization_id: number;
  customer_id: number;
  booking_type: string;
  status: string;
  starts_at: string;
  ends_at: string;
  timezone: string;
  /** Legacy receipts and list results can omit assigned staff. */
  staff_id?: number | null;
  item: {
    id: number;
    name: string;
    canonical_key: string | null;
  };
  booking_subject?: BookingSubjectSnapshot;
  total_amount?: string;
  paid_amount?: string;
  refund_evidence?: { status: 'reconciliation_hold' | 'none_recorded' } | {
    status: 'submitted' | 'completed' | 'awaiting_operator' | 'pending' | 'not_eligible' | 'failed';
    currency: string | null;
    refundable_amount: number;
    initiated_amount: number;
    pending_amount: number;
    submitted_amount: number;
    completed_amount: number;
  };
  balance_due?: string;
  currency?: string | null;
  payment_required_before_confirmation?: boolean;
  reservation_fee?: number | null;
  hold_expires_at?: string | null;
  /** Freshness token: ISO `updated_at` — cancel and quote verify this. */
  provider_revision: string;
};

export type CanonicalCancellationQuote = {
  appointment_id: number;
  booking_code: string;
  organization_id: number;
  customer_id: number;
  status: string;
  eligible: boolean;
  reason_code: string | null;
  policy_summary: {
    can_cancel: boolean;
    /** Policy classification only — not a promise that money will be refunded. */
    refund_policy_type: 'free' | 'partial' | 'none' | null;
    refund_policy_percent: number | null;
    message: string | null;
    automatic_refund: boolean;
  };
  provider_revision: string;
  expires_at: string;
  quote_id?: string;
  financial_evidence: {
    paid_amount: number | null;
    refundable_amount: number;
    retained_amount: number | null;
    currency: string | null;
    balance_status: 'verified' | 'reconciliation_hold';
    /** A committed cancellation creates a durable obligation for the quoted amount. */
    automatic_refund_available: boolean;
    note: string;
  } | null;
};

export type CanonicalCancelResult = {
  appointment_id: number;
  booking_code: string;
  organization_id: number;
  customer_id: number;
  status: 'cancelled';
  cancellation_id: number;
  cancellation_type: string;
  cancelled_at: string;
  refund_obligation?: { amount_minor: number; currency: string };
  provider_revision: string;
  /** Phase C: notifications/refunds are not claimed as completed. */
  side_effects: {
    refund_executed: false;
    notification_dispatched: false;
    audit_recorded: false;
  };
};

export type CanonicalRescheduleResult = {
  operation_id: string;
  replayed: boolean;
  previous: CanonicalAppointment;
  appointment: CanonicalAppointment;
  provider_revision: string;
  side_effects: {
    refund_executed: false;
    notification_dispatched: false;
    audit_recorded: false;
  };
};

/** Statuses Core should use for active future appointment search. */
export const ACTIVE_CANCELLABLE_STATUSES = [
  'pending',
  'confirmed',
  'upcoming',
] as const;

export const RESCHEDULABLE_STATUSES = [
  'confirmed',
  'upcoming',
] as const;

export type RescheduleStaffConstraint = {
  staffAssignment?: 'flexible';
  preferredStaffId?: number;
};

export type RescheduleAvailabilitySlot = {
  starts_at: string;
  ends_at: string;
  timezone: string;
  staff_id: number;
  staff_options?: { id: number; name: string }[];
  /** Advisory evidence binding org/customer/appointment/slot — not authoritative. */
  availability_fingerprint: string;
};

export type CanonicalRescheduleAvailability = {
  target: CanonicalAppointment;
  query: {
    date: string;
    timezone: string;
    expected_revision: string;
    duration_minutes: number;
    staff_assignment?: 'flexible';
    preferred_staff_id?: number;
  };
  available_slots: RescheduleAvailabilitySlot[];
  /** Deterministic fingerprint for the whole browse response (advisory). */
  provider_fingerprint: string;
  generated_at: string;
  expires_at: string;
};

export const CANONICAL_CORE_SEARCH_DOC = `
Canonical Core search (GET /api/internal/organizations/{organization_id}/bookings/search):
  customer_id=<required>
  date_from=<ISO now>
  status_in=pending,confirmed,upcoming
  sort_by=starts_at
  sort_order=asc
  limit=<1..100>
  offset=<n>

upcoming_only=true means: starts_at >= now AND status IN (pending, confirmed, upcoming).
Prefer explicit date_from + status_in for Core.
`.trim();
