import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';

import { db } from '@/libs/DB';
import { catalogItemsSchema } from '@/models/Schema';
import { lockServiceCatalogue, organizationServiceScope } from '@/services/serviceCategories';
import { getBusinessTypeForOrg } from '@/utils/businessType';

export const canonicalId = z.number().int().positive().max(2147483647);
export const serviceIds = z.array(canonicalId).min(1).refine(ids => new Set(ids).size === ids.length);

export const knowledgeScope = z.discriminatedUnion('type', [
  z.object({ type: z.literal('tenant') }).strict(),
  z.object({ type: z.literal('services'), service_ids: serviceIds, comparison: z.boolean().optional() }).strict(),
]).refine(scope => scope.type === 'tenant' || !scope.comparison || scope.service_ids.length >= 2)
  .transform(scope => scope.type === 'tenant'
    ? { serviceIds: [], comparison: false }
    : { serviceIds: scope.service_ids, comparison: scope.comparison ?? false });

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

// Check before storing files and again under the service writer's lock at publication.
export async function validScope(organization: { id: number; businessCategoryId: string | null }, ids: number[] | null, tx?: Transaction) {
  if (!ids?.length) {
    return true;
  }
  const current = tx ? await lockServiceCatalogue(tx, organization.id, 'no key update') : organization;
  if (getBusinessTypeForOrg(current) !== 'services') {
    return false;
  }
  const query = (tx ?? db).select({ id: catalogItemsSchema.id }).from(catalogItemsSchema).where(and(
    organizationServiceScope(organization.id),
    eq(catalogItemsSchema.isActive, true),
    inArray(catalogItemsSchema.id, ids),
  ));
  const rows = await (tx ? query.for('share') : query);
  return rows.length === ids.length;
}
