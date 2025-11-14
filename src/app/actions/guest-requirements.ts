'use server';

import { getAvailabilitySettings, saveAvailabilitySettings, updateAvailabilitySection } from '@/services/availabilitySettings';
import type { AvailabilityConfig, GuestRequirements } from '@/types/AvailabilitySettings';
import { getOrganization } from '@/utils/organization';

/**
 * Save guest requirements
 * Updates hotel_settings.guestRequirements in availability_settings table
 */
export async function saveGuestRequirements(guestRequirements: GuestRequirements) {
  try {
    const org = await getOrganization();
    if (!org) {
      return { success: false, error: 'Organization not found' };
    }

    // Get existing settings
    const existing = await getAvailabilitySettings(org.id);

    if (!existing || !existing.config.hotel_settings) {
      return {
        success: false,
        error: 'Hotel settings must be configured first. Please configure availability settings.',
      };
    }

    // Update hotel_settings with new guestRequirements
    const updatedHotelSettings = {
      ...existing.config.hotel_settings,
      guestRequirements,
    };

    // Use updateAvailabilitySection to update only hotel_settings
    await updateAvailabilitySection(org.id, 'hotel_settings', updatedHotelSettings);

    return { success: true };
  } catch (error) {
    console.error('[guest-requirements.save] error:', error);
    return { success: false, error: 'Failed to save guest requirements' };
  }
}

/**
 * Load guest requirements
 * Returns guestRequirements from hotel_settings if available, or null if not configured
 * Note: Default values are applied in the UI component, not here
 */
export async function loadGuestRequirements() {
  try {
    const org = await getOrganization();
    if (!org) {
      return { success: true, data: null };
    }

    const settings = await getAvailabilitySettings(org.id);

    if (!settings || !settings.config.hotel_settings) {
      return { success: true, data: null };
    }

    const guestRequirements = settings.config.hotel_settings.guestRequirements;

    return { success: true, data: guestRequirements || null };
  } catch (error) {
    console.error('[guest-requirements.load] error:', error);
    return { success: false, error: 'Failed to load guest requirements' };
  }
}

