/**
 * Cancellation Service
 * 
 * Universal cancellation engine that works for any booking type.
 * Handles cancellation logic, audit logging, and notifications.
 * Does NOT handle refunds (handled separately by RefundService).
 */

import { and, eq, sql } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { bookingsSchema, cancellationsSchema, customersSchema, catalogItemsSchema, organizationsSchema } from '@/models/Schema';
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
  userId?: string;
}

export interface CancelBookingResult {
  success: boolean;
  cancellationId: number;
  booking: UniversalBooking;
  policyResult: {
    refundType: 'free' | 'partial' | 'none';
    refundPercentage: number;
    message?: string;
  };
  error?: string;
}

/**
 * Cancel a booking
 * 
 * This is a standalone cancellation engine that:
 * - Works for any booking type without special-case branching
 * - Updates booking status → cancelled
 * - Logs an audit trail entry
 * - Sends WhatsApp notifications
 * - Applies business-specific cancellation policies via PolicyEngine
 * - Never performs refunds (handled separately)
 */
export async function cancelBooking(input: CancelBookingInput): Promise<CancelBookingResult> {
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
      
      console.log('[CancellationService] Transaction started, timeouts set, fetching booking');
      
      // Fetch booking with organization (minimal query to avoid lock issues)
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
    const scheduledStart = booking.startsAt;
    
    // Note: We allow cancellation even after booking has started
    // The policy engine will determine refund eligibility based on timing
    // This allows businesses to cancel no-shows or mid-service cancellations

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
      
      // Check for blocking transactions before attempting update (non-blocking diagnostic)
      try {
        const blockingResult = await tx.execute(sql`
          SELECT pg_blocking_pids(pg_backend_pid()) AS blocking_pids
        `);
        // Drizzle execute returns { rows: [...] } structure
        const blockingPids = (blockingResult as any).rows?.[0]?.blocking_pids || [];
        if (blockingPids && blockingPids.length > 0) {
          console.warn('[CancellationService] Blocking PIDs detected:', blockingPids);
        }
      } catch (diagError) {
        // Non-critical diagnostic - don't block cancellation
        console.warn('[CancellationService] Could not check blocking PIDs:', diagError);
      }
      
      // Update booking status - use Drizzle ORM (simpler than raw SQL)
      await tx
        .update(bookingsSchema)
        .set({
          status: 'cancelled',
          updatedAt: now,
          updatedBy: input.userId || null,
        })
        .where(eq(bookingsSchema.id, input.bookingId));
      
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
      updatedAt: now,
    };

    console.log('[CancellationService] Cancellation completed successfully', {
      cancellationId: cancellation.id,
      bookingId: input.bookingId,
    });

    return {
      success: true,
      cancellationId: cancellation.id,
      booking: universalBooking,
      policyResult: {
        refundType: policyResult.refundType,
        refundPercentage: policyResult.refundPercentage,
        message: policyResult.message,
      },
    };
  });

    console.log('[CancellationService] Transaction committed successfully', {
      cancellationId: result.cancellationId,
    });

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
        cancellationId: result.cancellationId,
        cancellationType: input.cancellationType,
        reason: input.reason,
        policyResult: result.policyResult,
      },
      description: `Booking ${result.booking.bookingCode || `#${input.bookingId}`} cancelled`,
    }).catch(error => {
      console.error('[CancellationService] Failed to create audit log:', error);
    });

    // Send WhatsApp notification (non-blocking)
    if (customerServiceRow) {
      sendCancellationNotification(input.organizationId, {
        booking: result.booking,
        customerName: customerServiceRow.customer.name,
        customerPhone: customerServiceRow.customer.phone,
        serviceName: customerServiceRow.service.name,
        cancellationType: input.cancellationType,
        reason: input.reason || undefined,
        refundInfo: {
          refundType: result.policyResult.refundType,
          refundAmount: result.policyResult.refundType !== 'none' 
            ? (parseFloat(result.booking.paidAmount || '0') * result.policyResult.refundPercentage) / 100
            : undefined,
          refundPercentage: result.policyResult.refundPercentage,
        },
      }).catch(error => {
        console.error('[CancellationService] Failed to send WhatsApp notification:', error);
      });
    } else {
      console.warn('[CancellationService] Could not send WhatsApp notification: customer or service data not found');
    }

    return result;
  } catch (error: any) {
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

  if (booking.status === 'cancelled') {
    return { canCancel: false, reason: 'Booking is already cancelled' };
  }

  if (['completed', 'checked_out'].includes(booking.status.toLowerCase())) {
    return { canCancel: false, reason: 'Cannot cancel a completed booking' };
  }

  const now = new Date();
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
    reason: policyResult.reason,
    policyResult: {
      refundType: policyResult.refundType,
      refundPercentage: policyResult.refundPercentage,
      message: policyResult.message,
    },
  };
}

