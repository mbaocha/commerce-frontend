'use server';

import {
  resolveServiceBookingHoldMinutes,
  validateServiceBookingHoldMinutesForAdmin,
} from '@/libs/validation/servicePaymentSettings';
import {
  buildDefaultAvailabilityConfig,
  getAvailabilitySettings,
  saveAvailabilitySettings,
} from '@/services/availabilitySettings';
import type { AvailabilityConfig } from '@/types/AvailabilitySettings';
import { getOrganization } from '@/utils/organization';

/**
 * Check if hotel_settings exists for the organization
 * This is a lightweight check for client components
 */
export async function hasHotelSettings() {
  try {
    const org = await getOrganization();
    if (!org) {
      return { success: true, hasHotelSettings: false };
    }

    const settings = await getAvailabilitySettings(org.id);
    const hasHotelSettings = settings?.config?.hotel_settings !== undefined;

    return { success: true, hasHotelSettings };
  } catch (error) {
    console.error('[availability-settings.hasHotelSettings] error:', error);
    return { success: false, hasHotelSettings: false };
  }
}

/**
 * Transform form booking rules to availability settings format
 */
function transformBookingRules(formRules: {
  earliestBookingValue: number;
  earliestBookingUnit: 'hours' | 'days';
  latestBookingValue: number;
  latestBookingUnit: 'days' | 'weeks' | 'months';
}): AvailabilityConfig['booking_rules'] {
  // Convert earliest booking to hours
  const earliestBookingHours = formRules.earliestBookingUnit === 'hours'
    ? formRules.earliestBookingValue
    : formRules.earliestBookingValue * 24;

  // Convert latest booking to hours for consistency
  let latestBookingHours: number;
  if (formRules.latestBookingUnit === 'days') {
    latestBookingHours = formRules.latestBookingValue * 24;
  } else if (formRules.latestBookingUnit === 'weeks') {
    latestBookingHours = formRules.latestBookingValue * 7 * 24; // weeks to hours
  } else { // months
    latestBookingHours = formRules.latestBookingValue * 30 * 24; // months to hours (30 days per month)
  }

  return {
    earliestBookingHours,
    latestBookingHours,
  };
}

/**
 * Transform form cancellation rules to availability settings format
 */
function transformCancellationRules(formRules: {
  policy: 'free' | 'partial' | 'none';
  timeLimit: number;
  refundPercentage: number;
}): AvailabilityConfig['cancellation_rules'] {
  return {
    refundType: formRules.policy === 'free' ? 'free' : formRules.policy === 'partial' ? 'partial' : 'none',
    cancelBeforeHours: formRules.timeLimit,
    refundPercent: formRules.refundPercentage,
  };
}

/**
 * Transform form rescheduling policy to availability settings format
 */
function transformReschedulingPolicy(formPolicy: {
  reschedulingPolicy: 'allowed' | 'timeLimit' | 'notAllowed';
  reschedulingTimeLimit: number;
}): AvailabilityConfig['rescheduling_policy'] {
  if (formPolicy.reschedulingPolicy === 'allowed') {
    return { type: 'always' };
  }
  if (formPolicy.reschedulingPolicy === 'notAllowed') {
    return {
      type: 'not_allowed',
      rescheduleBeforeHours: formPolicy.reschedulingTimeLimit,
    };
  }
  // timeLimit
  return {
    type: 'allowed_until',
    rescheduleBeforeHours: formPolicy.reschedulingTimeLimit,
  };
}

function transformBusinessHours(formHours: Array<{
  dayOfWeek: number;
  isOpen: boolean;
  startTime: string;
  endTime: string;
}>): AvailabilityConfig['business_hours'] {
  return formHours.map(h => ({
    dayOfWeek: h.dayOfWeek,
    isOpen: h.isOpen,
    startTime: h.startTime,
    endTime: h.endTime,
  }));
}

/**
 * Save availability settings (consolidated - general businesses)
 */
