/**
 * Cancellation Service
 * 
 * Universal cancellation engine that works for any booking type.
 * Handles cancellation logic, audit logging, and notifications.
 * Does NOT handle refunds (handled separately by RefundService).
 */

import { createHash } from 'node:crypto';

import { and, eq, sql } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { bookingsSchema, cancellationsSchema, customersSchema, catalogItemsSchema, organizationsSchema } from '@/models/Schema';
import { toProviderRevision } from '@/services/appointments';
import { claimIdempotencyKey, completeIdempotencyKey, lockBookingRowForUpdate, readIdempotencyReceipt } from '@/services/idempotency';
import { evaluateCancellation, freezeCancellationTerms, getCanonicalCancellationQuote } from '@/services/cancelAppointment';
import { settleCancellationRefund } from '@/services/refund/ServiceRefund';
import type { CanonicalCancellationQuote } from '@/types/appointment';
import { getAvailabilitySettings } from '@/services/availabilitySettings';
import { policyEngine } from '@/services/policy/PolicyEngine';
// Import plugins to ensure they're registered
import '@/services/policy/plugins';
import { createAuditLog } from '@/services/audit/AuditService';
import { sendCancellationNotification } from '@/services/notifications/WhatsAppNotificationService';
import type { UniversalBooking } from '@/types/booking';
import type { CancellationType, PolicyContext } from '@/types/policy';

export interface CancelBookingInput {
  organizationId: number;
  bookingId: number;
  cancellationType: CancellationType;
  reason?: string | null;
  notes?: string | null;
  userId: string;
  expectedRevision?: string;
  approvedTerms?: string;
  quoteExpiresAt?: string;
  idempotencyKey?: string;
}

export class DashboardCancellationError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) {
    super(message);
  }
}

/**
 * Cancel a booking
 * 
 * This is a standalone cancellation engine that:
 * - Requires a reviewed revision and mutation receipt for dashboard services
 * - Updates booking status → cancelled
 * - Logs an audit trail entry
 * - Sends WhatsApp notifications
 * - Applies business-specific cancellation policies via PolicyEngine
 * - Never performs refunds (handled separately)
 */
