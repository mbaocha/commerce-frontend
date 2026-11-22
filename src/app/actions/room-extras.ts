'use server';

import { and, eq, inArray } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { catalogItemsSchema } from '@/models/Schema';
import { getOrganization } from '@/utils/organization';

type ChargeType = 'per_night' | 'per_person' | 'one_time';

type RoomExtraInput = {
  id?: number | null;
  name?: string;
  description?: string | null;
  price?: number | string;
  charge_type?: ChargeType;
  chargeType?: ChargeType;
  applies_to_all?: boolean;
  appliesToAll?: boolean;
  applicable_rooms?: Array<number | string> | null;
  applicableRooms?: Array<number | string> | null;
  is_active?: boolean;
  isActive?: boolean;
  meta?: Record<string, unknown> | null;
};

const normaliseChargeType = (value: any): ChargeType | null => {
  if (value === 'per_night' || value === 'per_person' || value === 'one_time') {
    return value;
  }
  return null;
};

export async function saveRoomExtras(extras: RoomExtraInput[]) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    const existingExtras = await db
      .select()
      .from(catalogItemsSchema)
      .where(
        and(
          eq(catalogItemsSchema.organizationId, organization.id),
          eq(catalogItemsSchema.type, 'reservation'),
          eq(catalogItemsSchema.canonicalKey, 'extra'),
        ),
      );

    const normalisedExtras = (extras || [])
      .map((extra) => {
        const name = String(extra?.name ?? '').trim();
        if (!name) {
          return null;
        }

        const description = extra?.description ? String(extra.description).trim() : null;
        const rawPrice = extra?.price ?? 0;
        const numericPrice = Number(rawPrice);
        if (Number.isNaN(numericPrice)) {
          return null;
        }

        const chargeType = normaliseChargeType(extra?.charge_type ?? extra?.chargeType);
        if (!chargeType) {
          return null;
        }

        const appliesToAll = Boolean(extra?.applies_to_all ?? extra?.appliesToAll);
        const applicableSource = extra?.applicable_rooms ?? extra?.applicableRooms ?? [];
        const applicableRooms = appliesToAll
          ? []
          : (Array.isArray(applicableSource)
              ? applicableSource
                .map((value) => {
                  const parsed = Number(value);
                  return Number.isFinite(parsed) ? parsed : null;
                })
                .filter((value): value is number => value !== null)
              : []);

        const isActive = extra?.is_active ?? extra?.isActive;

        return {
          id: extra?.id ? Number(extra.id) : null,
          name,
          description,
          price: numericPrice,
          chargeType,
          appliesToAll,
          applicableRooms,
          isActive: typeof isActive === 'boolean' ? isActive : true,
          meta: extra?.meta && typeof extra.meta === 'object' ? extra.meta : {},
        };
      })
      .filter((extra): extra is NonNullable<typeof extra> => extra !== null);

    // Insert new extras
    const extrasToInsert = normalisedExtras
      .filter(extra => !extra.id)
      .map(extra => ({
        organizationId: organization.id,
        name: extra.name,
        type: 'reservation' as const,
        canonicalKey: 'extra',
        config: {
          description: extra.description,
          price: Number(extra.price.toFixed(2)),
          chargeType: extra.chargeType,
          appliesToAll: extra.appliesToAll,
          applicableRooms: extra.applicableRooms,
          meta: extra.meta,
        },
        isActive: extra.isActive,
      }));

    if (extrasToInsert.length > 0) {
      await db.insert(catalogItemsSchema).values(extrasToInsert);
    }

    const extrasToUpdate = normalisedExtras.filter(extra => extra.id);

    for (const extra of extrasToUpdate) {
      await db
        .update(catalogItemsSchema)
        .set({
          name: extra.name,
          isActive: extra.isActive,
          config: {
            description: extra.description,
            price: Number(extra.price.toFixed(2)),
            chargeType: extra.chargeType,
            appliesToAll: extra.appliesToAll,
            applicableRooms: extra.applicableRooms,
            meta: extra.meta,
          },
        })
        .where(
          and(
            eq(catalogItemsSchema.id, extra.id!),
            eq(catalogItemsSchema.organizationId, organization.id),
            eq(catalogItemsSchema.type, 'reservation'),
            eq(catalogItemsSchema.canonicalKey, 'extra'),
          ),
        );
    }

    const incomingIds = new Set(
      normalisedExtras.map(extra => extra.id).filter((id): id is number => Boolean(id)),
    );

    const extrasToDelete = existingExtras.filter(extra => !incomingIds.has(extra.id));
    if (extrasToDelete.length > 0) {
      await db
        .delete(catalogItemsSchema)
        .where(inArray(catalogItemsSchema.id, extrasToDelete.map(extra => extra.id)));
    }

    return { success: true };
  } catch (error) {
    console.error('Error saving room extras:', error);
    return { success: false, error: 'Failed to save room extras' };
  }
}

export async function loadRoomExtras() {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: true, data: [] };
    }

    const extras = await db
      .select()
      .from(catalogItemsSchema)
      .where(
        and(
          eq(catalogItemsSchema.organizationId, organization.id),
          eq(catalogItemsSchema.type, 'reservation'),
          eq(catalogItemsSchema.canonicalKey, 'extra'),
        ),
      );

    const transformed = extras.map((extra) => {
      const config = (extra.config ?? {}) as Record<string, any>;
      const appliesToAll = Boolean(config.appliesToAll);
      return {
        id: extra.id,
        name: extra.name,
        description: config.description ?? '',
        price: typeof config.price === 'number' ? config.price : Number.parseFloat(String(config.price ?? '0')) || 0,
        chargeType: (config.chargeType ?? 'per_night') as ChargeType,
        appliesToAll,
        applicableRooms: appliesToAll
          ? []
          : Array.isArray(config.applicableRooms)
            ? config.applicableRooms.map((value: any) => Number(value)).filter((value: number) => Number.isFinite(value))
            : [],
        isActive: extra.isActive !== false,
        meta: typeof config.meta === 'object' && config.meta !== null ? config.meta : {},
      };
    });

    return { success: true, data: transformed };
  } catch (error) {
    console.error('Error loading room extras:', error);
    return { success: false, error: 'Failed to load room extras' };
  }
}

export async function loadRoomTypesForExtras() {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: true, data: [] };
    }

    const rooms = await db
      .select({
        id: catalogItemsSchema.id,
        name: catalogItemsSchema.name,
        isActive: catalogItemsSchema.isActive,
      })
      .from(catalogItemsSchema)
      .where(
        and(
          eq(catalogItemsSchema.organizationId, organization.id),
          eq(catalogItemsSchema.type, 'reservation'),
          eq(catalogItemsSchema.canonicalKey, 'room'),
        ),
      );

    return { success: true, data: rooms };
  } catch (error) {
    console.error('Error loading room types for extras:', error);
    return { success: false, error: 'Failed to load room types' };
  }
}
