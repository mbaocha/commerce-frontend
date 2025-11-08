/**
 * Availability Settings Service
 *
 * Provides CRUD operations for availability_settings table using Drizzle ORM.
 * Handles atomic updates and partial JSON merges using Postgres's jsonb_set.
 */

import { randomUUID } from 'node:crypto';

import { eq, sql } from 'drizzle-orm';

import { defaultConfig } from '@/config/defaults';
import { db } from '@/libs/DB';
import { availabilitySettingsSchema } from '@/models/Schema';
import type { AvailabilityConfig, AvailabilitySettings } from '@/types/AvailabilitySettings';

/**
 * Get availability settings for an organization
 * Returns null if not found
 */
export async function getAvailabilitySettings(
  organizationId: number,
): Promise<AvailabilitySettings | null> {
  try {
    const [settings] = await db
      .select()
      .from(availabilitySettingsSchema)
      .where(eq(availabilitySettingsSchema.organizationId, organizationId))
      .limit(1);

    return settings || null;
  } catch (error) {
    console.error('Error getting availability settings:', error);
    throw new Error('Failed to get availability settings');
  }
}

/**
 * Save availability settings (insert or update)
 * Creates a new record if it doesn't exist, updates if it does
 */
export async function saveAvailabilitySettings(
  organizationId: number,
  config: AvailabilityConfig,
): Promise<AvailabilitySettings> {
  try {
    // Check if record exists
    const existing = await getAvailabilitySettings(organizationId);

    if (existing) {
      // Update existing record
      await db
        .update(availabilitySettingsSchema)
        .set({
          config,
          updatedAt: new Date(),
        })
        .where(eq(availabilitySettingsSchema.organizationId, organizationId));

      // Fetch and return the updated record
      const updated = await getAvailabilitySettings(organizationId);
      if (!updated) {
        throw new Error('Failed to retrieve updated settings');
      }
      return updated;
    } else {
      // Insert new record
      const id = randomUUID();
      await db
        .insert(availabilitySettingsSchema)
        .values({
          id,
          organizationId,
          config,
        });

      // Fetch and return the inserted record
      const inserted = await getAvailabilitySettings(organizationId);
      if (!inserted) {
        throw new Error('Failed to retrieve inserted settings');
      }
      return inserted;
    }
  } catch (error) {
    console.error('Error saving availability settings:', error);
    throw new Error('Failed to save availability settings');
  }
}

/**
 * Partially update a single section of the availability config
 * Uses Postgres's jsonb_set for atomic updates without overwriting other sections
 *
 * @param organizationId - The organization ID
 * @param sectionKey - The key in the config object ('business_hours', 'booking_rules', 'cancellation_rules', 'rescheduling_policy', 'hotel_settings')
 * @param sectionValue - The new value for that section
 */
export async function updateAvailabilitySection(
  organizationId: number,
  sectionKey: 'business_hours' | 'booking_rules' | 'cancellation_rules' | 'rescheduling_policy' | 'hotel_settings',
  sectionValue: AvailabilityConfig['business_hours'] | AvailabilityConfig['booking_rules'] | AvailabilityConfig['cancellation_rules'] | AvailabilityConfig['rescheduling_policy'] | AvailabilityConfig['hotel_settings'],
): Promise<AvailabilitySettings> {
  try {
    // Check if record exists
    const existing = await getAvailabilitySettings(organizationId);

    if (!existing) {
      // Create new record with default structure and the updated section
      const id = randomUUID();

      // Convert config defaults to AvailabilityConfig format
      const defaultAvailabilityConfig: AvailabilityConfig = {
        business_hours: defaultConfig.businessHours.map(h => ({
          dayOfWeek: h.dayOfWeek,
          isOpen: h.isOpen,
          startTime: h.startTime || '09:00',
          endTime: h.endTime || '17:00',
        })),
        booking_rules: {
          // Convert from form format to storage format (both in hours for consistency)
          earliestBookingHours: defaultConfig.bookingRules.earliestBookingUnit === 'days'
            ? defaultConfig.bookingRules.earliestBookingValue * 24
            : defaultConfig.bookingRules.earliestBookingValue,
          latestBookingHours: defaultConfig.bookingRules.latestBookingUnit === 'days'
            ? defaultConfig.bookingRules.latestBookingValue * 24
            : defaultConfig.bookingRules.latestBookingUnit === 'weeks'
              ? defaultConfig.bookingRules.latestBookingValue * 7 * 24
              : defaultConfig.bookingRules.latestBookingValue * 30 * 24, // months
        },
        cancellation_rules: {
          refundType: 'partial', // Default from form
          cancelBeforeHours: 24, // Default from form
          refundPercent: 50, // Default from form
        },
        rescheduling_policy: {
          type: 'always', // Default
        },
      };

      const newConfig: AvailabilityConfig = {
        ...defaultAvailabilityConfig,
        [sectionKey]: sectionValue,
      };

      await db
        .insert(availabilitySettingsSchema)
        .values({
          id,
          organizationId,
          config: newConfig,
        });

      // Fetch and return the inserted record
      const inserted = await getAvailabilitySettings(organizationId);
      if (!inserted) {
        throw new Error('Failed to retrieve inserted settings');
      }
      return inserted;
    }

    // Use Postgres's jsonb_set to update only the specific section
    // jsonb_set(target, path, new_value, create_missing)
    // The path format is an array like '{sectionKey}'
    const jsonValue = JSON.stringify(sectionValue);

    // For Postgres, we need to use jsonb_set with proper path array syntax
    // Escape single quotes in JSON value for SQL safety
    const escapedJsonValue = jsonValue.replace(/'/g, '\'\'');

    // Execute raw SQL for jsonb_set operation (Postgres syntax)
    // jsonb_set(target, path, new_value, create_missing)
    // Path is an array: '{sectionKey}' becomes ['sectionKey']
    await db.execute(sql.raw(
      `UPDATE availability_settings
       SET 
         config = jsonb_set(config, '{${sectionKey}}', '${escapedJsonValue}'::jsonb, true),
         updated_at = CURRENT_TIMESTAMP
       WHERE organization_id = ${organizationId}`,
    ));

    // Fetch and return the updated record
    const updated = await getAvailabilitySettings(organizationId);
    if (!updated) {
      throw new Error('Failed to retrieve updated settings');
    }

    return updated;
  } catch (error) {
    console.error(`Error updating availability section ${sectionKey}:`, error);
    throw new Error(`Failed to update ${sectionKey}`);
  }
}
