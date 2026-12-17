/**
 * Canonical Core-facing cancellation (booking code + customer ownership + idempotency).
 * The cancellation receipt and any policy refund obligation commit together.
 */

import '@/services/policy/plugins';

import { createHash } from 'node:crypto';

import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import { db } from '@/libs/DB';
import {
  bookingsSchema,
  cancellationsSchema,
  organizationsSchema,
} from '@/models/Schema';
import { getAvailabilitySettings } from '@/services/availabilitySettings';
import type { WebhookTx } from '@/services/bookingPaymentSuccess';
import { policyEngine } from '@/services/policy/PolicyEngine';
import { readCancellationPaymentBalance, settleCancellationRefund } from '@/services/refund/ServiceRefund';
import { extractCatalogCurrency } from '@/services/serviceBookingLifecycle';
import { ACTIVE_CANCELLABLE_STATUSES, type CanonicalCancellationQuote, type CanonicalCancelResult } from '@/types/appointment';
import type { CancellationType, PolicyContext } from '@/types/policy';

import {
  findOwnedBookingByCode,
  fingerprintCancelRequest,
  type OwnedBookingRow,
  toCanonicalAppointment,
  toProviderRevision,
} from './appointments';
import {
  claimIdempotencyKey,
  completeIdempotencyKey,
  failIdempotencyKey,
  lockBookingRowForUpdate,
  readIdempotencyReceipt,
} from './idempotency';

const CANCEL_OPERATION = 'booking.cancel';
const QUOTE_TTL_MS = 5 * 60 * 1000;
const CANCELLABLE_STATUSES = new Set<string>(ACTIVE_CANCELLABLE_STATUSES);

export type CancelAppointmentInput = {
  organizationId: number;
  customerId: number;
  bookingCode: string;
  cancellationType: CancellationType | 'user_initiated';
  reason?: string | null;
  notes?: string | null;
  expectedRevision?: string | null;
  approvedTerms?: string;
  quoteExpiresAt?: string;
  idempotencyKey: string;
};

export type CancelAppointmentOutcome =
  | { ok: true; status: 200; data: CanonicalCancelResult; replayed: boolean }
  | { ok: false; status: number; code: string; message: string };

function normalizeCancellationType(
  type: CancellationType | 'user_initiated',
): CancellationType {
  if (type === 'user_initiated') {
    return 'cancelled';
  }
  return type;
}

type CancellationQuoteScope = {
  organizationId: number;
  customerId: number;
  bookingCode: string;
};

async function lockOwnedBooking(tx: WebhookTx, scope: CancellationQuoteScope) {
  const params = { ...scope, client: tx as unknown as typeof db };
  const owned = await findOwnedBookingByCode(params);
  if (!owned) {
    return null;
  }
  await lockBookingRowForUpdate(tx, owned.id, scope.organizationId);
  const current = await findOwnedBookingByCode(params);
  return current?.id === owned.id ? current : null;
}

export async function getCanonicalCancellationQuote(params: CancellationQuoteScope): Promise<
  | { ok: true; quote: CanonicalCancellationQuote }
  | { ok: false; status: number; message: string }
> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
    const row = await lockOwnedBooking(tx, params);
    if (!row) {
      return { ok: false, status: 404, message: 'Booking not found.' };
    }
    return { ok: true, quote: (await evaluateCancellation(tx, row, params.bookingCode, new Date())).quote };
  });
}

function ineligibility(row: CancellationFinancialBooking, now: Date) {
  if (row.bookingType !== 'service') {
    return 'not_service';
  }
  if (row.status === 'cancelled') {
    return 'already_cancelled';
  }
  if (!CANCELLABLE_STATUSES.has(row.status)) {
    return 'not_cancellable_status';
  }
  if (row.startsAt <= now) {
    return 'appointment_started';
  }
  return null;
}

type CancellationFinancialBooking = Pick<OwnedBookingRow, 'id' | 'bookingCode' | 'organizationId' | 'customerId'
| 'updatedAt' | 'bookingType' | 'status' | 'startsAt' | 'totalAmount' | 'paidAmount' | 'refundBalanceVerified' | 'meta' | 'itemConfig'>;

