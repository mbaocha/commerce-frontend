/**
 * Refund Service
 * 
 * Universal refund engine that works for any booking type.
 * Handles refunds based on payments, not booking type.
 * Supports Stripe automatic refunds and manual refunds (cash, POS, transfer).
 */

import { eq, and, sql } from 'drizzle-orm';
import Stripe from 'stripe';
import { db } from '@/libs/DB';
import { paymentsSchema, cancellationsSchema, bookingsSchema, organizationsSchema, customersSchema, catalogItemsSchema } from '@/models/Schema';
import { policyEngine } from '@/services/policy/PolicyEngine';
// Import plugins to ensure they're registered
import '@/services/policy/plugins';
import { createAuditLog } from '@/services/audit/AuditService';
import { sendRefundNotification } from '@/services/notifications/WhatsAppNotificationService';
import type { RefundMethod, RefundContext } from '@/types/policy';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || '', {
  apiVersion: '2024-12-18.acacia',
});

export interface ProcessRefundInput {
  organizationId: number;
  cancellationId?: number | null; // Optional: refunds can work without cancellation record
  bookingId?: number; // Required if cancellationId is missing
  refundAmount: number;
  refundCurrency: string;
  refundMethod: RefundMethod;
  notes?: string | null;
  userId?: string;
  skipBookingStatusCheck?: boolean; // Allow refunds for completed/checked_out/no_show if true (staff override)
}

export interface ProcessRefundResult {
  success: boolean;
  refundId?: string;
  refundStatus: 'pending' | 'processed' | 'failed';
  error?: string;
}

/**
 * Process a refund
 * 
 * This is a standalone refund engine that:
 * - Refunds based on payments, not booking type
 * - Supports full and partial refunds
 * - Handles multi-payment scenarios
 * - Supports Stripe automatic refunds and manual refunds
 * - Logs audit entries
 * - Sends WhatsApp confirmations
 * - Does not rely on hotel concepts
 */
