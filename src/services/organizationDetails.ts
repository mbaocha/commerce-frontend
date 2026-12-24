import { and, eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import {
  availabilitySettingsSchema,
  catalogItemsSchema,
  organizationEntityPublicationsSchema,
  organizationsSchema,
} from '@/models/Schema';
import { attachmentPolicy } from '@/services/attachmentGate';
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

export async function getOrganizationDetails(organizationId: number, includePublication = false, reader: Pick<typeof db, 'select'> = db) {
  const scope = eq(organizationsSchema.id, organizationId);
  const [row]: {
    organization: typeof organizationsSchema.$inferSelect;
    publication?: typeof organizationEntityPublicationsSchema.$inferSelect | null;
  }[] = includePublication
    ? await reader.select({
      organization: organizationsSchema,
      publication: organizationEntityPublicationsSchema,
    }).from(organizationsSchema).leftJoin(
      organizationEntityPublicationsSchema,
      eq(organizationEntityPublicationsSchema.organizationId, organizationsSchema.id),
    ).where(scope)
    : await reader.select({ organization: organizationsSchema }).from(organizationsSchema).where(scope);
  const organization = row?.organization;

  if (!organization) {
    return null;
  }

  const catalogItems = await reader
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

  const [availabilitySettings] = await reader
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
  // ADR-012 5C.4: what Core tells a customer about how long a booking document is kept.
  const classes = includePublication ? attachmentPolicy()?.classes : undefined;
  return {
    organization: {
      ...organization,
      timezone: resolveOrganizationTimezone(organization),
      ...(publication?.entityConfiguration && { entity_configuration: publication.entityConfiguration }),
      ...(classes && { document_classes: Object.fromEntries(Object.entries(classes).map(([name, { label, seconds }]) => [name, { label, seconds }])) }),
    },
    catalog,
    availability,
  };
}
