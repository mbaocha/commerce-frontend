/**
 * Canonical Core-facing service appointment reschedule.
 * Uses shared staff scheduling advisory locks + cancel-style idempotency/CAS.
 */

import { and, eq, isNull, sql } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { bookingsSchema } from '@/models/Schema';
import type { CanonicalAppointment, CanonicalRescheduleResult, RescheduleStaffConstraint } from '@/types/appointment';
import { RESCHEDULABLE_STATUSES } from '@/types/appointment';
import { getOrganizationTimezone } from '@/utils/whatsapp-formatting';

import {
  findOwnedBookingByCode,
  fingerprintRescheduleRequest,
  type OwnedBookingRow,
  toCanonicalAppointment,
  toProviderRevision,
} from './appointments';
import { getAvailabilitySettings } from './availabilitySettings';
import {
  claimIdempotencyKey,
  completeIdempotencyKey,
  failIdempotencyKey,
  lockBookingRowForUpdate,
  readIdempotencyReceipt,
} from './idempotency';
import { acquireServiceStaffSchedulingLocks } from './schedulingLock';
import { findEligibleRescheduleStaff, type IntervalValidationFailure, reschedulePolicyError, validateServiceStaffInterval } from './serviceIntervalValidation';

export const RESCHEDULE_OPERATION = 'booking.reschedule';

const RESCHEDULABLE = new Set<string>(RESCHEDULABLE_STATUSES);

export type RescheduleAppointmentInput = RescheduleStaffConstraint & {
  organizationId: number;
  customerId: number;
  bookingCode: string;
  newStartsAt: Date;
  /** When provided, must equal newStartsAt + existing appointment duration. */
  newEndsAt?: Date | null;
  expectedRevision: string;
  reason?: string | null;
  availabilityFingerprint?: string | null;
  idempotencyKey: string;
};

export type RescheduleAppointmentOutcome =
  | { ok: true; status: 200; data: CanonicalRescheduleResult }
  | { ok: false; status: number; code: string; message: string };

function durationMs(row: Pick<OwnedBookingRow, 'startsAt' | 'endsAt'>): number {
  return row.endsAt.getTime() - row.startsAt.getTime();
}

function toOwnedFromLocked(
  locked: {
    id: number;
    organizationId: number;
    customerId: number;
    catalogItemId: number;
    bookingType: string;
    status: string;
    startsAt: Date;
    endsAt: Date;
    totalAmount: string;
    paidAmount: string;
    balanceDue: string;
    bookingCode: string | null;
    meta: Record<string, unknown> | null;
    updatedAt: Date;
    staffId: number | null;
  },
  base: OwnedBookingRow,
): OwnedBookingRow {
  return {
    ...base,
    ...locked,
    meta: (locked.meta ?? {}) as Record<string, unknown>,
  };
}

function appendRescheduleNote(existing: string | null, reason: string | null | undefined): string | undefined {
  if (!reason || !reason.trim()) {
    return undefined;
  }
  const line = `[Rescheduled] ${reason.trim()}`;
  return existing ? `${existing}\n${line}` : line;
}

function validRescheduleAssignment(
  receipt: CanonicalRescheduleResult,
  input: RescheduleStaffConstraint,
  current: Pick<CanonicalAppointment, 'staff_id' | 'provider_revision'>,
): boolean {
  if (input.staffAssignment !== 'flexible') {
    return true;
  }
  const committed = receipt.appointment?.staff_id;
  return typeof committed === 'number' && Number.isSafeInteger(committed) && committed > 0
    && (input.preferredStaffId === undefined || committed === input.preferredStaffId)
    && (current.provider_revision !== receipt.provider_revision || current.staff_id === committed);
}

