'use server';

import { and, eq, inArray } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { catalogItemsSchema, knowledgeChunksSchema } from '@/models/Schema';
import { embedBatch } from '@/utils/embeddings';
import { getOrganization } from '@/utils/organization';

export async function saveRoomTypes(rooms: any[]) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    // Get existing room types
    const existingRooms = await db
      .select()
      .from(catalogItemsSchema)
      .where(
        and(
          eq(catalogItemsSchema.organizationId, organization.id),
          eq(catalogItemsSchema.type, 'reservation'),
          eq(catalogItemsSchema.canonicalKey, 'room'),
        ),
      );

    // Normalize and filter incoming room types
    const roomsToSave = rooms
      .map((room: any) => {
        const name = String(room?.name ?? '').trim();
        const category = String(room?.category ?? '').trim() || null;
        const description = String(room?.description ?? '').trim() || null;
        const pricePerNight = Number(room?.price_per_night ?? 0);
        const rawCurrency = room?.currency;
        const currency = rawCurrency ? String(rawCurrency).toUpperCase() : undefined;
        const maxGuests = Number(room?.max_guests ?? 1);
        const inventoryCount = Number(room?.inventory_count ?? 1);
        const minStayNights = room?.min_stay_nights !== undefined && room?.min_stay_nights !== null ? Number(room.min_stay_nights) : 1;
        const maxStayNights = room?.max_stay_nights !== undefined && room?.max_stay_nights !== null ? Number(room.max_stay_nights) : null;
        const images = Array.isArray(room?.images) ? room.images : [];
        const isActive = Boolean(room?.is_active !== false);

        return {
          id: room?.id ? Number.parseInt(String(room.id)) : null,
          name,
          category,
          description,
          pricePerNight: pricePerNight.toFixed(2),
          currency,
          maxGuests,
          inventoryCount,
          minStayNights,
          maxStayNights,
          images,
          isActive,
        };
      })
      .filter(r => r.name !== '' && r.pricePerNight !== null && typeof r.currency === 'string' && r.currency !== '');

    const roomsToInsert = roomsToSave
      .filter(r => !r.id) // New rooms without ID
      .map(r => ({
        organizationId: organization.id,
        name: r.name,
        type: 'reservation' as const,
        canonicalKey: 'room',
        config: {
          category: r.category,
          description: r.description,
          pricePerNight: Number.parseFloat(r.pricePerNight) || 0,
          currency: r.currency!,
          maxGuests: r.maxGuests,
          inventoryCount: r.inventoryCount,
          minStayNights: r.minStayNights,
          maxStayNights: r.maxStayNights,
          images: r.images,
        },
        isActive: r.isActive,
      }));

    const roomsToUpdate = roomsToSave.filter(r => r.id); // Existing rooms with ID

    // Update existing rooms
    for (const room of roomsToUpdate) {
      await db
        .update(catalogItemsSchema)
        .set({
          name: room.name,
          isActive: room.isActive,
          config: {
            category: room.category,
            description: room.description,
            pricePerNight: Number.parseFloat(room.pricePerNight) || 0,
            currency: room.currency!,
            maxGuests: room.maxGuests,
            inventoryCount: room.inventoryCount,
            minStayNights: room.minStayNights,
            maxStayNights: room.maxStayNights,
            images: room.images,
          },
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(catalogItemsSchema.id, room.id!),
            eq(catalogItemsSchema.organizationId, organization.id),
            eq(catalogItemsSchema.type, 'reservation'),
            eq(catalogItemsSchema.canonicalKey, 'room'),
          ),
        );
    }

    // Insert new rooms
    if (roomsToInsert.length > 0) {
      await db.insert(catalogItemsSchema).values(roomsToInsert);
    }

    // Soft-delete rooms that are no longer in the list
    const incomingIds = new Set(
      roomsToSave.map(r => r.id).filter((id): id is number => id !== null),
    );
    const roomsToDelete = existingRooms.filter(existing => !incomingIds.has(existing.id));

    if (roomsToDelete.length > 0) {
      const idsToDelete = roomsToDelete.map(r => r.id);
      await db
        .update(catalogItemsSchema)
        .set({
          isActive: false,
          updatedAt: new Date(),
        })
        .where(inArray(catalogItemsSchema.id, idsToDelete));
    }

    // Re-index room descriptions into knowledge_chunks (non-blocking)
    indexRoomChunks(organization.id).catch(err =>
      console.error('[saveRoomTypes] Embedding failed (non-blocking):', err),
    );

    return {
      success: true,
      message: 'Room types saved successfully',
    };
  } catch (error) {
    console.error('Error saving room types:', error);
    return {
      success: false,
      error: 'Failed to save room types',
    };
  }
}