export async function processRefund(input: ProcessRefundInput): Promise<ProcessRefundResult> {
  console.log('[RefundService] processRefund called', {
    organizationId: input.organizationId,
    cancellationId: input.cancellationId,
    bookingId: input.bookingId,
    refundAmount: input.refundAmount,
    refundMethod: input.refundMethod,
  });

  try {
    return await db.transaction(async (tx) => {
      // Set timeouts to fail fast instead of hanging forever
      await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '15s'`);
      
      console.log('[RefundService] Transaction started, timeouts set');
      
      // Validate input: either cancellationId or bookingId must be provided
      if (!input.cancellationId && !input.bookingId) {
        throw new Error('Either cancellationId or bookingId must be provided');
      }

    let booking: typeof bookingsSchema.$inferSelect;
    let organization: typeof organizationsSchema.$inferSelect;
    let cancellation: typeof cancellationsSchema.$inferSelect | null = null;
    let bookingId: number;

    // Fetch booking and organization (with or without cancellation)
    if (input.cancellationId) {
      // Path 1: Refund with cancellation record
      console.log('[RefundService] Fetching cancellation record', {
        cancellationId: input.cancellationId,
        organizationId: input.organizationId,
      });
      
      // Removed .for('update') to avoid lock contention - we'll update later in the transaction
      const [cancellationRow] = await tx
        .select({
          cancellation: cancellationsSchema,
          booking: bookingsSchema,
          organization: organizationsSchema,
        })
        .from(cancellationsSchema)
        .innerJoin(bookingsSchema, 
          and(
            eq(bookingsSchema.id, cancellationsSchema.bookingId),
            eq(bookingsSchema.bookingType, cancellationsSchema.bookingType),
          )
        )
        .innerJoin(organizationsSchema, eq(cancellationsSchema.organizationId, organizationsSchema.id))
        .where(
          and(
            eq(cancellationsSchema.id, input.cancellationId),
            eq(cancellationsSchema.organizationId, input.organizationId),
          )
        )
        .limit(1);
      
      console.log('[RefundService] Cancellation query result', {
        found: Boolean(cancellationRow),
        cancellationId: input.cancellationId,
      });

      if (!cancellationRow) {
        throw new Error('Cancellation not found');
      }

      cancellation = cancellationRow.cancellation;
      booking = cancellationRow.booking;
      organization = cancellationRow.organization;
      bookingId = cancellation.bookingId;
      
      console.log('[RefundService] Cancellation record found', {
        cancellationId: cancellation.id,
        bookingId,
        bookingStatus: booking.status,
      });
    } else {
      // Path 2: Refund without cancellation record (manual refund)
      if (!input.bookingId) {
        throw new Error('bookingId is required when cancellationId is not provided');
      }

      console.log('[RefundService] Fetching booking without cancellation', {
        bookingId: input.bookingId,
        organizationId: input.organizationId,
      });

      // Removed .for('update') to avoid lock contention - updates happen later in transaction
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
      
      console.log('[RefundService] Booking query result', {
        found: Boolean(bookingRow),
        bookingId: input.bookingId,
      });

      if (!bookingRow) {
        throw new Error('Booking not found');
      }

      booking = bookingRow.booking;
      organization = bookingRow.organization;
      bookingId = input.bookingId;

      // Auto-create cancellation record if booking is cancelled/no-show but no cancellation record exists
      const normalizedStatus = booking.status.toLowerCase();
      if (['cancelled', 'no-show', 'no_show'].includes(normalizedStatus)) {
        // Check if cancellation record exists
        const [existingCancellation] = await tx
          .select({ id: cancellationsSchema.id })
          .from(cancellationsSchema)
          .where(
            and(
              eq(cancellationsSchema.organizationId, input.organizationId),
              eq(cancellationsSchema.bookingId, bookingId),
            )
          )
          .limit(1);

        if (!existingCancellation) {
          // Auto-create cancellation record for cancelled bookings
          const [newCancellation] = await tx
            .insert(cancellationsSchema)
            .values({
              organizationId: input.organizationId,
              bookingType: booking.bookingType,
              bookingId,
              cancellationType: normalizedStatus === 'no-show' || normalizedStatus === 'no_show' ? 'no_show' : 'cancelled',
              reason: 'Auto-created for refund processing',
              cancelledAt: booking.updatedAt || booking.createdAt || new Date(),
              notes: 'Cancellation record auto-created when processing refund for cancelled booking without cancellation record',
              refundStatus: 'pending',
            })
            .returning();

          if (newCancellation) {
            cancellation = newCancellation;
          }
        } else {
          // Use existing cancellation
          const [foundCancellation] = await tx
            .select()
            .from(cancellationsSchema)
            .where(eq(cancellationsSchema.id, existingCancellation.id))
            .limit(1);
          if (foundCancellation) {
            cancellation = foundCancellation;
          }
        }
      }

      // Enforce booking state rules (unless explicitly overridden)
      if (!input.skipBookingStatusCheck) {
        if (['completed', 'checked_out'].includes(normalizedStatus)) {
          throw new Error(`Cannot refund booking with status '${booking.status}'. Use skipBookingStatusCheck to override.`);
        }
      }
    }

    // Fetch all payments for this booking
    console.log('[RefundService] Fetching payments', {
      bookingId,
      bookingType: booking.bookingType,
      organizationId: input.organizationId,
    });
    
    const payments = await tx
      .select()
      .from(paymentsSchema)
      .where(
        and(
          eq(paymentsSchema.organizationId, input.organizationId),
          eq(paymentsSchema.bookingType, booking.bookingType),
          eq(paymentsSchema.bookingId, bookingId),
          eq(paymentsSchema.status, 'succeeded'),
        )
      );

    console.log('[RefundService] Payments fetched', {
      paymentCount: payments.length,
      totalAmount: payments.reduce((sum, p) => sum + parseFloat(p.amount || '0'), 0),
    });

    if (payments.length === 0) {
      throw new Error('No payments found for this booking');
    }

    if (booking.bookingType === 'service' && payments.some(payment => payment.raw?.reconciliation_required === true)) {
      throw new Error('Payment requires operator reconciliation before a refund can be processed');
    }

    // Evaluate refund policy
    const refundContext: RefundContext = {
      organizationId: input.organizationId,
      businessCategory: organization.businessCategoryId ?? null,
      bookingType: booking.bookingType,
      payments: payments.map(p => ({
        id: p.id,
        amount: parseFloat(p.amount || '0'),
        amountMinor: p.amountMinor,
        currency: p.currency || 'USD',
        paymentMethod: p.paymentMethod || 'unknown',
        stripePaymentIntentId: p.stripePaymentIntentId || undefined,
        stripeChargeId: p.stripeChargeId || undefined,
        status: p.status || 'succeeded',
      })),
      cancellationDate: cancellation?.cancelledAt || null,
      requestedRefundAmount: input.refundAmount,
      refundMethod: input.refundMethod,
    };

    const policyResult = policyEngine.evaluateRefundPolicy(refundContext);

    if (!policyResult.canRefund) {
      throw new Error(policyResult.reason || 'Refund is not allowed');
    }

    // Validate refund amount
    const totalPaid = payments.reduce((sum, p) => sum + parseFloat(p.amount || '0'), 0);
    const maxRefundable = Math.min(policyResult.refundableAmount, totalPaid);
    
    if (input.refundAmount > maxRefundable) {
      throw new Error(`Refund amount exceeds maximum refundable amount of ${maxRefundable.toFixed(2)}`);
    }

    if (input.refundAmount <= 0) {
      throw new Error('Refund amount must be greater than zero');
    }

    let refundStatus: 'pending' | 'processed' | 'failed' = 'pending';
    let processorRef: string | null = null;
    let processedAt: Date | null = null;
    let error: string | undefined;

    // Process refund based on method
    try {
      if (input.refundMethod === 'stripe_automatic' || input.refundMethod === 'stripe_manual') {
        // Find Stripe payment to refund
        const stripePayment = payments.find(p => p.stripePaymentIntentId);
        
        if (!stripePayment || !stripePayment.stripePaymentIntentId) {
          throw new Error('No Stripe payment found for automatic refund');
        }

        // Calculate refund amount in minor units (cents)
        const refundAmountMinor = Math.round(input.refundAmount * 100);
        const chargeId = stripePayment.stripeChargeId || undefined;

        // Create Stripe refund
        const refundMetadata: Record<string, string> = {
          organizationId: input.organizationId.toString(),
          bookingId: bookingId.toString(),
          userId: input.userId || '',
        };
        
        if (cancellation) {
          refundMetadata.cancellationId = cancellation.id.toString();
        } else {
          refundMetadata.refundReason = 'manual_refund_without_cancellation';
          refundMetadata.refundContext = 'booking_refund';
        }

        const refund = await stripe.refunds.create({
          payment_intent: stripePayment.stripePaymentIntentId,
          amount: refundAmountMinor,
          reason: 'requested_by_customer',
          metadata: refundMetadata,
        }, {
          idempotencyKey: `refund-${input.cancellationId || bookingId}-${Date.now()}`,
        });

        processorRef = refund.id;
        
        if (refund.status === 'succeeded' || refund.status === 'pending') {
          refundStatus = refund.status === 'succeeded' ? 'processed' : 'pending';
          processedAt = refund.status === 'succeeded' ? new Date() : null;
        } else {
          refundStatus = 'failed';
          error = `Stripe refund failed: ${refund.failure_reason || 'unknown'}`;
        }
      } else {
        // Manual refund (cash, POS, transfer, etc.)
        // Mark as processed immediately since it's handled offline
        refundStatus = 'processed';
        processedAt = new Date();
        processorRef = `manual-${input.refundMethod}-${Date.now()}`;
      }
    } catch (err) {
      refundStatus = 'failed';
      error = err instanceof Error ? err.message : 'Unknown error processing refund';
      console.error('[RefundService] Refund processing error:', err);
    }

    // Update cancellation record with refund information (only if cancellation exists)
    if (cancellation) {
      console.log('[RefundService] Updating cancellation record', {
        cancellationId: cancellation.id,
        refundStatus,
        refundAmount: input.refundAmount,
      });
      
      // Check for blocking transactions before attempting update (non-blocking diagnostic)
      try {
        const blockingResult = await tx.execute(sql`
          SELECT pg_blocking_pids(pg_backend_pid()) AS blocking_pids
        `);
        const blockingPids = (blockingResult as any).rows?.[0]?.blocking_pids || [];
        if (blockingPids && blockingPids.length > 0) {
          console.warn('[RefundService] Blocking PIDs detected before update:', blockingPids);
        }
      } catch (diagError) {
        // Non-critical diagnostic - don't block refund
        console.warn('[RefundService] Could not check blocking PIDs:', diagError);
      }
      
      // Use raw SQL UPDATE to have more control and better error messages
      const updateResult = await tx.execute(sql`
        UPDATE cancellations
        SET 
          refund_status = ${refundStatus},
          refund_amount = ${input.refundAmount.toFixed(2)},
          refund_amount_minor = ${Math.round(input.refundAmount * 100)},
          refund_currency = ${input.refundCurrency},
          processor_ref = ${processorRef || null},
          processed_at = ${processedAt || null},
          notes = ${input.notes || cancellation.notes || null},
          updated_by = ${input.userId || null},
          updated_at = ${new Date()}
        WHERE id = ${cancellation.id}
          AND organization_id = ${input.organizationId}
      `);
      
      console.log('[RefundService] Cancellation record updated successfully', {
        rowsAffected: (updateResult as any).rowCount || 0,
      });
    }

      console.log('[RefundService] Refund processing completed', {
        success: refundStatus !== 'failed',
        refundStatus,
        refundId: processorRef,
      });

      return {
        success: refundStatus !== 'failed',
        refundId: processorRef || undefined,
        refundStatus,
        error,
        bookingId, // Include for post-transaction operations
        cancellationId: cancellation?.id,
        booking, // Include for post-transaction operations
      };
    });
    
    // Post-transaction operations (non-blocking - moved outside transaction)
    console.log('[RefundService] Transaction committed, starting post-transaction operations');
    
    // Create audit log (non-blocking - outside transaction to avoid blocking)
    const auditMetadata: Record<string, unknown> = {
      refundAmount: input.refundAmount,
      refundCurrency: input.refundCurrency,
      refundMethod: input.refundMethod,
      refundStatus: result.refundStatus,
      processorRef: result.refundId,
      policyResult,
    };

    // Label refunds without cancellation explicitly
    if (!result.cancellationId) {
      auditMetadata.refundReason = 'manual_refund_without_cancellation';
      auditMetadata.refundContext = 'booking_refund';
      auditMetadata.bookingId = result.bookingId;
    } else {
      auditMetadata.cancellationId = result.cancellationId;
    }

    createAuditLog({
      organizationId: input.organizationId,
      action: result.refundStatus === 'processed' ? 'refund_processed' : result.refundStatus === 'failed' ? 'refund_failed' : 'booking_refunded',
      entityType: result.cancellationId ? 'refund' : 'booking',
      entityId: result.cancellationId || result.bookingId,
      userId: input.userId,
      metadata: auditMetadata,
      description: result.cancellationId
        ? `Refund ${result.refundStatus} for cancellation ${result.cancellationId}: ${input.refundAmount.toFixed(2)} ${input.refundCurrency}`
        : `Manual refund ${result.refundStatus} for booking ${result.bookingId} (no cancellation record): ${input.refundAmount.toFixed(2)} ${input.refundCurrency}`,
    }).catch(err => {
      console.error('[RefundService] Failed to create audit log:', err);
    });

    // Send WhatsApp notification (non-blocking - outside transaction)
    if (result.refundStatus !== 'failed' && result.booking) {
      // Fetch customer and service details for notification (outside transaction)
      const [customerRow] = await db
        .select({
          customer: customersSchema,
          service: catalogItemsSchema,
        })
        .from(bookingsSchema)
        .innerJoin(customersSchema, eq(bookingsSchema.customerId, customersSchema.id))
        .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
        .where(eq(bookingsSchema.id, result.bookingId))
        .limit(1);

      if (customerRow) {
        sendRefundNotification(input.organizationId, {
          booking: {
            id: result.booking.id,
            bookingId: result.booking.id,
            organizationId: result.booking.organizationId,
            customerId: result.booking.customerId,
            serviceId: result.booking.catalogItemId,
            bookingType: result.booking.bookingType,
            status: result.booking.status as any,
            scheduledStart: result.booking.startsAt,
            scheduledEnd: result.booking.endsAt,
            totalAmount: parseFloat(result.booking.totalAmount || '0'),
            paidAmount: parseFloat(result.booking.paidAmount || '0'),
            balanceDue: parseFloat(result.booking.balanceDue || '0'),
            currency: input.refundCurrency,
            metadata: result.booking.meta as Record<string, unknown>,
            bookingCode: result.booking.bookingCode || undefined,
            createdAt: result.booking.createdAt,
            updatedAt: result.booking.updatedAt,
          },
          customerName: customerRow.customer.name,
          customerPhone: customerRow.customer.phone,
          serviceName: customerRow.service.name,
          refundAmount: input.refundAmount,
          refundCurrency: input.refundCurrency,
          refundMethod: input.refundMethod,
          refundStatus: result.refundStatus,
        }).catch(err => {
          console.error('[RefundService] Failed to send WhatsApp notification:', err);
        });
      }
    }

    // Post-transaction operations (non-blocking)
    if (result.success) {
      // Create audit log (non-blocking - outside transaction)
      const auditMetadata: Record<string, unknown> = {
        refundAmount: input.refundAmount,
        refundCurrency: input.refundCurrency,
        refundMethod: input.refundMethod,
        refundStatus: result.refundStatus,
        processorRef: result.refundId,
        policyResult,
      };

      // Label refunds without cancellation explicitly
      if (!result.cancellationId) {
        auditMetadata.refundReason = 'manual_refund_without_cancellation';
        auditMetadata.refundContext = 'booking_refund';
        auditMetadata.bookingId = result.bookingId;
      } else {
        auditMetadata.cancellationId = result.cancellationId;
      }

      createAuditLog({
        organizationId: input.organizationId,
        action: result.refundStatus === 'processed' ? 'refund_processed' : result.refundStatus === 'failed' ? 'refund_failed' : 'booking_refunded',
        entityType: result.cancellationId ? 'refund' : 'booking',
        entityId: result.cancellationId || result.bookingId,
        userId: input.userId,
        metadata: auditMetadata,
        description: result.cancellationId
          ? `Refund ${result.refundStatus} for cancellation ${result.cancellationId}: ${input.refundAmount.toFixed(2)} ${input.refundCurrency}`
          : `Manual refund ${result.refundStatus} for booking ${result.bookingId} (no cancellation record): ${input.refundAmount.toFixed(2)} ${input.refundCurrency}`,
      }).catch(err => {
        console.error('[RefundService] Failed to create audit log:', err);
      });

      // Send WhatsApp notification (non-blocking - outside transaction)
      if (result.refundStatus !== 'failed' && result.booking) {
        // Fetch customer and service details for notification (outside transaction)
        const [customerRow] = await db
          .select({
            customer: customersSchema,
            service: catalogItemsSchema,
          })
          .from(bookingsSchema)
          .innerJoin(customersSchema, eq(bookingsSchema.customerId, customersSchema.id))
          .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
          .where(eq(bookingsSchema.id, result.bookingId))
          .limit(1);

        if (customerRow) {
          sendRefundNotification(input.organizationId, {
            booking: {
              id: result.booking.id,
              bookingId: result.booking.id,
              organizationId: result.booking.organizationId,
              customerId: result.booking.customerId,
              serviceId: result.booking.catalogItemId,
              bookingType: result.booking.bookingType,
              status: result.booking.status as any,
              scheduledStart: result.booking.startsAt,
              scheduledEnd: result.booking.endsAt,
              totalAmount: parseFloat(result.booking.totalAmount || '0'),
              paidAmount: parseFloat(result.booking.paidAmount || '0'),
              balanceDue: parseFloat(result.booking.balanceDue || '0'),
              currency: input.refundCurrency,
              metadata: result.booking.meta as Record<string, unknown>,
              bookingCode: result.booking.bookingCode || undefined,
              createdAt: result.booking.createdAt,
              updatedAt: result.booking.updatedAt,
            },
            customerName: customerRow.customer.name,
            customerPhone: customerRow.customer.phone,
            serviceName: customerRow.service.name,
            refundAmount: input.refundAmount,
            refundCurrency: input.refundCurrency,
            refundMethod: input.refundMethod,
            refundStatus: result.refundStatus,
          }).catch(err => {
            console.error('[RefundService] Failed to send WhatsApp notification:', err);
          });
        }
      }
    }

    return {
      success: result.success,
      refundId: result.refundId,
      refundStatus: result.refundStatus,
      error: result.error,
    };
  } catch (error: any) {
    console.error('[RefundService] Error in processRefund:', error);
    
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
          console.error('[RefundService] Lock timeout - Idle transactions:', idleTransactions);
        }
      } catch (diagError) {
        // Non-critical - just log and continue
        console.error('[RefundService] Could not fetch blocking diagnostics:', diagError);
      }
      
      throw new Error(`Could not process refund: Another operation is in progress. Please try again in a moment.`);
    }
    
    throw error;
  }
}

/**
 * Get refund quote (preview refund policy without processing)
 */
export async function getRefundQuote(
  organizationId: number,
  cancellationId: number | null,
  requestedAmount: number,
  refundMethod: RefundMethod,
  bookingId?: number,
): Promise<{
  canRefund: boolean;
  reason?: string;
  refundableAmount: number;
  maxRefundable: number;
  policyResult?: {
    refundableAmount: number;
    refundPercentage: number;
    message?: string;
  };
}> {
  if (!cancellationId && !bookingId) {
    return { canRefund: false, reason: 'Either cancellationId or bookingId must be provided', refundableAmount: 0, maxRefundable: 0 };
  }

  let booking: typeof bookingsSchema.$inferSelect;
  let organization: typeof organizationsSchema.$inferSelect;
  let cancellation: typeof cancellationsSchema.$inferSelect | null = null;
  let resolvedBookingId: number;

  if (cancellationId) {
    // Path 1: Quote with cancellation record
    const [cancellationRow] = await db
      .select({
        cancellation: cancellationsSchema,
        booking: bookingsSchema,
        organization: organizationsSchema,
      })
      .from(cancellationsSchema)
      .innerJoin(bookingsSchema, 
        and(
          eq(bookingsSchema.id, cancellationsSchema.bookingId),
          eq(bookingsSchema.bookingType, cancellationsSchema.bookingType),
        )
      )
      .innerJoin(organizationsSchema, eq(cancellationsSchema.organizationId, organizationsSchema.id))
      .where(
        and(
          eq(cancellationsSchema.id, cancellationId),
          eq(cancellationsSchema.organizationId, organizationId),
        )
      )
      .limit(1);

    if (!cancellationRow) {
      return { canRefund: false, reason: 'Cancellation not found', refundableAmount: 0, maxRefundable: 0 };
    }

    cancellation = cancellationRow.cancellation;
    booking = cancellationRow.booking;
    organization = cancellationRow.organization;
    resolvedBookingId = cancellation.bookingId;
  } else {
    // Path 2: Quote without cancellation record
    if (!bookingId) {
      return { canRefund: false, reason: 'bookingId is required when cancellationId is not provided', refundableAmount: 0, maxRefundable: 0 };
    }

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

    if (!bookingRow) {
      return { canRefund: false, reason: 'Booking not found', refundableAmount: 0, maxRefundable: 0 };
    }

    booking = bookingRow.booking;
    organization = bookingRow.organization;
    resolvedBookingId = bookingId;
  }

  // Fetch payments
  const payments = await db
    .select()
    .from(paymentsSchema)
    .where(
      and(
        eq(paymentsSchema.organizationId, organizationId),
        eq(paymentsSchema.bookingType, booking.bookingType),
        eq(paymentsSchema.bookingId, resolvedBookingId),
        eq(paymentsSchema.status, 'succeeded'),
      )
    );

  if (payments.length === 0) {
    return { canRefund: false, reason: 'No payments found', refundableAmount: 0, maxRefundable: 0 };
  }

  const refundContext: RefundContext = {
    organizationId,
    businessCategory: organization.businessCategoryId ?? null,
    bookingType: booking.bookingType,
    payments: payments.map(p => ({
      id: p.id,
      amount: parseFloat(p.amount || '0'),
      amountMinor: p.amountMinor,
      currency: p.currency || 'USD',
      paymentMethod: p.paymentMethod || 'unknown',
      stripePaymentIntentId: p.stripePaymentIntentId || undefined,
      stripeChargeId: p.stripeChargeId || undefined,
      status: p.status || 'succeeded',
    })),
    cancellationDate: cancellation?.cancelledAt || null,
    requestedRefundAmount: requestedAmount,
    refundMethod,
  };

  const policyResult = policyEngine.evaluateRefundPolicy(refundContext);
  const totalPaid = payments.reduce((sum, p) => sum + parseFloat(p.amount || '0'), 0);
  const maxRefundable = Math.min(policyResult.refundableAmount, totalPaid);

  return {
    canRefund: policyResult.canRefund,
    reason: policyResult.reason,
    refundableAmount: Math.min(requestedAmount, maxRefundable),
    maxRefundable,
    policyResult: {
      refundableAmount: policyResult.refundableAmount,
      refundPercentage: policyResult.refundPercentage,
      message: policyResult.message,
    },
  };
}

