import { parseArgs } from 'node:util';

import { loadEnvConfig } from '@next/env';

async function main() {
  const { values } = parseArgs({
    options: {
      limit: { type: 'string', default: '25' },
      'after-id': { type: 'string', default: '0' },
      cancelled: { type: 'boolean' },
      refunds: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  loadEnvConfig(process.cwd(), process.env.NODE_ENV === 'development');
  if (values.help) {
    console.log('Usage: npm run --silent bookings:reconcile-holds -- [--limit 1..50] [--after-id ID] [--cancelled | --refunds]');
    return;
  }
  if (!process.env.STRIPE_SECRET_KEY) {
    console.error('Checkout hold reconciliation requires STRIPE_SECRET_KEY.');
    process.exitCode = 1;
    return;
  }
  const { connection } = await import('../src/libs/DB');
  try {
    if (values.refunds) {
      const { reconcileCancellationRefunds } = await import('../src/services/refund/ServiceRefund');
      const result = await reconcileCancellationRefunds({ limit: Number(values.limit), afterId: Number(values['after-id']) });
      console.log(JSON.stringify({ operation: 'reconcile_cancellation_refunds', ...result }));
      return;
    }
    const { reconcileServiceCheckoutHolds, reconcileCancelledCheckoutSessions } = await import('../src/services/serviceCheckoutExpiry');
    const reconcile = values.cancelled ? reconcileCancelledCheckoutSessions : reconcileServiceCheckoutHolds;
    const result = await reconcile({
      limit: Number(values.limit),
      afterId: Number(values['after-id']),
    });
    console.log(JSON.stringify({ operation: values.cancelled ? 'reconcile_cancelled_checkout_sessions' : 'reconcile_checkout_holds', ...result }));
  } finally {
    await connection.end();
  }
}

main().catch((error: unknown) => {
  console.error('Checkout hold reconciliation failed.', error instanceof Error ? error.name : 'UnknownError');
  process.exitCode = 1;
});
