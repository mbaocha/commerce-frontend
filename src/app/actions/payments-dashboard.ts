'use server';

import { and, desc, eq, gte, ilike, inArray, isNotNull, lt, lte, or, sql } from 'drizzle-orm';

import { db } from '@/libs/DB';
import {
  availabilitySettingsSchema,
  cancellationsSchema,
  catalogItemsSchema,
  customersSchema,
  paymentsSchema,
  roomReservationsSchema,
  serviceBookingsSchema,
  webhookEventsSchema,
} from '@/models/Schema';
import { getOrganization } from '@/utils/organization';

type RefundStatus = 'not_applicable' | 'pending' | 'processed' | 'failed';

type GetRefundQueueFilters = {
  status?: RefundStatus;
};

type MarkRefundProcessedPayload = {
  cancellationId: number;
  processorRef?: string;
  note?: string;
};

type ListWebhookEventsInput = {
  limit?: number;
  cursor?: number;
};

type SearchBookingsInput = {
  q: string;
  dateFrom?: string;
  dateTo?: string;
  type?: 'all' | 'service' | 'room';
};

type ResendPaymentLinkInput = {
  bookingCode: string;
};

function parseNotes(notes: string | null): unknown {
  if (!notes) {
    return null;
  }
  try {
    return JSON.parse(notes);
  } catch (error) {
    console.warn('[payments-dashboard] Unable to parse notes JSON', error);
    return notes;
  }
}

function stringifyNotes(notes: unknown): string | null {
  if (!notes) {
    return null;
  }
  try {
    return JSON.stringify(notes);
  } catch (error) {
    console.warn('[payments-dashboard] Unable to stringify notes JSON', error);
    return null;
  }
}

function buildPolicyExcerpt(config?: Record<string, any> | null): string | undefined {
  if (!config || typeof config !== 'object') {
    return undefined;
  }
  const cancellationRules = config.cancellation_rules;
  if (!cancellationRules || typeof cancellationRules !== 'object') {
    return undefined;
  }
  const { refundType, cancelBeforeHours, refundPercent } = cancellationRules as {
    refundType?: 'free' | 'partial' | 'none';
    cancelBeforeHours?: number;
    refundPercent?: number;
  };

  if (!refundType) {
    return undefined;
  }

  if (refundType === 'free') {
    if (cancelBeforeHours) {
      return `Full refund before ${cancelBeforeHours}h`;
    }
    return 'Full refund anytime';
  }
  if (refundType === 'partial') {
    if (cancelBeforeHours && refundPercent !== undefined) {
      return `Partial ${refundPercent}% before ${cancelBeforeHours}h`;
    }
    if (refundPercent !== undefined) {
      return `Partial refund (${refundPercent}%)`;
    }
    return 'Partial refund policy';
  }
  if (refundType === 'none') {
    return 'No refunds after booking';
  }
  return undefined;
}

