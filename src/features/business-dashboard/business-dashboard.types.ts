export type PaymentStatus = 'paid-in-full' | 'partial-payment' | 'no-payment';
export type AppointmentStatus = 'completed' | 'upcoming' | 'no-show' | 'cancelled';
export type Period = 'daily' | 'weekly' | 'monthly';
export type ReportsPeriod = 'today' | 'last7days' | 'last30days' | 'custom';
export type ReportsFilter = 'all' | 'payments' | 'refunds' | 'cancellations' | 'outstandings' | 'other';
export type PaymentMethod = 'dialogcart' | 'cash' | 'transfer/pos';
export type TransactionStatus = 'Completed' | 'Pending' | 'Failed';
export type TransactionType = 'payment' | 'refund';
export type SettingsTab = 'profile' | 'services' | 'availability' | 'guest-requirements' | 'billing-subscription' | 'payment-options' | 'faqs' | 'stripe-connect';

export type Appointment = {
  id: number;
  time: string;
  customer: string;
  service: string;
  staff: string;
  totalAmount: string;
  reservationFee: string;
  balance: string;
  paymentStatus: PaymentStatus;
  status: AppointmentStatus;
  issue?: string;
  noShowRevision?: string | null;
  reason?: string;
};

export type WalkInForm = {
  customer: string;
  service: string;
  staff: string;
  time: string;
  totalPrice: string;
  reservationFee: string;
  status: 'completed' | 'upcoming';
  method: PaymentMethod;
};

export type ManualBookingType = 'service' | 'room';
export type ManualBookingStatus = 'completed' | 'upcoming' | 'checked_in';

export type ManualBookingForm = {
  customerName: string;
  customerEmail?: string;
  customerPhone?: string;
  customerId?: number; // ID of selected customer (if any)
  /** Service bookings: person receiving the service (empty = same as contact). Name-only UI; other subject props preserved on edit. */
  bookedForName?: string;
  bookingType: ManualBookingType;
  serviceName: string;
  staffName: string;
  time: string;
  appointmentDate?: string;
  roomType: string;
  checkIn: string;
  checkOut: string;
  totalPrice: string;
  amountPaid: string;
  status: ManualBookingStatus;
  paymentSource?: 'offline';
  guestIdNumber?: string;
  adminNotes?: string;
  adults: number;
  children: number;
  selectedExtras: Array<{ extraId: string; quantity: number }>;
};

export type ManualBookingExtraDisplay = {
  id: number;
  name: string;
  description?: string;
  price: number;
  chargeType: 'per_night' | 'per_person' | 'one_time';
  allowQuantity: boolean;
};

export type ManualBookingAvailability = {
  serviceSlots: Array<{
    value: string;
    label: string;
    available: boolean;
    reason?: string;
  }>;
  roomConflicts: Array<{
    roomType: string;
    ranges: Array<{
      checkIn: string;
      checkOut: string;
      customerName: string;
    }>;
  }>;
};

export type Transaction = {
  id: number;
  title: string;
  customer: string;
  amount: number;
  status: TransactionStatus;
  method: PaymentMethod;
  type: TransactionType;
  category?: ReportsFilter;
  reason?: string;
  originalTransactionId?: number;
};

export type RefundStatus = 'not_applicable' | 'pending' | 'processed' | 'failed';

export type RefundItem = {
  cancellationId: number;
  bookingCode: string;
  bookingType: 'service' | 'room';
  customer: string;
  serviceOrRoom: string;
  cancelledAt: string;
  processedAt?: string;
  refundStatus: RefundStatus;
  refundAmount: number;
  refundAmountMinor: number;
  refundCurrency: string;
  paidTotal: number;
  processorRef?: string | null;
  policyExcerpt?: string;
  notes?: unknown;
};

export type WebhookEvent = {
  id: number;
  stripe_event_id: string;
  type: string;
  received_at: string;
  raw: Record<string, unknown>;
  matchedBookingCode?: string | null;
  matched?: boolean;
};

export type BookingRow = {
  booking_code: string;
  booking_type: 'service' | 'room';
  status: string;
  customer: string;
  item_name: string;
  start?: string;
  end?: string;
  check_in?: string;
  check_out?: string;
  paid: number;
  currency: string;
};
