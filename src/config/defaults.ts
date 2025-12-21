export type Holiday = {
  date: string;
  notes: string;
};

export type FAQTemplate = {
  question: string;
  scope: 'global' | 'category';
  category: string; // 'general', 'payments', 'services', 'policies'
  businessCategory?: string; // 'salon', 'restaurant', 'clinic', etc.
  displayOrder: number;
  placeholderHint: string;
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
  faqTemplates: FAQTemplate[];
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
  faqTemplates: [
    // Global FAQs - General Category
    {
      question: 'Where are you located?',
      scope: 'global',
      category: 'general',
      displayOrder: 1,
      placeholderHint: 'e.g., "123 Main Street, Downtown, City, State 12345"',
    },
    {
      question: 'How can I contact you?',
      scope: 'global',
      category: 'general',
      displayOrder: 2,
      placeholderHint: 'e.g., "Call us at (555) 123-4567, email info@business.com, or text us on WhatsApp"',
    },

    // Global FAQs - Payments Category
    {
      question: 'What payment methods do you accept?',
      scope: 'global',
      category: 'payments',
      displayOrder: 1,
      placeholderHint: 'e.g., "We accept cash, all major credit cards, Apple Pay, and Google Pay"',
    },
    {
      question: 'Do you require a deposit or reservation fee?',
      scope: 'global',
      category: 'payments',
      displayOrder: 2,
      placeholderHint: 'e.g., "Yes, we require a 50% deposit at booking. The remaining balance is due on the day of service."',
    },
    {
      question: 'Do you offer refunds?',
      scope: 'global',
      category: 'payments',
      displayOrder: 3,
      placeholderHint: 'e.g., "Full refunds are available if you cancel 48 hours before your appointment"',
    },

    // Global FAQs - Services Category
    {
      question: 'How do I book an appointment?',
      scope: 'global',
      category: 'services',
      displayOrder: 1,
      placeholderHint: 'e.g., "You can book through our website, call us, or send a WhatsApp message"',
    },
    {
      question: 'How far in advance should I book?',
      scope: 'global',
      category: 'services',
      displayOrder: 2,
      placeholderHint: 'e.g., "We recommend booking at least 2-3 days in advance, especially for weekends"',
    },
    {
      question: 'Do you accept walk-ins?',
      scope: 'global',
      category: 'services',
      displayOrder: 3,
      placeholderHint: 'e.g., "Yes, but appointments are prioritized. Walk-ins are served based on availability."',
    },

    // Global FAQs - Policies Category
    {
      question: 'What is your cancellation policy?',
      scope: 'global',
      category: 'policies',
      displayOrder: 1,
      placeholderHint: 'e.g., "Cancel at least 24 hours in advance for a full refund. Late cancellations incur a 50% fee."',
    },
    {
      question: 'Can I reschedule my appointment?',
      scope: 'global',
      category: 'policies',
      displayOrder: 2,
      placeholderHint: 'e.g., "Yes, you can reschedule up to 12 hours before your appointment at no charge"',
    },
    {
      question: 'What happens if I\'m late?',
      scope: 'global',
      category: 'policies',
      displayOrder: 3,
      placeholderHint: 'e.g., "We allow a 10-minute grace period. After that, your appointment may be shortened or rescheduled."',
    },

    // Category-specific FAQs for Salons
    {
      question: 'Do you offer hair coloring services?',
      scope: 'category',
      category: 'services',
      businessCategory: 'salon',
      displayOrder: 10,
      placeholderHint: 'e.g., "Yes, we offer full color, highlights, balayage, and color correction. Prices start at $80."',
    },
    {
      question: 'What hair products do you use?',
      scope: 'category',
      category: 'services',
      businessCategory: 'salon',
      displayOrder: 11,
      placeholderHint: 'e.g., "We use professional brands like Redken, Olaplex, and Paul Mitchell"',
    },

    // Category-specific FAQs for Barbershops
    {
      question: 'Do you provide beard trimming and grooming?',
      scope: 'category',
      category: 'services',
      businessCategory: 'barbershop',
      displayOrder: 10,
      placeholderHint: 'e.g., "Yes, beard trim is $15 and includes shaping, trimming, and hot towel treatment"',
    },
    {
      question: 'Do you offer straight razor shaves?',
      scope: 'category',
      category: 'services',
      businessCategory: 'barbershop',
      displayOrder: 11,
      placeholderHint: 'e.g., "Yes, traditional hot lather straight razor shave is $30 and takes 30 minutes"',
    },

    // Category-specific FAQs for Restaurants
    {
      question: 'Do you accommodate dietary restrictions?',
      scope: 'category',
      category: 'services',
      businessCategory: 'restaurant',
      displayOrder: 10,
      placeholderHint: 'e.g., "Yes, we offer vegetarian, vegan, and gluten-free options. Please inform us of any allergies."',
    },
    {
      question: 'Do you offer delivery or takeout?',
      scope: 'category',
      category: 'services',
      businessCategory: 'restaurant',
      displayOrder: 11,
      placeholderHint: 'e.g., "Yes, we offer both dine-in and takeout. Delivery is available through UberEats and DoorDash."',
    },

    // Category-specific FAQs for Clinics/Medical
    {
      question: 'Do you accept insurance?',
      scope: 'category',
      category: 'payments',
      businessCategory: 'clinic',
      displayOrder: 10,
      placeholderHint: 'e.g., "Yes, we accept most major insurance plans including Blue Cross, Aetna, and UnitedHealthcare"',
    },
    {
      question: 'Do I need a referral?',
      scope: 'category',
      category: 'policies',
      businessCategory: 'clinic',
      displayOrder: 11,
      placeholderHint: 'e.g., "No referral needed for general consultations. Specialist appointments may require a referral."',
    },
  ],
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
export const getDefaultFAQTemplates = (): FAQTemplate[] => defaultConfig.faqTemplates;
export const getDefaultPaymentMethods = (): PaymentMethodConfig[] => defaultConfig.paymentMethods;