export async function getRefundQueue(filters?: GetRefundQueueFilters) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    const statusFilter: RefundStatus[] = filters?.status
      ? [filters.status]
      : ['pending', 'processed', 'failed'];

    const policyConfig = await db
      .select({ config: availabilitySettingsSchema.config })
      .from(availabilitySettingsSchema)
      .where(eq(availabilitySettingsSchema.organizationId, organization.id))
      .limit(1);

    const policyExcerpt = buildPolicyExcerpt(policyConfig[0]?.config ?? null);

    const cancellationRows = await db
      .select({
        id: cancellationsSchema.id,
        bookingType: cancellationsSchema.bookingType,
        bookingId: cancellationsSchema.bookingId,
        refundStatus: cancellationsSchema.refundStatus,
        refundAmount: cancellationsSchema.refundAmount,
        refundAmountMinor: cancellationsSchema.refundAmountMinor,
        refundCurrency: cancellationsSchema.refundCurrency,
        processorRef: cancellationsSchema.processorRef,
        cancelledAt: cancellationsSchema.cancelledAt,
        processedAt: cancellationsSchema.processedAt,
        paidTotal: sql<string>`COALESCE(SUM(${paymentsSchema.amount}), '0')`.as('paid_total'),
        paymentCurrency: sql<string>`MAX(${paymentsSchema.currency})`.as('payment_currency'),
        notes: cancellationsSchema.notes,
      })
      .from(cancellationsSchema)
      .leftJoin(
        paymentsSchema,
        and(
          eq(paymentsSchema.organizationId, organization.id),
          eq(paymentsSchema.bookingType, cancellationsSchema.bookingType),
          eq(paymentsSchema.bookingId, cancellationsSchema.bookingId),
        ),
      )
      .where(
        and(
          eq(cancellationsSchema.organizationId, organization.id),
          inArray(cancellationsSchema.refundStatus, statusFilter),
        ),
      )
      .groupBy(
        cancellationsSchema.id,
        cancellationsSchema.bookingType,
        cancellationsSchema.bookingId,
        cancellationsSchema.refundStatus,
        cancellationsSchema.refundAmount,
        cancellationsSchema.refundAmountMinor,
        cancellationsSchema.refundCurrency,
        cancellationsSchema.processorRef,
        cancellationsSchema.cancelledAt,
        cancellationsSchema.processedAt,
        cancellationsSchema.notes,
      )
      .orderBy(desc(cancellationsSchema.cancelledAt));

    const serviceBookingIds = cancellationRows
      .filter(row => row.bookingType === 'service')
      .map(row => row.bookingId);
    const roomReservationIds = cancellationRows
      .filter(row => row.bookingType === 'room')
      .map(row => row.bookingId);

    const serviceBookings = serviceBookingIds.length
      ? await db
        .select({
          id: serviceBookingsSchema.id,
          bookingCode: serviceBookingsSchema.bookingCode,
          customerName: customersSchema.name,
          customerEmail: customersSchema.email,
          customerPhone: customersSchema.phone,
          itemName: catalogItemsSchema.name,
        })
        .from(serviceBookingsSchema)
        .innerJoin(customersSchema, eq(serviceBookingsSchema.customerId, customersSchema.id))
        .innerJoin(catalogItemsSchema, eq(serviceBookingsSchema.catalogItemId, catalogItemsSchema.id))
        .where(
          and(
            eq(serviceBookingsSchema.organizationId, organization.id),
            inArray(serviceBookingsSchema.id, serviceBookingIds),
          ),
        )
      : [];

    const roomReservations = roomReservationIds.length
      ? await db
        .select({
          id: roomReservationsSchema.id,
          bookingCode: roomReservationsSchema.bookingCode,
          customerName: customersSchema.name,
          customerEmail: customersSchema.email,
          customerPhone: customersSchema.phone,
          itemName: catalogItemsSchema.name,
        })
        .from(roomReservationsSchema)
        .innerJoin(customersSchema, eq(roomReservationsSchema.customerId, customersSchema.id))
        .innerJoin(catalogItemsSchema, eq(roomReservationsSchema.catalogItemId, catalogItemsSchema.id))
        .where(
          and(
            eq(roomReservationsSchema.organizationId, organization.id),
            inArray(roomReservationsSchema.id, roomReservationIds),
          ),
        )
      : [];

    const serviceById = new Map(serviceBookings.map(item => [item.id, item]));
    const roomById = new Map(roomReservations.map(item => [item.id, item]));

    const buildCustomerLabel = (record?: { customerName: string; customerEmail: string | null; customerPhone: string | null }) => {
      if (!record) {
        return 'Unknown customer';
      }
      const parts = [record.customerName];
      if (record.customerEmail) {
        parts.push(record.customerEmail);
      }
      if (record.customerPhone) {
        parts.push(record.customerPhone);
      }
      return parts.filter(Boolean).join(' • ');
    };

    const buckets: Record<'pending' | 'processed' | 'failed', Array<any>> = {
      pending: [],
      processed: [],
      failed: [],
    };

    const toIsoString = (value: Date | string | null) => {
      if (!value) {
        return '';
      }
      if (value instanceof Date) {
        return value.toISOString();
      }
      const parsed = new Date(value);
      return Number.isNaN(parsed.getTime()) ? '' : parsed.toISOString();
    };

    for (const row of cancellationRows) {
      const bookingRecord
        = row.bookingType === 'service'
          ? serviceById.get(row.bookingId)
          : row.bookingType === 'room'
            ? roomById.get(row.bookingId)
            : undefined;

      const bucketKey = (row.refundStatus as 'pending' | 'processed' | 'failed') ?? 'pending';

      buckets[bucketKey].push({
        cancellationId: row.id,
        bookingCode: bookingRecord?.bookingCode || `#${row.bookingId}`,
        bookingType: row.bookingType === 'room' ? 'room' : 'service',
        customer: buildCustomerLabel(bookingRecord),
        serviceOrRoom: bookingRecord?.itemName ?? 'N/A',
        cancelledAt: toIsoString(row.cancelledAt),
        processedAt: toIsoString(row.processedAt),
        refundStatus: row.refundStatus,
        refundAmount: Number(row.refundAmount ?? '0'),
        refundAmountMinor: Number(row.refundAmountMinor ?? 0),
        refundCurrency: row.refundCurrency || row.paymentCurrency || 'USD',
        paidTotal: Number(row.paidTotal ?? '0'),
        processorRef: row.processorRef,
        policyExcerpt,
        notes: parseNotes(row.notes),
      });
    }

    return {
      success: true,
      data: {
        pending: buckets.pending,
        processed: buckets.processed,
        failed: buckets.failed,
      },
    };
  } catch (error) {
    console.error('[payments-dashboard] getRefundQueue error', error);
    return { success: false, error: 'Failed to load refund queue' };
  }
}

