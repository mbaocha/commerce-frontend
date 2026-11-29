'use server';

import { and, desc, eq, gte, inArray, isNotNull, lt, lte, or, sql } from 'drizzle-orm';

import { db } from '@/libs/DB';
import {
  availabilitySettingsSchema,
  bookingsSchema,
  cancellationsSchema,
  catalogItemsSchema,
  customersSchema,
  dashboardRefundRecords,
  paymentsSchema,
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

  const trimmed = notes.trim();
  if (!trimmed) {
    return null;
  }

  const looksLikeJson =
    trimmed.startsWith('{') ||
    trimmed.startsWith('[') ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'));

  if (!looksLikeJson) {
    return trimmed;
  }

  try {
    return JSON.parse(trimmed);
  } catch (error) {
    console.warn('[payments-dashboard] Unable to parse notes JSON', error);
    return trimmed;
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

function normalizeBookingMeta(meta: unknown): Record<string, unknown> {
  if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
    return meta as Record<string, unknown>;
  }
  return {};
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
        id: dashboardRefundRecords.id,
        bookingType: dashboardRefundRecords.bookingType,
        bookingId: dashboardRefundRecords.bookingId,
        refundStatus: dashboardRefundRecords.refundStatus,
        refundAmount: dashboardRefundRecords.refundAmount,
        refundAmountMinor: dashboardRefundRecords.refundAmountMinor,
        refundCurrency: dashboardRefundRecords.refundCurrency,
        processorRef: dashboardRefundRecords.processorRef,
        cancelledAt: dashboardRefundRecords.submittedAt,
        processedAt: dashboardRefundRecords.processedAt,
        paidTotal: sql<string>`COALESCE(SUM(${paymentsSchema.amount}), '0')`.as('paid_total'),
        paymentCurrency: sql<string>`MAX(${paymentsSchema.currency})`.as('payment_currency'),
        notes: dashboardRefundRecords.notes,
      })
      .from(dashboardRefundRecords)
      .innerJoin(bookingsSchema, and(
        eq(dashboardRefundRecords.bookingId, bookingsSchema.id),
        eq(dashboardRefundRecords.organizationId, bookingsSchema.organizationId),
        eq(dashboardRefundRecords.bookingType, bookingsSchema.bookingType),
      ))
      .leftJoin(
        paymentsSchema,
        and(
          eq(paymentsSchema.organizationId, organization.id),
          eq(paymentsSchema.bookingType, dashboardRefundRecords.bookingType),
          eq(paymentsSchema.bookingId, dashboardRefundRecords.bookingId),
        ),
      )
      .where(
        and(
          eq(dashboardRefundRecords.organizationId, organization.id),
          inArray(dashboardRefundRecords.refundStatus, statusFilter),
        ),
      )
      .groupBy(
        dashboardRefundRecords.id,
        dashboardRefundRecords.bookingType,
        dashboardRefundRecords.bookingId,
        dashboardRefundRecords.refundStatus,
        dashboardRefundRecords.refundAmount,
        dashboardRefundRecords.refundAmountMinor,
        dashboardRefundRecords.refundCurrency,
        dashboardRefundRecords.processorRef,
        dashboardRefundRecords.submittedAt,
        dashboardRefundRecords.processedAt,
        dashboardRefundRecords.notes,
      )
      .orderBy(desc(dashboardRefundRecords.submittedAt));

    const bookingIds = cancellationRows.map(row => row.bookingId);
    const bookingDetails = bookingIds.length
      ? await db
        .select({
          id: bookingsSchema.id,
          bookingType: bookingsSchema.bookingType,
          meta: bookingsSchema.meta,
          bookingCode: bookingsSchema.bookingCode, // Include top-level booking_code column
          customerName: customersSchema.name,
          customerEmail: customersSchema.email,
          customerPhone: customersSchema.phone,
          itemName: catalogItemsSchema.name,
        })
        .from(bookingsSchema)
        .innerJoin(customersSchema, eq(bookingsSchema.customerId, customersSchema.id))
        .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
        .where(
          and(
            eq(bookingsSchema.organizationId, organization.id),
            inArray(bookingsSchema.id, bookingIds),
          ),
        )
      : [];

    const bookingById = new Map(bookingDetails.map(item => [item.id, item]));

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
      const bookingRecord = bookingById.get(row.bookingId);
      const meta = normalizeBookingMeta(bookingRecord?.meta);
      // Prioritize top-level bookingCode, fallback to meta, then use ID
      const bookingCode = bookingRecord?.bookingCode 
        || (meta.booking_code && typeof meta.booking_code === 'string' ? meta.booking_code : null)
        || `#${row.bookingId}`;

      const bucketKey = (row.refundStatus as 'pending' | 'processed' | 'failed') ?? 'pending';

      buckets[bucketKey].push({
        cancellationId: row.id,
        bookingCode,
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
          bookingType: cancellationsSchema.bookingType,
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
      if (cancellation.bookingType === 'service') {
        return { error: 'Service refunds are recorded through the booking refund processor.' };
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

    if (result.error) return { success: false, error: result.error };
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
          bookingCode: bookingsSchema.bookingCode, // Use top-level booking_code column
        })
        .from(paymentsSchema)
        .leftJoin(
          bookingsSchema,
          and(
            eq(paymentsSchema.bookingId, bookingsSchema.id),
            eq(bookingsSchema.organizationId, organization.id),
          ),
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
          bookingCode: payment.bookingCode ?? undefined,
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

    const typeFilterValue = typeFilter === 'all' ? undefined : typeFilter;

    const conditions = [
      eq(bookingsSchema.organizationId, organization.id),
      sql`
        (
          ${bookingsSchema.bookingCode} ILIKE ${searchTerm}
          OR (${bookingsSchema.meta} ->> 'booking_code') ILIKE ${searchTerm}
          OR ${customersSchema.name} ILIKE ${searchTerm}
          OR ${customersSchema.email} ILIKE ${searchTerm}
          OR ${customersSchema.phone} ILIKE ${searchTerm}
        )
      `,
    ];

    if (typeFilterValue) {
      conditions.push(eq(bookingsSchema.bookingType, typeFilterValue));
    }
    if (dateFrom) {
      conditions.push(gte(bookingsSchema.startsAt, dateFrom));
    }
    if (dateTo) {
      conditions.push(lte(bookingsSchema.startsAt, dateTo));
    }

    const bookingRows = await db
      .select({
        id: bookingsSchema.id,
          bookingType: bookingsSchema.bookingType,
          status: bookingsSchema.status,
          startsAt: bookingsSchema.startsAt,
          endsAt: bookingsSchema.endsAt,
          meta: bookingsSchema.meta,
          bookingCode: bookingsSchema.bookingCode, // Include top-level booking_code column
          customerName: customersSchema.name,
          customerEmail: customersSchema.email,
          customerPhone: customersSchema.phone,
          itemName: catalogItemsSchema.name,
        })
      .from(bookingsSchema)
      .innerJoin(customersSchema, eq(bookingsSchema.customerId, customersSchema.id))
      .innerJoin(catalogItemsSchema, eq(bookingsSchema.catalogItemId, catalogItemsSchema.id))
      .where(and(...conditions))
      .orderBy(desc(bookingsSchema.startsAt))
      .limit(50);

    const bookingIds = bookingRows.map(row => row.id);
    const paymentRows = bookingIds.length
      ? await db
        .select({
          bookingId: paymentsSchema.bookingId,
          totalPaid: sql<string>`COALESCE(SUM(${paymentsSchema.amount}), '0')`.as('total_paid'),
          currency: sql<string>`MAX(${paymentsSchema.currency})`.as('currency'),
        })
        .from(paymentsSchema)
        .where(
          and(
            eq(paymentsSchema.organizationId, organization.id),
            inArray(paymentsSchema.bookingId, bookingIds),
            inArray(paymentsSchema.bookingType, ['service', 'room'] as const),
          ),
        )
        .groupBy(paymentsSchema.bookingId)
      : [];

    const paymentsByBookingId = new Map(paymentRows.map(row => [row.bookingId, row]));

    const results = bookingRows.map((row) => {
      const meta = normalizeBookingMeta(row.meta);
      const payment = paymentsByBookingId.get(row.id);
      const totalPaid = payment ? Number(payment.totalPaid ?? '0') : 0;
      const currency = payment?.currency || 'USD';
      const startIso = row.startsAt instanceof Date ? row.startsAt.toISOString() : new Date(row.startsAt).toISOString();
      const endIso = row.endsAt instanceof Date ? row.endsAt.toISOString() : new Date(row.endsAt).toISOString();

      // Prioritize top-level bookingCode, fallback to meta, then use ID
      const bookingCode = row.bookingCode 
        || (typeof meta.booking_code === 'string' ? meta.booking_code : null)
        || `#${row.id}`;

      return {
        booking_code: bookingCode,
        booking_type: row.bookingType,
        status: row.status,
        customer: [row.customerName, row.customerEmail, row.customerPhone].filter(Boolean).join(' • '),
        item_name: row.itemName,
        start: startIso,
        end: endIso,
        ...(row.bookingType === 'room'
          ? {
            check_in: startIso,
            check_out: endIso,
          }
          : {}),
        paid: totalPaid,
        currency,
      };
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
