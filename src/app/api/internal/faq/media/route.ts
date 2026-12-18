import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';

import { db } from '@/libs/DB';
import { fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { knowledgeChunksSchema as chunks, knowledgeDocumentsSchema as docs, serviceImagesSchema as images } from '@/models/Schema';
import { videoReference } from '@/services/knowledgeMedia';
import { canonicalId, serviceIds, validScope } from '@/services/knowledgeScope';
import { lockServiceCatalogue } from '@/services/serviceCategories';
import { signedImage } from '@/services/serviceImages';

const requestSchema = z.object({
  organization_id: canonicalId,
  service_ids: serviceIds.optional(),
  source_id: canonicalId,
  chunk_id: canonicalId,
  revision: z.string().uuid(),
  kind: z.enum(['image', 'video']),
}).strict();

export async function POST(request: Request) {
  const denied = assertInternalServiceAuth(request);
  if (denied) {
    return denied;
  }
  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return fail('Invalid reference', 422);
  }
  const { organization_id: tenant, service_ids: requested, source_id, chunk_id, revision, kind } = parsed.data;
  try {
    const media = await db.transaction(async (tx) => {
      const org = await lockServiceCatalogue(tx, tenant);
      const [row] = await tx.select({ doc: docs }).from(docs).innerJoin(chunks, and(
        eq(chunks.orgId, tenant),
        eq(chunks.sourceType, 'document'),
        eq(chunks.sourceId, docs.id),
        eq(chunks.id, chunk_id),
      )).where(and(eq(docs.orgId, tenant), eq(docs.id, source_id), eq(docs.mediaRevision, revision), eq(docs.fileType, kind), eq(docs.status, 'indexed'))).for('share', { of: docs });
      const scope = row?.doc.serviceIds;
      if (!row || !scope || !await validScope(org, requested ?? [], tx) || !await validScope(org, scope, tx)) {
        return null;
      }
      if (scope.length && (!requested?.some(id => scope.includes(id))
        || (row.doc.comparison && requested.length > 1
          && (scope.length !== requested.length || !requested.every(id => scope.includes(id)))))) {
        return null;
      }
      const binding = { ...parsed.data, label: row.doc.name };
      if (kind === 'video') {
        return { ...binding, url: videoReference.parse(row.doc.fileUrl) };
      }
      const [asset] = await tx.select().from(images).where(and(
        eq(images.organizationId, tenant),
        eq(images.id, row.doc.fileUrl),
        isNull(images.serviceId),
        eq(images.status, 'current'),
      )).for('share');
      return asset && asset.alt === row.doc.alt
        ? { ...binding, alt: asset.alt, ...await signedImage(tenant, asset.id) }
        : null;
    });
    if (media) {
      const response = ok({ media });
      response.headers.set('Cache-Control', 'private, no-store');
      return response;
    }
  } catch {
    // Storage failures cannot invalidate the text or expose signed URLs.
  }
  return fail('Reference unavailable', 404);
}