async function indexRoomChunks(orgId: number) {
  const activeRooms = await db
    .select()
    .from(catalogItemsSchema)
    .where(
      and(
        eq(catalogItemsSchema.organizationId, orgId),
        eq(catalogItemsSchema.isActive, true),
        eq(catalogItemsSchema.type, 'reservation'),
        eq(catalogItemsSchema.canonicalKey, 'room'),
      ),
    );

  const withDescription = activeRooms.filter((r) => {
    const description = ((r.config ?? {}) as Record<string, any>).description;
    return typeof description === 'string' && description.trim().length > 0;
  });

  // Clear existing room chunks for this org
  await db
    .delete(knowledgeChunksSchema)
    .where(
      and(
        eq(knowledgeChunksSchema.orgId, orgId),
        eq(knowledgeChunksSchema.sourceType, 'room'),
      ),
    );

  if (withDescription.length === 0) {
    return;
  }

  const rows = withDescription.map((room) => {
    const cfg = (room.config ?? {}) as Record<string, any>;
    const description = (cfg.description as string).trim();
    const parts: string[] = [`Room: ${room.name}`];
    if (cfg.category) {
      parts.push(`Category: ${cfg.category}`);
    }
    if (cfg.maxGuests) {
      parts.push(`Max guests: ${cfg.maxGuests}`);
    }
    if (cfg.pricePerNight && cfg.currency) {
      parts.push(`Price: ${cfg.currency} ${cfg.pricePerNight}/night`);
    }
    return { room, description, embedText: `[${parts.join(' | ')}]\n${description}` };
  });

  try {
    const embeddings = await embedBatch(rows.map(r => r.embedText));
    const valid = rows.map((r, i) => ({
      orgId,
      sourceType: 'room' as const,
      sourceId: r.room.id,
      content: r.description,
      embedding: embeddings[i]!,
    }));
    if (valid.length > 0) {
      await db.insert(knowledgeChunksSchema).values(valid);
    }
  } catch (err) {
    console.error('[indexRoomChunks] Batch embedding failed:', err);
  }
}

export async function loadRoomTypes() {
  try {
    // Get organization
    const organization = await getOrganization();
    if (!organization) {
      return { success: true, data: [] };
    }
    const rooms = await db
      .select()
      .from(catalogItemsSchema)
      .where(
        and(
          eq(catalogItemsSchema.organizationId, organization.id),
          eq(catalogItemsSchema.type, 'reservation'),
          eq(catalogItemsSchema.canonicalKey, 'room'),
        ),
      );

    // Transform DB format to form format
    const transformed = rooms.map((r) => {
      const config = (r.config ?? {}) as Record<string, any>;
      return {
        id: r.id,
        name: r.name ?? '',
        category: config.category || '',
        description: config.description || '',
        price_per_night: Number.parseFloat(config.pricePerNight ?? '0'),
        currency: config.currency || 'GBP',
        max_guests: config.maxGuests ?? 1,
        inventory_count: config.inventoryCount ?? 1,
        min_stay_nights: config.minStayNights ?? undefined,
        max_stay_nights: config.maxStayNights ?? undefined,
        images: Array.isArray(config.images) ? config.images : [],
        is_active: Boolean(r.isActive),
      };
    });

    return {
      success: true,
      data: transformed,
    };
  } catch (error) {
    console.error('Error loading room types:', error);
    return {
      success: false,
      error: 'Failed to load room types',
    };
  }
}
