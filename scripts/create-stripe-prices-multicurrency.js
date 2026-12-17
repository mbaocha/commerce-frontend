const Stripe = require('stripe');
require('dotenv').config({ path: '.env.local' });

let stripe;

// Base GBP prices (in pence)
const BASE_PRICES = {
  basic: 1900, // £19.00
  professional: 4900, // £49.00
  premium: 9900, // £99.00
};

// Countries supported - NOTE: The source of truth is now in src/config/countries.ts
// When adding/removing countries, update both this script AND the centralized config file
// This script uses a copy here for Node.js compatibility, but should match countries.ts
const SUPPORTED_COUNTRIES = {
  AU: 'aud', // 🇦🇺 Australia
  CA: 'cad', // 🇨🇦 Canada
  CY: 'eur', // 🇨🇾 Cyprus
  GI: 'gbp', // 🇬🇮 Gibraltar
  IE: 'eur', // 🇮🇪 Ireland
  MT: 'eur', // 🇲🇹 Malta
  NZ: 'nzd', // 🇳🇿 New Zealand
  SG: 'sgd', // 🇸🇬 Singapore
  GB: 'gbp', // 🇬🇧 United Kingdom
  US: 'usd', // 🇺🇸 United States
};

// Explicit prices per currency (adjust these to your pricing strategy)
// Amounts are in the smallest currency unit (cents for USD, pence for GBP, etc.)
const PRICES_BY_CURRENCY = {
  basic: {
    gbp: 1900, // £19.00
    usd: 2400, // $24.00
    eur: 2200, // €22.00
    aud: 3700, // A$37.00
    cad: 3300, // C$33.00
    nzd: 4000, // NZ$40.00
    sgd: 3200, // S$32.00
  },
  professional: {
    gbp: 4900, // £49.00
    usd: 6200, // $62.00
    eur: 5700, // €57.00
    aud: 9500, // A$95.00
    cad: 8500, // C$85.00
    nzd: 10300, // NZ$103.00
    sgd: 8200, // S$82.00
  },
  premium: {
    gbp: 9900, // £99.00
    usd: 12500, // $125.00
    eur: 11500, // €115.00
    aud: 19200, // A$192.00
    cad: 17200, // C$172.00
    nzd: 20800, // NZ$208.00
    sgd: 16600, // S$166.00
  },
};

// Fallback conversion rates if currency not explicitly defined
const CURRENCY_RATES = {
  gbp: 1.0,
  usd: 1.26,
  eur: 1.16,
  aud: 1.93,
  cad: 1.72,
  nzd: 2.10,
  sgd: 1.68,
};

// Country names for display
const COUNTRY_NAMES = {
  AU: 'Australia',
  CA: 'Canada',
  CY: 'Cyprus',
  GI: 'Gibraltar',
  IE: 'Ireland',
  MT: 'Malta',
  NZ: 'New Zealand',
  SG: 'Singapore',
  GB: 'United Kingdom',
  US: 'United States',
};

function getSupportedCurrencies() {
  const currencies = new Set();
  Object.values(SUPPORTED_COUNTRIES).forEach(curr => currencies.add(curr));
  return Array.from(currencies).sort();
}

function getPriceAmount(plan, currency) {
  // Try explicit price first
  if (PRICES_BY_CURRENCY[plan]?.[currency]) {
    return PRICES_BY_CURRENCY[plan][currency];
  }

  // Fallback to conversion
  const basePrice = BASE_PRICES[plan];
  const rate = CURRENCY_RATES[currency] || 1.0;
  return Math.round(basePrice * rate);
}

async function findOrCreateProduct(name, description) {
  // Check if product already exists
  const products = await stripe.products.list({ limit: 100 });
  const existing = products.data.find(p => p.name === name && p.active);

  if (existing) {
    console.log(`  ✓ Product "${name}" already exists: ${existing.id}`);
    return existing;
  }

  // Create new product
  const product = await stripe.products.create({
    name,
    description,
  });

  console.log(`  ✓ Created product "${name}": ${product.id}`);
  return product;
}

