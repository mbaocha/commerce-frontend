import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { sql } from 'drizzle-orm';
import { z } from 'zod';

import { db } from '@/libs/DB';
import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { embed } from '@/utils/embeddings';
import { getOrganizationDetails } from '@/services/organizationDetails';

const NO_HIT_THRESHOLD = 0.55;
const MAX_CHUNKS = 5;

const RetrieveRequestSchema = z.object({
  organization_id: z.number().int().positive(),
  query: z.string().min(1),
  booking_domains: z.array(z.enum(['service', 'reservation'])).min(1).optional(),
});

type Chunk = {
  id: number;
  source_type: string;
  source_id: number;
  content: string;
  score: number;
};

function buildStructuredContext(
  details: NonNullable<Awaited<ReturnType<typeof getOrganizationDetails>>>,
  bookingDomains?: Array<'service' | 'reservation'>,
) {
  const { organization, catalog, availability } = details;
  const config = availability?.config ?? null;

  return {
    business_name: organization.businessName,
    business_phone: organization.businessPhone ?? null,
    business_about: organization.businessAbout ?? null,
    country: organization.country ?? null,
    hours: config?.business_hours ?? null,
    cancellation_policy: config?.cancellation_rules ?? null,
    rescheduling_policy: config?.rescheduling_policy ?? null,
    services: (bookingDomains && !bookingDomains.includes('service') ? [] : catalog.services).map(s => ({
      id: s.id,
      name: s.name,
      type: s.type,
      config: s.config,
    })),
    ...(bookingDomains ? {
      extras: (bookingDomains.includes('reservation') ? catalog.extras : []).map(extra => ({
        name: extra.name,
        type: extra.type,
        config: extra.config,
      })),
    } : {}),
    reservations: (bookingDomains && !bookingDomains.includes('reservation') ? [] : catalog.room_types).map(r => ({
      name: r.name,
      type: r.type,
      config: r.config,
    })),
  };
}

export async function POST(request: Request) {
  const authError = assertInternalServiceAuth(request);
  if (authError) return authError;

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

    const { organization_id, query, booking_domains } = parsed.data;

    // Fetch org details and embed query in parallel
    const [details, queryEmbedding] = await Promise.all([
      getOrganizationDetails(organization_id),
      embed(query),
    ]);

    if (!details) {
      return fail('Organization not found', 404);
    }

    // pgvector cosine similarity search
    // sql.raw avoids pg driver type-inference conflicts with the ::vector cast
    const embeddingLiteral = sql.raw(`'[${queryEmbedding.join(',')}]'::vector`);

    // source_type is the only domain metadata currently stored on chunks.
    // Apply this predicate before ORDER BY/LIMIT so other domains cannot consume top-k.
    const domainFilter = booking_domains
      ? sql`AND source_type IN (${sql.join([
        sql`'qa'`,
        sql`'document'`,
        ...(booking_domains.includes('service') ? [sql`'service'`] : []),
        ...(booking_domains.includes('reservation') ? [sql`'room'`] : []),
      ], sql`, `)})`
      : sql``;

    const result = await db.execute(sql`
      SELECT
        id,
        source_type,
        source_id,
        content,
        1 - (embedding <=> ${embeddingLiteral}) AS score
      FROM knowledge_chunks
      WHERE org_id = ${organization_id}
      ${domainFilter}
      AND (
        source_type NOT IN ('service', 'room')
        OR EXISTS (
          SELECT 1 FROM catalog_items AS item
          WHERE item.id = knowledge_chunks.source_id
            AND item.organization_id = ${organization_id}
            AND item.is_active = true
            AND (
              (source_type = 'service' AND item.type = 'service')
              OR (source_type = 'room' AND item.type = 'reservation' AND item.canonical_key = 'room')
            )
        )
      )
      ORDER BY embedding <=> ${embeddingLiteral}
      LIMIT ${MAX_CHUNKS}
    `);

    const chunks: Chunk[] = (result.rows as any[])
      .map((row: any) => ({
        id: Number(row.id),
        source_type: row.source_type as string,
        source_id: Number(row.source_id),
        content: row.content as string,
        score: Number(row.score),
      }))
      .filter(c => c.score >= NO_HIT_THRESHOLD);

    const topScore = chunks[0]?.score ?? 0;
    const no_hit = chunks.length === 0 || topScore < NO_HIT_THRESHOLD;

    return ok({
      chunks: no_hit ? [] : chunks,
      structured_context: buildStructuredContext(details, booking_domains),
      no_hit,
    });
  } catch (err) {
    console.error('[POST /api/internal/faq/retrieve]', err);
    return errorResponse(err);
  }
}