export async function cancelBooking(input: CancelBookingInput): Promise<Record<string, unknown>> {
  console.log('[CancellationService] cancelBooking called', {
    organizationId: input.organizationId,
    bookingId: input.bookingId,
    bookingIdType: typeof input.bookingId,
  });

  console.log('[CancellationService] Starting database transaction');
  
  try {
    const result = await db.transaction(async (tx) => {
      // Set timeouts to fail fast instead of hanging forever
      await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '15s'`);
      
      const operation = 'dashboard.booking.cancel';
      let receiptId: number | undefined;
      if (input.idempotencyKey && input.expectedRevision) {
        const requestFingerprint = createHash('sha256').update(JSON.stringify([
          input.organizationId, input.userId, input.bookingId, input.cancellationType,
          input.reason ?? null, input.notes ?? null, input.expectedRevision,
          ...(input.approvedTerms ? [input.approvedTerms] : []),
        ])).digest('hex');
        const claim = await claimIdempotencyKey(tx, {
          organizationId: input.organizationId,
          operation,
          idempotencyKey: input.idempotencyKey,
          requestFingerprint,
        });
        if (claim.kind === 'replay' && claim.record.response) {
          return { response: claim.record.response, dispatch: null };
        }
        if (claim.kind !== 'claimed') {
          throw new DashboardCancellationError(
            claim.kind === 'conflict'
              ? 'Idempotency-Key was reused with a different request payload.'
              : 'A cancellation with this Idempotency-Key is already in progress.',
            409,
            claim.kind === 'conflict' ? 'idempotency_conflict' : 'idempotency_in_progress',
          );
        }
        receiptId = claim.record.id;
      }

      await lockBookingRowForUpdate(tx, input.bookingId, input.organizationId);
      // A concurrent cancellation can commit its receipt while this request waits for the booking lock.
      if (input.idempotencyKey && !input.expectedRevision
        && await readIdempotencyReceipt(input.organizationId, operation, input.idempotencyKey, tx)) {
        throw new DashboardCancellationError(
          'Idempotency-Key was reused with a different request payload.',
          409,
          'idempotency_conflict',
        );
      }

      const [bookingRow] = await tx
        .select({
          booking: bookingsSchema,
          organization: organizationsSchema,
        })
        .from(bookingsSchema)
        .innerJoin(organizationsSchema, eq(bookingsSchema.organizationId, organizationsSchema.id))
        .where(
          and(
            eq(bookingsSchema.id, input.bookingId),
            eq(bookingsSchema.organizationId, input.organizationId),
          )
        )
        .limit(1);

      console.log('[CancellationService] Booking query result', {
        found: Boolean(bookingRow),
        bookingId: input.bookingId,
        organizationId: input.organizationId,
      });

      if (!bookingRow) {
        throw new Error('Booking not found');
      }

      const { booking, organization } = bookingRow;

      if (booking.bookingType === 'service') {
        if (receiptId === undefined) {
          throw new DashboardCancellationError('Service cancellation requires a booking revision and Idempotency-Key.', 422, 'review_required');
        }
        if (input.expectedRevision !== toProviderRevision(booking.updatedAt)) {
          throw new DashboardCancellationError('Booking has changed. Refresh and review before cancelling.', 409, 'stale_revision');
        }
      } else if (receiptId !== undefined) {
        throw new DashboardCancellationError('Revision-bound cancellation is for service bookings.', 422, 'invalid_booking_type');
      }

    console.log('[CancellationService] Validating booking status', { status: booking.status });
    // Validate booking can be cancelled
    if (booking.status === 'cancelled') {
      throw new Error('Booking is already cancelled');
    }

    if (['completed', 'checked_out'].includes(booking.status.toLowerCase())) {
      throw new Error('Cannot cancel a completed booking');
    }

    console.log('[CancellationService] Building policy context');
    const now = new Date();
    // Advance the service revision even when two writes use the same clock millisecond.
    const revisionTime = booking.bookingType === 'service'
      ? new Date(Math.max(now.getTime(), booking.updatedAt.getTime() + 1))
      : now;
    const scheduledStart = booking.startsAt;
    
    // Note: We allow cancellation even after booking has started
    // The policy engine will determine refund eligibility based on timing
    // This allows businesses to cancel no-shows or mid-service cancellations

    const canonicalScope = booking.bookingType === 'service' && organization.businessCategoryId === 'car_service'
      && input.cancellationType === 'cancelled' && booking.startsAt > now && booking.bookingCode;
    if (input.approvedTerms && !canonicalScope) {
      throw new DashboardCancellationError('Review the current cancellation terms before cancelling.', 409, 'changed_terms');
    }
    const [item] = canonicalScope
      ? await tx.select({ itemConfig: catalogItemsSchema.config }).from(catalogItemsSchema).where(and(
          eq(catalogItemsSchema.id, booking.catalogItemId), eq(catalogItemsSchema.organizationId, booking.organizationId),
        ))
      : [];
    const reviewed = canonicalScope
      ? await evaluateCancellation(tx, { ...booking, itemConfig: item?.itemConfig }, booking.bookingCode!, now) : undefined;
    if (reviewed) {
      const expires = Date.parse(input.quoteExpiresAt ?? '');
      if (!reviewed.quote.eligible || !input.approvedTerms || input.approvedTerms !== reviewed.quote.quote_id
        || !Number.isFinite(expires) || expires <= now.getTime() || expires > Date.parse(reviewed.quote.expires_at)) {
        throw new DashboardCancellationError('Review the current cancellation and refund terms before cancelling.', 409, 'changed_terms');
      }
    }

    // Evaluate cancellation policy
    const policyContext: PolicyContext = {
      organizationId: input.organizationId,
      businessCategory: organization.businessCategoryId ?? null,
      bookingType: booking.bookingType,
      scheduledStart,
      cancelledAt: now,
      totalAmount: parseFloat(booking.totalAmount || '0'),
      paidAmount: parseFloat(booking.paidAmount || '0'),
      currency: 'USD', // TODO: Get from booking or organization
      cancellationType: input.cancellationType,
      metadata: booking.meta as Record<string, unknown>,
    };

    console.log('[CancellationService] Evaluating cancellation policy');
    const rules = booking.bookingType === 'service'
      ? (await getAvailabilitySettings(booking.organizationId, tx))?.config?.cancellation_rules
      : undefined;
    const policyResult = policyEngine.evaluateCancellationPolicy(policyContext, rules);
    console.log('[CancellationService] Policy result', { canCancel: policyResult.canCancel });

    if (!policyResult.canCancel) {
      throw new Error(policyResult.reason || 'Cancellation is not allowed');
    }

      console.log('[CancellationService] Updating booking status to cancelled');
      
      // Update the locked tenant booking
      await tx
        .update(bookingsSchema)
        .set({
          status: 'cancelled',
          updatedAt: revisionTime,
          updatedBy: input.userId || null,
        })
        .where(and(eq(bookingsSchema.id, input.bookingId), eq(bookingsSchema.organizationId, input.organizationId)));
      
      console.log('[CancellationService] Booking status updated successfully');

    // Check if cancellation record already exists (prevent duplicates)
    console.log('[CancellationService] Checking for existing cancellation record', {
      bookingId: input.bookingId,
      bookingType: booking.bookingType,
    });
    
    const existingCancellations = await tx
      .select({ id: cancellationsSchema.id })
      .from(cancellationsSchema)
      .where(
        and(
          eq(cancellationsSchema.organizationId, input.organizationId),
          eq(cancellationsSchema.bookingType, booking.bookingType),
          eq(cancellationsSchema.bookingId, input.bookingId),
        )
      )
      .limit(1);

    let cancellation: typeof cancellationsSchema.$inferSelect;

    if (existingCancellations.length > 0 && existingCancellations[0]) {
      // Update existing cancellation record instead of creating duplicate
      console.log('[CancellationService] Found existing cancellation, updating', {
        cancellationId: existingCancellations[0].id,
      });
      
      const [updatedCancellation] = await tx
        .update(cancellationsSchema)
        .set({
          cancellationType: input.cancellationType,
          reason: input.reason || null,
          notes: input.notes || null,
          cancelledAt: now,
          refundStatus: policyResult.refundType === 'none' ? 'not_applicable' : 'pending',
          updatedBy: input.userId || null,
          updatedAt: now,
        })
        .where(eq(cancellationsSchema.id, existingCancellations[0].id))
        .returning();

      if (!updatedCancellation) {
        throw new Error('Failed to update existing cancellation record');
      }
      
      cancellation = updatedCancellation;
      console.log('[CancellationService] Cancellation record updated', {
        cancellationId: cancellation.id,
      });
    } else {
      // Create new cancellation record
      console.log('[CancellationService] Creating new cancellation record', {
        bookingId: input.bookingId,
        cancellationType: input.cancellationType,
      });
      
      const [newCancellation] = await tx
        .insert(cancellationsSchema)
        .values({
          organizationId: input.organizationId,
          bookingType: booking.bookingType,
          bookingId: input.bookingId,
          cancellationType: input.cancellationType,
          reason: input.reason || null,
          notes: input.notes || null,
          cancelledAt: now,
          refundStatus: policyResult.refundType === 'none' ? 'not_applicable' : 'pending',
          createdBy: input.userId || null,
          updatedBy: input.userId || null,
        })
        .returning();

      console.log('[CancellationService] Cancellation record created', {
        cancellationId: newCancellation?.id,
        success: Boolean(newCancellation),
      });

      if (!newCancellation) {
        throw new Error('Failed to create cancellation record');
      }
      
      cancellation = newCancellation;
    }

    if (reviewed) {
      const terms = freezeCancellationTerms(reviewed.quote, reviewed.paymentIds, cancellation.id);
      await tx.update(bookingsSchema).set({
        meta: sql`coalesce(${bookingsSchema.meta}, '{}'::jsonb) || ${JSON.stringify({ customer_cancellation_terms: terms })}::jsonb`,
      }).where(eq(bookingsSchema.id, booking.id));
    }

    console.log('[CancellationService] Building response data');

    // Build UniversalBooking for response
    const universalBooking: UniversalBooking = {
      id: booking.id,
      bookingId: booking.id,
      organizationId: booking.organizationId,
      customerId: booking.customerId,
      serviceId: booking.catalogItemId,
      bookingType: booking.bookingType,
      status: 'cancelled',
      scheduledStart: booking.startsAt,
      scheduledEnd: booking.endsAt,
      totalAmount: parseFloat(booking.totalAmount || '0'),
      paidAmount: parseFloat(booking.paidAmount || '0'),
      balanceDue: parseFloat(booking.balanceDue || '0'),
      currency: 'USD', // TODO: Get from booking
      metadata: booking.meta as Record<string, unknown>,
      bookingCode: booking.bookingCode || undefined,
      notes: booking.notes || undefined,
      createdBy: booking.createdBy || undefined,
      updatedBy: input.userId || undefined,
      createdAt: booking.createdAt,
      updatedAt: revisionTime,
    };

    console.log('[CancellationService] Cancellation completed successfully', {
      cancellationId: cancellation.id,
      bookingId: input.bookingId,
    });

    const refundPolicy = {
      refundType: policyResult.refundType,
      refundPercentage: policyResult.refundPercentage,
      message: policyResult.message,
    };
    const response = {
      cancellation: {
        id: cancellation.id,
        booking_id: booking.id,
        booking_code: universalBooking.bookingCode,
        cancellation_type: input.cancellationType,
        cancelled_at: now.toISOString(),
        refund_policy: refundPolicy,
        ...(reviewed?.quote.financial_evidence?.automatic_refund_available ? {
          refund_obligation: {
            amount_minor: Math.round(reviewed.quote.financial_evidence.refundable_amount * 100),
            currency: reviewed.quote.financial_evidence.currency,
          },
        } : {}),
      },
    };
    if (receiptId !== undefined) {
      await completeIdempotencyKey(tx, receiptId, response);
    }
    return {
      response,
      dispatch: {
        cancellationId: cancellation.id,
        booking: universalBooking,
        policyResult: refundPolicy,
        authoritativeRefundTerms: Boolean(reviewed),
      },
    };
  });

    const { response, dispatch } = result;
    if (response.cancellation && typeof response.cancellation === 'object'
      && 'refund_obligation' in response.cancellation && 'id' in response.cancellation
      && typeof response.cancellation.id === 'number') {
      await settleCancellationRefund(input.organizationId, input.bookingId, response.cancellation.id)
        .catch(() => console.error('Policy refund dispatch deferred to Commerce reconciliation.'));
    }
    if (!dispatch) return response;

    // Fetch customer and service details for notifications (outside transaction)
    const [customerServiceRow] = await db
      .select({
        customer: customersSchema,
        service: catalogItemsSchema,
      })
      .from(bookingsSchema)
      .innerJoin(customersSchema, eq(bookingsSchema.customerId, customersSchema.id))
      .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
      .where(eq(bookingsSchema.id, input.bookingId))
      .limit(1);

    // Create audit log (non-blocking - outside transaction to avoid blocking)
    createAuditLog({
      organizationId: input.organizationId,
      action: 'booking_cancelled',
      entityType: 'booking',
      entityId: input.bookingId,
      userId: input.userId,
      metadata: {
        cancellationId: dispatch.cancellationId,
        cancellationType: input.cancellationType,
        reason: input.reason,
        policyResult: dispatch.policyResult,
      },
      description: `Booking ${dispatch.booking.bookingCode || `#${input.bookingId}`} cancelled`,
    }).catch(error => {
      console.error('[CancellationService] Failed to create audit log:', error);
    });

    // Send WhatsApp notification (non-blocking)
    if (customerServiceRow) {
      sendCancellationNotification(input.organizationId, {
        booking: dispatch.booking,
        customerName: customerServiceRow.customer.name,
        customerPhone: customerServiceRow.customer.phone,
        serviceName: customerServiceRow.service.name,
        cancellationType: input.cancellationType,
        reason: input.reason || undefined,
        ...(!dispatch.authoritativeRefundTerms ? { refundInfo: {
          refundType: dispatch.policyResult.refundType,
          refundAmount: dispatch.policyResult.refundType !== 'none'
            ? (dispatch.booking.paidAmount * dispatch.policyResult.refundPercentage) / 100
            : undefined,
          refundPercentage: dispatch.policyResult.refundPercentage,
        } } : {}),
      }).catch(error => {
        console.error('[CancellationService] Failed to send WhatsApp notification:', error);
      });
    } else {
      console.warn('[CancellationService] Could not send WhatsApp notification: customer or service data not found');
    }

    return response;
  } catch (error: any) {
    if (error instanceof DashboardCancellationError) throw error;
    console.error('[CancellationService] Error in cancelBooking:', error);
    
    // Check if it's a lock timeout error
    if (error?.code === '55P03' || 
        error?.message?.includes('lock timeout') || 
        error?.message?.includes('could not obtain lock') ||
        error?.message?.includes('canceling statement due to lock timeout')) {
      // Log blocking information for diagnostics (non-blocking)
      try {
        const blockingResult = await db.execute(sql`
          SELECT 
            (SELECT json_agg(json_build_object(
              'pid', pid,
              'usename', usename,
              'state', state,
              'xact_start', xact_start,
              'query_start', query_start,
              'query', left(query, 200)
            )) FROM pg_stat_activity WHERE state = 'idle in transaction' AND xact_start < now() - interval '5 seconds') AS idle_transactions
        `);
        // Drizzle execute returns { rows: [...] } structure
        const idleTransactions = (blockingResult as any).rows?.[0]?.idle_transactions;
        if (idleTransactions) {
          console.error('[CancellationService] Lock timeout - Idle transactions:', idleTransactions);
        }
      } catch (diagError) {
        // Non-critical - just log and continue
        console.error('[CancellationService] Could not fetch blocking diagnostics:', diagError);
      }
      
      throw new Error(`Could not cancel booking: Another operation is in progress. Please try again in a moment.`);
    }
    
    throw error;
  }
}

/**
 * Get cancellation quote (preview cancellation policy without cancelling)
 */
export async function getCancellationQuote(
  organizationId: number,
  bookingId: number,
): Promise<{
  canCancel: boolean;
  providerRevision?: string;
  canonical?: CanonicalCancellationQuote;
  reason?: string;
  policyResult?: {
    refundType: 'free' | 'partial' | 'none';
    refundPercentage: number;
    message?: string;
  };
}> {
  console.log('[CancellationService] getCancellationQuote called', {
    organizationId,
    bookingId,
    bookingIdType: typeof bookingId,
  });

  const [bookingRow] = await db
    .select({
      booking: bookingsSchema,
      organization: organizationsSchema,
    })
    .from(bookingsSchema)
    .innerJoin(organizationsSchema, eq(bookingsSchema.organizationId, organizationsSchema.id))
    .where(
      and(
        eq(bookingsSchema.id, bookingId),
        eq(bookingsSchema.organizationId, organizationId),
      )
    )
    .limit(1);

  console.log('[CancellationService] Quote query result', {
    found: Boolean(bookingRow),
    bookingId,
    organizationId,
  });

  if (!bookingRow) {
    // Try to find the booking without organization filter to see if it exists
    const [bookingWithoutOrg] = await db
      .select({ id: bookingsSchema.id, organizationId: bookingsSchema.organizationId })
      .from(bookingsSchema)
      .where(eq(bookingsSchema.id, bookingId))
      .limit(1);
    
    console.log('[CancellationService] Booking exists check for quote', {
      bookingExists: Boolean(bookingWithoutOrg),
      bookingOrgId: bookingWithoutOrg?.organizationId,
      requestedOrgId: organizationId,
      match: bookingWithoutOrg?.organizationId === organizationId,
    });

    return { canCancel: false, reason: 'Booking not found' };
  }

  const { booking, organization } = bookingRow;
  const providerRevision = booking.bookingType === 'service' ? toProviderRevision(booking.updatedAt) : undefined;


  if (booking.status === 'cancelled') {
    return { canCancel: false, providerRevision, reason: 'Booking is already cancelled' };
  }

  if (['completed', 'checked_out'].includes(booking.status.toLowerCase())) {
    return { canCancel: false, providerRevision, reason: 'Cannot cancel a completed booking' };
  }

  const now = new Date();
  if (booking.bookingType === 'service' && organization.businessCategoryId === 'car_service'
    && booking.startsAt > now && booking.bookingCode) {
    const result = await getCanonicalCancellationQuote({
      organizationId, customerId: booking.customerId, bookingCode: booking.bookingCode,
    });
    if (!result.ok) return { canCancel: false, reason: result.message };
    const { quote } = result;
    return {
      canCancel: quote.eligible, providerRevision: quote.provider_revision, canonical: quote,
      reason: quote.eligible ? undefined : quote.policy_summary.message ?? undefined,
      policyResult: {
        refundType: quote.policy_summary.refund_policy_type ?? 'none',
        refundPercentage: quote.policy_summary.refund_policy_percent ?? 0,
        message: quote.policy_summary.message ?? undefined,
      },
    };
  }
  const scheduledStart = booking.startsAt;

  // Note: We allow cancellation even after booking has started
  // The policy engine will determine refund eligibility based on timing
  // This allows businesses to cancel no-shows or mid-service cancellations

  const policyContext: PolicyContext = {
    organizationId,
    businessCategory: organization.businessCategoryId ?? null,
    bookingType: booking.bookingType,
    scheduledStart,
    cancelledAt: now,
    totalAmount: parseFloat(booking.totalAmount || '0'),
    paidAmount: parseFloat(booking.paidAmount || '0'),
    currency: 'USD',
    cancellationType: 'cancelled',
    metadata: booking.meta as Record<string, unknown>,
  };

  const rules = booking.bookingType === 'service'
    ? (await getAvailabilitySettings(booking.organizationId))?.config?.cancellation_rules
    : undefined;
  const policyResult = policyEngine.evaluateCancellationPolicy(policyContext, rules);

  return {
    canCancel: policyResult.canCancel,
    providerRevision,
    reason: policyResult.reason,
    policyResult: {
      refundType: policyResult.refundType,
      refundPercentage: policyResult.refundPercentage,
      message: policyResult.message,
    },
  };
}

