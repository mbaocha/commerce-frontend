import { and, eq } from 'drizzle-orm';

import { listFamiliesForBusinessCategory } from '@/config/globalConfig';
import { db } from '@/libs/DB';
import { catalogItemsSchema, organizationsSchema } from '@/models/Schema';
import { categoryLabel } from '@/utils/serviceCategory';

export type OrganizationServicesResult = {
  id: number;
  name: string;
  description: string | null;
  category: string | null;
  price: string;
  duration: number;
  service_family: string | null; // Display name of the service family
  service_family_id: string | null; // canonicalKey (ID)
  is_active: boolean;
};

export async function getOrganizationServices(
  organizationId: number,
  options?: {
    category?: string;
    isActive?: boolean;
    includeRetired?: boolean;
    templateCategory?: string | null;
  },
  executor: Pick<typeof db, "select"> = db,
) {
  // Get organization to access businessCategoryId
  const [organization] = await executor
    .select({ businessCategoryId: organizationsSchema.businessCategoryId })
    .from(organizationsSchema)
    .where(eq(organizationsSchema.id, organizationId))
    .limit(1);

  const conditions = [
    eq(catalogItemsSchema.organizationId, organizationId),
    eq(catalogItemsSchema.type, 'service'),
  ];

  if (!options?.includeRetired) {
    conditions.push(eq(catalogItemsSchema.isActive, options?.isActive ?? true));
  }

  const services = await executor
    .select()
    .from(catalogItemsSchema)
    .where(and(...conditions));

  // Get all families for this business category to build lookup map
  const categoryId = options?.templateCategory === undefined
    ? organization?.businessCategoryId
    : options.templateCategory;
  const families = categoryId ? listFamiliesForBusinessCategory(categoryId) : [];
  const familyMap = new Map<string, string>();
  families.forEach((family) => {
    familyMap.set(family.id, family.display_name);
  });

  const mappedServices = services
    .filter(service => !options?.includeRetired || service.isActive)
    .map((service) => {
      const config = (service.config ?? {}) as Record<string, unknown>;

      // Filter by category if provided
      const category = categoryLabel(config.category);
      if (options?.category && category !== options.category) {
        return null;
      }

      // Resolve service family display name from canonicalKey
      const canonicalKey = service.canonicalKey;
      const serviceFamilyId = canonicalKey ?? null;
      const serviceFamily = canonicalKey && familyMap.has(canonicalKey)
        ? familyMap.get(canonicalKey)!
        : null;

      return {
        id: service.id,
        name: service.name ?? '',
        description: (config.details as string) ?? null,
        category,
        price: String(config.price ?? '0'),
        duration: Number(config.durationMinutes ?? 0),
        service_family: serviceFamily,
        service_family_id: serviceFamilyId,
        is_active: service.isActive ?? false,
      };
    })
    .filter(service => service !== null) as OrganizationServicesResult[];

  return {
    services: mappedServices,
    business_category_id: organization?.businessCategoryId ?? null,
    ...(options?.includeRetired && {
      retired_service_ids: services.filter(service => !service.isActive)
        .map(service => service.id).sort((first, second) => first - second),
    }),
  };
}
