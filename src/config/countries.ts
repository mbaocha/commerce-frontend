/**
 * Central Country Configuration
 * 
 * To enable/disable a country, set the `enabled` property to true/false.
 * All country-related mappings (currency, phone codes, etc.) are defined here.
 */

export interface CountryConfig {
  code: string;           // ISO 3166-1 alpha-2 country code (e.g., 'US', 'GB')
  name: string;           // Full country name
  flag: string;           // Flag emoji
  currency: string;       // ISO 4217 currency code (lowercase, e.g., 'usd', 'gbp')
  currencySymbol: string; // Currency symbol for display (e.g., '$', '£', '€')
  phoneCode: string;      // International dialing code (e.g., '1', '44', '61')
  enabled: boolean;       // Enable/disable this country
}

export const COUNTRIES: CountryConfig[] = [
  {
    code: 'AU',
    name: 'Australia',
    flag: '🇦🇺',
    currency: 'aud',
    currencySymbol: 'A$',
    phoneCode: '61',
    enabled: true,
  },
  {
    code: 'CA',
    name: 'Canada',
    flag: '🇨🇦',
    currency: 'cad',
    currencySymbol: 'C$',
    phoneCode: '1',
    enabled: true,
  },
  {
    code: 'CY',
    name: 'Cyprus',
    flag: '🇨🇾',
    currency: 'eur',
    currencySymbol: '€',
    phoneCode: '357',
    enabled: true,
  },
  {
    code: 'GI',
    name: 'Gibraltar',
    flag: '🇬🇮',
    currency: 'gbp',
    currencySymbol: '£',
    phoneCode: '350',
    enabled: true,
  },
  {
    code: 'IE',
    name: 'Ireland',
    flag: '🇮🇪',
    currency: 'eur',
    currencySymbol: '€',
    phoneCode: '353',
    enabled: true,
  },
  {
    code: 'MT',
    name: 'Malta',
    flag: '🇲🇹',
    currency: 'eur',
    currencySymbol: '€',
    phoneCode: '356',
    enabled: true,
  },
  {
    code: 'NZ',
    name: 'New Zealand',
    flag: '🇳🇿',
    currency: 'nzd',
    currencySymbol: 'NZ$',
    phoneCode: '64',
    enabled: true,
  },
  {
    code: 'SG',
    name: 'Singapore',
    flag: '🇸🇬',
    currency: 'sgd',
    currencySymbol: 'S$',
    phoneCode: '65',
    enabled: true,
  },
  {
    code: 'GB',
    name: 'United Kingdom',
    flag: '🇬🇧',
    currency: 'gbp',
    currencySymbol: '£',
    phoneCode: '44',
    enabled: true,
  },
  {
    code: 'US',
    name: 'United States',
    flag: '🇺🇸',
    currency: 'usd',
    currencySymbol: '$',
    phoneCode: '1',
    enabled: true,
  },
];

// Export only enabled countries
export const ENABLED_COUNTRIES = COUNTRIES.filter(c => c.enabled);

// Helper functions to get mappings
export const countryToCurrency = (): Record<string, string> => {
  return ENABLED_COUNTRIES.reduce((acc, country) => {
    acc[country.code] = country.currency;
    return acc;
  }, {} as Record<string, string>);
};

export const countryToPhoneCode = (): Record<string, string> => {
  return ENABLED_COUNTRIES.reduce((acc, country) => {
    acc[country.code] = country.phoneCode;
    return acc;
  }, {} as Record<string, string>);
};

export const getCurrencyFromCountry = (countryCode: string | null | undefined): string => {
  if (!countryCode) return 'gbp'; // Default to GBP
  const country = ENABLED_COUNTRIES.find(c => c.code.toUpperCase() === countryCode.toUpperCase());
  return country?.currency || 'gbp';
};

export const getPhoneCodeFromCountry = (countryCode: string | null | undefined): string => {
  if (!countryCode) return '44'; // Default to GB
  const country = ENABLED_COUNTRIES.find(c => c.code.toUpperCase() === countryCode.toUpperCase());
  return country?.phoneCode || '44';
};

export const getEnabledCountriesForSelect = () => {
  return ENABLED_COUNTRIES.map(country => ({
    value: country.code,
    label: `${country.flag} ${country.name}`,
  }));
};

// Get all unique currencies from enabled countries (runtime)
export const getEnabledCurrencies = (): string[] => {
  const currencies = new Set<string>();
  ENABLED_COUNTRIES.forEach(country => {
    currencies.add(country.currency.toLowerCase());
  });
  return Array.from(currencies).sort();
};

// Extract unique currencies from COUNTRIES config
// Create a type that represents all possible currency values in the config
export type Currency = Lowercase<typeof COUNTRIES[number]['currency']>;

// Runtime check if currency is supported
export const isSupportedCurrency = (currency: string): boolean => {
  return getEnabledCurrencies().includes(currency.toLowerCase());
};

// Helper to get currency symbol from currency code
export const getCurrencySymbol = (currency: string): string => {
  const country = ENABLED_COUNTRIES.find(c => c.currency.toLowerCase() === currency.toLowerCase());
  return country?.currencySymbol || currency.toUpperCase();
};

