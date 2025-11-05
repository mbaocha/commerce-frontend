'use server';

import { 
  getAvailabilitySettings, 
  saveAvailabilitySettings 
} from '@/services/availabilitySettings';
import { getOrganization } from '@/utils/organization';
import { AvailabilityConfig } from '@/types/AvailabilitySettings';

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

  // Convert latest booking to days
  let latestBookingDays = formRules.latestBookingValue;
  if (formRules.latestBookingUnit === 'weeks') {
    latestBookingDays = formRules.latestBookingValue * 7;
  } else if (formRules.latestBookingUnit === 'months') {
    latestBookingDays = formRules.latestBookingValue * 30; // Approximate
  }

  return {
    earliestBookingHours,
    latestBookingDays,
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
  let type: 'always' | 'allowed_until' | 'not_allowed';
  let rescheduleBeforeHours: number | undefined;

  if (formPolicy.reschedulingPolicy === 'allowed') {
    type = 'always';
  } else if (formPolicy.reschedulingPolicy === 'timeLimit') {
    type = 'allowed_until';
    rescheduleBeforeHours = formPolicy.reschedulingTimeLimit;
  } else {
    type = 'not_allowed';
    rescheduleBeforeHours = formPolicy.reschedulingTimeLimit;
  }

  return {
    type,
    rescheduleBeforeHours,
  };
}

/**
 * Transform form business hours to availability settings format
 */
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
}) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return {
        success: false,
        error: 'Organization not found',
      };
    }

    // Transform to availability settings format
    const availabilityConfig: AvailabilityConfig = {
      business_hours: transformBusinessHours(config.businessHours),
      booking_rules: transformBookingRules(config.bookingRules),
      cancellation_rules: transformCancellationRules(config.cancellationRules),
      rescheduling_policy: transformReschedulingPolicy({
        reschedulingPolicy: config.cancellationRules.reschedulingPolicy,
        reschedulingTimeLimit: config.cancellationRules.reschedulingTimeLimit,
      }),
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
 * Save hotel availability settings (consolidated into availability_settings)
 */
export async function saveHotelAvailabilityAction(config: {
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
    const organization = await getOrganization();
    if (!organization) {
      return {
        success: false,
        error: 'Organization not found',
      };
    }

    // Transform hotel data to unified format
    const availabilityConfig: AvailabilityConfig = {
      business_hours: [], // Hotels don't use business_hours, they use check-in/out times
      booking_rules: {
        earliestBookingHours: config.bookingLimits.earliestBookingHours,
        latestBookingDays: config.bookingLimits.latestBookingDays,
      },
      cancellation_rules: {
        refundType: config.cancellationPolicy.refundType,
        cancelBeforeHours: config.cancellationPolicy.cancelBeforeHours || 48,
        refundPercent: config.cancellationPolicy.refundPercent || 50,
      },
      rescheduling_policy: {
        type: config.reschedulingPolicy.type === 'always' ? 'always' : 'allowed_until',
        rescheduleBeforeHours: config.reschedulingPolicy.rescheduleBeforeHours,
      },
      hotel_settings: {
        checkInTime: config.checkInTime,
        checkOutTime: config.checkOutTime,
        blackoutDates: config.blackoutDates.map(bd => ({
          dateFrom: bd.dateFrom,
          dateTo: bd.dateTo || null,
          notes: bd.notes,
        })),
      },
    };

    await saveAvailabilitySettings(organization.id, availabilityConfig);

    return {
      success: true,
      message: 'Hotel availability settings saved successfully',
    };
  } catch (error) {
    console.error('Error saving hotel availability settings:', error);
    return {
      success: false,
      error: 'Failed to save hotel availability settings',
    };
  }
}

/**
 * Load availability settings
 */
export async function loadAvailabilitySettingsAction() {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return {
        success: true,
        data: null,
      };
    }

    const settings = await getAvailabilitySettings(organization.id);

    if (!settings) {
      return {
        success: true,
        data: null,
      };
    }

    // Transform back to form format
    const config = settings.config;
    
    // Transform booking rules back
    const bookingRules = {
      earliestBookingValue: Math.floor(config.booking_rules.earliestBookingHours / 24) >= 1 
        ? Math.floor(config.booking_rules.earliestBookingHours / 24)
        : config.booking_rules.earliestBookingHours,
      earliestBookingUnit: config.booking_rules.earliestBookingHours >= 24 ? 'days' : 'hours' as 'hours' | 'days',
      latestBookingValue: config.booking_rules.latestBookingDays,
      latestBookingUnit: 'days' as 'days' | 'weeks' | 'months',
    };

    // Transform cancellation rules back
    const cancellationRules = {
      policy: config.cancellation_rules.refundType as 'free' | 'partial' | 'none',
      timeLimit: config.cancellation_rules.cancelBeforeHours,
      refundPercentage: config.cancellation_rules.refundPercent,
      reschedulingPolicy: config.rescheduling_policy.type === 'always' 
        ? 'allowed' 
        : config.rescheduling_policy.type === 'allowed_until'
        ? 'timeLimit'
        : 'notAllowed',
      reschedulingTimeLimit: config.rescheduling_policy.rescheduleBeforeHours || 4,
    };

    return {
      success: true,
      data: {
        businessHours: config.business_hours,
        bookingRules,
        cancellationRules,
        hotelSettings: config.hotel_settings,
      },
    };
  } catch (error) {
    console.error('Error loading availability settings:', error);
    return {
      success: false,
      error: 'Failed to load availability settings',
    };
  }
}

/**
 * Load hotel availability settings (from consolidated availability_settings)
 */
export async function loadHotelAvailabilityAction() {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return {
        success: true,
        data: null,
      };
    }

    const settings = await getAvailabilitySettings(organization.id);

    if (!settings || !settings.config.hotel_settings) {
      return {
        success: true,
        data: null,
      };
    }

    const config = settings.config;

    return {
      success: true,
      data: {
        checkInTime: config.hotel_settings.checkInTime,
        checkOutTime: config.hotel_settings.checkOutTime,
        bookingLimits: {
          earliestBookingHours: config.booking_rules.earliestBookingHours,
          latestBookingDays: config.booking_rules.latestBookingDays,
        },
        blackoutDates: config.hotel_settings.blackoutDates.map(bd => ({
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
          type: config.rescheduling_policy.type === 'always' ? 'always' : 'allowed_until',
          rescheduleBeforeHours: config.rescheduling_policy.rescheduleBeforeHours,
        },
      },
    };
  } catch (error) {
    console.error('Error loading hotel availability settings:', error);
    return {
      success: false,
      error: 'Failed to load hotel availability settings',
    };
  }
}

