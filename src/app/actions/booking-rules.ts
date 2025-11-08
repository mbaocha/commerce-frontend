'use server';

import { auth } from '@clerk/nextjs/server';
import { eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { bookingRulesSchema, organizationsSchema } from '@/models/Schema';

export async function saveBookingRules(bookingRules: any) {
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

    // Check if booking rules already exist
    const existingRules = await db
      .select()
      .from(bookingRulesSchema)
      .where(eq(bookingRulesSchema.organizationId, organization.id))
      .limit(1);

    if (existingRules.length > 0) {
      // Update existing booking rules
      await db
        .update(bookingRulesSchema)
        .set({
          earliestBookingValue: bookingRules.earliestBookingValue,
          earliestBookingUnit: bookingRules.earliestBookingUnit,
          latestBookingValue: bookingRules.latestBookingValue,
          latestBookingUnit: bookingRules.latestBookingUnit,
          updatedAt: new Date(),
        })
        .where(eq(bookingRulesSchema.organizationId, organization.id));
    } else {
      // Create new booking rules
      await db.insert(bookingRulesSchema).values({
        organizationId: organization.id,
        earliestBookingValue: bookingRules.earliestBookingValue,
        earliestBookingUnit: bookingRules.earliestBookingUnit,
        latestBookingValue: bookingRules.latestBookingValue,
        latestBookingUnit: bookingRules.latestBookingUnit,
      });
    }

    console.log('Booking rules saved successfully');
    return {
      success: true,
      message: 'Booking rules saved successfully',
    };
  } catch (error) {
    console.error('Error saving booking rules:', error);
    return {
      success: false,
      error: 'Failed to save booking rules',
    };
  }
}

export async function loadBookingRules() {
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
        data: null,
      };
    }

    const [bookingRules] = await db
      .select()
      .from(bookingRulesSchema)
      .where(eq(bookingRulesSchema.organizationId, organization.id))
      .limit(1);

    return {
      success: true,
      data: bookingRules || null,
    };
  } catch (error) {
    console.error('Error loading booking rules:', error);
    return {
      success: false,
      error: 'Failed to load booking rules',
    };
  }
}
