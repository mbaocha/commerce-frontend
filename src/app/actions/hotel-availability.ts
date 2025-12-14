'use server';

import { getAvailabilitySettings, saveAvailabilitySettings } from '@/services/availabilitySettings';
import type { AvailabilityConfig } from '@/types/AvailabilitySettings';
import { getOrganization } from '@/utils/organization';

// HotelAvailabilityData is the form format (snake_case)
type HotelAvailabilityData = {
  check_in_time: string;
  check_out_time: string;
  booking_limits: {
    earliest_booking_hours: number;
    latest_booking_days: number;
  };
  blackout_dates: Array<{ date_from: string; date_to?: string | null; notes?: string }>;
  cancellation_policy: {
    refund_type: 'free' | 'partial' | 'none';
    cancel_before_hours?: number;
    refund_percent?: number;
  };
  rescheduling_policy: {
    type: 'always' | 'allowed_until';
    reschedule_before_hours?: number;
  };
};

/**
 * Save hotel availability settings
 * Converts form format to storage format and saves to availability_settings table
 */
export async function saveHotelAvailability(payload: HotelAvailabilityData) {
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
        earliestBookingHours: payload.booking_limits.earliest_booking_hours,
        latestBookingHours: payload.booking_limits.latest_booking_days * 24, // Convert days to hours for consistency
      },
      cancellation_rules: {
        refundType: payload.cancellation_policy.refund_type,
        cancelBeforeHours: payload.cancellation_policy.cancel_before_hours || 24,
        refundPercent: payload.cancellation_policy.refund_percent || 0,
      },
      rescheduling_policy: {
        type: payload.rescheduling_policy.type === 'always' ? 'always' : 'allowed_until',
        rescheduleBeforeHours: payload.rescheduling_policy.reschedule_before_hours,
      },
      hotel_settings: {
        checkInTime: payload.check_in_time,
        checkOutTime: payload.check_out_time,
        blackoutDates: payload.blackout_dates.map(bd => ({
          dateFrom: bd.date_from,
          dateTo: bd.date_to || null,
          notes: bd.notes,
        })),
      },
    };

    await saveAvailabilitySettings(org.id, availabilityConfig);

    return { success: true };
  } catch (error) {
    console.error('[hotel-availability.save] error:', error);
    return { success: false, error: 'Failed to save hotel availability' };
  }
}

/**
 * Load hotel availability settings
 * Converts storage format to form format
 */
export async function loadHotelAvailability() {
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
    const formData: HotelAvailabilityData = {
      check_in_time: hotelSettings.checkInTime,
      check_out_time: hotelSettings.checkOutTime,
      booking_limits: {
        earliest_booking_hours: config.booking_rules.earliestBookingHours,
        latest_booking_days: config.booking_rules.latestBookingHours / 24, // Convert hours back to days for API
      },
      blackout_dates: hotelSettings.blackoutDates.map(bd => ({
        date_from: bd.dateFrom,
        date_to: bd.dateTo || null,
        notes: bd.notes,
      })),
      cancellation_policy: {
        refund_type: config.cancellation_rules.refundType,
        cancel_before_hours: config.cancellation_rules.cancelBeforeHours,
        refund_percent: config.cancellation_rules.refundPercent,
      },
      rescheduling_policy: {
        type: config.rescheduling_policy.type === 'always' ? 'always' : 'allowed_until',
        reschedule_before_hours: config.rescheduling_policy.rescheduleBeforeHours,
      },
    };

    return { success: true, data: formData };
  } catch (error) {
    console.error('[hotel-availability.load] error:', error);
    return { success: false, error: 'Failed to load hotel availability' };
  }
}