export async function evaluateCancellation(tx: WebhookTx, row: CancellationFinancialBooking, requestedCode: string, now: Date) {
  const providerRevision = toProviderRevision(row.updatedAt);
  const reason = ineligibility(row, now);
  const quote: CanonicalCancellationQuote = {
    appointment_id: row.id,
    booking_code: row.bookingCode || requestedCode,
    organization_id: row.organizationId,
    customer_id: row.customerId,
    status: row.status,
    eligible: reason === null,
    reason_code: reason ?? 'eligible',
    provider_revision: providerRevision,
    expires_at: new Date(now.getTime() + QUOTE_TTL_MS).toISOString(),
    policy_summary: {
      can_cancel: reason === null,
      refund_policy_type: null,
      refund_policy_percent: null,
      message: reason ? 'Cancellation is not allowed.' : null,
      automatic_refund: false,
    },
    financial_evidence: null,
  };
  if (reason) {
    return { quote, paymentIds: [] };
  }

  const [org] = await tx.select({ category: organizationsSchema.businessCategoryId })
    .from(organizationsSchema).where(eq(organizationsSchema.id, row.organizationId));
  const rules = (await getAvailabilitySettings(row.organizationId, tx))?.config?.cancellation_rules;
  const balance = await readCancellationPaymentBalance(tx, row);
  const paidMinor = balance.kind === 'verified' ? balance.paidMinor : balance.kind === 'empty' ? 0 : null;
  const currency = balance.kind === 'verified'
    ? balance.currency
    : balance.kind === 'empty'
      ? extractCatalogCurrency(row.itemConfig ?? {})
      : null;
  const policyContext: PolicyContext = {
    organizationId: row.organizationId,
    businessCategory: org?.category ?? null,
    bookingType: 'service',
    scheduledStart: row.startsAt,
    cancelledAt: now,
    totalAmount: Number(row.totalAmount),
    paidAmount: (paidMinor ?? 0) / 100,
    currency: currency || '',
    cancellationType: 'cancelled',
    metadata: row.meta ?? {},
  };
  const policy = policyEngine.evaluateCancellationPolicy(policyContext, rules);
  const policyPercent = policy.canCancel ? policy.refundPercentage : 0;
  const refundableMinor = balance.kind === 'verified'
    ? Math.max(0, Math.min(balance.paidMinor, Math.floor(balance.paidMinor * policyPercent / 100)) - balance.reservedMinor)
    : 0;
  const retainedMinor = balance.kind === 'verified'
    ? balance.paidMinor - balance.reservedMinor - refundableMinor
    : paidMinor;

  const automatic = org?.category === 'car_service' && policy.configured === true
    && refundableMinor > 0 && currency !== null;
  const paymentIds = balance.kind === 'verified' && automatic ? balance.paymentIds : [];
  quote.policy_summary = {
    can_cancel: true,
    refund_policy_type: policyPercent > 0 ? policy.refundType : 'none',
    refund_policy_percent: policyPercent,
    message: policyPercent > 0 ? policy.message ?? null : 'Cancellation is allowed with no refund eligibility under the cancellation policy.',
    automatic_refund: automatic,
  };
  quote.financial_evidence = {
    paid_amount: paidMinor === null ? null : paidMinor / 100,
    refundable_amount: refundableMinor / 100,
    retained_amount: retainedMinor === null ? null : retainedMinor / 100,
    currency,
    balance_status: balance.kind === 'held' ? 'reconciliation_hold' : 'verified',
    automatic_refund_available: automatic,
    note: balance.kind === 'held'
      ? 'Payment and refund amounts require reconciliation.'
      : automatic ? 'Approved cancellation initiates the policy refund.' : 'No automatic refund is available.',
  };
  // Expiry is a separate freshness check. Refreshing unchanged terms preserves approval.
  quote.quote_id = createHash('sha256').update(JSON.stringify([
    row.organizationId,
    row.customerId,
    row.id,
    requestedCode,
    providerRevision,
    rules ? [rules.refundType, rules.cancelBeforeHours, rules.refundPercent] : null,
    quote.policy_summary.refund_policy_type,
    policyPercent,
    quote.financial_evidence,
    paymentIds,
  ])).digest('hex');
  return { quote, paymentIds };
}

