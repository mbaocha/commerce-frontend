/**
 * Canonical Core-facing cancellation (booking code + customer ownership + idempotency).
 * Phase C: no automatic refunds; no fire-and-forget notifications/audit claims.
 */

import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import { db } from '@/libs/DB';
import {
  bookingsSchema,
  cancellationsSchema,
  organizationsSchema,
} from '@/models/Schema';
import { getAvailabilitySettings } from '@/services/availabilitySettings';
import { policyEngine } from '@/services/policy/PolicyEngine';
import '@/services/policy/plugins';
import type {
  CanonicalCancelResult,
  CanonicalCancellationQuote,
} from '@/types/appointment';
import type { CancellationType, PolicyContext } from '@/types/policy';

import {
  findOwnedBookingByCode,
  fingerprintCancelRequest,
  toCanonicalAppointment,
  toProviderRevision,
  type OwnedBookingRow,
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
const NON_CANCELLABLE = new Set(['cancelled', 'completed', 'checked_out']);

export type CancelAppointmentInput = {
  organizationId: number;
  customerId: number;
  bookingCode: string;
  cancellationType: CancellationType | 'user_initiated';
  reason?: string | null;
  notes?: string | null;
  expectedRevision?: string | null;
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

async function loadOrgCategory(organizationId: number): Promise<string | null> {
  const [org] = await db
    .select({ businessCategoryId: organizationsSchema.businessCategoryId })
    .from(organizationsSchema)
    .where(eq(organizationsSchema.id, organizationId))
    .limit(1);
  return org?.businessCategoryId ?? null;
}

export async function getCanonicalCancellationQuote(params: {
  organizationId: number;
  customerId: number;
  bookingCode: string;
}): Promise<
  | { ok: true; quote: CanonicalCancellationQuote }
  | { ok: false; status: number; message: string }
> {
  const row = await findOwnedBookingByCode(params);
  if (!row) {
    return { ok: false, status: 404, message: 'Booking not found.' };
  }

  const appointment = await toCanonicalAppointment(row);
  const category = await loadOrgCategory(params.organizationId);
  const now = new Date();
  const cancellationType: CancellationType = 'cancelled';

  const statusLower = row.status.toLowerCase();
  if (statusLower === 'cancelled') {
    return {
      ok: true,
      quote: buildQuote(appointment, row, {
        eligible: false,
        reason_code: 'already_cancelled',
        policy: null,
        now,
      }),
    };
  }

  if (NON_CANCELLABLE.has(statusLower)) {
    return {
      ok: true,
      quote: buildQuote(appointment, row, {
        eligible: false,
        reason_code: 'not_cancellable_status',
        policy: null,
        now,
      }),
    };
  }

  const policyContext: PolicyContext = {
    organizationId: params.organizationId,
    businessCategory: category,
    bookingType: row.bookingType === 'reservation' ? 'room' : (row.bookingType as 'service' | 'room'),
    scheduledStart: row.startsAt,
    cancelledAt: now,
    totalAmount: Number.parseFloat(row.totalAmount || '0'),
    paidAmount: Number.parseFloat(row.paidAmount || '0'),
    currency: 'USD',
    cancellationType,
    metadata: (row.meta ?? {}) as Record<string, unknown>,
  };

  const rules = row.bookingType === 'service'
    ? (await getAvailabilitySettings(row.organizationId))?.config?.cancellation_rules
    : undefined;
  const policy = policyEngine.evaluateCancellationPolicy(policyContext, rules);

  return {
    ok: true,
    quote: buildQuote(appointment, row, {
      eligible: policy.canCancel,
      reason_code: policy.canCancel ? 'eligible' : (policy.reason ?? 'policy_denied'),
      policy,
      now,
    }),
  };
}

function buildQuote(
  appointment: Awaited<ReturnType<typeof toCanonicalAppointment>>,
  row: OwnedBookingRow,
  opts: {
    eligible: boolean;
    reason_code: string;
    policy: {
      canCancel: boolean;
      refundType: 'free' | 'partial' | 'none';
      refundPercentage: number;
      message?: string;
    } | null;
    now: Date;
  },
): CanonicalCancellationQuote {
  const paid = Number.parseFloat(row.paidAmount || '0');

  return {
    appointment_id: appointment.appointment_id,
    booking_code: appointment.booking_code,
    organization_id: appointment.organization_id,
    customer_id: appointment.customer_id,
    status: appointment.status,
    eligible: opts.eligible,
    reason_code: opts.reason_code,
    policy_summary: {
      can_cancel: opts.eligible,
      refund_policy_type: opts.policy?.refundType ?? null,
      refund_policy_percent: opts.policy?.refundPercentage ?? null,
      message: opts.policy?.message
        ?? (opts.eligible
          ? 'Cancellation is allowed under current policy. Automatic refund is not performed by this API.'
          : 'Cancellation is not allowed.'),
      automatic_refund: false,
    },
    provider_revision: appointment.provider_revision,
    expires_at: new Date(opts.now.getTime() + QUOTE_TTL_MS).toISOString(),
    financial_evidence: paid > 0
      ? {
          paid_amount: paid,
          currency: 'USD',
          automatic_refund_available: false,
          note: 'Paid amount is informational only. Phase C cancellation does not execute refunds.',
        }
      : null,
  };
}

const cancellationReceiptSchema = z.object({
  appointment_id: z.number().int().positive(),
  booking_code: z.string().min(1),
  organization_id: z.number().int().positive(),
  customer_id: z.number().int().positive(),
  status: z.literal('cancelled'),
  cancellation_id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  cancellation_type: z.enum(['cancelled', 'no_show', 'rescheduled']),
  cancelled_at: z.string().datetime({ precision: 3 }),
  provider_revision: z.string(),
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
  if (!row) return null;
  if (!record) return { status: 'unknown' as const };

  const cancellationType = normalizeCancellationType(input.cancellationType);
  if (record.organizationId !== organizationId || record.operation !== CANCEL_OPERATION
    || record.idempotencyKey !== idempotencyKey
    || record.requestFingerprint !== fingerprintCancelRequest({ ...input, cancellationType })) {
    return { status: 'conflict' as const };
  }
  if (record.status === 'failed') return { status: 'unknown' as const };
  if (record.status === 'processing' && record.response === null) return { status: 'processing' as const };

  const parsed = cancellationReceiptSchema.safeParse(record.response);
  if (record.status !== 'completed' || !parsed.success) return { status: 'conflict' as const };
  const cancellation = parsed.data;
  if (cancellation.appointment_id !== row.id || cancellation.organization_id !== row.organizationId
    || cancellation.customer_id !== row.customerId
    || cancellation.booking_code !== (row.bookingCode || input.bookingCode)
    || cancellation.cancellation_type !== cancellationType
    || cancellation.provider_revision !== cancellation.cancelled_at) {
    return { status: 'conflict' as const };
  }

  return {
    status: 'completed' as const,
    cancellation,
    replayed: true,
    current_appointment: await toCanonicalAppointment(row),
  };
}

export async function cancelAppointmentByCode(
  input: CancelAppointmentInput,
): Promise<CancelAppointmentOutcome> {
  const cancellationType = normalizeCancellationType(input.cancellationType);
  const fingerprint = fingerprintCancelRequest({ ...input, cancellationType });

  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '15s'`);

      const claim = await claimIdempotencyKey(tx, {
        organizationId: input.organizationId,
        operation: CANCEL_OPERATION,
        idempotencyKey: input.idempotencyKey,
        requestFingerprint: fingerprint,
      });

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
        return {
          ok: false as const,
          status: 409,
          code: 'idempotency_in_progress',
          message: 'A cancellation with this Idempotency-Key is already in progress.',
        };
      }

      const recordId = claim.record.id;

      const row = await findOwnedBookingByCode({
        organizationId: input.organizationId,
        customerId: input.customerId,
        bookingCode: input.bookingCode,
        client: tx as unknown as typeof db,
      });

      if (!row) {
        const failure = {
          ok: false as const,
          status: 404,
          code: 'not_found',
          message: 'Booking not found.',
        };
        await failIdempotencyKey(tx, recordId, failure);
        return failure;
      }

      await lockBookingRowForUpdate(tx, row.id);

      const [locked] = await tx
        .select({
          id: bookingsSchema.id,
          status: bookingsSchema.status,
          updatedAt: bookingsSchema.updatedAt,
          startsAt: bookingsSchema.startsAt,
          bookingType: bookingsSchema.bookingType,
          totalAmount: bookingsSchema.totalAmount,
          paidAmount: bookingsSchema.paidAmount,
          meta: bookingsSchema.meta,
          organizationId: bookingsSchema.organizationId,
          customerId: bookingsSchema.customerId,
          bookingCode: bookingsSchema.bookingCode,
        })
        .from(bookingsSchema)
        .where(eq(bookingsSchema.id, row.id))
        .limit(1);

      if (!locked) {
        const failure = {
          ok: false as const,
          status: 404,
          code: 'not_found',
          message: 'Booking not found.',
        };
        await failIdempotencyKey(tx, recordId, failure);
        return failure;
      }

      const currentRevision = toProviderRevision(locked.updatedAt);
      if (input.expectedRevision && input.expectedRevision !== currentRevision) {
        const failure = {
          ok: false as const,
          status: 409,
          code: 'stale_revision',
          message: 'Booking was modified since the quote; refresh and retry.',
        };
        await failIdempotencyKey(tx, recordId, failure);
        return failure;
      }

      const statusLower = locked.status.toLowerCase();

      if (statusLower === 'cancelled') {
        const failure = {
          ok: false as const,
          status: 409,
          code: 'already_cancelled',
          message: 'Booking is already cancelled.',
        };
        await failIdempotencyKey(tx, recordId, failure);
        return failure;
      }

      if (statusLower === 'completed' || statusLower === 'checked_out') {
        const failure = {
          ok: false as const,
          status: 422,
          code: 'not_cancellable_status',
          message: `Cannot cancel a booking with status '${locked.status}'.`,
        };
        await failIdempotencyKey(tx, recordId, failure);
        return failure;
      }

      const [org] = await tx
        .select({ businessCategoryId: organizationsSchema.businessCategoryId })
        .from(organizationsSchema)
        .where(eq(organizationsSchema.id, input.organizationId))
        .limit(1);

      const now = new Date();
      const policyContext: PolicyContext = {
        organizationId: input.organizationId,
        businessCategory: org?.businessCategoryId ?? null,
        bookingType: locked.bookingType === 'reservation' ? 'room' : (locked.bookingType as 'service' | 'room'),
        scheduledStart: locked.startsAt,
        cancelledAt: now,
        totalAmount: Number.parseFloat(locked.totalAmount || '0'),
        paidAmount: Number.parseFloat(locked.paidAmount || '0'),
        currency: 'USD',
        cancellationType,
        metadata: (locked.meta ?? {}) as Record<string, unknown>,
      };

      const rules = locked.bookingType === 'service'
        ? (await getAvailabilitySettings(locked.organizationId, tx))?.config?.cancellation_rules
        : undefined;
      const policyResult = policyEngine.evaluateCancellationPolicy(policyContext, rules);
      if (!policyResult.canCancel) {
        const failure = {
          ok: false as const,
          status: 422,
          code: 'policy_denied',
          message: policyResult.reason || 'Cancellation is not allowed',
        };
        await failIdempotencyKey(tx, recordId, failure);
        return failure;
      }

      const updated = await tx
        .update(bookingsSchema)
        .set({
          status: 'cancelled',
          updatedAt: now,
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
        await failIdempotencyKey(tx, recordId, failure);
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

      const refundStatus = policyResult.configured && policyResult.refundPercentage > 0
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
  } catch (error: unknown) {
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
