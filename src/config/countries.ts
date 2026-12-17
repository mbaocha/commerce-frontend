/**
 * Central Country Configuration
 *
 * To enable/disable a country, set the `enabled` property to true/false.
 * All country-related mappings (currency, phone codes, etc.) are defined here.
 */

export type CountryConfig = {
  code: string; // ISO 3166-1 alpha-2 country code (e.g., 'US', 'GB')
  name: string; // Full country name
  flag: string; // Flag emoji
  currency: string; // ISO 4217 currency code (lowercase, e.g., 'usd', 'gbp')
  currencySymbol: string; // Currency symbol for display (e.g., '$', '£', '€')
  phoneCode: string; // International dialing code (e.g., '1', '44', '61')
  enabled: boolean; // Enable/disable this country
};

// IANA tzdb zone.tab (2026f) retains country-local identifiers for selection.
// The first timezone preserves the existing default for businesses without a saved setting.
export const COUNTRIES: (CountryConfig & { timezones: readonly string[] })[] = [
  {
    code: 'AU',
    name: 'Australia',
    flag: '🇦🇺',
    currency: 'aud',
    currencySymbol: 'A$',
    phoneCode: '61',
    timezones: [
      'Australia/Sydney',
      'Australia/Lord_Howe',
      'Antarctica/Macquarie',
      'Australia/Hobart',
      'Australia/Melbourne',
      'Australia/Broken_Hill',
      'Australia/Brisbane',
      'Australia/Lindeman',
      'Australia/Adelaide',
      'Australia/Darwin',
      'Australia/Perth',
      'Australia/Eucla',
    ],
    enabled: true,
  },
  {
    code: 'CA',
    name: 'Canada',
    flag: '🇨🇦',
    currency: 'cad',
    currencySymbol: 'C$',
    phoneCode: '1',
    timezones: [
      'America/Toronto',
      'America/St_Johns',
      'America/Halifax',
      'America/Glace_Bay',
      'America/Moncton',
      'America/Goose_Bay',
      'America/Blanc-Sablon',
      'America/Iqaluit',
      'America/Atikokan',
      'America/Winnipeg',
      'America/Resolute',
      'America/Rankin_Inlet',
      'America/Regina',
      'America/Swift_Current',
      'America/Edmonton',
      'America/Cambridge_Bay',
      'America/Inuvik',
      'America/Vancouver',
      'America/Creston',
      'America/Dawson_Creek',
      'America/Fort_Nelson',
      'America/Whitehorse',
      'America/Dawson',
    ],
    enabled: true,
  },
  {
    code: 'CY',
    name: 'Cyprus',
    flag: '🇨🇾',
    currency: 'eur',
    currencySymbol: '€',
    phoneCode: '357',
    timezones: ['Asia/Nicosia', 'Asia/Famagusta'],
    enabled: true,
  },
  {
    code: 'GI',
    name: 'Gibraltar',
    flag: '🇬🇮',
    currency: 'gbp',
    currencySymbol: '£',
    phoneCode: '350',
    timezones: ['Europe/Gibraltar'],
    enabled: true,
  },
  {
    code: 'IE',
    name: 'Ireland',
    flag: '🇮🇪',
    currency: 'eur',
    currencySymbol: '€',
    phoneCode: '353',
    timezones: ['Europe/Dublin'],
    enabled: true,
  },
  {
    code: 'MT',
    name: 'Malta',
    flag: '🇲🇹',
    currency: 'eur',
    currencySymbol: '€',
    phoneCode: '356',
    timezones: ['Europe/Malta'],
    enabled: true,
  },
  {
    code: 'NZ',
    name: 'New Zealand',
    flag: '🇳🇿',
    currency: 'nzd',
    currencySymbol: 'NZ$',
    phoneCode: '64',
    timezones: ['Pacific/Auckland', 'Pacific/Chatham'],
    enabled: true,
  },
  {
    code: 'SG',
    name: 'Singapore',
    flag: '🇸🇬',
    currency: 'sgd',
    currencySymbol: 'S$',
    phoneCode: '65',
    timezones: ['Asia/Singapore'],
    enabled: true,
  },
  {
    code: 'GB',
    name: 'United Kingdom',
    flag: '🇬🇧',
    currency: 'gbp',
    currencySymbol: '£',
    phoneCode: '44',
    timezones: ['Europe/London'],
    enabled: true,
  },
  {
    code: 'US',
    name: 'United States',
    flag: '🇺🇸',
    currency: 'usd',
    currencySymbol: '$',
    phoneCode: '1',
    timezones: [
      'America/New_York',
      'America/Detroit',
      'America/Kentucky/Louisville',
      'America/Kentucky/Monticello',
      'America/Indiana/Indianapolis',
      'America/Indiana/Vincennes',
      'America/Indiana/Winamac',
      'America/Indiana/Marengo',
      'America/Indiana/Petersburg',
      'America/Indiana/Vevay',
      'America/Chicago',
      'America/Indiana/Tell_City',
      'America/Indiana/Knox',
      'America/Menominee',
      'America/North_Dakota/Center',
      'America/North_Dakota/New_Salem',
      'America/North_Dakota/Beulah',
      'America/Denver',
      'America/Boise',
      'America/Phoenix',
      'America/Los_Angeles',
      'America/Anchorage',
      'America/Juneau',
      'America/Sitka',
      'America/Metlakatla',
      'America/Yakutat',
      'America/Nome',
      'America/Adak',
      'Pacific/Honolulu',
    ],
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
  if (!countryCode) {
    return 'gbp';
  } // Default to GBP
  const country = ENABLED_COUNTRIES.find(c => c.code.toUpperCase() === countryCode.toUpperCase());
  return country?.currency || 'gbp';
};

export const getPhoneCodeFromCountry = (countryCode: string | null | undefined): string => {
  if (!countryCode) {
    return '44';
  } // Default to GB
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
  ENABLED_COUNTRIES.forEach((country) => {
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

// Existing defaults for businesses in countries outside the current onboarding list.
const LEGACY_COUNTRY_TIMEZONES: Record<string, string> = {
  IN: 'Asia/Kolkata',
  JP: 'Asia/Tokyo',
  CN: 'Asia/Shanghai',
  DE: 'Europe/Berlin',
  FR: 'Europe/Paris',
  IT: 'Europe/Rome',
  ES: 'Europe/Madrid',
  BR: 'America/Sao_Paulo',
  MX: 'America/Mexico_City',
  ZA: 'Africa/Johannesburg',
  AE: 'Asia/Dubai',
  HK: 'Asia/Hong_Kong',
};

export function getCountryTimezones(countryCode: string | null | undefined): readonly string[] {
  const code = countryCode?.toUpperCase() ?? '';
  return COUNTRIES.find(country => country.code === code)?.timezones
    ?? [LEGACY_COUNTRY_TIMEZONES[code] ?? 'UTC'];
}

export function validateOrganizationTimezone(value: string): string {
  const timezone = value.trim();
  if (timezone !== 'UTC' && !/^[A-Z][\w+-]*(?:\/[\w+-]+)+$/i.test(timezone)) {
    throw new RangeError('Enter an IANA timezone such as America/New_York.');
  }
  new Intl.DateTimeFormat('en', { timeZone: timezone }).resolvedOptions();
  return timezone;
}

export function getBusinessTimezone(countryCode: string, savedTimezone?: string): string {
  if (savedTimezone) {
    try {
      return validateOrganizationTimezone(savedTimezone);
    } catch {
      // Fall through to the current country's selection.
    }
  }
  const timezones = getCountryTimezones(countryCode);
  return timezones.length === 1 ? timezones[0]! : '';
}