export function freezeCancellationTerms(
  quote: CanonicalCancellationQuote,
  paymentIds: number[],
  cancellationId: number,
) {
  const terms = quote.financial_evidence!;
  return {
    cancellation_id: cancellationId,
    booking_id: quote.appointment_id,
    organization_id: quote.organization_id,
    currency: terms.currency,
    ceiling_minor: terms.paid_amount === null
      ? null
      : Math.floor(Math.round(terms.paid_amount * 100) * (quote.policy_summary.refund_policy_percent ?? 0) / 100),
    balance_status: terms.balance_status,
    ...(terms.automatic_refund_available
      ? {
          automatic_refund_minor: Math.round(terms.refundable_amount * 100),
          automatic_refund_payment_ids: paymentIds,
        }
      : {}),
  };
}

const terminalCancellationFailure = z.object({
  terminal: z.literal(true),
  ok: z.literal(false),
  status: z.number().int().min(400).max(499),
  code: z.enum(['not_found', 'fresh_quote_required', 'stale_revision', 'changed_terms', 'already_cancelled', 'not_service', 'not_cancellable_status', 'appointment_started', 'concurrent_modification']),
  message: z.string().min(1),
});

const cancellationReceiptSchema = z.object({
  appointment_id: z.number().int().positive(),
  booking_code: z.string().min(1),
  organization_id: z.number().int().positive(),
  customer_id: z.number().int().positive(),
  status: z.literal('cancelled'),
  cancellation_id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  cancellation_type: z.enum(['cancelled', 'no_show', 'rescheduled']),
  cancelled_at: z.string().datetime({ precision: 3 }),
  provider_revision: z.string().datetime({ precision: 3 }),
  refund_obligation: z.object({ amount_minor: z.number().int().positive(), currency: z.string().length(3) }).optional(),
  side_effects: z.object({
    refund_executed: z.literal(false),
    notification_dispatched: z.literal(false),
    audit_recorded: z.literal(false),
  }),
});

export async function lookupCancellationOutcome(input: CancelAppointmentInput) {
  const { organizationId, idempotencyKey } = input;
  // Read the receipt first so a visible commit is followed by a fresh booking read.
  const record = await readIdempotencyReceipt(organizationId, CANCEL_OPERATION, idempotencyKey);
  const row = await findOwnedBookingByCode(input);
  if (!row) {
    return null;
  }
  if (!record) {
    return { status: 'unknown' as const };
  }

  const cancellationType = normalizeCancellationType(input.cancellationType);
  if (record.organizationId !== organizationId || record.operation !== CANCEL_OPERATION
    || record.idempotencyKey !== idempotencyKey
    || record.requestFingerprint !== fingerprintCancelRequest({ ...input, cancellationType })) {
    return { status: 'conflict' as const };
  }
  if (record.status === 'failed') {
    const failure = terminalCancellationFailure.safeParse(record.response);
    return failure.success
      ? { status: 'rejected' as const, code: failure.data.code }
      : { status: 'unknown' as const };
  }
  if (record.status === 'processing' && record.response === null) {
    return { status: 'processing' as const };
  }

  const parsed = cancellationReceiptSchema.safeParse(record.response);
  if (record.status !== 'completed' || !parsed.success) {
    return { status: 'conflict' as const };
  }
  const cancellation = parsed.data;
  if (cancellation.appointment_id !== row.id || cancellation.organization_id !== row.organizationId
    || cancellation.customer_id !== row.customerId
    || cancellation.booking_code !== (row.bookingCode || input.bookingCode)
    || cancellation.cancellation_type !== cancellationType
    || (input.approvedTerms
      ? Date.parse(cancellation.provider_revision) < Date.parse(cancellation.cancelled_at)
      || !(Date.parse(cancellation.provider_revision) > Date.parse(input.expectedRevision ?? ''))
      : cancellation.provider_revision !== cancellation.cancelled_at)) {
    return { status: 'conflict' as const };
  }

  return {
    status: 'completed' as const,
    cancellation,
    replayed: true,
    current_appointment: await toCanonicalAppointment(row),
  };
}

