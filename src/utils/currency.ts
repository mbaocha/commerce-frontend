import { countryToCurrency as countryToCurrencyConfig, type Currency, getCurrencyFromCountry as getCurrencyFromCountryConfig, getCurrencySymbol as getCurrencySymbolConfig } from '@/config/countries';
import { priceEntries } from '@/libs/stripeMode.mjs';
import type { PlanId } from '@/config/plans';

import { STRIPE_PRICE_AMOUNTS, STRIPE_PRICE_IDS } from './stripe-prices';

// Map country codes (ISO 3166-1 alpha-2) to currency codes
// Using centralized country configuration
export const countryToCurrency: Record<string, string> = countryToCurrencyConfig();

export function getCurrencyFromCountry(countryCode: string | null | undefined): string {
  return getCurrencyFromCountryConfig(countryCode);
}

export function getPriceId(plan: string, currency: string): string | null {
  const planLower = plan.toLowerCase() as PlanId;
  const currencyLower = currency.toLowerCase() as Currency;

  const prices = process.env.NEXT_PUBLIC_STRIPE_PRICES;
  if (prices) {
    return priceEntries(prices).find(([p, c]) => p === planLower && c === currencyLower)?.[2] ?? null;
  }
  const fromConfig = (STRIPE_PRICE_IDS[planLower] as Record<string, string | null> | undefined)?.[currencyLower];
  if (fromConfig) {
    return fromConfig;
  }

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
  const planLower = plan.toLowerCase() as PlanId;
  const currencyLower = currency.toLowerCase() as Currency;

  // Try static config first (works for client-side and when bundled)
  // Use type assertion since we know currency is valid from config
  const fromConfig = (STRIPE_PRICE_AMOUNTS[planLower] as Record<string, string | null> | undefined)?.[currencyLower];
  if (fromConfig) {
    return fromConfig;
  }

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
  // Use centralized currency symbol from countries config
  return getCurrencySymbolConfig(currency);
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

  const amountNum = finalAmount ? Number.parseInt(finalAmount, 10) : 0;
  const displayPrice = formatPrice(amountNum, currency);

  return {
    priceId: finalPriceId,
    amount: finalAmount,
    displayPrice,
  };
}
