'use server';

import { auth } from '@clerk/nextjs/server';
import { eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { holidaysSchema, organizationsSchema } from '@/models/Schema';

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

    // Insert new holidays (deduplicate first)
    if (holidays && holidays.length > 0) {
      // Deduplicate holidays by date and notes before inserting
      const seen = new Set<string>();
      const uniqueHolidays = holidays.filter((holiday: any) => {
        const key = `${holiday.date}-${holiday.notes || ''}`;
        if (seen.has(key)) {
          return false;
        }
        seen.add(key);
        return true;
      });

      const holidaysToInsert = uniqueHolidays.map((holiday: any) => ({
        organizationId: organization.id,
        date: holiday.date,
        notes: holiday.notes,
      }));

      await db.insert(holidaysSchema).values(holidaysToInsert);
      console.log(`Inserted ${holidaysToInsert.length} holidays (${holidays.length - uniqueHolidays.length} duplicates removed)`);
    }

    return {
      success: true,
      message: 'Holidays saved successfully',
    };
  } catch (error) {
    console.error('Error saving holidays:', error);
    return {
      success: false,
      error: 'Failed to save holidays',
    };
  }
}

export async function loadHolidays() {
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
        data: [],
      };
    }

    const holidays = await db
      .select()
      .from(holidaysSchema)
      .where(eq(holidaysSchema.organizationId, organization.id));

    // Deduplicate holidays by date and notes (keep the first occurrence)
    const seen = new Set<string>();
    const uniqueHolidays = holidays.filter((holiday) => {
      const key = `${holiday.date}-${holiday.notes || ''}`;
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });

    return {
      success: true,
      data: uniqueHolidays,
    };
  } catch (error) {
    console.error('Error loading holidays:', error);
    return {
      success: false,
      error: 'Failed to load holidays',
    };
  }
}
