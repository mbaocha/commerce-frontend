'use server';

import { auth } from '@clerk/nextjs/server';
import { eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { organizationsSchema, holidaysSchema } from '@/models/Schema';

export async function saveHolidays(holidays: any[]) {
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

    // Delete existing holidays
    await db
      .delete(holidaysSchema)
      .where(eq(holidaysSchema.organizationId, organization.id));

    // Insert new holidays
    if (holidays && holidays.length > 0) {
      const holidaysToInsert = holidays.map((holiday: any) => ({
        organizationId: organization.id,
        date: holiday.date,
        notes: holiday.notes,
      }));

      await db.insert(holidaysSchema).values(holidaysToInsert);
      console.log(`Inserted ${holidaysToInsert.length} holidays`);
    }

    return {
      success: true,
      message: 'Holidays saved successfully'
    };
  } catch (error) {
    console.error('Error saving holidays:', error);
    return {
      success: false,
      error: 'Failed to save holidays'
    };
  }
}

export async function loadHolidays() {
  console.log('loadHolidays server action called');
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

    const holidays = await db
      .select()
      .from(holidaysSchema)
      .where(eq(holidaysSchema.organizationId, organization.id));

    console.log('loadHolidays result:', { success: true, data: holidays });
    return {
      success: true,
      data: holidays
    };
  } catch (error) {
    console.error('Error loading holidays:', error);
    return {
      success: false,
      error: 'Failed to load holidays'
    };
  }
}

