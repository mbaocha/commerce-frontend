const Stripe = require('stripe');
require('dotenv').config({ path: '.env.local' });

let stripe;

async function createStripePrices() {
  const { stripeKey, priceEntries, verifyPrice } = await import('../src/libs/stripeMode.mjs');
  stripe = new Stripe(stripeKey());
  try {
    console.log('Creating Stripe products and prices...');

    // Create products
    const basicProduct = await stripe.products.create({
      name: 'Basic Plan',
      description: 'Up to 50 bookings/month with basic support',
    });

    const professionalProduct = await stripe.products.create({
      name: 'Professional Plan',
      description: 'Up to 200 bookings/month with priority support',
    });

    const premiumProduct = await stripe.products.create({
      name: 'Premium Plan',
      description: 'Unlimited bookings with white-label solution',
    });

    console.log('Products created:', {
      basic: basicProduct.id,
      professional: professionalProduct.id,
      premium: premiumProduct.id,
    });

    // Create prices
    const basicPrice = await stripe.prices.create({
      product: basicProduct.id,
      unit_amount: 1900, // £19.00 in pence
      currency: 'gbp',
      recurring: {
        interval: 'month',
      },
    });

    const professionalPrice = await stripe.prices.create({
      product: professionalProduct.id,
      unit_amount: 4900, // £49.00 in pence
      currency: 'gbp',
      recurring: {
        interval: 'month',
      },
    });

    const premiumPrice = await stripe.prices.create({
      product: premiumProduct.id,
      unit_amount: 9900, // £99.00 in pence
      currency: 'gbp',
      recurring: {
        interval: 'month',
      },
    });

    const allowlist = Object.entries({ basic: basicPrice, professional: professionalPrice, premium: premiumPrice })
      .map(([plan, price]) => {
        verifyPrice(price, price.id, 'gbp', process.env.STRIPE_MODE === 'live');
        return `${plan}-gbp=${price.id}`;
      }).join(',');
    priceEntries(allowlist);
    console.log('Prices created:', {
      basic: basicPrice.id,
      professional: professionalPrice.id,
      premium: premiumPrice.id,
    });

    console.log('\n🎉 Add these to your .env.local file:');
    console.log(`NEXT_PUBLIC_STRIPE_PRICES=${allowlist}`);
  } catch (error) {
    process.exitCode = 1;
    console.error('Error creating Stripe prices:', error);
  }
}

createStripePrices();