async function findOrCreatePrice(productId, amount, currency) {
  // Check if price already exists
  const prices = await stripe.prices.list({
    product: productId,
    currency,
    limit: 100,
  });

  const existing = prices.data.find(
    p => p.unit_amount === amount
      && p.recurring?.interval === 'month'
      && p.recurring.interval_count === 1
      && p.active,
  );

  if (existing) {
    console.log(`    ✓ Price already exists: ${existing.id}`);
    return existing;
  }

  // Create new price
  const price = await stripe.prices.create({
    product: productId,
    unit_amount: amount,
    currency,
    recurring: {
      interval: 'month',
    },
  });

  console.log(`    ✓ Created new price: ${price.id}`);
  return price;
}

async function createStripePrices() {
  const { stripeKey, priceEntries, verifyPrice } = await import('../src/libs/stripeMode.mjs');
  stripe = new Stripe(stripeKey());
  try {
    console.log('🚀 Creating Stripe products and prices for supported countries...\n');
    console.log(`📋 Supported Countries: ${Object.keys(SUPPORTED_COUNTRIES).length}\n`);

    // Step 1: Create or find products
    console.log('📦 Step 1: Creating/finding products...');
    const basicProduct = await findOrCreateProduct(
      'Basic Plan',
      'Up to 50 bookings/month with basic support',
    );

    const professionalProduct = await findOrCreateProduct(
      'Professional Plan',
      'Up to 200 bookings/month with priority support',
    );

    const premiumProduct = await findOrCreateProduct(
      'Premium Plan',
      'Unlimited bookings with white-label solution',
    );

    const products = {
      basic: basicProduct,
      professional: professionalProduct,
      premium: premiumProduct,
    };

    console.log('');

    // Step 2: Get all unique currencies from supported countries
    const currencies = getSupportedCurrencies();
    console.log(`💰 Step 2: Creating prices for ${currencies.length} currencies: ${currencies.join(', ').toUpperCase()}\n`);

    // Step 3: Create prices for each plan + currency combination
    const prices = {};
    const envVars = [];
    const summary = [];

    for (const plan of ['basic', 'professional', 'premium']) {
      prices[plan] = {};

      console.log(`📊 Creating prices for ${plan.toUpperCase()} plan:`);

      for (const currency of currencies) {
        const amount = getPriceAmount(plan, currency);
        const currencyUpper = currency.toUpperCase();

        const price = await findOrCreatePrice(
          products[plan].id,
          amount,
          currency,
        );

        verifyPrice(price, price.id, currency, process.env.STRIPE_MODE === 'live');
        prices[plan][currency] = price.id;

        // Generate environment variable names
        const priceIdVar = `NEXT_PUBLIC_STRIPE_${plan.toUpperCase()}_MONTHLY_PRICE_ID_${currencyUpper}`;
        const amountVar = `NEXT_PUBLIC_STRIPE_${plan.toUpperCase()}_MONTHLY_PRICE_AMOUNT_${currencyUpper}`;

        envVars.push(`${priceIdVar}=${price.id}`);
        envVars.push(`${amountVar}=${amount}`);

        // Summary
        const symbolMap = {
          gbp: '£',
          usd: '$',
          eur: '€',
          aud: 'A$',
          cad: 'C$',
          nzd: 'NZ$',
          sgd: 'S$',
        };
        const symbol = symbolMap[currency] || currencyUpper;
        const displayAmount = (amount / 100).toFixed(2);

        summary.push({
          plan,
          currency: currencyUpper,
          priceId: price.id,
          amount,
          display: `${symbol}${displayAmount}`,
        });
      }
      console.log('');
    }

    // Step 4: Output results
    console.log(`\n${'='.repeat(80)}`);
    console.log('📋 SUMMARY');
    console.log('='.repeat(80));
    console.log(`\nCreated/found ${summary.length} price IDs across ${currencies.length} currencies\n`);

    // Group by currency
    for (const currency of currencies) {
      const currencyUpper = currency.toUpperCase();
      console.log(`\n${currencyUpper}:`);
      summary
        .filter(s => s.currency === currencyUpper)
        .forEach((s) => {
          console.log(`  ${s.plan.padEnd(12)} ${s.display.padEnd(10)} ${s.priceId}`);
        });
    }

    // Step 5: Generate .env.local content
    console.log(`\n${'='.repeat(80)}`);
    console.log('📝 ENVIRONMENT VARIABLES');
    console.log('='.repeat(80));
    console.log('\nAdd these to your .env.local file:\n');

    // Group by plan
    const plans = ['basic', 'professional', 'premium'];
    const allowlist = plans.flatMap(plan => currencies.map(currency => `${plan}-${currency}=${prices[plan][currency]}`)).join(',');
    priceEntries(allowlist);
    console.log(`NEXT_PUBLIC_STRIPE_PRICES=${allowlist}`);
    for (const plan of plans) {
      console.log(`# ${plan.toUpperCase()} Plan`);
      currencies.forEach((currency) => {
        const currencyUpper = currency.toUpperCase();
        const priceIdVar = `NEXT_PUBLIC_STRIPE_${plan.toUpperCase()}_MONTHLY_PRICE_ID_${currencyUpper}`;
        const amountVar = `NEXT_PUBLIC_STRIPE_${plan.toUpperCase()}_MONTHLY_PRICE_AMOUNT_${currencyUpper}`;

        const priceId = prices[plan][currency];
        const amount = getPriceAmount(plan, currency);

        console.log(`${priceIdVar}=${priceId}`);
        console.log(`${amountVar}=${amount}`);
      });
      console.log('');
    }

    // Legacy GBP prices (for backward compatibility)
    console.log('# Legacy GBP prices (for backward compatibility)');
    console.log(`NEXT_PUBLIC_STRIPE_BASIC_MONTHLY_PRICE_ID=${prices.basic.gbp}`);
    console.log(`NEXT_PUBLIC_STRIPE_PROFESSIONAL_MONTHLY_PRICE_ID=${prices.professional.gbp}`);
    console.log(`NEXT_PUBLIC_STRIPE_PREMIUM_MONTHLY_PRICE_ID=${prices.premium.gbp}`);
    console.log(`NEXT_PUBLIC_STRIPE_BASIC_MONTHLY_PRICE_AMOUNT=${getPriceAmount('basic', 'gbp')}`);
    console.log(`NEXT_PUBLIC_STRIPE_PROFESSIONAL_MONTHLY_PRICE_AMOUNT=${getPriceAmount('professional', 'gbp')}`);
    console.log(`NEXT_PUBLIC_STRIPE_PREMIUM_MONTHLY_PRICE_AMOUNT=${getPriceAmount('premium', 'gbp')}`);

    // Country to currency mapping
    console.log(`\n${'='.repeat(80)}`);
    console.log('🌍 COUNTRY TO CURRENCY MAPPING');
    console.log('='.repeat(80));
    console.log('\nCountries from profile form mapped to currencies:\n');

    const currencyToCountries = {};
    Object.entries(SUPPORTED_COUNTRIES).forEach(([country, currency]) => {
      if (!currencyToCountries[currency]) {
        currencyToCountries[currency] = [];
      }
      currencyToCountries[currency].push({
        code: country,
        name: COUNTRY_NAMES[country],
      });
    });

    Object.entries(currencyToCountries).sort().forEach(([currency, countries]) => {
      const countryList = countries.map(c => `${c.name} (${c.code})`).join(', ');
      console.log(`${currency.toUpperCase()}: ${countryList}`);
    });

    console.log(`\n${'='.repeat(80)}`);
    console.log('✅ Setup complete! All prices have been created/found in Stripe.');
    console.log(`📊 Total: ${summary.length} prices across ${currencies.length} currencies for ${Object.keys(SUPPORTED_COUNTRIES).length} countries`);
    console.log(`${'='.repeat(80)}\n`);
  } catch (error) {
    console.error('\n❌ Error creating Stripe prices:', error);
    if (error.response) {
      console.error('Stripe API Error:', error.response.data);
    }
    process.exit(1);
  }
}

// Run the script
createStripePrices()
  .then(() => {
    console.log('🎉 Script completed successfully!');
    process.exit(0);
  })
  .catch((error) => {
    console.error('💥 Fatal error:', error);
    process.exit(1);
  });
