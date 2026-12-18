import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import { db } from '@/libs/DB';
import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { holidaysSchema, paymentOptionsSettingsSchema } from '@/models/Schema';
import { canonicalId, serviceIds } from '@/services/knowledgeScope';
import { getOrganizationDetails } from '@/services/organizationDetails';
import { extractServiceReservationFee, resolveUnpaidServiceCurrency } from '@/services/serviceBookingLifecycle';
import { qualifyServiceName, serviceLabelConflict } from '@/services/serviceCategories';
import { supportsAppointments } from '@/services/serviceScheduling';
import { getBusinessTypeForOrg } from '@/utils/businessType';
import { embed } from '@/utils/embeddings';
import { categoryLabel, servicePhraseKey } from '@/utils/serviceCategory';

const NO_HIT_THRESHOLD = 0.55;
const MAX_CHUNKS = 5;

const RetrieveRequestSchema = z.object({
  organization_id: canonicalId,
  service_ids: serviceIds.optional(),
  query: z.string().min(1),
  include_media: z.boolean().optional(),
  structured_only: z.boolean().optional(),
  booking_domains: z.array(z.enum(['service', 'reservation'])).min(1).optional(),
}).strict();

function buildStructuredContext(
  details: NonNullable<Awaited<ReturnType<typeof getOrganizationDetails>>>,
  peerCounts?: Map<string, number>,
  bookingDomains?: Array<'service' | 'reservation'>,
) {
  const { organization, catalog, availability } = details;
  const config = availability?.config ?? null;

  return {
    business_name: organization.businessName,
    business_address: organization.businessAddress ?? null,
    timezone: organization.timezone,
    business_phone: organization.businessPhone ?? null,
    business_about: organization.businessAbout ?? null,
    country: organization.country ?? null,
    booking_window: config?.booking_rules ?? null,
    hours: config?.business_hours ?? null,
    closure_periods: (config?.hotel_settings?.blackoutDates ?? []).flatMap(range =>
      range.dateFrom ? [{ from: range.dateFrom, to: range.dateTo || range.dateFrom }] : [],
    ),
    cancellation_policy: config?.cancellation_rules ?? null,
    rescheduling_policy: config?.rescheduling_policy ?? null,
    services: (bookingDomains && !bookingDomains.includes('service') ? [] : catalog.services).map(s => ({
      id: s.id,
      name: s.name,
      ...(peerCounts && {
        scoped_peer_count: peerCounts.get(servicePhraseKey(s.name)),
        scoped_label: peerCounts.get(servicePhraseKey(s.name)) === 1
          ? s.name.trim()
          : qualifyServiceName(s.name, s.config.category),
      }),
      type: s.type,
      ...(Object.hasOwn(s.config, 'completionOperation')
        ? {
            completion_operation: supportsAppointments(s.config)
              ? 'appointment'
              : s.config.completionOperation === 'information' ? 'information' : null,
          }
        : {}),
      config: {
        category: peerCounts ? categoryLabel(s.config.category) : s.config.category,
        details: s.config.details,
        price: s.config.price,
        ...(supportsAppointments(s.config)
          ? {
              durationMinutes: s.config.durationMinutes ?? s.config.duration_minutes
                ?? s.config.duration ?? s.config.defaultDuration,
              reservationFee: extractServiceReservationFee(s.config),
            }
          : {}),
        currency: resolveUnpaidServiceCurrency({}, s.config, organization.country),
      },
    })),
    ...(bookingDomains
      ? {
          extras: (bookingDomains.includes('reservation') ? catalog.extras : []).map(extra => ({
            name: extra.name,
            type: extra.type,
            config: extra.config,
          })),
        }
      : {}),
    reservations: (bookingDomains && !bookingDomains.includes('reservation') ? [] : catalog.room_types).map(r => ({
      name: r.name,
      type: r.type,
      config: r.config,
    })),
  };
}

