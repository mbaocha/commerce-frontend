// Also used by the HTTPS entry point before it opens the listening socket.
export function stripeKey(env = process.env, publishable = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY) {
  const mode = env.STRIPE_MODE;
  const key = env.STRIPE_SECRET_KEY;
  if (!key || !publishable || (mode !== 'live' && mode !== 'test')
    || !new RegExp(`^(sk|rk)_${mode}_[A-Za-z0-9_]+$`).test(key)
    || !new RegExp(`^pk_${mode}_[A-Za-z0-9_]+$`).test(publishable)) {
    throw new Error('Invalid Stripe mode or key configuration');
  }
  return key;
}

export function signingSecrets(env = process.env) {
  const keys = [env.STRIPE_WEBHOOK_SECRET, env.STRIPE_CONNECT_WEBHOOK_SECRET, env.STRIPE_PAYMENT_WEBHOOK_SECRET, env.STRIPE_CONNECTED_PAYMENT_WEBHOOK_SECRET];
  if (new Set(keys).size !== keys.length || keys.some(key => !key || !/^whsec_\w+$/.test(key))) {
    throw new Error('Missing or repeated Stripe signing secret');
  }
  return keys;
}

/**
 * @param {Pick<import('stripe').Stripe.Price, 'id'|'active'|'currency'|'livemode'|'recurring'>} price
 * @param {string} id
 * @param {string} currency
 * @param {boolean} live
 */
export function verifyPrice(price, id, currency, live) {
  if (!/^price_[A-Za-z0-9]+$/.test(id) || price.id !== id || !price.active
    || price.currency !== currency || price.livemode !== live
    || price.recurring?.interval !== 'month' || price.recurring.interval_count !== 1) {
    throw new Error('Invalid Stripe subscription price');
  }
}

/** @param {string} value */
export function priceEntries(value) {
  if (value === 'none') {
    return [];
  }
  const entries = value.split(',').map((item) => {
    const match = /^(basic|professional|premium)-(aud|cad|eur|gbp|nzd|sgd|usd)=(price_[A-Za-z0-9]+)$/.exec(item);
    if (!match) {
      throw new Error('Invalid Stripe price configuration');
    }
    return match.slice(1);
  });
  if (new Set(entries.map(([plan, currency]) => `${plan}-${currency}`)).size !== entries.length
    || new Set(entries.map(([, , id]) => id)).size !== entries.length) {
    throw new Error('Duplicate Stripe price configuration');
  }
  return entries;
}
