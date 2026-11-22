/**
 * TypeScript types for Availability Settings
 * Consolidated configuration structure stored in JSON column
 * Supports both general businesses and hotels
 */

export type BusinessHour = {
  dayOfWeek: number; // 0=Sunday, 1=Monday, ..., 6=Saturday
  isOpen: boolean;
  startTime: string; // HH:mm format
  endTime: string; // HH:mm format
};

export type BookingRules = {
  earliestBookingHours: number;
  latestBookingHours: number; // Changed from latestBookingDays for consistency
};

export type CancellationRules = {
  refundType: 'free' | 'partial' | 'none';
  cancelBeforeHours: number;
  refundPercent: number; // 0-100
};

export type ReschedulingPolicy = {
  type: 'always' | 'allowed_until' | 'not_allowed';
  rescheduleBeforeHours?: number; // Required for 'allowed_until' and 'not_allowed'
};

export type GuestRequirements = {
  requirementLevel: 'none' | 'primary_on_checkin' | 'all_on_checkin';
  allowedTypes: Array<'passport' | 'national_id' | 'driver_license' | 'voter_id' | 'other'>;
  captureMode: 'number_only' | 'number_and_type';
  requireVerificationCheckbox: boolean;
  allowIdNotes: boolean;
  // Date of Birth collection settings
  collectDobForPrimary: boolean;
  collectDobForOtherAdults: boolean;
  collectDobForMinors: boolean;
  // Address collection settings
  collectAddressForPrimary: boolean;
};

export type ServicePaymentSettings = {
  serviceBookingHoldMinutes: number;
};

export type HotelSettings = {
  checkInTime: string; // HH:mm format
  checkOutTime: string; // HH:mm format
  blackoutDates: Array<{
    dateFrom: string; // YYYY-MM-DD
    dateTo?: string | null; // YYYY-MM-DD
    notes?: string;
  }>;
  cancellationPolicy?: {
    refundType: 'free' | 'partial' | 'none';
    cancelBeforeHours?: number;
    refundPercent?: number;
  };
  guestRequirements?: GuestRequirements;
};

export type AvailabilityConfig = {
  // Common fields (all businesses)
  business_hours: BusinessHour[];
  booking_rules: BookingRules;
  cancellation_rules: CancellationRules;
  rescheduling_policy: ReschedulingPolicy;

  // Service payment settings (optional — applies to payment-required service bookings)
  service_payment_settings?: ServicePaymentSettings;

  // Hotel-specific fields (optional, only for hotels)
  hotel_settings?: HotelSettings;
};

export type AvailabilitySettings = {
  id: string; // UUID
  organizationId: number; // Foreign key to organizations.id
  config: AvailabilityConfig;
  createdAt: Date;
  updatedAt: Date;
};
