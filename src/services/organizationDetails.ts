import { and, eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import {
  availabilitySettingsSchema,
  catalogItemsSchema,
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

export async function getOrganizationDetails(organizationId: number) {
  const [organization] = await db
    .select()
    .from(organizationsSchema)
    .where(eq(organizationsSchema.id, organizationId))
    .limit(1);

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
    services: catalogItems.filter(item => item.type === 'service'),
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

  return {
    organization: { ...organization, timezone: resolveOrganizationTimezone(organization) },
    catalog,
    availability,
  };
}