const cancellationScopeUnavailable = new Error('Cancellation booking scope unavailable');

export async function cancelAppointmentByCode(
  input: CancelAppointmentInput,
): Promise<CancelAppointmentOutcome> {
  const cancellationType = normalizeCancellationType(input.cancellationType);
  const fingerprint = fingerprintCancelRequest({ ...input, cancellationType });

  try {
    const outcome = await db.transaction<CancelAppointmentOutcome>(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '15s'`);

      const owned = await findOwnedBookingByCode({ ...input, client: tx as unknown as typeof db });
      if (!owned) {
        throw cancellationScopeUnavailable;
      }

      const claim = await claimIdempotencyKey(tx, {
        organizationId: input.organizationId,
        operation: CANCEL_OPERATION,
        idempotencyKey: input.idempotencyKey,
        requestFingerprint: fingerprint,
        reclaimFailed: false,
      });

      const locked = await lockOwnedBooking(tx, input);
      if (!locked) {
        throw cancellationScopeUnavailable;
      }

      if (claim.kind === 'conflict') {
        return {
          ok: false as const,
          status: 409,
          code: 'idempotency_conflict',
          message: 'Idempotency-Key was reused with a different request payload.',
        };
      }

      if (claim.kind === 'replay' && claim.record.response) {
        return {
          ok: true as const,
          status: 200,
          data: claim.record.response as unknown as CanonicalCancelResult,
          replayed: true,
        };
      }

      if (claim.kind === 'in_progress') {
        if (claim.record.status === 'failed') {
          const failure = terminalCancellationFailure.safeParse(claim.record.response);
          if (failure.success) {
            return failure.data;
          }
        }
        return {
          ok: false as const,
          status: 409,
          code: 'idempotency_in_progress',
          message: 'A cancellation with this Idempotency-Key is already in progress.',
        };
      }

      const recordId = claim.record.id;

      const now = new Date();
      const expiry = Date.parse(input.quoteExpiresAt ?? '');
      // The authenticated Core caller passes the expiry of the current Commerce quote.
      // It is deliberately excluded from the terms and idempotency binding.
      if (!input.approvedTerms || !input.expectedRevision || !Number.isFinite(expiry)
        || expiry <= now.getTime() || expiry > now.getTime() + QUOTE_TTL_MS
        || cancellationType !== 'cancelled') {
        const failure = {
          ok: false as const,
          status: 422,
          code: 'fresh_quote_required',
          message: 'Cancellation requires a fresh quote and approved terms.',
        };
        await failIdempotencyKey(tx, recordId, { ...failure, terminal: true });
        return failure;
      }

      const { quote, paymentIds } = await evaluateCancellation(tx, locked, input.bookingCode, now);
      const rejection = input.expectedRevision !== quote.provider_revision
        ? 'stale_revision'
        : !quote.eligible
            ? quote.reason_code ?? 'not_cancellable_status'
            : input.approvedTerms !== quote.quote_id ? 'changed_terms' : null;
      if (rejection) {
        const conflict = ['already_cancelled', 'stale_revision', 'changed_terms'].includes(rejection);
        const failure = {
          ok: false as const,
          status: conflict ? 409 : 422,
          code: rejection,
          message: 'Cancellation details changed or the appointment is no longer eligible.',
        };
        await failIdempotencyKey(tx, recordId, { ...failure, terminal: true });
        return failure;
      }

      const terms = quote.financial_evidence!;
      const reference = locked.meta?.payment_reference;
      const checkoutPending = Object.hasOwn(locked.meta ?? {}, 'checkout_issuance_started')
        || (reference && typeof reference === 'object' && 'checkout_session_id' in reference);
      const updated = await tx
        .update(bookingsSchema)
        .set({
          status: 'cancelled',
          updatedAt: new Date(Math.max(now.getTime(), locked.updatedAt.getTime() + 1)),
          ...(checkoutPending ? { meta: { ...locked.meta, cancellation_checkout_pending: true } } : {}),
        })
        .where(
          and(
            eq(bookingsSchema.id, locked.id),
            eq(bookingsSchema.status, locked.status),
          ),
        )
        .returning({
          id: bookingsSchema.id,
          updatedAt: bookingsSchema.updatedAt,
          bookingCode: bookingsSchema.bookingCode,
        });

      if (!updated[0]) {
        const failure = {
          ok: false as const,
          status: 409,
          code: 'concurrent_modification',
          message: 'Booking changed during cancellation; retry with a fresh quote.',
        };
        await failIdempotencyKey(tx, recordId, { ...failure, terminal: true });
        return failure;
      }

      const existingCancellation = await tx
        .select({ id: cancellationsSchema.id })
        .from(cancellationsSchema)
        .where(
          and(
            eq(cancellationsSchema.organizationId, input.organizationId),
            eq(cancellationsSchema.bookingType, locked.bookingType),
            eq(cancellationsSchema.bookingId, locked.id),
          ),
        )
        .limit(1);

      const refundStatus = (quote.financial_evidence?.refundable_amount ?? 0) > 0
        ? 'pending'
        : 'not_applicable';
      let cancellationId: number;

      if (existingCancellation[0]) {
        const [updatedCancellation] = await tx
          .update(cancellationsSchema)
          .set({
            cancellationType,
            reason: input.reason ?? null,
            notes: input.notes ?? null,
            cancelledAt: now,
            refundStatus,
            updatedAt: now,
          })
          .where(eq(cancellationsSchema.id, existingCancellation[0].id))
          .returning({ id: cancellationsSchema.id });
        cancellationId = updatedCancellation!.id;
      } else {
        const [created] = await tx
          .insert(cancellationsSchema)
          .values({
            organizationId: input.organizationId,
            bookingType: locked.bookingType,
            bookingId: locked.id,
            cancellationType,
            reason: input.reason ?? null,
            notes: input.notes ?? null,
            cancelledAt: now,
            refundStatus,
          })
          .returning({ id: cancellationsSchema.id });
        cancellationId = created!.id;
      }

      await tx.update(bookingsSchema).set({
        meta: sql`${bookingsSchema.meta} || ${JSON.stringify({
          customer_cancellation_terms: freezeCancellationTerms(quote, paymentIds, cancellationId),
        })}::jsonb`,
      }).where(eq(bookingsSchema.id, locked.id));

      const result: CanonicalCancelResult = {
        appointment_id: locked.id,
        booking_code: locked.bookingCode || input.bookingCode,
        organization_id: locked.organizationId,
        customer_id: locked.customerId,
        status: 'cancelled',
        cancellation_id: cancellationId,
        cancellation_type: cancellationType,
        cancelled_at: now.toISOString(),
        provider_revision: toProviderRevision(updated[0].updatedAt),
        ...(terms.automatic_refund_available && terms.currency
          ? {
              refund_obligation: { amount_minor: Math.round(terms.refundable_amount * 100), currency: terms.currency },
            }
          : {}),
        side_effects: {
          refund_executed: false,
          notification_dispatched: false,
          audit_recorded: false,
        },
      };

      await completeIdempotencyKey(tx, recordId, result as unknown as Record<string, unknown>);

      return {
        ok: true as const,
        status: 200,
        data: result,
        replayed: false,
      };
    });
    if (outcome.ok && outcome.data.refund_obligation) {
      await settleCancellationRefund(input.organizationId, outcome.data.appointment_id, outcome.data.cancellation_id)
        .catch(() => console.error('Policy refund dispatch deferred to Commerce reconciliation.'));
    }
    return outcome;
  } catch (error: unknown) {
    if (error === cancellationScopeUnavailable) {
      return { ok: false, status: 404, code: 'not_found', message: 'Booking not found.' };
    }
    const message = error instanceof Error ? error.message : 'Cancellation failed';
    if (
      message.includes('lock timeout')
      || message.includes('could not obtain lock')
      || message.includes('canceling statement due to lock timeout')
    ) {
      return {
        ok: false,
        status: 409,
        code: 'lock_timeout',
        message: 'Could not cancel booking: another operation is in progress. Retry shortly.',
      };
    }
    throw error;
  }
}

export { fingerprintCancelRequest };