export async function saveAvailabilitySettingsAction(config: {
  businessHours: Array<{
    dayOfWeek: number;
    isOpen: boolean;
    startTime: string;
    endTime: string;
  }>;
  bookingRules: {
    earliestBookingValue: number;
    earliestBookingUnit: 'hours' | 'days';
    latestBookingValue: number;
    latestBookingUnit: 'days' | 'weeks' | 'months';
  };
  cancellationRules: {
    policy: 'free' | 'partial' | 'none';
    timeLimit: number;
    refundPercentage: number;
    reschedulingPolicy: 'allowed' | 'timeLimit' | 'notAllowed';
    reschedulingTimeLimit: number;
  };
  hotelSettings?: {
    checkInTime: string;
    checkOutTime: string;
    blackoutDates: Array<{
      dateFrom: string;
      dateTo?: string | null;
      notes?: string;
    }>;
  };
  servicePaymentSettings?: {
    serviceBookingHoldMinutes: number;
  };
}) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return {
        success: false,
        error: 'Organization not found',
      };
    }

    // Merge with existing config so unrelated sections are preserved
    const existing = await getAvailabilitySettings(organization.id);
    const existingConfig = existing?.config ?? buildDefaultAvailabilityConfig();

    let servicePaymentSettings = existingConfig.service_payment_settings;
    if (config.servicePaymentSettings !== undefined) {
      const validated = validateServiceBookingHoldMinutesForAdmin(
        config.servicePaymentSettings.serviceBookingHoldMinutes,
      );
      if (!validated.ok) {
        return {
          success: false,
          error: validated.error,
        };
      }
      servicePaymentSettings = {
        serviceBookingHoldMinutes: validated.value,
      };
    }

    const availabilityConfig: AvailabilityConfig = {
      ...existingConfig,
      business_hours: transformBusinessHours(config.businessHours),
      booking_rules: transformBookingRules(config.bookingRules),
      cancellation_rules: transformCancellationRules(config.cancellationRules),
      rescheduling_policy: transformReschedulingPolicy({
        reschedulingPolicy: config.cancellationRules.reschedulingPolicy,
        reschedulingTimeLimit: config.cancellationRules.reschedulingTimeLimit,
      }),
      service_payment_settings: servicePaymentSettings,
    };

    // Add hotel settings if provided
    if (config.hotelSettings) {
      availabilityConfig.hotel_settings = {
        checkInTime: config.hotelSettings.checkInTime,
        checkOutTime: config.hotelSettings.checkOutTime,
        blackoutDates: config.hotelSettings.blackoutDates.map(bd => ({
          dateFrom: bd.dateFrom,
          dateTo: bd.dateTo || null,
          notes: bd.notes,
        })),
      };
    }

    // Save using the new consolidated service
    await saveAvailabilitySettings(organization.id, availabilityConfig);

    return {
      success: true,
      message: 'Availability settings saved successfully',
    };
  } catch (error) {
    console.error('Error saving availability settings:', error);
    return {
      success: false,
      error: 'Failed to save availability settings',
    };
  }
}

/**
 * Load availability settings action
 * Converts storage format to form format for general availability
 */
export async function loadAvailabilitySettingsAction() {
  try {
    const org = await getOrganization();
    if (!org) {
      return { success: true, data: null };
    }

    const settings = await getAvailabilitySettings(org.id);

    if (!settings) {
      return { success: true, data: null };
    }

    const config = settings.config;

    // Transform booking rules from hours to form format with units
    const earliestBookingHours = config.booking_rules.earliestBookingHours;
    const latestBookingHours = config.booking_rules.latestBookingHours;

    // Determine earliest booking unit (hours or days)
    const earliestBookingValue = earliestBookingHours < 24
      ? earliestBookingHours
      : Math.round(earliestBookingHours / 24);
    const earliestBookingUnit: 'hours' | 'days' = earliestBookingHours < 24 ? 'hours' : 'days';

    // Determine latest booking unit (days, weeks, or months)
    let latestBookingValue: number;
    let latestBookingUnit: 'days' | 'weeks' | 'months';
    const latestBookingDays = latestBookingHours / 24;
    if (latestBookingDays < 7) {
      latestBookingValue = Math.round(latestBookingDays);
      latestBookingUnit = 'days';
    } else if (latestBookingDays < 30) {
      latestBookingValue = Math.round(latestBookingDays / 7);
      latestBookingUnit = 'weeks';
    } else {
      latestBookingValue = Math.round(latestBookingDays / 30);
      latestBookingUnit = 'months';
    }

    // Transform cancellation rules from storage format to form format
    const cancellationRules = {
      policy: config.cancellation_rules.refundType as 'free' | 'partial' | 'none',
      timeLimit: config.cancellation_rules.cancelBeforeHours,
      refundPercentage: config.cancellation_rules.refundPercent,
      reschedulingPolicy: config.rescheduling_policy.type === 'always'
        ? 'allowed' as const
        : config.rescheduling_policy.type === 'not_allowed'
          ? 'notAllowed' as const
          : 'timeLimit' as const,
      reschedulingTimeLimit: config.rescheduling_policy.rescheduleBeforeHours || 4,
    };

    // Transform business hours (structure is the same, just need to ensure camelCase)
    const businessHours = config.business_hours.map(h => ({
      dayOfWeek: h.dayOfWeek,
      isOpen: h.isOpen,
      startTime: h.startTime,
      endTime: h.endTime,
    }));

    return {
      success: true,
      data: {
        businessHours,
        bookingRules: {
          earliestBookingValue,
          earliestBookingUnit,
          latestBookingValue,
          latestBookingUnit,
        },
        cancellationRules,
        servicePaymentSettings: {
          serviceBookingHoldMinutes: resolveServiceBookingHoldMinutes(config),
        },
      },
    };
  } catch (error) {
    console.error('[availability-settings.loadAvailabilitySettingsAction] error:', error);
    return { success: false, error: 'Failed to load availability settings' };
  }
}

