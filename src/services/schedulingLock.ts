/**
 * Shared serialization for service staff/time windows.
 *
 * Overlap-row FOR UPDATE is insufficient when the target slot is empty — concurrent
 * create/reschedule writers would both observe no conflicts. Every production writer
 * that places a service booking into a staff window must acquire this transaction-scoped
 * advisory lock before conflict checks and hold it through commit.
 *
 * Key: (namespace, hashtext(organizationId:staffId)) via pg_advisory_xact_lock(int, int).
 * Acquire multiple staff locks in ascending staffId order to avoid deadlocks.
 */

import { sql } from 'drizzle-orm';

import type { db } from '@/libs/DB';

export type SchedulingTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Stable int4 namespace — keep unique among other advisory lock users in this DB. */
export const SERVICE_STAFF_SCHEDULE_LOCK_NAMESPACE = 874_291;

// Matches the staff exclusion predicate in migration 0043.
export const NON_BLOCKING_SERVICE_SCHEDULE_STATUSES = ['cancelled', 'expired'] as const;

/**
 * Serialize mutations for one staff member within an organization.
 * Must be called inside an open transaction; released on commit/rollback.
 */
export async function acquireServiceStaffSchedulingLock(
  tx: SchedulingTx,
  organizationId: number,
  staffId: number,
): Promise<void> {
  if (!Number.isInteger(organizationId) || organizationId <= 0) {
    throw new Error('acquireServiceStaffSchedulingLock: invalid organizationId');
  }
  if (!Number.isInteger(staffId) || staffId <= 0) {
    throw new Error('acquireServiceStaffSchedulingLock: invalid staffId');
  }

  const lockKey = `${organizationId}:${staffId}`;
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(${SERVICE_STAFF_SCHEDULE_LOCK_NAMESPACE}, hashtext(${lockKey}))`,
  );
}

/**
 * Acquire locks for multiple staff members in ascending id order (deadlock-safe).
 */
export async function acquireServiceStaffSchedulingLocks(
  tx: SchedulingTx,
  organizationId: number,
  staffIds: number[],
): Promise<void> {
  const uniqueSorted = [...new Set(staffIds.filter(id => Number.isInteger(id) && id > 0))].sort(
    (a, b) => a - b,
  );
  for (const staffId of uniqueSorted) {
    await acquireServiceStaffSchedulingLock(tx, organizationId, staffId);
  }
}
