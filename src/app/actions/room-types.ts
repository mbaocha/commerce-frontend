'use server';

import { and, eq, inArray } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { roomTypesSchema } from '@/models/Schema';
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
      .from(roomTypesSchema)
      .where(eq(roomTypesSchema.organizationId, organization.id));

    // Normalize and filter incoming room types
    const roomsToSave = rooms
      .map((room: any) => {
        const name = String(room?.name ?? '').trim();
        const category = String(room?.category ?? '').trim() || null;
        const description = String(room?.description ?? '').trim() || null;
        const pricePerNight = Number(room?.price_per_night ?? 0);
        const currency = String(room?.currency ?? '').toUpperCase() || null;
        const maxGuests = Number(room?.max_guests ?? 1);
        const inventoryCount = Number(room?.inventory_count ?? 1);
        const minStayNights = room?.min_stay_nights !== undefined && room?.min_stay_nights !== null ? Number(room.min_stay_nights) : 1;
        const maxStayNights = room?.max_stay_nights !== undefined && room?.max_stay_nights !== null ? Number(room.max_stay_nights) : null;
        const images = Array.isArray(room?.images) ? room.images : [];
        const imagesJson = images.length > 0 ? JSON.stringify(images) : null;
        const isActive = Boolean(room?.is_active !== false);
        const extraBedAllowed = room?.extra_bed_allowed !== undefined && room?.extra_bed_allowed !== null ? Number(room.extra_bed_allowed) : 0;
        const extraBedFee = room?.extra_bed_fee !== undefined && room?.extra_bed_fee !== null && String(room.extra_bed_fee) !== '' ? Number(room.extra_bed_fee) : null;

        return {
          id: room?.id ? parseInt(String(room.id)) : null,
          name,
          category,
          description,
          pricePerNight: pricePerNight.toFixed(2),
          currency,
          maxGuests,
          inventoryCount,
          minStayNights,
          maxStayNights,
          imagesJson,
          isActive,
          extraBedAllowed,
          extraBedFee: extraBedFee !== null ? extraBedFee.toFixed(2) : null,
        };
      })
      .filter((r) => r.name !== '' && r.pricePerNight !== null && r.currency !== null);

    const roomsToInsert = roomsToSave
      .filter((r) => !r.id) // New rooms without ID
      .map((r) => ({
        organizationId: organization.id,
        name: r.name,
        category: r.category,
        description: r.description,
        pricePerNight: r.pricePerNight,
        currency: r.currency,
        maxGuests: r.maxGuests,
        inventoryCount: r.inventoryCount,
        minStayNights: r.minStayNights,
        maxStayNights: r.maxStayNights,
        imagesJson: r.imagesJson,
        isActive: r.isActive,
        extraBedAllowed: r.extraBedAllowed,
        extraBedFee: r.extraBedFee,
      }));

    const roomsToUpdate = roomsToSave.filter((r) => r.id); // Existing rooms with ID

    // Update existing rooms
    for (const room of roomsToUpdate) {
      await db
        .update(roomTypesSchema)
        .set({
          name: room.name,
          category: room.category,
          description: room.description,
          pricePerNight: room.pricePerNight,
          currency: room.currency,
          maxGuests: room.maxGuests,
          inventoryCount: room.inventoryCount,
          minStayNights: room.minStayNights,
          maxStayNights: room.maxStayNights,
          imagesJson: room.imagesJson,
          isActive: room.isActive,
          extraBedAllowed: room.extraBedAllowed,
          extraBedFee: room.extraBedFee,
        })
        .where(eq(roomTypesSchema.id, room.id!));
    }

    // Insert new rooms
    if (roomsToInsert.length > 0) {
      await db.insert(roomTypesSchema).values(roomsToInsert);
    }

    // Delete rooms that are no longer in the list
    const incomingIds = new Set(
      roomsToSave.map((r) => r.id).filter((id): id is number => id !== null)
    );
    const roomsToDelete = existingRooms.filter((existing) => !incomingIds.has(existing.id));

    if (roomsToDelete.length > 0) {
      const idsToDelete = roomsToDelete.map((r) => r.id);
      await db
        .delete(roomTypesSchema)
        .where(inArray(roomTypesSchema.id, idsToDelete));
    }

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

export async function loadRoomTypes() {
  try {
    // Get organization
    const organization = await getOrganization();
    if (!organization) {
      return { success: true, data: [] };
    }
    console.log('[room-types.load] orgId=', organization.id);
    const rooms = await db
      .select()
      .from(roomTypesSchema)
      .where(eq(roomTypesSchema.organizationId, organization.id));
    console.log('[room-types.load] rows=', rooms.length);
    
    // Transform DB format to form format
    const transformed = rooms.map((r) => ({
      id: r.id,
      name: r.name ?? '',
      category: r.category || '',
      description: r.description || '',
      price_per_night: parseFloat(r.pricePerNight),
      currency: r.currency || 'GBP',
      max_guests: r.maxGuests,
      inventory_count: r.inventoryCount,
      min_stay_nights: r.minStayNights ?? undefined,
      max_stay_nights: r.maxStayNights ?? undefined,
      images: r.imagesJson ? JSON.parse(r.imagesJson) : [],
      is_active: Boolean(r.isActive),
      extra_bed_allowed: r.extraBedAllowed ?? 0,
      extra_bed_fee: r.extraBedFee ? parseFloat(r.extraBedFee) : undefined,
    }));
    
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

