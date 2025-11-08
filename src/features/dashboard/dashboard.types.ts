export type PaymentStatus = 'paid-in-full' | 'partial-payment' | 'no-payment';
export type AppointmentStatus = 'completed' | 'upcoming' | 'no-show' | 'cancelled';
export type Period = 'daily' | 'weekly' | 'monthly';
export type ReportsPeriod = 'today' | 'last7days' | 'last30days' | 'custom';
export type ReportsFilter = 'all' | 'payments' | 'refunds' | 'dialogcart' | 'cash' | 'transfer-pos';
export type PaymentMethod = 'dialogcart' | 'cash' | 'transfer/pos';
export type TransactionStatus = 'Completed' | 'Pending' | 'Failed';
export type TransactionType = 'payment' | 'refund';
export type SettingsTab = 'profile' | 'services' | 'staff' | 'business-hours' | 'holidays' | 'payment-methods' | 'faqs';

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

export type ReportData = {
  totalRevenue: number;
  appointments: number;
  refunds: number;
  transactions: Array<{
    date: string;
    service: string;
    method: string;
    amount: number;
    type: string;
  }>;
};

export type CustomDateRange = {
  startDate: string;
  endDate: string;
};
