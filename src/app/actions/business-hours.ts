'use server';

import { auth } from '@clerk/nextjs/server';
import { eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { organizationsSchema, businessHoursSchema } from '@/models/Schema';

export async function saveBusinessHours(businessHours: any[]) {
  console.log('saveBusinessHours server action called');
  try {
    const { userId } = await auth();
    if (!userId) {
      throw new Error('Unauthorized');
    }

    // Get organization ID
    const [organization] = await db
      .select()
      .from(organizationsSchema)
      .where(eq(organizationsSchema.userId, userId))
      .limit(1);

    if (!organization) {
      throw new Error('Organization not found');
    }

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
      console.log(`Inserted ${hoursToInsert.length} business hours`);
    }

    return {
      success: true,
      message: 'Business hours saved successfully'
    };
  } catch (error) {
    console.error('Error saving business hours:', error);
    return {
      success: false,
      error: 'Failed to save business hours'
    };
  }
}

export async function loadBusinessHours() {
  console.log('loadBusinessHours server action called');
  try {
    const { userId } = await auth();
    if (!userId) {
      throw new Error('Unauthorized');
    }

    // Get organization ID
    const [organization] = await db
      .select()
      .from(organizationsSchema)
      .where(eq(organizationsSchema.userId, userId))
      .limit(1);

    if (!organization) {
      return {
        success: true,
        data: []
      };
    }

    const businessHours = await db
      .select()
      .from(businessHoursSchema)
      .where(eq(businessHoursSchema.organizationId, organization.id));

    console.log('loadBusinessHours result:', { success: true, data: businessHours });
    return {
      success: true,
      data: businessHours
    };
  } catch (error) {
    console.error('Error loading business hours:', error);
    return {
      success: false,
      error: 'Failed to load business hours'
    };
  }
}

