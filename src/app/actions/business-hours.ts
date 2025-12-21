'use server';

// TODO: businessHoursSchema has been migrated to availability_settings
// Business hours are now stored in availability_settings.config.business_hours
// import { db } from '@/libs/DB';
// import { businessHoursSchema } from '@/models/Schema';
// import { getOrganization } from '@/utils/organization';

export async function saveBusinessHours(_businessHours: any[]) {
  // TODO: businessHoursSchema has been migrated to availability_settings
  // Business hours are now stored in availability_settings.config.business_hours
  // This function is deprecated and should use availability_settings instead
  throw new Error('This function is deprecated. Use availability_settings instead.');
}

export async function loadBusinessHours() {
  // TODO: businessHoursSchema has been migrated to availability_settings
  // Business hours are now stored in availability_settings.config.business_hours
  // This function is deprecated and should use availability_settings instead
  return {
    success: true,
    data: [],
  };
}
