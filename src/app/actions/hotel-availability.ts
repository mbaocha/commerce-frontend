'use server';

import { eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { hotelAvailabilitySchema } from '@/models/Schema';
import { getOrganization } from '@/utils/organization';

export async function saveHotelAvailability(payload: any) {
  try {
    const org = await getOrganization();
    const existing = await db
      .select()
      .from(hotelAvailabilitySchema)
      .where(eq(hotelAvailabilitySchema.organizationId, org.id));

    const json = JSON.stringify(payload);
    if (existing.length === 0) {
      await db.insert(hotelAvailabilitySchema).values({ organizationId: org.id, rulesJson: json });
    } else {
      await db
        .update(hotelAvailabilitySchema)
        .set({ rulesJson: json })
        .where(eq(hotelAvailabilitySchema.organizationId, org.id));
    }
    return { success: true };
  } catch (error) {
    console.error('[hotel-availability.save] error:', error);
    return { success: false, error: 'Failed to save hotel availability' };
  }
}

export async function loadHotelAvailability() {
  try {
    const org = await getOrganization();
    const rows = await db
      .select()
      .from(hotelAvailabilitySchema)
      .where(eq(hotelAvailabilitySchema.organizationId, org.id));
    if (rows.length === 0) return { success: true, data: null };
    const parsed = rows[0]?.rulesJson ? JSON.parse(rows[0].rulesJson) : null;
    return { success: true, data: parsed };
  } catch (error) {
    console.error('[hotel-availability.load] error:', error);
    return { success: false, error: 'Failed to load hotel availability' };
  }
}


