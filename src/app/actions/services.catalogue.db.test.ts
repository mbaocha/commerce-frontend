import { randomUUID } from 'node:crypto';

import { and, eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';

import { saveServiceCategory, saveServices } from '@/app/actions/services';
import { db } from '@/libs/DB';
import { catalogItemsSchema, knowledgeChunksSchema, organizationsSchema } from '@/models/Schema';
import { embedBatch } from '@/utils/embeddings';

const { getOrganization } = vi.hoisted(() => ({ getOrganization: vi.fn() }));
vi.mock('@/utils/organization', () => ({ getOrganization }));
vi.mock('@/utils/embeddings', () => ({
  embedBatch: vi.fn(async (texts: string[]) => texts.map(() => [1, ...Array<number>(511).fill(0)])),
}));

const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && /^dialogcart_test[a-z0-9_]*$/.test(process.env.DB_NAME ?? '')
  && process.env.DB_HOST?.startsWith('/') === true;

describe.skipIf(!isolated)('category-qualified service catalogue', () => {
  it('serializes writes and keeps canonical IDs through renames, reassignments and rejected collisions', async () => {
    const [tenant] = await db.insert(organizationsSchema).values({
      userId: randomUUID(),
      businessName: 'Synthetic service catalogue',
      businessCategoryId: 'dental',
      serviceCategories: ['General', 'Cosmetic'],
    }).returning();
    const [other] = await db.insert(organizationsSchema).values({
      userId: randomUUID(),
      businessName: 'Other synthetic tenant',
      businessCategoryId: 'photography',
    }).returning();
    const organizationId = tenant!.id;
    const otherId = other!.id;
    getOrganization.mockResolvedValue(tenant);
    const activeRows = () => db.select().from(catalogItemsSchema).where(and(
      eq(catalogItemsSchema.organizationId, organizationId),
      eq(catalogItemsSchema.isActive, true),
    )).orderBy(catalogItemsSchema.id);
    const service = { name: 'Consultation', price: '55.00', duration: 30, details: 'Synthetic service description' };
    try {
      await expect(saveServices([
        { ...service, category: 'General' },
        { ...service, category: 'Cosmetic' },
        { ...service, category: null },
      ])).resolves.toMatchObject({ success: true });

      const baseline = await activeRows();

      expect(baseline.map(row => row.config.category)).toEqual(['General', 'Cosmetic', undefined]);
      expect(baseline.every(row => row.canonicalKey === null)).toBe(true);

      const request = baseline.map(row => ({ ...service, id: row.id }));

      await expect(saveServices([...request, { ...service, name: ' consultation ' }]))
        .resolves.toMatchObject({ success: false });
      await expect(saveServices([...request, { ...service, name: 'Consultation (General)' }]))
        .resolves.toMatchObject({ success: false });
      await expect(saveServices(request.map(row => ({ ...row, category: 'General' }))))
        .resolves.toMatchObject({ success: false });
      await expect(saveServiceCategory('delete', 'General'))
        .resolves.toMatchObject({ success: false, error: expect.stringContaining('Assign one to a different category') });
      expect(await activeRows()).toEqual(baseline);

      await db.update(catalogItemsSchema).set({
        config: { ...baseline[0]!.config, completionOperation: 'information' },
      }).where(eq(catalogItemsSchema.id, baseline[0]!.id));

      await expect(saveServices(request.map(row => ({ ...row, completionOperation: 'appointment' }))))
        .resolves.toMatchObject({ success: false });
      await expect(saveServices(request)).resolves.toMatchObject({ success: true });
      expect((await activeRows())[0]!.config.completionOperation).toBe('information');

      await expect(saveServiceCategory('rename', 'General', 'Orthodontics'))
        .resolves.toMatchObject({ success: true });
      expect((await activeRows()).map(row => [row.id, row.config.category]))
        .toEqual([[baseline[0]!.id, 'Orthodontics'], [baseline[1]!.id, 'Cosmetic'], [baseline[2]!.id, undefined]]);

      // One concurrent rename invalidates the other request's intended category.
      const race = await Promise.all([
        saveServiceCategory('rename', 'Cosmetic', 'Cosmetic A'),
        saveServiceCategory('rename', 'Cosmetic', 'Cosmetic B'),
      ]);

      expect(race.filter(result => result.success)).toHaveLength(1);

      getOrganization.mockResolvedValue(other);

      await expect(saveServices([{ ...service, id: baseline[0]!.id }]))
        .resolves.toMatchObject({ success: false });
      await expect(saveServices([service])).resolves.toMatchObject({ success: true });
      expect((await activeRows()).map(row => row.id)).toEqual(baseline.map(row => row.id));

      await vi.waitFor(async () => {
        for (const [orgId, count] of [[organizationId, 3], [otherId, 1]] as const) {
          const chunks = await db.select().from(knowledgeChunksSchema).where(eq(knowledgeChunksSchema.orgId, orgId));

          expect(chunks).toHaveLength(count);
        }
      });
      getOrganization.mockResolvedValue(other);
      const [existing] = await db.select().from(catalogItemsSchema)
        .where(eq(catalogItemsSchema.organizationId, otherId));
      let finishEmbedding!: (vectors: number[][]) => void;
      const embedding = new Promise<number[][]>((resolve) => {
        finishEmbedding = resolve;
      });
      vi.mocked(embedBatch).mockReturnValueOnce(embedding);
      try {
        const updated = { ...service, id: existing!.id, name: 'Dental consultation', price: '60', details: 'Updated description' };

        await expect(saveServices([updated])).resolves.toMatchObject({ success: true });

        const [current] = await db.select().from(catalogItemsSchema).where(eq(catalogItemsSchema.id, existing!.id));

        expect(current).toMatchObject({ name: 'Dental consultation', config: { price: 60, details: 'Updated description' } });
        expect(await db.select().from(knowledgeChunksSchema).where(eq(knowledgeChunksSchema.orgId, otherId))).toEqual([]);
      } finally {
        finishEmbedding([[1, ...Array<number>(511).fill(0)]]);
      }
      await vi.waitFor(async () => {
        const [chunk] = await db.select().from(knowledgeChunksSchema).where(eq(knowledgeChunksSchema.orgId, otherId));

        expect(chunk?.content).toBe('Updated description');
        expect(chunk?.sourceId).toBe(existing!.id);
      });
    } finally {
      await db.delete(organizationsSchema).where(eq(organizationsSchema.id, otherId));
      await db.delete(organizationsSchema).where(eq(organizationsSchema.id, organizationId));
    }
  });
});
