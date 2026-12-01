/**
 * Audit Service
 * 
 * Logs all cancellation and refund actions for audit trail.
 */

import { and, eq } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { auditLogsSchema } from '@/models/Schema';

export type AuditAction = 
  | 'booking_cancelled'
  | 'booking_refunded'
  | 'refund_processed'
  | 'refund_failed'
  | 'cancellation_updated';

export interface AuditLogEntry {
  organizationId: number;
  action: AuditAction;
  entityType: 'booking' | 'cancellation' | 'refund';
  entityId: number;
  userId?: string;
  metadata?: Record<string, unknown>;
  description?: string;
}

/**
 * Create an audit log entry
 */
export async function createAuditLog(entry: AuditLogEntry): Promise<void> {
  try {
    // Check if audit_logs table exists before inserting
    // If table doesn't exist, log warning but don't fail
    await db.insert(auditLogsSchema).values({
      organizationId: entry.organizationId,
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId,
      userId: entry.userId || null,
      metadata: entry.metadata || {},
      description: entry.description || null,
      createdAt: new Date(),
    });
  } catch (error: any) {
    // Check if error is due to missing table
    if (error?.code === '42P01' || error?.message?.includes('does not exist')) {
      console.warn('[AuditService] audit_logs table does not exist. Please run migration: npm run db:migrate');
      // Don't throw - audit logging is non-critical
      return;
    }
    console.error('[AuditService] Failed to create audit log:', error);
    // Don't throw - audit logging should not break the main flow
  }
}

/**
 * Get audit logs for an entity
 */
export async function getAuditLogs(
  organizationId: number,
  entityType: 'booking' | 'cancellation' | 'refund',
  entityId: number,
) {
  return db
    .select()
    .from(auditLogsSchema)
    .where(and(
      eq(auditLogsSchema.organizationId, organizationId),
      eq(auditLogsSchema.entityType, entityType),
      eq(auditLogsSchema.entityId, entityId),
    ))
    .orderBy(auditLogsSchema.createdAt);
}

