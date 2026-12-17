import { and, eq, inArray, sql } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { catalogItemsSchema, knowledgeChunksSchema, organizationsSchema } from '@/models/Schema';
import { categoryKey, categoryLabel, normalizeCategory, servicePhraseKey } from '@/utils/serviceCategory';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export function categoryLabels(stored: string[], services: { config: Record<string, unknown> }[]): string[] {
  const labels = new Map<string, string>();
  for (const value of [...stored, ...services.map(service => service.config.category)]) {
    const label = categoryLabel(value);
    if (label && !labels.has(categoryKey(label))) {
      labels.set(categoryKey(label), label);
    }
  }
  return [...labels.values()].sort((first, second) => first.localeCompare(second));
}

type ServiceLabel = { name: string; category: unknown };

export function qualifyServiceName(name: string, category: unknown): string {
  return `${name.trim()} (${categoryLabel(category)?.trim() ?? 'Uncategorized'})`;
}

export function serviceLabelConflict(services: ServiceLabel[]): string | null {
  const names = new Map<string, ServiceLabel[]>();
  for (const service of services) {
    const key = servicePhraseKey(service.name);
    const group = names.get(key) ?? [];
    group.push(service);
    names.set(key, group);
  }

  const qualified = new Set<string>();
  for (const group of names.values()) {
    if (group.length < 2) {
      continue;
    }
    for (const service of group) {
      const label = qualifyServiceName(service.name, service.category);
      const key = servicePhraseKey(label);
      if (qualified.has(key) || names.has(key)) {
        return `Services cannot be distinguished using “${label}”. Assign one to a different category or change its name, then try again.`;
      }
      qualified.add(key);
    }
  }
  return null;
}

export const organizationServiceScope = (organizationId: number) => and(
  eq(catalogItemsSchema.organizationId, organizationId),
  eq(catalogItemsSchema.type, 'service'),
);

export const serviceChunkScope = (organizationId: number) => and(
  eq(knowledgeChunksSchema.orgId, organizationId),
  eq(knowledgeChunksSchema.sourceType, 'service'),
);

export async function invalidateServiceChunks(tx: Transaction, organizationId: number, serviceIds: number[]) {
  if (serviceIds.length) {
    await tx.delete(knowledgeChunksSchema).where(and(
      serviceChunkScope(organizationId),
      inArray(knowledgeChunksSchema.sourceId, serviceIds),
    ));
  }
}

export async function lockServiceCatalogueTable(tx: Transaction) {
  await tx.execute(sql`LOCK TABLE public.catalog_items IN ROW EXCLUSIVE MODE`);
}

// Publication locks catalogue tables before the organization. Use the same order.
export async function lockServiceCatalogue(
  tx: Transaction,
  organizationId: number,
  orgLock: 'update' | 'no key update' = 'update',
) {
  await lockServiceCatalogueTable(tx);
  const [organization] = await tx.select().from(organizationsSchema)
    .where(eq(organizationsSchema.id, organizationId)).for(orgLock);
  if (!organization) {
    throw new Error('Organization not found');
  }
  return organization;
}

export async function changeServiceCategory(
  organizationId: number,
  operation: 'create' | 'rename' | 'delete',
  name: string,
  newName?: string,
) {
  if (!['create', 'rename', 'delete'].includes(operation)) {
    throw new Error('Invalid category operation');
  }
  const proposed = operation === 'delete' ? null : normalizeCategory(operation === 'rename' ? newName ?? '' : name);
  if (proposed !== null && (!categoryLabel(proposed) || proposed.length > 64 || /\p{Cc}/u.test(proposed))) {
    throw new Error('Enter a category name of 1–64 characters. Uncategorized is reserved.');
  }

  return db.transaction(async (tx) => {
    const organization = await lockServiceCatalogue(tx, organizationId);
    const services = await tx.select().from(catalogItemsSchema).where(organizationServiceScope(organizationId));
    const labels = categoryLabels(organization.serviceCategories, services);
    const previousKey = operation === 'create' ? null : categoryKey(name);
    if (previousKey !== null && !labels.some(label => categoryKey(label) === previousKey)) {
      throw new Error('Category no longer exists');
    }
    const remaining = labels.filter(label => categoryKey(label) !== previousKey);
    if (proposed !== null && remaining.some(label => categoryKey(label) === categoryKey(proposed))) {
      throw new Error('A category with that name already exists');
    }

    const affectedIds = services.filter((service) => {
      const label = categoryLabel(service.config.category);
      return label !== null && categoryKey(label) === previousKey;
    }).map(service => service.id);

    if (affectedIds.length) {
      const affected = new Set(affectedIds);
      const conflict = serviceLabelConflict(services.filter(service => service.isActive).map(service => ({
        name: service.name,
        category: affected.has(service.id) ? proposed : service.config.category,
      })));
      if (conflict) {
        throw new Error(conflict);
      }
    }

    const stored = organization.serviceCategories.filter(label => categoryKey(label) !== previousKey);
    const next = proposed === null ? stored : [...stored, proposed];
    await tx.update(organizationsSchema).set({ serviceCategories: next })
      .where(eq(organizationsSchema.id, organizationId));
    if (affectedIds.length) {
      await tx.update(catalogItemsSchema).set({
        config: proposed === null
          ? sql`${catalogItemsSchema.config} - 'category'`
          : sql`jsonb_set(${catalogItemsSchema.config}, '{category}', to_jsonb(${proposed}::text))`,
        updatedAt: new Date(),
      }).where(and(organizationServiceScope(organizationId), inArray(catalogItemsSchema.id, affectedIds)));
      await invalidateServiceChunks(tx, organizationId, affectedIds);
    }
    return { categories: categoryLabels(proposed === null ? remaining : [...remaining, proposed], []), category: proposed, reindex: affectedIds.length > 0 };
  });
}
