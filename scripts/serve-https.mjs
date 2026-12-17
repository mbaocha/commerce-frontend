import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';

import next from 'next';
import Stripe from 'stripe';

import { priceEntries, signingSecrets, stripeKey, verifyPrice } from '../src/libs/stripeMode.mjs';

const env = process.env;
const stripe = new Stripe(stripeKey(), { timeout: 5000, maxNetworkRetries: 0 });
signingSecrets();
await Promise.all(priceEntries(env.NEXT_PUBLIC_STRIPE_PRICES).map(async ([, currency, id]) => {
  verifyPrice(await stripe.prices.retrieve(id), id, currency, env.STRIPE_MODE === 'live');
}));
for (const key of ['CORE_FINGERPRINT', 'DIALOGCART_SERVING_VALIDATOR_MANIFEST', 'DB_PASSWORD', 'INTERNAL_API_SECRET', 'CLERK_SECRET_KEY', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET']) {
  if (!env[key]) {
    throw new Error(`Missing ${key}`);
  }
}
execFileSync('/usr/local/bin/python', [
  '-B',
  '-m',
  'core.config.validate_entity_publication',
  '--release-manifest',
  env.DIALOGCART_SERVING_VALIDATOR_MANIFEST,
  env.CORE_FINGERPRINT,
], { cwd: '/opt/dialogcart/src', env: { NODE_ENV: 'production', PYTHONNOUSERSITE: '1' } });
const app = next({ dev: false, hostname: '0.0.0.0', port: 3000 });
await app.prepare();
const server = createServer({
  cert: readFileSync('/tls/cert.pem'),
  key: readFileSync('/tls/key.pem'),
}, app.getRequestHandler());
server.listen(3000, '0.0.0.0');
