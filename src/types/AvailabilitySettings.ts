/**
 * TypeScript types for Availability Settings
 * Consolidated configuration structure stored in JSON column
 * Supports both general businesses and hotels
 */

export interface BusinessHour {
  dayOfWeek: number; // 0=Sunday, 1=Monday, ..., 6=Saturday
  isOpen: boolean;
  startTime: string; // HH:mm format
  endTime: string; // HH:mm format
}

export interface BookingRules {
  earliestBookingHours: number;
  latestBookingHours: number; // Changed from latestBookingDays for consistency
}

export interface CancellationRules {
  refundType: 'free' | 'partial' | 'none';
  cancelBeforeHours: number;
  refundPercent: number; // 0-100
}

export interface ReschedulingPolicy {
  type: 'always' | 'allowed_until' | 'not_allowed';
  rescheduleBeforeHours?: number; // Required for 'allowed_until' and 'not_allowed'
}

export interface HotelSettings {
  checkInTime: string; // HH:mm format
  checkOutTime: string; // HH:mm format
  blackoutDates: Array<{
    dateFrom: string; // YYYY-MM-DD
    dateTo?: string | null; // YYYY-MM-DD
    notes?: string;
  }>;
}

export interface AvailabilityConfig {
  // Common fields (all businesses)
  business_hours: BusinessHour[];
  booking_rules: BookingRules;
  cancellation_rules: CancellationRules;
  rescheduling_policy: ReschedulingPolicy;
  
  // Hotel-specific fields (optional, only for hotels)
  hotel_settings?: HotelSettings;
}

export interface AvailabilitySettings {
  id: string; // UUID
  organizationId: number; // Foreign key to organizations.id
  config: AvailabilityConfig;
  createdAt: Date;
  updatedAt: Date;
}
