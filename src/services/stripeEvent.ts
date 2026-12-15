import type Stripe from 'stripe';

import { signingSecrets } from '@/libs/stripeMode.mjs';

// The same URL receives two independent Stripe destinations. Untrusted JSON
// can select a verification key, never a tenant or an operation.
export function stripeEvent(stripe: Stripe, body: string, signature: string, payments: boolean) {
  const connected = Object.hasOwn(JSON.parse(body), 'account');
  const secret = signingSecrets()[(payments ? 2 : 0) + Number(connected)];
  const event = stripe.webhooks.constructEvent(body, signature, secret!);
  const object = event.data.object;
  if (event.livemode !== (process.env.STRIPE_MODE === 'live')
    || ('livemode' in object && object.livemode !== event.livemode)
    || (connected && !event.account?.startsWith('acct_'))
    || (!payments && (connected !== (event.type === 'account.updated')
      || (event.type === 'account.updated' && event.data.object.id !== event.account)))) {
    throw new Error('Stripe event scope mismatch');
  }
  return event;
}
