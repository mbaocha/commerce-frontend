import { and, eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { catalogItemsSchema, organizationsSchema } from '@/models/Schema';

export type OrganizationExtrasResult = {
  id: number;
  name: string;
  description: string | null;
  price: string;
  currency: string;
  category: string | null;
  charge_type: 'per_night' | 'per_booking' | 'per_service' | null;
  applies_to_all: boolean;
  applicable_services: number[];
  applicable_room_types: number[];
  is_active: boolean;
};

export async function getOrganizationExtras(
  organizationId: number,
  options?: {
    category?: string;
    isActive?: boolean;
  },
): Promise<{ extras: OrganizationExtrasResult[]; business_category_id: string | null }> {
  // Get organization to access businessCategoryId
  const [organization] = await db
    .select({ businessCategoryId: organizationsSchema.businessCategoryId })
    .from(organizationsSchema)
    .where(eq(organizationsSchema.id, organizationId))
    .limit(1);

  const conditions = [
    eq(catalogItemsSchema.organizationId, organizationId),
    eq(catalogItemsSchema.type, 'reservation'),
    eq(catalogItemsSchema.canonicalKey, 'extra'),
  ];

  if (options?.isActive !== undefined) {
    conditions.push(eq(catalogItemsSchema.isActive, options.isActive));
  } else {
    // Default to active only
    conditions.push(eq(catalogItemsSchema.isActive, true));
  }

  const extras = await db
    .select()
    .from(catalogItemsSchema)
    .where(and(...conditions));

  const mappedExtras = extras
    .map((extra) => {
      const config = (extra.config ?? {}) as Record<string, unknown>;
      const appliesToAll = Boolean(config.appliesToAll ?? config.applies_to_all);

      // Extract applicable services/rooms
      const applicableServicesRaw = config.applicableServices ?? config.applicable_services;
      const applicableServices = Array.isArray(applicableServicesRaw)
        ? applicableServicesRaw.map((v: unknown) => Number(v)).filter((n: number) => Number.isFinite(n))
        : [];

      const applicableRoomsRaw = config.applicableRooms ?? config.applicable_rooms;
      const applicableRooms = Array.isArray(applicableRoomsRaw)
        ? applicableRoomsRaw.map((v: unknown) => Number(v)).filter((n: number) => Number.isFinite(n))
        : [];

      // Filter by category if provided
      const category = (config.category as string) ?? null;
      if (options?.category && category !== options.category) {
        return null;
      }

      return {
        id: extra.id,
        name: extra.name ?? '',
        description: (config.description as string) ?? null,
        price: String(config.price ?? '0'),
        currency: (config.currency as string) ?? 'USD',
        category,
        charge_type: (config.chargeType ?? config.charge_type ?? 'per_booking') as OrganizationExtrasResult['charge_type'],
        applies_to_all: appliesToAll,
        applicable_services: applicableServices,
        applicable_room_types: applicableRooms,
        is_active: extra.isActive ?? false,
      };
    })
    .filter(extra => extra !== null) as OrganizationExtrasResult[];

  return {
    extras: mappedExtras,
    business_category_id: organization?.businessCategoryId ?? null,
  };
}
