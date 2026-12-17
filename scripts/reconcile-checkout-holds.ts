import { parseArgs } from 'node:util';

import { loadEnvConfig } from '@next/env';

async function main() {
  const { values } = parseArgs({
    options: {
      'limit': { type: 'string', default: '25' },
      'after-id': { type: 'string', default: '0' },
      'cancelled': { type: 'boolean' },
      'refunds': { type: 'boolean' },
      'stripe-cutover-check': { type: 'boolean' },
      'help': { type: 'boolean' },
    },
  });
  if (values['stripe-cutover-check']) {
    if (process.env.STRIPE_MODE !== 'test' || process.argv.slice(2).join(' ') !== '--stripe-cutover-check') {
      throw new Error('Cutover inspection requires test mode and no other options');
    }
    const { db, connection } = await import('../src/libs/DB');
    try {
      const { eq } = await import('drizzle-orm');
      const { bookingsSchema } = await import('../src/models/Schema');
      const { readCancellationPaymentBalance, readCustomerCancellationRefund } = await import('../src/services/refund/ServiceRefund');
      const rows = await db.select().from(bookingsSchema).where(eq(bookingsSchema.bookingType, 'service'));
      for (const booking of rows) {
        const balance = await db.transaction(tx => readCancellationPaymentBalance(tx, booking), { accessMode: 'read only' });
        const refund = await readCustomerCancellationRefund(booking);
        if (balance.kind === 'held' || (refund && (!['completed', 'not_eligible', 'none_recorded'].includes(refund.status)
          || ('refundable_amount' in refund && (refund.refundable_amount || refund.pending_amount || refund.submitted_amount
            || refund.initiated_amount))))) {
          throw new Error('Unresolved service ledger');
        }
      }
      console.log('Stripe cutover ledgers verified');
    } finally {
      await connection.end();
    }
    return;
  }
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
  let run = async (job: () => Promise<void>) => job();
  if (process.env.DC_OTLP_ENDPOINT) {
    try {
      run = (await import('../src/libs/telemetry')).observeRecovery;
    } catch {
      // Reconciliation stays available without instrumentation.
    }
  }
  await run(reconcileBatch);

  async function reconcileBatch() {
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
}

main().catch((error: unknown) => {
  console.error('Checkout hold reconciliation failed.', error instanceof Error ? error.name : 'UnknownError');
  process.exitCode = 1;
});