export async function lookupRescheduleOutcome(
  input: RescheduleAppointmentInput & { newEndsAt: Date },
) {
  const record = await readIdempotencyReceipt(input.organizationId, RESCHEDULE_OPERATION, input.idempotencyKey);
  if (!record) {
    return { status: 'uncommitted' as const };
  }
  const fingerprint = fingerprintRescheduleRequest({
    ...input,
    newStartsAt: input.newStartsAt.toISOString(),
    newEndsAt: input.newEndsAt.toISOString(),
  });
  if (record.requestFingerprint !== fingerprint) {
    return { status: 'conflict' as const };
  }
  if (record.status === 'processing') {
    return { status: 'processing' as const };
  }
  if (record.status === 'failed') {
    return { status: 'uncommitted' as const };
  }
  const row = await findOwnedBookingByCode(input);
  if (!row || row.bookingType !== 'service') {
    return { status: 'conflict' as const };
  }

  const currentAppointment = await toCanonicalAppointment(row);
  const receipt = record.response as unknown as CanonicalRescheduleResult | null;
  const ownsSnapshot = (snapshot: CanonicalAppointment | undefined) =>
    snapshot?.appointment_id === row.id
    && snapshot.organization_id === row.organizationId
    && snapshot.customer_id === row.customerId
    && snapshot.booking_type === row.bookingType
    && snapshot.booking_code === currentAppointment.booking_code;
  if (record.status !== 'completed' || receipt?.operation_id !== input.idempotencyKey
    || !ownsSnapshot(receipt.previous) || !ownsSnapshot(receipt.appointment)
    || !validRescheduleAssignment(receipt, input, currentAppointment)) {
    return { status: 'conflict' as const };
  }
  return {
    status: 'completed' as const,
    receipt: { ...receipt, replayed: true },
    current_appointment: currentAppointment,
  };
}

