import { STRIPE_PRICE_IDS, STRIPE_PRICE_AMOUNTS } from './stripe-prices';

// Map country codes (ISO 3166-1 alpha-2) to currency codes
// Based on countries supported in ProfileForm.tsx
export const countryToCurrency: Record<string, string> = {
  'AU': 'aud', // 🇦🇺 Australia
  'CA': 'cad', // 🇨🇦 Canada
  'CY': 'eur', // 🇨🇾 Cyprus
  'GI': 'gbp', // 🇬🇮 Gibraltar
  'IE': 'eur', // 🇮🇪 Ireland
  'MT': 'eur', // 🇲🇹 Malta
  'NZ': 'nzd', // 🇳🇿 New Zealand
  'SG': 'sgd', // 🇸🇬 Singapore
  'GB': 'gbp', // 🇬🇧 United Kingdom
  'US': 'usd', // 🇺🇸 United States
};

export function getCurrencyFromCountry(countryCode: string | null | undefined): string {
  if (!countryCode) return 'gbp'; // Default to GBP
  return countryToCurrency[countryCode.toUpperCase()] || 'gbp';
}

export function getPriceId(plan: string, currency: string): string | null {
  const planLower = plan.toLowerCase() as 'basic' | 'professional' | 'premium';
  const currencyLower = currency.toLowerCase() as 'aud' | 'cad' | 'eur' | 'gbp' | 'nzd' | 'sgd' | 'usd';
  
  // Try static config first (works for client-side and when bundled)
  const fromConfig = STRIPE_PRICE_IDS[planLower]?.[currencyLower];
  if (fromConfig) return fromConfig;
  
  // Fallback to dynamic access for server-side (works at runtime)
  if (typeof process !== 'undefined' && process.env) {
    const planUpper = plan.toUpperCase();
    const currencyUpper = currency.toUpperCase();
    const envVar = `NEXT_PUBLIC_STRIPE_${planUpper}_MONTHLY_PRICE_ID_${currencyUpper}`;
    return process.env[envVar] || null;
  }
  
  return null;
}

export function getPriceAmount(plan: string, currency: string): string | null {
  const planLower = plan.toLowerCase() as 'basic' | 'professional' | 'premium';
  const currencyLower = currency.toLowerCase() as 'aud' | 'cad' | 'eur' | 'gbp' | 'nzd' | 'sgd' | 'usd';
  
  // Try static config first (works for client-side and when bundled)
  const fromConfig = STRIPE_PRICE_AMOUNTS[planLower]?.[currencyLower];
  if (fromConfig) return fromConfig;
  
  // Fallback to dynamic access for server-side (works at runtime)
  if (typeof process !== 'undefined' && process.env) {
    const planUpper = plan.toUpperCase();
    const currencyUpper = currency.toUpperCase();
    const envVar = `NEXT_PUBLIC_STRIPE_${planUpper}_MONTHLY_PRICE_AMOUNT_${currencyUpper}`;
    return process.env[envVar] || null;
  }
  
  return null;
}

export function getCurrencySymbol(currency: string): string {
  const symbolMap: Record<string, string> = {
    gbp: '£',
    usd: '$',
    eur: '€',
    aud: 'A$',
    cad: 'C$',
    nzd: 'NZ$',
    sgd: 'S$',
  };
  
  return symbolMap[currency.toLowerCase()] || currency.toUpperCase();
}

export function formatPrice(amount: number, currency: string): string {
  const symbol = getCurrencySymbol(currency);
  const major = amount / 100; // Convert from cents/pence
  
  return `${symbol}${major.toFixed(2)}`;
}

// Get price config for a plan and currency (with fallback to GBP)
export function getPlanPriceConfig(plan: string, currency: string): {
  priceId: string | null;
  amount: string | null;
  displayPrice: string;
} {
  const priceId = getPriceId(plan, currency);
  const amount = getPriceAmount(plan, currency);
  
  // Fallback to GBP if currency-specific price not found
  const finalPriceId = priceId || getPriceId(plan, 'gbp');
  const finalAmount = amount || getPriceAmount(plan, 'gbp');
  
  const amountNum = finalAmount ? parseInt(finalAmount, 10) : 0;
  const displayPrice = formatPrice(amountNum, currency);
  
  return {
    priceId: finalPriceId,
    amount: finalAmount,
    displayPrice,
  };
}