export async function markRefundProcessedAction(payload: MarkRefundProcessedPayload) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    const result = await db.transaction(async (tx) => {
      const [cancellation] = await tx
        .select({
          id: cancellationsSchema.id,
          organizationId: cancellationsSchema.organizationId,
          refundStatus: cancellationsSchema.refundStatus,
          notes: cancellationsSchema.notes,
        })
        .from(cancellationsSchema)
        .where(
          and(
            eq(cancellationsSchema.id, payload.cancellationId),
            eq(cancellationsSchema.organizationId, organization.id),
          ),
        )
        .limit(1);

      if (!cancellation) {
        throw new Error('Cancellation not found');
      }

      const existingNotes = parseNotes(cancellation.notes);
      let updatedNotes: unknown;

      if (payload.note) {
        const entry = {
          at: new Date().toISOString(),
          note: payload.note,
        };

        if (Array.isArray(existingNotes)) {
          updatedNotes = [...existingNotes, entry];
        } else if (existingNotes && typeof existingNotes === 'object') {
          updatedNotes = { ...existingNotes, entries: [...((existingNotes as any).entries ?? []), entry] };
        } else if (existingNotes) {
          updatedNotes = [existingNotes, entry];
        } else {
          updatedNotes = [entry];
        }
      } else {
        updatedNotes = existingNotes ?? null;
      }

      await tx
        .update(cancellationsSchema)
        .set({
          refundStatus: 'processed',
          processedAt: new Date(),
          processorRef: payload.processorRef ?? cancellation.id.toString(),
          notes: stringifyNotes(updatedNotes),
          updatedAt: new Date(),
        })
        .where(eq(cancellationsSchema.id, payload.cancellationId));

      return { notes: updatedNotes };
    });

    return { success: true, data: { notes: result.notes } };
  } catch (error) {
    console.error('[payments-dashboard] markRefundProcessedAction error', error);
    return { success: false, error: 'Failed to mark refund processed' };
  }
}

