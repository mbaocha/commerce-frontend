'use server';

import { auth } from '@clerk/nextjs/server';
import { eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
// TODO: bookingRulesSchema has been migrated to availability_settings
// import { bookingRulesSchema, organizationsSchema } from '@/models/Schema';
import { organizationsSchema } from '@/models/Schema';

export async function saveBookingRules(_bookingRules: any) {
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

    // TODO: bookingRulesSchema has been migrated to availability_settings
    // Booking rules are now stored in availability_settings.config.booking_rules
    // This function is deprecated and should use availability_settings instead
    throw new Error('This function is deprecated. Use availability_settings instead.');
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

    // TODO: bookingRulesSchema has been migrated to availability_settings
    // Booking rules are now stored in availability_settings.config.booking_rules
    // This function is deprecated and should use availability_settings instead
    return {
      success: true,
      data: null,
    };
  } catch (error) {
    console.error('Error loading booking rules:', error);
    return {
      success: false,
      error: 'Failed to load booking rules',
    };
  }
}
