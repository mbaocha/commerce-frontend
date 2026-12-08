import { and, eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import {
  availabilitySettingsSchema,
  catalogItemsSchema,
  organizationEntityPublicationsSchema,
  organizationsSchema,
} from '@/models/Schema';
import { resolveOrganizationTimezone } from '@/utils/whatsapp-formatting';

type CatalogGroup = {
  services: typeof catalogItemsSchema.$inferSelect[];
  room_types: typeof catalogItemsSchema.$inferSelect[];
  extras: typeof catalogItemsSchema.$inferSelect[];
};

type AvailabilityResult =
  | {
    config: typeof availabilitySettingsSchema.$inferSelect['config'];
    updatedAt: Date;
  }
  | null;

export async function getOrganizationDetails(organizationId: number, includePublication = false) {
  const scope = eq(organizationsSchema.id, organizationId);
  const [row]: {
    organization: typeof organizationsSchema.$inferSelect;
    publication?: typeof organizationEntityPublicationsSchema.$inferSelect | null;
  }[] = includePublication
    ? await db.select({
        organization: organizationsSchema,
        publication: organizationEntityPublicationsSchema,
      }).from(organizationsSchema).leftJoin(
        organizationEntityPublicationsSchema,
        eq(organizationEntityPublicationsSchema.organizationId, organizationsSchema.id),
      ).where(scope)
    : await db.select({ organization: organizationsSchema }).from(organizationsSchema).where(scope);
  const organization = row?.organization;

  if (!organization) {
    return null;
  }

  const catalogItems = await db
    .select()
    .from(catalogItemsSchema)
    .where(
      and(
        eq(catalogItemsSchema.organizationId, organizationId),
        eq(catalogItemsSchema.isActive, true),
      ),
    );

  const catalog: CatalogGroup = {
    services: catalogItems.filter(item => item.type === 'service').map((item) => {
      const config = { ...item.config };
      delete config.canonical_id;
      return { ...item, canonicalKey: null, config };
    }),
    room_types: catalogItems.filter(item => item.type === 'reservation' && item.canonicalKey === 'room'),
    extras: catalogItems.filter(item => item.type === 'reservation' && item.canonicalKey === 'extra'),
  };

  const [availabilitySettings] = await db
    .select()
    .from(availabilitySettingsSchema)
    .where(eq(availabilitySettingsSchema.organizationId, organizationId))
    .limit(1);

  const availability: AvailabilityResult = availabilitySettings
    ? {
        config: availabilitySettings.config,
        updatedAt: availabilitySettings.updatedAt,
      }
    : null;

  const { publication } = row;
  return {
    organization: {
      ...organization,
      timezone: resolveOrganizationTimezone(organization),
      ...(publication?.bookingDomain && { booking_domain: publication.bookingDomain }),
      ...(publication?.entityConfiguration && { entity_configuration: publication.entityConfiguration }),
    },
    catalog,
    availability,
  };
}