export async function listWebhookEvents(input: ListWebhookEventsInput = {}) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);

    const conditions = [
      sql`(${webhookEventsSchema.raw} ->> 'organizationId')::int = ${organization.id}`,
      sql`(${webhookEventsSchema.raw} -> 'data' -> 'object' -> 'metadata' ->> 'organizationId')::int = ${organization.id}`,
    ];

    const whereClause = input.cursor
      ? and(
        or(...conditions),
        lt(webhookEventsSchema.id, input.cursor),
      )
      : or(...conditions);

    const rows = await db
      .select({
        id: webhookEventsSchema.id,
        stripeEventId: webhookEventsSchema.stripeEventId,
        type: webhookEventsSchema.type,
        receivedAt: webhookEventsSchema.receivedAt,
        raw: webhookEventsSchema.raw,
      })
      .from(webhookEventsSchema)
      .where(whereClause)
      .orderBy(desc(webhookEventsSchema.receivedAt))
      .limit(limit + 1);

    const fetchedEvents = rows.slice(0, limit);
    const nextCursor = rows.length > limit ? rows[rows.length - 1]?.id : undefined;

    const paymentIntentIds = fetchedEvents
      .map((event) => {
        const object = (event.raw as any)?.data?.object;
        if (!object) {
          return null;
        }
        return typeof object.id === 'string' ? object.id : null;
      })
      .filter((id): id is string => Boolean(id));

    const payments = paymentIntentIds.length
      ? await db
        .select({
          stripePaymentIntentId: paymentsSchema.stripePaymentIntentId,
          bookingType: paymentsSchema.bookingType,
          bookingId: paymentsSchema.bookingId,
          serviceBookingCode: serviceBookingsSchema.bookingCode,
          roomBookingCode: roomReservationsSchema.bookingCode,
        })
        .from(paymentsSchema)
        .leftJoin(
          serviceBookingsSchema,
          and(
            eq(paymentsSchema.bookingType, 'service'),
            eq(serviceBookingsSchema.id, paymentsSchema.bookingId),
          ),
        )
        .leftJoin(
          roomReservationsSchema,
          and(eq(paymentsSchema.bookingType, 'room'), eq(roomReservationsSchema.id, paymentsSchema.bookingId)),
        )
        .where(
          and(
            eq(paymentsSchema.organizationId, organization.id),
            isNotNull(paymentsSchema.stripePaymentIntentId),
            inArray(paymentsSchema.stripePaymentIntentId, paymentIntentIds),
          ),
        )
      : [];

    const paymentByIntent = new Map(
      payments.map(payment => [
        payment.stripePaymentIntentId,
        {
          bookingType: payment.bookingType,
          bookingCode:
            payment.bookingType === 'room'
              ? payment.roomBookingCode
              : payment.bookingType === 'service'
                ? payment.serviceBookingCode
                : undefined,
        },
      ]),
    );

    const events = fetchedEvents.map((event) => {
      const object = (event.raw as any)?.data?.object ?? null;
      const paymentIntentId = object && typeof object.id === 'string' ? object.id : undefined;
      const paymentMatch = paymentIntentId ? paymentByIntent.get(paymentIntentId) : undefined;
      const matchedBookingCode
        = paymentMatch?.bookingCode
        || (object?.metadata?.bookingCode ? String(object.metadata.bookingCode) : undefined)
        || null;

      return {
        id: event.id,
        stripe_event_id: event.stripeEventId,
        type: event.type ?? 'unknown',
        received_at: event.receivedAt instanceof Date ? event.receivedAt.toISOString() : new Date(event.receivedAt).toISOString(),
        raw: event.raw as Record<string, unknown>,
        matchedBookingCode,
        matched: Boolean(paymentMatch || matchedBookingCode),
      };
    });

    return {
      success: true,
      data: {
        events,
        nextCursor,
      },
    };
  } catch (error) {
    console.error('[payments-dashboard] listWebhookEvents error', error);
    return { success: false, error: 'Failed to load webhook events' };
  }
}

