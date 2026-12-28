import { isDeepStrictEqual } from 'node:util';

import { and, eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { catalogItemsSchema, knowledgeChunksSchema } from '@/models/Schema';
import { lockServiceCatalogue, organizationServiceScope, serviceChunkScope } from '@/services/serviceCategories';
import { embedBatch } from '@/utils/embeddings';

export function refreshServiceIndex(organizationId: number) {
  void indexServiceChunks(organizationId).catch(error =>
    console.error('[services] Service index refresh failed:', error),
  );
}

async function indexServiceChunks(organizationId: number) {
  async function readRows(executor: Pick<typeof db, 'select'>) {
    const services = await executor.select({
      id: catalogItemsSchema.id,
      name: catalogItemsSchema.name,
      config: catalogItemsSchema.config,
    }).from(catalogItemsSchema)
      .where(and(organizationServiceScope(organizationId), eq(catalogItemsSchema.isActive, true)))
      .orderBy(catalogItemsSchema.id);
    return services.flatMap(({ id, name, config }) => {
      if (typeof config.details !== 'string' || !config.details.trim()) {
        return [];
      }
      const details = config.details.trim();
      const parts = [`Service: ${name}`];
      if (config.category) {
        parts.push(`Category: ${config.category}`);
      }
      if (config.price) {
        parts.push(`Price: ${config.price}`);
      }
      return [{ id, details, embedText: `[${parts.join(' | ')}]\n${details}` }];
    });
  }

  const rows = await readRows(db);
  const embeddings = rows.length ? await embedBatch(rows.map(row => row.embedText)) : [];
  await db.transaction(async (tx) => {
    await lockServiceCatalogue(tx, organizationId);
    if (!isDeepStrictEqual(rows, await readRows(tx))) {
      return;
    }
    await tx.delete(knowledgeChunksSchema).where(serviceChunkScope(organizationId));
    if (rows.length) {
      await tx.insert(knowledgeChunksSchema).values(rows.map((row, index) => ({
        orgId: organizationId,
        sourceType: 'service' as const,
        sourceId: row.id,
        content: row.details,
        embedding: embeddings[index]!,
      })));
    }
  });
}
