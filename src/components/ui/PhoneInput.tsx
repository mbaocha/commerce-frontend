'use client';

import React, { useEffect, useRef, useState } from 'react';

import { PHONE_COUNTRIES } from './usePhoneInput';

export type PhoneInputProps = {
  'value': string;
  'onChange': (value: string) => void;
  'onPhoneCodeChange'?: (phoneCode: string) => void;
  'defaultCountryCode'?: string; // ISO country code (e.g., 'NG', 'GB')
  'required'?: boolean;
  'disabled'?: boolean;
  'placeholder'?: string;
  'className'?: string;
  'aria-label'?: string;
  'error'?: string;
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
    if (typeof document === 'undefined') {
      return;
    }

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
    if (defaultCountryCode) {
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
              ? 'cursor-not-allowed border-gray-300 bg-gray-100 text-gray-400 dark:border-zinc-700 dark:bg-zinc-800'
              : error
                ? 'border-rose-300 bg-white hover:border-rose-400 dark:border-rose-700 dark:bg-zinc-900'
                : 'border-gray-300 bg-white hover:border-gray-400 dark:border-zinc-700 dark:bg-zinc-900 dark:text-gray-100'
          }`}
          aria-label="Select country"
        >
          <span className="text-base">{selectedCountry.flag}</span>
          <span className="text-xs font-semibold">
            +
            {selectedPhoneCode}
          </span>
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
                  <span className="text-xs text-gray-500 dark:text-gray-400">
                    +
                    {country.phoneCode}
                  </span>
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