export async function searchBookingsAction(input: SearchBookingsInput) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    const q = input.q?.trim();
    if (!q) {
      return { success: true, data: [] };
    }

    const searchTerm = `%${q}%`;
    const typeFilter = input.type ?? 'all';

    let dateFrom: Date | undefined;
    let dateTo: Date | undefined;

    if (input.dateFrom) {
      const parsed = new Date(input.dateFrom);
      if (!Number.isNaN(parsed.getTime())) {
        parsed.setHours(0, 0, 0, 0);
        dateFrom = parsed;
      }
    }
    if (input.dateTo) {
      const parsed = new Date(input.dateTo);
      if (!Number.isNaN(parsed.getTime())) {
        parsed.setHours(23, 59, 59, 999);
        dateTo = parsed;
      }
    }

    const results: Array<Record<string, unknown>> = [];

    if (typeFilter === 'all' || typeFilter === 'service') {
      const serviceRows = await db
        .select({
          bookingCode: serviceBookingsSchema.bookingCode,
          status: serviceBookingsSchema.status,
          start: serviceBookingsSchema.startTime,
          end: serviceBookingsSchema.endTime,
          customerName: customersSchema.name,
          customerEmail: customersSchema.email,
          customerPhone: customersSchema.phone,
          itemName: catalogItemsSchema.name,
          paid: sql<string>`COALESCE(SUM(${paymentsSchema.amount}), '0')`.as('paid_total'),
          currency: sql<string>`MAX(${paymentsSchema.currency})`.as('currency'),
        })
        .from(serviceBookingsSchema)
        .innerJoin(customersSchema, eq(serviceBookingsSchema.customerId, customersSchema.id))
        .innerJoin(catalogItemsSchema, eq(serviceBookingsSchema.catalogItemId, catalogItemsSchema.id))
        .leftJoin(
          paymentsSchema,
          and(
            eq(paymentsSchema.organizationId, organization.id),
            eq(paymentsSchema.bookingType, 'service'),
            eq(paymentsSchema.bookingId, serviceBookingsSchema.id),
          ),
        )
        .where(
          and(
            eq(serviceBookingsSchema.organizationId, organization.id),
            or(
              ilike(serviceBookingsSchema.bookingCode, searchTerm),
              ilike(customersSchema.name, searchTerm),
              ilike(customersSchema.email, searchTerm),
              ilike(customersSchema.phone, searchTerm),
            ),
            dateFrom ? gte(serviceBookingsSchema.startTime, dateFrom) : sql`1=1`,
            dateTo ? lte(serviceBookingsSchema.startTime, dateTo) : sql`1=1`,
          ),
        )
        .groupBy(
          serviceBookingsSchema.id,
          serviceBookingsSchema.bookingCode,
          serviceBookingsSchema.status,
          serviceBookingsSchema.startTime,
          serviceBookingsSchema.endTime,
          customersSchema.name,
          customersSchema.email,
          customersSchema.phone,
          catalogItemsSchema.name,
        )
        .orderBy(desc(serviceBookingsSchema.startTime))
        .limit(50);

      for (const row of serviceRows) {
        results.push({
          booking_code: row.bookingCode,
          booking_type: 'service',
          status: row.status,
          customer: [row.customerName, row.customerEmail, row.customerPhone].filter(Boolean).join(' • '),
          item_name: row.itemName,
          start: row.start instanceof Date ? row.start.toISOString() : new Date(row.start).toISOString(),
          end: row.end instanceof Date ? row.end.toISOString() : new Date(row.end).toISOString(),
          paid: Number(row.paid ?? '0'),
          currency: row.currency || 'USD',
        });
      }
    }

    if (typeFilter === 'all' || typeFilter === 'room') {
      const roomRows = await db
        .select({
          bookingCode: roomReservationsSchema.bookingCode,
          status: roomReservationsSchema.status,
          checkIn: roomReservationsSchema.checkIn,
          checkOut: roomReservationsSchema.checkOut,
          customerName: customersSchema.name,
          customerEmail: customersSchema.email,
          customerPhone: customersSchema.phone,
          itemName: catalogItemsSchema.name,
          paid: sql<string>`COALESCE(SUM(${paymentsSchema.amount}), '0')`.as('paid_total'),
          currency: sql<string>`MAX(${paymentsSchema.currency})`.as('currency'),
        })
        .from(roomReservationsSchema)
        .innerJoin(customersSchema, eq(roomReservationsSchema.customerId, customersSchema.id))
        .innerJoin(catalogItemsSchema, eq(roomReservationsSchema.catalogItemId, catalogItemsSchema.id))
        .leftJoin(
          paymentsSchema,
          and(
            eq(paymentsSchema.organizationId, organization.id),
            eq(paymentsSchema.bookingType, 'room'),
            eq(paymentsSchema.bookingId, roomReservationsSchema.id),
          ),
        )
        .where(
          and(
            eq(roomReservationsSchema.organizationId, organization.id),
            or(
              ilike(roomReservationsSchema.bookingCode, searchTerm),
              ilike(customersSchema.name, searchTerm),
              ilike(customersSchema.email, searchTerm),
              ilike(customersSchema.phone, searchTerm),
            ),
            dateFrom ? gte(roomReservationsSchema.checkIn, dateFrom) : sql`1=1`,
            dateTo ? lte(roomReservationsSchema.checkOut, dateTo) : sql`1=1`,
          ),
        )
        .groupBy(
          roomReservationsSchema.id,
          roomReservationsSchema.bookingCode,
          roomReservationsSchema.status,
          roomReservationsSchema.checkIn,
          roomReservationsSchema.checkOut,
          customersSchema.name,
          customersSchema.email,
          customersSchema.phone,
          catalogItemsSchema.name,
        )
        .orderBy(desc(roomReservationsSchema.checkIn))
        .limit(50);

      for (const row of roomRows) {
        results.push({
          booking_code: row.bookingCode,
          booking_type: 'room',
          status: row.status,
          customer: [row.customerName, row.customerEmail, row.customerPhone].filter(Boolean).join(' • '),
          item_name: row.itemName,
          check_in: row.checkIn instanceof Date ? row.checkIn.toISOString() : new Date(row.checkIn).toISOString(),
          check_out: row.checkOut instanceof Date ? row.checkOut.toISOString() : new Date(row.checkOut).toISOString(),
          paid: Number(row.paid ?? '0'),
          currency: row.currency || 'USD',
        });
      }
    }

    // Sort combined results by most recent start/check-in
    results.sort((a, b) => {
      const aDate = (a.start as string | undefined) ?? (a.check_in as string | undefined) ?? '';
      const bDate = (b.start as string | undefined) ?? (b.check_in as string | undefined) ?? '';
      return new Date(bDate).getTime() - new Date(aDate).getTime();
    });

    return { success: true, data: results };
  } catch (error) {
    console.error('[payments-dashboard] searchBookingsAction error', error);
    return { success: false, error: 'Failed to search bookings' };
  }
}

export async function resendPaymentLinkAction(input: ResendPaymentLinkInput) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    const bookingCode = input.bookingCode.trim();
    if (!bookingCode) {
      return { success: false, error: 'Invalid booking code' };
    }

    const baseUrl
      = process.env.NEXT_PUBLIC_PAYMENT_PORTAL_URL
      || process.env.NEXT_PUBLIC_APP_URL
      || null;

    if (!baseUrl) {
      return { success: false, error: 'Payment portal not configured' };
    }

    const normalizedBase = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
    const url = `${normalizedBase}/pay/${encodeURIComponent(bookingCode)}`;

    return {
      success: true,
      data: {
        url,
      },
    };
  } catch (error) {
    console.error('[payments-dashboard] resendPaymentLinkAction error', error);
    return { success: false, error: 'Failed to resend payment link' };
  }
}
