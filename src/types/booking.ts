/**
 * Universal Booking Model
 * 
 * This model represents a booking that works across all business types:
 * salons, clinics, spas, barbershops, hotels, and future categories.
 * 
 * Hotel-specific concepts (room type, nights, check-in/out) are stored
 * in metadata, not as required fields.
 */

export type BookingStatus = 
  | 'pending'
  | 'confirmed'
  | 'completed'
  | 'cancelled'
  | 'checked_in'
  | 'checked_out';

export type BookingType = 'service' | 'room' | 'reservation';

/**
 * Universal Booking interface
 * All businesses use this same structure
 */
export interface UniversalBooking {
  id: number;
  bookingId: number; // Alias for id for consistency
  organizationId: number;
  customerId: number;
  serviceId: number; // catalog_item_id - the service/room being booked
  bookingType: BookingType;
  status: BookingStatus;
  
  // Universal time fields
  scheduledStart: Date; // starts_at
  scheduledEnd: Date; // ends_at
  
  // Universal pricing fields
  totalAmount: number;
  paidAmount: number;
  balanceDue: number;
  currency: string;
  
  // Universal metadata (business-specific data goes here)
  metadata: BookingMetadata;
  
  // Optional fields
  bookingCode?: string;
  notes?: string;
  
  // Audit fields
  createdBy?: string;
  updatedBy?: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Booking metadata - extensible for business-specific data
 * Hotel-specific fields (room_id, nights, check-in/out) go here
 */
export interface BookingMetadata {
  // Common fields
  booking_code?: string;
  hold_expires_at?: string;
  
  // Service booking fields
  staff_id?: number;
  
  // Room booking fields (hotel-specific, stored in metadata)
  room_id?: number;
  extras?: Array<{
    id: number;
    name: string;
    price: number;
    quantity: number;
  }>;
  guests?: number;
  
  // Any other business-specific data
  [key: string]: unknown;
}

/**
 * Customer information for bookings
 */
export interface BookingCustomer {
  id: number;
  name: string;
  email?: string | null;
  phone?: string | null;
}

/**
 * Service/Item information for bookings
 */
export interface BookingService {
  id: number;
  name: string;
  type: string;
}

/**
 * Payment information for bookings
 */
export interface BookingPayment {
  id: number;
  amount: number;
  amountMinor: number;
  currency: string;
  paymentMethod: string;
  paymentDate: Date;
  status: string;
  stripePaymentIntentId?: string | null;
  stripeChargeId?: string | null;
  reference?: string | null;
  notes?: string | null;
  createdBy?: string | null;
  createdAt: Date;
}

