import { and, eq, sql } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { idempotencyRecordsSchema } from '@/models/Schema';

export type IdempotencyStatus = 'processing' | 'completed' | 'failed';

export type IdempotencyRecord = {
  id: number;
  organizationId: number;
  operation: string;
  idempotencyKey: string;
  requestFingerprint: string;
  status: IdempotencyStatus;
  response: Record<string, unknown> | null;
};

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Claim an idempotency key inside an open transaction.
 * - New key → insert processing, return { kind: 'claimed' }
 * - Existing same fingerprint + completed → { kind: 'replay' }
 * - Existing same fingerprint + processing → { kind: 'in_progress' }
 * - Existing different fingerprint → { kind: 'conflict' }
 */
export async function claimIdempotencyKey(
  tx: Tx,
  params: {
    organizationId: number;
    operation: string;
    idempotencyKey: string;
    requestFingerprint: string;
    reclaimFailed?: boolean;
  },
): Promise<
  | { kind: 'claimed'; record: IdempotencyRecord }
  | { kind: 'replay'; record: IdempotencyRecord }
  | { kind: 'in_progress'; record: IdempotencyRecord }
  | { kind: 'conflict'; record: IdempotencyRecord }
  | { kind: 'terminal_failure'; record: IdempotencyRecord }
  > {
  const inserted = await tx
    .insert(idempotencyRecordsSchema)
    .values({
      organizationId: params.organizationId,
      operation: params.operation,
      idempotencyKey: params.idempotencyKey,
      requestFingerprint: params.requestFingerprint,
      status: 'processing',
      response: null,
    })
    .onConflictDoNothing()
    .returning();

  if (inserted[0]) {
    return { kind: 'claimed', record: mapRow(inserted[0]) };
  }

  const [existing] = await tx
    .select()
    .from(idempotencyRecordsSchema)
    .where(
      and(
        eq(idempotencyRecordsSchema.organizationId, params.organizationId),
        eq(idempotencyRecordsSchema.operation, params.operation),
        eq(idempotencyRecordsSchema.idempotencyKey, params.idempotencyKey),
      ),
    )
    .for('update')
    .limit(1);

  if (!existing) {
    throw new Error('Idempotency claim race: record missing after conflict');
  }

  const record = mapRow(existing);

  if (record.requestFingerprint !== params.requestFingerprint) {
    return { kind: 'conflict', record };
  }

  if (record.status === 'completed') {
    if (!record.response) {
      throw new Error('Completed idempotency record has no response');
    }
    return { kind: 'replay', record };
  }

  if (record.status === 'processing') {
    return { kind: 'in_progress', record };
  }

  if (params.operation === 'booking.create_exact' && record.response?.terminal === true) {
    return { kind: 'terminal_failure', record };
  }

  if (params.reclaimFailed === false) {
    return { kind: 'in_progress', record };
  }

  // failed with same fingerprint — allow reclaim by resetting to processing
  await tx
    .update(idempotencyRecordsSchema)
    .set({
      status: 'processing',
      response: null,
      updatedAt: new Date(),
    })
    .where(eq(idempotencyRecordsSchema.id, record.id));

  return {
    kind: 'claimed',
    record: { ...record, status: 'processing', response: null },
  };
}

export async function readIdempotencyReceipt(
  organizationId: number,
  operation: string,
  idempotencyKey: string,
  executor: Pick<Tx, 'select'> = db,
): Promise<IdempotencyRecord | null> {
  const [row] = await executor.select().from(idempotencyRecordsSchema).where(and(
    eq(idempotencyRecordsSchema.organizationId, organizationId),
    eq(idempotencyRecordsSchema.operation, operation),
    eq(idempotencyRecordsSchema.idempotencyKey, idempotencyKey),
  )).limit(1);
  return row ? mapRow(row) : null;
}

export async function completeIdempotencyKey(
  tx: Tx,
  recordId: number,
  response: Record<string, unknown>,
): Promise<void> {
  await tx
    .update(idempotencyRecordsSchema)
    .set({
      status: 'completed',
      response,
      updatedAt: new Date(),
    })
    .where(eq(idempotencyRecordsSchema.id, recordId));
}

export async function failIdempotencyKey(
  tx: Tx,
  recordId: number,
  response: Record<string, unknown>,
): Promise<void> {
  await tx
    .update(idempotencyRecordsSchema)
    .set({
      status: 'failed',
      response,
      updatedAt: new Date(),
    })
    .where(eq(idempotencyRecordsSchema.id, recordId));
}

function mapRow(row: typeof idempotencyRecordsSchema.$inferSelect): IdempotencyRecord {
  return {
    id: row.id,
    organizationId: row.organizationId,
    operation: row.operation,
    idempotencyKey: row.idempotencyKey,
    requestFingerprint: row.requestFingerprint,
    status: row.status,
    response: (row.response as Record<string, unknown> | null) ?? null,
  };
}

/** Lock helper used by cancel to serialize concurrent claims on the same booking. */
export async function lockBookingRowForUpdate(
  tx: Tx,
  bookingId: number,
  organizationId?: number,
): Promise<void> {
  const tenant = organizationId === undefined ? sql`` : sql`AND organization_id = ${organizationId}`;
  await tx.execute(sql`SELECT id FROM bookings WHERE id = ${bookingId} ${tenant} FOR UPDATE`);
}