export async function POST(request: Request) {
  const authError = assertInternalServiceAuth(request);
  if (authError) {
    return authError;
  }

  try {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return fail('Invalid JSON', 400);
    }

    const parsed = RetrieveRequestSchema.safeParse(body);
    if (!parsed.success) {
      return fail('Invalid request', 422, parsed.error.flatten() as any);
    }

    const { organization_id, query, booking_domains, structured_only, service_ids } = parsed.data;
    const domains = service_ids ? ['service' as const] : booking_domains;
    const validSelection = (details: NonNullable<Awaited<ReturnType<typeof getOrganizationDetails>>>) =>
      !service_ids || (getBusinessTypeForOrg(details.organization) === 'services'
        && service_ids.every(id => details.catalog.services.some(item => item.id === id)));
    if (service_ids && booking_domains && !booking_domains.includes('service')) {
      return fail('Invalid service scope', 422);
    }

    // Don't send an invalid scope to the provider. No transaction stays open during embedding.
    if (!structured_only) {
      const details = await getOrganizationDetails(organization_id);
      if (!details) {
        return fail('Organization not found', 404);
      }
      if (!validSelection(details)) {
        return fail('Invalid service scope', 422);
      }
    }

    const read = (embedding?: number[]) => db.transaction(async (tx) => {
      const details = await getOrganizationDetails(organization_id, false, tx);
      if (!details) {
        return fail('Organization not found', 404);
      }
      if (!validSelection(details)) {
        return fail('Invalid service scope', 422);
      }
      // Qualify against the current full catalogue, returning only requested rows.
      const peers = service_ids ? new Map<string, number>() : undefined;
      if (service_ids && peers) {
        const labels = details.catalog.services.map(s => ({ name: s.name, category: s.config.category }));
        if (serviceLabelConflict(labels)) {
          return fail('Ambiguous service catalogue', 422);
        }
        for (const { name } of labels) {
          const key = servicePhraseKey(name);
          peers.set(key, (peers.get(key) ?? 0) + 1);
        }
        details.catalog.services = details.catalog.services.filter(item => service_ids.includes(item.id));
      }

      const [payments, holidays] = await Promise.all([
        tx.select({ config: paymentOptionsSettingsSchema.config }).from(paymentOptionsSettingsSchema)
          .where(eq(paymentOptionsSettingsSchema.organizationId, organization_id)).limit(1),
        tx.select({ date: holidaysSchema.date }).from(holidaysSchema)
          .where(eq(holidaysSchema.organizationId, organization_id)),
      ]);
      const structured_context = {
        ...buildStructuredContext(details, peers, domains),
        holiday_dates: holidays.map(row => row.date),
        payment_methods: payments[0]?.config.paymentMethods
          .filter(method => method.enabled)
          .map(method => method.fullName) ?? null,
      };

      if (!embedding) {
        return ok({ chunks: [], structured_context, retrieval_status: structured_only ? 'skipped' : 'unavailable' });
      }

      const vector = sql`${JSON.stringify(embedding)}::vector`;
      const requested = service_ids ? sql`ARRAY[${sql.join(service_ids.map(id => sql`${id}`), sql`, `)}]::integer[]` : sql`NULL::integer[]`;
      const allowServices = !domains || domains.includes('service');
      const allowRooms = !domains || domains.includes('reservation');
      // Materialize only eligible sources. A shared guide is not itself a comparison.
      const result = await tx.execute(sql`
        WITH eligible AS MATERIALIZED (
          SELECT c.id, c.source_type, c.source_id, c.content,
            ${parsed.data.include_media ? sql`d.media_revision, CASE WHEN d.media_revision IS NOT NULL THEN d.file_type END AS media_kind,` : sql``}
            1 - (embedding <=> ${vector}) AS score,
            COALESCE(d.comparison, false) AS comparison,
            CASE WHEN c.source_type = 'service' THEN ARRAY[c.source_id]
              WHEN d.comparison OR ${requested} IS NULL THEN d.service_ids
              ELSE ARRAY(SELECT unnest(d.service_ids) INTERSECT SELECT unnest(${requested}))
            END AS service_ids
          FROM knowledge_chunks c
          LEFT JOIN knowledge_documents d ON c.source_type = 'document'
            AND d.org_id = c.org_id AND d.id = c.source_id AND d.status = 'indexed' AND (d.media_revision IS NULL OR ${parsed.data.include_media === true})
          WHERE c.org_id = ${organization_id} AND (
            (d.id IS NOT NULL AND (
              cardinality(d.service_ids) = 0
              OR (d.service_ids IS NULL AND ${requested} IS NULL)
              OR (d.service_ids && ${requested}
                -- A named service may carry a cross-reference. An explicit comparison must match all and only its sides.
                AND (NOT d.comparison OR cardinality(${requested}) = 1
                  OR (d.service_ids @> ${requested} AND d.service_ids <@ ${requested}))
                AND cardinality(d.service_ids) = (
                  SELECT count(*) FROM catalog_items a WHERE a.organization_id = c.org_id
                    AND a.type = 'service' AND a.is_active AND a.id = ANY(d.service_ids)
                ))
            ))
            OR EXISTS (
              SELECT 1 FROM catalog_items i WHERE i.organization_id = c.org_id
                AND i.id = c.source_id AND i.is_active AND (
                  (${allowServices} AND c.source_type = 'service' AND i.type = 'service'
                    AND (${requested} IS NULL OR i.id = ANY(${requested}))
                    AND btrim(i.config->>'details') = c.content)
                  OR (${allowRooms} AND c.source_type = 'room' AND i.type = 'reservation'
                    AND i.canonical_key = 'room' AND btrim(i.config->>'description') = c.content)
                )
            )
          )
        ), coverage AS (
          -- Reserve the strongest match for each requested side and approved distinction.
          SELECT DISTINCT ON (side) e.id
          FROM eligible e CROSS JOIN unnest(${requested} || 0) side
          WHERE ${requested} IS NOT NULL AND e.score >= ${NO_HIT_THRESHOLD}
            AND ((side = 0 AND e.comparison) OR (NOT e.comparison AND side = ANY(e.service_ids)))
          ORDER BY side, e.score DESC, e.id
        )
        SELECT * FROM eligible
        WHERE score >= ${NO_HIT_THRESHOLD}
        ORDER BY id IN (SELECT id FROM coverage) DESC, score DESC, id
        LIMIT ${MAX_CHUNKS}
      `);
      const chunks = result.rows;
      return ok({ chunks, structured_context, retrieval_status: chunks.length ? 'hit' : 'miss' });
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });

    if (structured_only) {
      return await read();
    }
    try {
      return await read(await embed(query));
    } catch (error) {
      console.error('[knowledge retrieval] Supplementary search unavailable', error);
      return await read();
    }
  } catch (err) {
    console.error('[POST /api/internal/faq/retrieve]', err);
    return errorResponse(err);
  }
}
