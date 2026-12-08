export type Holiday = {
  date: string;
  notes: string;
};

export type PaymentMethodConfig = {
  id: string;
  enabled: boolean;
  displayLabel: string;
  fullName: string;
  notes?: string;
};

export type DefaultConfig = {
  holidays: Holiday[];
  businessHours: Array<{
    dayOfWeek: number;
    isOpen: boolean;
    startTime: string;
    endTime: string;
  }>;
  bookingRules: {
    earliestBookingValue: number;
    earliestBookingUnit: string;
    latestBookingValue: number;
    latestBookingUnit: string;
  };
  paymentMethods: PaymentMethodConfig[];
};

export const defaultConfig: DefaultConfig = {
  holidays: [
    { date: '2024-12-25', notes: 'Christmas Day' },
    { date: '2024-12-31', notes: 'New Year\'s Eve' },
    { date: '2025-01-01', notes: 'New Year\'s Day' },
    { date: '2025-07-04', notes: 'Independence Day' },
    { date: '2025-11-28', notes: 'Thanksgiving Day' },
  ],
  businessHours: [
    { dayOfWeek: 0, isOpen: false, startTime: '', endTime: '' }, // Sunday
    { dayOfWeek: 1, isOpen: true, startTime: '09:00', endTime: '17:00' }, // Monday
    { dayOfWeek: 2, isOpen: true, startTime: '09:00', endTime: '17:00' }, // Tuesday
    { dayOfWeek: 3, isOpen: true, startTime: '09:00', endTime: '17:00' }, // Wednesday
    { dayOfWeek: 4, isOpen: true, startTime: '09:00', endTime: '17:00' }, // Thursday
    { dayOfWeek: 5, isOpen: true, startTime: '09:00', endTime: '17:00' }, // Friday
    { dayOfWeek: 6, isOpen: false, startTime: '', endTime: '' }, // Saturday
  ],
  bookingRules: {
    earliestBookingValue: 2,
    earliestBookingUnit: 'hours',
    latestBookingValue: 30,
    latestBookingUnit: 'days',
  },
  paymentMethods: [
    { id: 'cash', enabled: true, displayLabel: 'Cash', fullName: 'Cash' },
    { id: 'pos', enabled: true, displayLabel: 'POS', fullName: 'POS / Card Terminal' },
    { id: 'transfer', enabled: false, displayLabel: 'Transfer', fullName: 'Bank Transfer' },
    { id: 'mobile_money', enabled: false, displayLabel: 'Momo', fullName: 'Mobile Money' },
  ],
};

// Utility functions for working with default config
export const getDefaultHolidays = (): Holiday[] => defaultConfig.holidays;
export const getDefaultBusinessHours = () => defaultConfig.businessHours;
export const getDefaultBookingRules = () => defaultConfig.bookingRules;
export const getDefaultPaymentMethods = (): PaymentMethodConfig[] => defaultConfig.paymentMethods;
