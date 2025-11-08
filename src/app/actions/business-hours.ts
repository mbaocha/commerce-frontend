'use server';

import { eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { businessHoursSchema } from '@/models/Schema';
import { getOrganization } from '@/utils/organization';

export async function saveBusinessHours(businessHours: any[]) {
  try {
    const organization = await getOrganization();

    // Delete existing business hours
    await db
      .delete(businessHoursSchema)
      .where(eq(businessHoursSchema.organizationId, organization.id));

    // Insert new business hours
    if (businessHours && businessHours.length > 0) {
      const hoursToInsert = businessHours.map((hours: any) => ({
        organizationId: organization.id,
        dayOfWeek: hours.dayOfWeek,
        isOpen: hours.isOpen,
        startTime: hours.startTime,
        endTime: hours.endTime,
      }));

      await db.insert(businessHoursSchema).values(hoursToInsert);
    }

    return {
      success: true,
      message: 'Business hours saved successfully',
    };
  } catch (error) {
    console.error('Error saving business hours:', error);
    return {
      success: false,
      error: 'Failed to save business hours',
    };
  }
}

export async function loadBusinessHours() {
  try {
    const organization = await getOrganization();

    const businessHours = await db
      .select()
      .from(businessHoursSchema)
      .where(eq(businessHoursSchema.organizationId, organization.id));

    return {
      success: true,
      data: businessHours,
    };
  } catch (error) {
    console.error('Error loading business hours:', error);
    return {
      success: false,
      error: 'Failed to load business hours',
    };
  }
}
