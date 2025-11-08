export type PaymentStatus = 'paid-in-full' | 'partial-payment' | 'no-payment';
export type AppointmentStatus = 'completed' | 'upcoming' | 'no-show' | 'cancelled';
export type Period = 'daily' | 'weekly' | 'monthly';
export type ReportsPeriod = 'today' | 'last7days' | 'last30days' | 'custom';
export type ReportsFilter = 'all' | 'payments' | 'refunds' | 'dialogcart' | 'cash' | 'transfer-pos';
export type PaymentMethod = 'dialogcart' | 'cash' | 'transfer/pos';
export type TransactionStatus = 'Completed' | 'Pending' | 'Failed';
export type TransactionType = 'payment' | 'refund';
export type SettingsTab = 'profile' | 'services' | 'availability' | 'payment-methods' | 'faqs';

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

export type Transaction = {
  id: number;
  title: string;
  customer: string;
  amount: number;
  status: TransactionStatus;
  method: PaymentMethod;
  type: TransactionType;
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
