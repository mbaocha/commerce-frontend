/**
 * Stripe Price Configuration
 * 
 * This file explicitly references all NEXT_PUBLIC_STRIPE price environment variables
 * so that Next.js includes them in the client bundle. Dynamic process.env access
 * doesn't work in client components.
 */

// Explicitly reference all price IDs for each plan and currency
export const STRIPE_PRICE_IDS = {
  basic: {
    aud: process.env.NEXT_PUBLIC_STRIPE_BASIC_MONTHLY_PRICE_ID_AUD || null,
    cad: process.env.NEXT_PUBLIC_STRIPE_BASIC_MONTHLY_PRICE_ID_CAD || null,
    eur: process.env.NEXT_PUBLIC_STRIPE_BASIC_MONTHLY_PRICE_ID_EUR || null,
    gbp: process.env.NEXT_PUBLIC_STRIPE_BASIC_MONTHLY_PRICE_ID_GBP || null,
    nzd: process.env.NEXT_PUBLIC_STRIPE_BASIC_MONTHLY_PRICE_ID_NZD || null,
    sgd: process.env.NEXT_PUBLIC_STRIPE_BASIC_MONTHLY_PRICE_ID_SGD || null,
    usd: process.env.NEXT_PUBLIC_STRIPE_BASIC_MONTHLY_PRICE_ID_USD || null,
  },
  professional: {
    aud: process.env.NEXT_PUBLIC_STRIPE_PROFESSIONAL_MONTHLY_PRICE_ID_AUD || null,
    cad: process.env.NEXT_PUBLIC_STRIPE_PROFESSIONAL_MONTHLY_PRICE_ID_CAD || null,
    eur: process.env.NEXT_PUBLIC_STRIPE_PROFESSIONAL_MONTHLY_PRICE_ID_EUR || null,
    gbp: process.env.NEXT_PUBLIC_STRIPE_PROFESSIONAL_MONTHLY_PRICE_ID_GBP || null,
    nzd: process.env.NEXT_PUBLIC_STRIPE_PROFESSIONAL_MONTHLY_PRICE_ID_NZD || null,
    sgd: process.env.NEXT_PUBLIC_STRIPE_PROFESSIONAL_MONTHLY_PRICE_ID_SGD || null,
    usd: process.env.NEXT_PUBLIC_STRIPE_PROFESSIONAL_MONTHLY_PRICE_ID_USD || null,
  },
  premium: {
    aud: process.env.NEXT_PUBLIC_STRIPE_PREMIUM_MONTHLY_PRICE_ID_AUD || null,
    cad: process.env.NEXT_PUBLIC_STRIPE_PREMIUM_MONTHLY_PRICE_ID_CAD || null,
    eur: process.env.NEXT_PUBLIC_STRIPE_PREMIUM_MONTHLY_PRICE_ID_EUR || null,
    gbp: process.env.NEXT_PUBLIC_STRIPE_PREMIUM_MONTHLY_PRICE_ID_GBP || null,
    nzd: process.env.NEXT_PUBLIC_STRIPE_PREMIUM_MONTHLY_PRICE_ID_NZD || null,
    sgd: process.env.NEXT_PUBLIC_STRIPE_PREMIUM_MONTHLY_PRICE_ID_SGD || null,
    usd: process.env.NEXT_PUBLIC_STRIPE_PREMIUM_MONTHLY_PRICE_ID_USD || null,
  },
} as const;

// Explicitly reference all price amounts for each plan and currency
export const STRIPE_PRICE_AMOUNTS = {
  basic: {
    aud: process.env.NEXT_PUBLIC_STRIPE_BASIC_MONTHLY_PRICE_AMOUNT_AUD || null,
    cad: process.env.NEXT_PUBLIC_STRIPE_BASIC_MONTHLY_PRICE_AMOUNT_CAD || null,
    eur: process.env.NEXT_PUBLIC_STRIPE_BASIC_MONTHLY_PRICE_AMOUNT_EUR || null,
    gbp: process.env.NEXT_PUBLIC_STRIPE_BASIC_MONTHLY_PRICE_AMOUNT_GBP || null,
    nzd: process.env.NEXT_PUBLIC_STRIPE_BASIC_MONTHLY_PRICE_AMOUNT_NZD || null,
    sgd: process.env.NEXT_PUBLIC_STRIPE_BASIC_MONTHLY_PRICE_AMOUNT_SGD || null,
    usd: process.env.NEXT_PUBLIC_STRIPE_BASIC_MONTHLY_PRICE_AMOUNT_USD || null,
  },
  professional: {
    aud: process.env.NEXT_PUBLIC_STRIPE_PROFESSIONAL_MONTHLY_PRICE_AMOUNT_AUD || null,
    cad: process.env.NEXT_PUBLIC_STRIPE_PROFESSIONAL_MONTHLY_PRICE_AMOUNT_CAD || null,
    eur: process.env.NEXT_PUBLIC_STRIPE_PROFESSIONAL_MONTHLY_PRICE_AMOUNT_EUR || null,
    gbp: process.env.NEXT_PUBLIC_STRIPE_PROFESSIONAL_MONTHLY_PRICE_AMOUNT_GBP || null,
    nzd: process.env.NEXT_PUBLIC_STRIPE_PROFESSIONAL_MONTHLY_PRICE_AMOUNT_NZD || null,
    sgd: process.env.NEXT_PUBLIC_STRIPE_PROFESSIONAL_MONTHLY_PRICE_AMOUNT_SGD || null,
    usd: process.env.NEXT_PUBLIC_STRIPE_PROFESSIONAL_MONTHLY_PRICE_AMOUNT_USD || null,
  },
  premium: {
    aud: process.env.NEXT_PUBLIC_STRIPE_PREMIUM_MONTHLY_PRICE_AMOUNT_AUD || null,
    cad: process.env.NEXT_PUBLIC_STRIPE_PREMIUM_MONTHLY_PRICE_AMOUNT_CAD || null,
    eur: process.env.NEXT_PUBLIC_STRIPE_PREMIUM_MONTHLY_PRICE_AMOUNT_EUR || null,
    gbp: process.env.NEXT_PUBLIC_STRIPE_PREMIUM_MONTHLY_PRICE_AMOUNT_GBP || null,
    nzd: process.env.NEXT_PUBLIC_STRIPE_PREMIUM_MONTHLY_PRICE_AMOUNT_NZD || null,
    sgd: process.env.NEXT_PUBLIC_STRIPE_PREMIUM_MONTHLY_PRICE_AMOUNT_SGD || null,
    usd: process.env.NEXT_PUBLIC_STRIPE_PREMIUM_MONTHLY_PRICE_AMOUNT_USD || null,
  },
} as const;

