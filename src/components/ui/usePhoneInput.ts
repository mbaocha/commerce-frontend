import { useState } from 'react';

import type { CountryConfig } from '@/config/countries';

/**
 * Minimal country list for phone input
 * Focused on key markets for international hospitality
 */
export const PHONE_COUNTRIES: CountryConfig[] = [
  { code: 'NG', name: 'Nigeria', flag: '🇳🇬', currency: 'ngn', currencySymbol: '₦', phoneCode: '234', enabled: true },
  { code: 'GH', name: 'Ghana', flag: '🇬🇭', currency: 'ghs', currencySymbol: '₵', phoneCode: '233', enabled: true },
  { code: 'KE', name: 'Kenya', flag: '🇰🇪', currency: 'kes', currencySymbol: 'KSh', phoneCode: '254', enabled: true },
  { code: 'ZA', name: 'South Africa', flag: '🇿🇦', currency: 'zar', currencySymbol: 'R', phoneCode: '27', enabled: true },
  { code: 'IN', name: 'India', flag: '🇮🇳', currency: 'inr', currencySymbol: '₹', phoneCode: '91', enabled: true },
  { code: 'GB', name: 'United Kingdom', flag: '🇬🇧', currency: 'gbp', currencySymbol: '£', phoneCode: '44', enabled: true },
  { code: 'US', name: 'United States', flag: '🇺🇸', currency: 'usd', currencySymbol: '$', phoneCode: '1', enabled: true },
  { code: 'AE', name: 'UAE', flag: '🇦🇪', currency: 'aed', currencySymbol: 'د.إ', phoneCode: '971', enabled: true },
  { code: 'DE', name: 'Germany', flag: '🇩🇪', currency: 'eur', currencySymbol: '€', phoneCode: '49', enabled: true },
  { code: 'FR', name: 'France', flag: '🇫🇷', currency: 'eur', currencySymbol: '€', phoneCode: '33', enabled: true },
  { code: 'CN', name: 'China', flag: '🇨🇳', currency: 'cny', currencySymbol: '¥', phoneCode: '86', enabled: true },
];

export function usePhoneInput(defaultCountryCode?: string, initialE164Value?: string | null) {
  // Lazy import to avoid circular dependencies
  const [countryCode, setCountryCode] = useState<string>(() => {
    if (defaultCountryCode) {
      return defaultCountryCode;
    }
    if (initialE164Value) {
      // Simple parsing - try to find country by phone code prefix
      const withoutPlus = initialE164Value.startsWith('+') ? initialE164Value.slice(1) : initialE164Value;
      // Try to match country codes (longest first)
      const sortedCodes = [...PHONE_COUNTRIES].sort((a, b) => b.phoneCode.length - a.phoneCode.length);
      for (const country of sortedCodes) {
        if (withoutPlus.startsWith(country.phoneCode)) {
          return country.code;
        }
      }
    }
    return 'GB';
  });

  const [localNumber, setLocalNumber] = useState<string>(() => {
    if (initialE164Value) {
      const withoutPlus = initialE164Value.startsWith('+') ? initialE164Value.slice(1) : initialE164Value;
      // Try to find matching country code and extract local number
      const sortedCodes = [...PHONE_COUNTRIES].sort((a, b) => b.phoneCode.length - a.phoneCode.length);
      for (const country of sortedCodes) {
        if (withoutPlus.startsWith(country.phoneCode)) {
          return withoutPlus.slice(country.phoneCode.length);
        }
      }
    }
    return '';
  });

  const selectedCountry = PHONE_COUNTRIES.find(c => c.code === countryCode) || PHONE_COUNTRIES.find(c => c.code === 'GB')!;

  return {
    countryCode,
    setCountryCode,
    localNumber,
    setLocalNumber,
    phoneCode: selectedCountry.phoneCode,
    selectedCountry,
  };
}
