# Stripe Pricing Setup Guide

## 🎯 Environment Variables Required

Add these to your `.env.local` file:

```env
# Stripe Configuration
STRIPE_SECRET_KEY=sk_test_...
NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_...
STRIPE_WEBHOOK_SECRET=whsec_...

# App Configuration
NEXT_PUBLIC_APP_URL=http://localhost:3000

# Stripe Price IDs (create these in your Stripe Dashboard)
NEXT_PUBLIC_STRIPE_BASIC_MONTHLY_PRICE_ID=price_1SJpzXRU8RA7kUbsoCsXIt4I
NEXT_PUBLIC_STRIPE_PROFESSIONAL_MONTHLY_PRICE_ID=price_1ABC123DEF456
NEXT_PUBLIC_STRIPE_PREMIUM_MONTHLY_PRICE_ID=price_1XYZ789GHI012

# Stripe Price Amounts (in pence - must match your Stripe Dashboard prices)
NEXT_PUBLIC_STRIPE_BASIC_MONTHLY_PRICE_AMOUNT=1900
NEXT_PUBLIC_STRIPE_PROFESSIONAL_MONTHLY_PRICE_AMOUNT=4900
NEXT_PUBLIC_STRIPE_PREMIUM_MONTHLY_PRICE_AMOUNT=9900
```

## 🚀 Setup Steps

### 1. Create Products in Stripe Dashboard

1. Go to [Stripe Dashboard](https://dashboard.stripe.com)
2. Navigate to **Products**
3. Create three products:

**Basic Plan:**
- Name: `Basic Plan`
- Description: `Up to 50 bookings/month`
- Price: `£19.00` per month

**Professional Plan:**
- Name: `Professional Plan`
- Description: `Up to 200 bookings/month`
- Price: `£49.00` per month

**Premium Plan:**
- Name: `Premium Plan`
- Description: `Unlimited bookings`
- Price: `£99.00` per month

### 2. Get Price IDs

1. After creating each product, copy the **Price ID** (starts with `price_`)
2. Add them to your `.env.local` file

### 3. Set Amount Variables

The amount variables should match your Stripe Dashboard prices:
- `1900` = £19.00 (in pence)
- `4900` = £49.00 (in pence)
- `9900` = £99.00 (in pence)

## ✅ Benefits

- **No dynamic creation** - cleaner Stripe Dashboard
- **Single source of truth** - environment variables
- **Easy price changes** - update env vars and redeploy
- **Version controlled** - pricing changes are tracked
- **Fast checkout** - no API calls to create products

## 🔧 How It Works

1. **Frontend** reads price IDs and amounts from environment variables
2. **Frontend** displays the correct prices to users
3. **API** uses the price IDs directly (no dynamic creation)
4. **Stripe** uses the prices set in your Dashboard
5. **Perfect match** between display and payment

## 🎯 Price Changes

To change prices:
1. Update prices in Stripe Dashboard
2. Update amount variables in `.env.local`
3. Redeploy your application

This ensures your frontend display matches your Stripe Dashboard prices!
