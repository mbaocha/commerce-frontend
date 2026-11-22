import { and, eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { catalogItemsSchema, organizationsSchema } from '@/models/Schema';

export type RoomTypeResult = {
  id: number;
  name: string;
  description: string | null;
  category: string | null;
  price_per_night: string;
  currency: string;
  max_guests: number;
  inventory_count: number;
  min_stay_nights: number | null;
  max_stay_nights: number | null;
  images: string[];
  is_active: boolean;
};

export async function getRoomTypes(
  organizationId: number,
  options?: {
    isActive?: boolean;
    category?: string;
  },
): Promise<{ room_types: RoomTypeResult[]; business_category_id: string | null }> {
  // Get organization to access businessCategoryId
  const [organization] = await db
    .select({ businessCategoryId: organizationsSchema.businessCategoryId })
    .from(organizationsSchema)
    .where(eq(organizationsSchema.id, organizationId))
    .limit(1);

  const conditions = [
    eq(catalogItemsSchema.organizationId, organizationId),
    eq(catalogItemsSchema.type, 'reservation'),
    eq(catalogItemsSchema.canonicalKey, 'room'),
  ];

  if (options?.isActive !== undefined) {
    conditions.push(eq(catalogItemsSchema.isActive, options.isActive));
  } else {
    // Default to active only
    conditions.push(eq(catalogItemsSchema.isActive, true));
  }

  const roomTypes = await db
    .select()
    .from(catalogItemsSchema)
    .where(and(...conditions));

  const mappedRoomTypes = roomTypes.map((room) => {
    const config = (room.config ?? {}) as Record<string, unknown>;

    return {
      id: room.id,
      name: room.name ?? '',
      description: (config.description as string) ?? null,
      category: (config.category as string) ?? null,
      price_per_night: String(config.pricePerNight ?? config.price_per_night ?? '0'),
      currency: (config.currency as string) ?? 'USD',
      max_guests: Number(config.maxGuests ?? config.max_guests ?? 1),
      inventory_count: Number(config.inventoryCount ?? config.inventory_count ?? 1),
      min_stay_nights: (config.minStayNights ?? config.min_stay_nights) as number | null,
      max_stay_nights: (config.maxStayNights ?? config.max_stay_nights) as number | null,
      images: Array.isArray(config.images) ? (config.images as string[]) : [],
      is_active: room.isActive ?? false,
    };
  });

  return {
    room_types: mappedRoomTypes,
    business_category_id: organization?.businessCategoryId ?? null,
  };
}
