'use client';

import React, { useState, useRef, useEffect } from 'react';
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

export type PhoneInputProps = {
  value: string;
  onChange: (value: string) => void;
  onPhoneCodeChange?: (phoneCode: string) => void;
  defaultCountryCode?: string; // ISO country code (e.g., 'NG', 'GB')
  required?: boolean;
  disabled?: boolean;
  placeholder?: string;
  className?: string;
  'aria-label'?: string;
  error?: string;
};

/**
 * Lightweight international phone input component
 * Two-part design: country selector + free-form input
 */
export function PhoneInput({
  value,
  onChange,
  onPhoneCodeChange,
  defaultCountryCode,
  required = false,
  disabled = false,
  placeholder = '8123456789',
  className = '',
  'aria-label': ariaLabel,
  error,
}: PhoneInputProps) {
  const [selectedCountryCode, setSelectedCountryCode] = useState<string>(() => {
    // Use defaultCountryCode if provided, otherwise default to GB
    return defaultCountryCode || 'GB';
  });
  
  const [isCountryDropdownOpen, setIsCountryDropdownOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  // Find selected country config
  const selectedCountry = PHONE_COUNTRIES.find(c => c.code === selectedCountryCode) || PHONE_COUNTRIES.find(c => c.code === 'GB')!;
  const selectedPhoneCode = selectedCountry.phoneCode;

  // Close dropdown when clicking outside
  useEffect((): void | (() => void) => {
    if (typeof document === 'undefined') return;
    
    function handleClickOutside(event: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsCountryDropdownOpen(false);
      }
    }

    if (isCountryDropdownOpen) {
      document.addEventListener('mousedown', handleClickOutside);
      return () => {
        if (typeof document !== 'undefined') {
          document.removeEventListener('mousedown', handleClickOutside);
        }
      };
    }
  }, [isCountryDropdownOpen]);

  const handleCountryChange = (countryCode: string) => {
    setSelectedCountryCode(countryCode);
    setIsCountryDropdownOpen(false);
    const country = PHONE_COUNTRIES.find(c => c.code === countryCode);
    if (country && onPhoneCodeChange) {
      // Update the phone code when country changes
      onPhoneCodeChange(country.phoneCode);
    }
  };
  
  // Sync selectedCountryCode with defaultCountryCode prop
  useEffect(() => {
    if (defaultCountryCode && defaultCountryCode !== selectedCountryCode) {
      setSelectedCountryCode(defaultCountryCode);
    }
  }, [defaultCountryCode]);

  const handleLocalNumberChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    // Allow any input - no formatting restrictions
    onChange(e.target.value);
  };

  return (
    <div className={`flex gap-2 ${className}`}>
      {/* Country Selector */}
      <div className="relative" ref={dropdownRef}>
        <button
          type="button"
          onClick={() => !disabled && setIsCountryDropdownOpen(!isCountryDropdownOpen)}
          disabled={disabled}
          className={`flex items-center gap-1.5 rounded-md border px-2.5 py-2 text-sm font-medium transition focus:outline-none focus:ring-2 focus:ring-indigo-500/20 ${
            disabled
              ? 'cursor-not-allowed bg-gray-100 text-gray-400 border-gray-300 dark:bg-zinc-800 dark:border-zinc-700'
              : error
                ? 'border-rose-300 bg-white hover:border-rose-400 dark:border-rose-700 dark:bg-zinc-900'
                : 'border-gray-300 bg-white hover:border-gray-400 dark:border-zinc-700 dark:bg-zinc-900 dark:text-gray-100'
          }`}
          aria-label="Select country"
        >
          <span className="text-base">{selectedCountry.flag}</span>
          <span className="text-xs font-semibold">+{selectedPhoneCode}</span>
          <span className="text-xs text-gray-500 dark:text-gray-400">▼</span>
        </button>

        {/* Dropdown */}
        {isCountryDropdownOpen && !disabled && (
          <div className="absolute left-0 top-full z-50 mt-1 max-h-60 w-48 overflow-y-auto rounded-md border border-gray-200 bg-white shadow-lg dark:border-zinc-700 dark:bg-zinc-900">
            {PHONE_COUNTRIES.map(country => (
              <button
                key={country.code}
                type="button"
                onClick={() => handleCountryChange(country.code)}
                className={`w-full px-3 py-2 text-left text-sm transition hover:bg-gray-100 dark:hover:bg-zinc-800 ${
                  selectedCountryCode === country.code
                    ? 'bg-indigo-50 text-indigo-600 dark:bg-indigo-900/30 dark:text-indigo-300'
                    : 'text-gray-900 dark:text-gray-100'
                }`}
              >
                <div className="flex items-center gap-2">
                  <span className="text-base">{country.flag}</span>
                  <span className="flex-1 font-medium">{country.name}</span>
                  <span className="text-xs text-gray-500 dark:text-gray-400">+{country.phoneCode}</span>
                </div>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Free-form Phone Input */}
      <div className="flex-1">
        <input
          type="tel"
          value={value}
          onChange={handleLocalNumberChange}
          required={required}
          disabled={disabled}
          placeholder={placeholder}
          aria-label={ariaLabel || 'Phone number'}
          className={`w-full rounded-md border px-3 py-2 text-sm text-gray-900 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-zinc-700 dark:bg-zinc-900 dark:text-gray-100 ${
            error
              ? 'border-rose-300 focus:border-rose-500 focus:ring-rose-500/20 dark:border-rose-700'
              : 'border-gray-300 dark:border-zinc-700'
          } ${disabled ? 'cursor-not-allowed bg-gray-100 text-gray-400 dark:bg-zinc-800' : ''}`}
        />
        {error && (
          <p className="mt-1 text-xs text-rose-500">{error}</p>
        )}
      </div>
    </div>
  );
}

/**
 * Helper hook to manage phone input state with E.164 normalization
 */
export function usePhoneInput(defaultCountryCode?: string, initialE164Value?: string | null) {
  // Lazy import to avoid circular dependencies
  const [countryCode, setCountryCode] = useState<string>(() => {
    if (defaultCountryCode) return defaultCountryCode;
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