export async function rescheduleAppointmentByCode(
  input: RescheduleAppointmentInput,
): Promise<RescheduleAppointmentOutcome> {
  const preview = await findOwnedBookingByCode({
    organizationId: input.organizationId,
    customerId: input.customerId,
    bookingCode: input.bookingCode,
  });

  if (!preview) {
    return { ok: false, status: 404, code: 'not_found', message: 'Booking not found.' };
  }

  const derivedEndsAt = new Date(input.newStartsAt.getTime() + durationMs(preview));
  if (input.newEndsAt && input.newEndsAt.getTime() !== derivedEndsAt.getTime()) {
    return {
      ok: false,
      status: 422,
      code: 'duration_mismatch',
      message: 'new_ends_at must equal new_starts_at plus the existing appointment duration.',
    };
  }

  const newEndsAt = derivedEndsAt;
  const newStartsAtIso = input.newStartsAt.toISOString();
  const newEndsAtIso = newEndsAt.toISOString();

  const fingerprint = fingerprintRescheduleRequest({
    organizationId: input.organizationId,
    customerId: input.customerId,
    bookingCode: input.bookingCode,
    newStartsAt: newStartsAtIso,
    newEndsAt: newEndsAtIso,
    expectedRevision: input.expectedRevision,
    reason: input.reason,
    availabilityFingerprint: input.availabilityFingerprint,
    staffAssignment: input.staffAssignment,
    preferredStaffId: input.preferredStaffId,
  });

  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '15s'`);

      const claim = await claimIdempotencyKey(tx, {
        organizationId: input.organizationId,
        operation: RESCHEDULE_OPERATION,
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
        const stored = claim.record.response as unknown as CanonicalRescheduleResult;
        const current = input.staffAssignment
          ? await findOwnedBookingByCode({ ...input, client: tx as unknown as typeof db })
          : preview;
        if (!current || !validRescheduleAssignment(stored, input, {
          provider_revision: toProviderRevision(current.updatedAt),
          staff_id: current.staffId,
        })) {
          return {
            ok: false as const,
            status: 409,
            code: 'idempotency_conflict',
            message: 'Stored reschedule assignment does not match the request.',
          };
        }
        return {
          ok: true as const,
          status: 200,
          data: {
            ...stored,
            replayed: true,
            operation_id: input.idempotencyKey,
          },
        };
      }

      if (claim.kind === 'in_progress') {
        return {
          ok: false as const,
          status: 409,
          code: 'idempotency_in_progress',
          message: 'A reschedule with this Idempotency-Key is already in progress.',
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

      if (row.bookingType !== 'service') {
        const failure = {
          ok: false as const,
          status: 422,
          code: 'not_reschedulable_status',
          message: 'Only service appointments can be rescheduled via this endpoint.',
        };
        await failIdempotencyKey(tx, recordId, failure);
        return failure;
      }

      await lockBookingRowForUpdate(tx, row.id);

      const [locked] = await tx
        .select({
          id: bookingsSchema.id,
          organizationId: bookingsSchema.organizationId,
          customerId: bookingsSchema.customerId,
          catalogItemId: bookingsSchema.catalogItemId,
          bookingType: bookingsSchema.bookingType,
          status: bookingsSchema.status,
          startsAt: bookingsSchema.startsAt,
          endsAt: bookingsSchema.endsAt,
          totalAmount: bookingsSchema.totalAmount,
          paidAmount: bookingsSchema.paidAmount,
          balanceDue: bookingsSchema.balanceDue,
          bookingCode: bookingsSchema.bookingCode,
          meta: bookingsSchema.meta,
          updatedAt: bookingsSchema.updatedAt,
          staffId: bookingsSchema.staffId,
          notes: bookingsSchema.notes,
        })
        .from(bookingsSchema)
        .where(and(
          eq(bookingsSchema.id, row.id),
          eq(bookingsSchema.organizationId, input.organizationId),
          eq(bookingsSchema.customerId, input.customerId),
          eq(bookingsSchema.bookingType, 'service'),
        ))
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
      if (input.expectedRevision !== currentRevision) {
        const failure = {
          ok: false as const,
          status: 409,
          code: 'stale_revision',
          message: 'Booking was modified since the last read; refresh and retry.',
        };
        await failIdempotencyKey(tx, recordId, failure);
        return failure;
      }

      const statusLower = locked.status.toLowerCase();
      if (!RESCHEDULABLE.has(statusLower) || locked.startsAt <= new Date()) {
        const failure = {
          ok: false as const,
          status: 422,
          code: 'not_reschedulable_status',
          message: `Cannot reschedule a booking with status '${locked.status}'.`,
        };
        await failIdempotencyKey(tx, recordId, failure);
        return failure;
      }

      if (!locked.staffId && input.staffAssignment !== 'flexible') {
        const failure = {
          ok: false as const,
          status: 422,
          code: 'replacement_unavailable',
          message: 'Appointment has no assigned staff and cannot be rescheduled.',
        };
        await failIdempotencyKey(tx, recordId, failure);
        return failure;
      }

      const lockedDuration = locked.endsAt.getTime() - locked.startsAt.getTime();
      const authoritativeEnds = new Date(input.newStartsAt.getTime() + lockedDuration);
      if (authoritativeEnds.getTime() !== newEndsAt.getTime()) {
        const failure = {
          ok: false as const,
          status: 409,
          code: 'concurrent_modification',
          message: 'Appointment duration changed during reschedule; retry with a fresh revision.',
        };
        await failIdempotencyKey(tx, recordId, failure);
        return failure;
      }

      const timezone = await getOrganizationTimezone(input.organizationId);
      const previousOwned = toOwnedFromLocked(locked, row);
      const previous: CanonicalAppointment = await toCanonicalAppointment(previousOwned);

      const candidateIds = input.staffAssignment
        ? (await findEligibleRescheduleStaff(tx, input.organizationId, locked.catalogItemId, input.preferredStaffId))
            .map(member => member.id)
        : [locked.staffId!];
      await acquireServiceStaffSchedulingLocks(tx, input.organizationId, [
        ...(locked.staffId ? [locked.staffId] : []),
        ...candidateIds,
      ]);
      candidateIds.sort((left, right) => Number(right === locked.staffId) - Number(left === locked.staffId) || left - right);
      const now = new Date();
      const settings = await getAvailabilitySettings(input.organizationId, tx);
      const policy = settings ? reschedulePolicyError(settings.config.rescheduling_policy, locked.startsAt, now) : undefined;
      let staffId: number | undefined;
      let failureReason: IntervalValidationFailure = policy ?? {
        code: 'replacement_unavailable',
        message: 'No eligible staff is available for the requested interval.',
      };
      if (!policy) {
        for (const candidate of candidateIds) {
          const interval = await validateServiceStaffInterval(tx, {
            organizationId: input.organizationId,
            staffId: candidate,
            startsAt: input.newStartsAt,
            endsAt: authoritativeEnds,
            timezone,
            excludeBookingId: locked.id,
            reschedule: { serviceId: locked.catalogItemId, originalStartsAt: locked.startsAt },
            now,
          });
          if (interval.ok) {
            staffId = candidate;
            break;
          }
          failureReason = interval.error;
          if (interval.error.code !== 'replacement_unavailable') {
            break;
          }
        }
      }

      if (staffId === undefined) {
        const failure = {
          ok: false as const,
          status: failureReason.code === 'replacement_unavailable' ? 409 : 422,
          ...failureReason,
        };
        await failIdempotencyKey(tx, recordId, failure);
        return failure;
      }

      const revisionTime = new Date(Math.max(Date.now(), locked.updatedAt.getTime() + 1));
      const noteUpdate = appendRescheduleNote(locked.notes, input.reason);

      const updated = await tx
        .update(bookingsSchema)
        .set({
          startsAt: input.newStartsAt,
          endsAt: authoritativeEnds,
          updatedAt: revisionTime,
          ...(staffId !== locked.staffId ? { staffId } : {}),
          ...(noteUpdate !== undefined ? { notes: noteUpdate } : {}),
        })
        .where(
          and(
            eq(bookingsSchema.id, locked.id),
            eq(bookingsSchema.status, locked.status),
            eq(bookingsSchema.catalogItemId, locked.catalogItemId),
            locked.staffId === null ? isNull(bookingsSchema.staffId) : eq(bookingsSchema.staffId, locked.staffId),
          ),
        )
        .returning({
          id: bookingsSchema.id,
          updatedAt: bookingsSchema.updatedAt,
          startsAt: bookingsSchema.startsAt,
          endsAt: bookingsSchema.endsAt,
          status: bookingsSchema.status,
          bookingCode: bookingsSchema.bookingCode,
          organizationId: bookingsSchema.organizationId,
          customerId: bookingsSchema.customerId,
          catalogItemId: bookingsSchema.catalogItemId,
          bookingType: bookingsSchema.bookingType,
          totalAmount: bookingsSchema.totalAmount,
          paidAmount: bookingsSchema.paidAmount,
          balanceDue: bookingsSchema.balanceDue,
          meta: bookingsSchema.meta,
          staffId: bookingsSchema.staffId,
        });

      if (!updated[0]) {
        const failure = {
          ok: false as const,
          status: 409,
          code: 'concurrent_modification',
          message: 'Booking changed during reschedule; retry with a fresh revision.',
        };
        await failIdempotencyKey(tx, recordId, failure);
        return failure;
      }

      const after = updated[0];
      const appointment = await toCanonicalAppointment(
        toOwnedFromLocked(after, row),
      );

      const result: CanonicalRescheduleResult = {
        operation_id: input.idempotencyKey,
        replayed: false,
        previous,
        appointment,
        provider_revision: toProviderRevision(after.updatedAt),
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
      };
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Reschedule failed';
    if (
      message.includes('lock timeout')
      || message.includes('could not obtain lock')
      || message.includes('canceling statement due to lock timeout')
    ) {
      return {
        ok: false,
        status: 409,
        code: 'lock_timeout',
        message: 'Could not reschedule booking: another operation is in progress. Retry shortly.',
      };
    }
    throw error;
  }
}

export { fingerprintRescheduleRequest };