/**
 * Load hotel availability settings action
 * Converts storage format to form format for hotel availability
 */
export async function loadHotelAvailabilityAction() {
  try {
    const org = await getOrganization();
    if (!org) {
      return { success: true, data: null };
    }

    const settings = await getAvailabilitySettings(org.id);

    if (!settings || !settings.config.hotel_settings) {
      return { success: true, data: null };
    }

    const config = settings.config;
    const hotelSettings = config.hotel_settings;

    if (!hotelSettings) {
      return { success: true, data: null };
    }

    // Transform storage format to form format
    return {
      success: true,
      data: {
        checkInTime: hotelSettings.checkInTime,
        checkOutTime: hotelSettings.checkOutTime,
        bookingLimits: {
          earliestBookingHours: config.booking_rules.earliestBookingHours,
          latestBookingDays: Math.round(config.booking_rules.latestBookingHours / 24),
        },
        blackoutDates: hotelSettings.blackoutDates.map(bd => ({
          dateFrom: bd.dateFrom,
          dateTo: bd.dateTo || null,
          notes: bd.notes,
        })),
        cancellationPolicy: {
          refundType: config.cancellation_rules.refundType,
          cancelBeforeHours: config.cancellation_rules.cancelBeforeHours,
          refundPercent: config.cancellation_rules.refundPercent,
        },
        reschedulingPolicy: {
          type: config.rescheduling_policy.type === 'always' ? 'always' as const : 'allowed_until' as const,
          rescheduleBeforeHours: config.rescheduling_policy.rescheduleBeforeHours,
        },
      },
    };
  } catch (error) {
    console.error('[availability-settings.loadHotelAvailabilityAction] error:', error);
    return { success: false, error: 'Failed to load hotel availability' };
  }
}

/**
 * Save hotel availability settings action
 * Used by HotelAvailabilityForm
 */
export async function saveHotelAvailabilityAction(payload: {
  checkInTime: string;
  checkOutTime: string;
  bookingLimits: {
    earliestBookingHours: number;
    latestBookingDays: number;
  };
  blackoutDates: Array<{
    dateFrom: string;
    dateTo?: string | null;
    notes?: string;
  }>;
  cancellationPolicy: {
    refundType: 'free' | 'partial' | 'none';
    cancelBeforeHours?: number;
    refundPercent?: number;
  };
  reschedulingPolicy: {
    type: 'always' | 'allowed_until';
    rescheduleBeforeHours?: number;
  };
}) {
  try {
    const org = await getOrganization();
    if (!org) {
      return { success: false, error: 'Organization not found' };
    }

    // Get existing settings or create defaults
    const existing = await getAvailabilitySettings(org.id);

    // Build the availability config with hotel settings
    const availabilityConfig: AvailabilityConfig = {
      // Preserve existing common fields or use defaults
      business_hours: existing?.config.business_hours || [],
      booking_rules: {
        earliestBookingHours: payload.bookingLimits.earliestBookingHours,
        latestBookingHours: payload.bookingLimits.latestBookingDays * 24, // Convert days to hours for consistency
      },
      cancellation_rules: {
        refundType: payload.cancellationPolicy.refundType,
        cancelBeforeHours: payload.cancellationPolicy.cancelBeforeHours || 24,
        refundPercent: payload.cancellationPolicy.refundPercent || 0,
      },
      rescheduling_policy: {
        type: payload.reschedulingPolicy.type === 'always' ? 'always' : 'allowed_until',
        rescheduleBeforeHours: payload.reschedulingPolicy.rescheduleBeforeHours,
      },
      hotel_settings: {
        checkInTime: payload.checkInTime,
        checkOutTime: payload.checkOutTime,
        blackoutDates: payload.blackoutDates.map(bd => ({
          dateFrom: bd.dateFrom,
          dateTo: bd.dateTo || null,
          notes: bd.notes,
        })),
        // Preserve existing guestRequirements if any
        guestRequirements: existing?.config.hotel_settings?.guestRequirements,
      },
    };

    await saveAvailabilitySettings(org.id, availabilityConfig);

    return { success: true };
  } catch (error) {
    console.error('[availability-settings.saveHotelAvailability] error:', error);
    return { success: false, error: 'Failed to save hotel availability' };
  }
}
